import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const CHANNEL_EXE_NAMES = {
  stable: 'T3 Code.exe',
  nightly: 'T3 Code (Nightly).exe',
};

export const HELP_TEXT = `T3 Code Show Stats launcher

Usage:
  node src/launcher.mjs --channel=stable|nightly [options] [-- <T3 Code args>]
  node src/launcher.mjs --exe="C:\\path\\T3 Code (Nightly).exe" [options]

Options:
  --channel=stable|nightly  Pick the Stable or Nightly installation automatically.
  --exe=<path>              Use an explicit T3 Code executable.
  --cwd=<path>              Working directory for T3 Code (defaults to the exe folder).
  --port=<port>             Use a specific local DevTools port (defaults to a free port).
  --log=<path>              Append launcher diagnostics to a log file.
  --node=<path>             Ignored (consumed by launch-hidden.vbs).
  --help                    Show this help.

Everything after "--" is forwarded to T3 Code unchanged.`;

function parseChannelValue(value, optionName = '--channel') {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (normalized === 'stable' || normalized === 'nightly') return normalized;
  throw new Error(`Invalid ${optionName} value "${value}". Expected "stable" or "nightly".`);
}

function parsePortValue(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid --port value "${value}". Expected an integer between 1 and 65535.`);
  }
  return port;
}

export function splitWindowsCommandLine(commandLine) {
  const input = String(commandLine ?? '').trim();
  if (!input) return [];
  const args = [];
  let current = '';
  let inQuotes = false;
  let hasToken = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '\\') {
      let bs = 0;
      while (i < input.length && input[i] === '\\') {
        bs += 1;
        i += 1;
      }
      if (i < input.length && input[i] === '"') {
        current += '\\'.repeat(Math.floor(bs / 2));
        if (bs % 2 === 1) {
          current += '"';
          hasToken = true;
        } else {
          inQuotes = !inQuotes;
          hasToken = true;
        }
      } else {
        current += '\\'.repeat(bs);
        hasToken = true;
        i -= 1;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      hasToken = true;
      continue;
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) args.push(current);
  return args;
}

export function parseLauncherArgs(argv = []) {
  const result = {
    channel: null,
    exe: null,
    cwd: null,
    port: null,
    log: null,
    forwardedArgs: [],
    help: false,
  };
  const args = Array.isArray(argv) ? argv.map(String) : [];
  let afterDoubleDash = false;

  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index];
    if (afterDoubleDash) {
      result.forwardedArgs.push(raw);
      continue;
    }
    if (raw === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (raw === '--help' || raw === '-h' || raw === '/?') {
      result.help = true;
      continue;
    }

    const readValue = (name) => {
      const eq = raw.indexOf('=');
      if (eq >= 0) return raw.slice(eq + 1);
      if (index + 1 >= args.length) throw new Error(`Missing value for ${name}`);
      index += 1;
      return args[index];
    };

    if (raw === '--channel' || raw.startsWith('--channel=')) {
      result.channel = parseChannelValue(readValue('--channel'));
    } else if (raw === '--exe' || raw.startsWith('--exe=')) {
      result.exe = readValue('--exe');
    } else if (raw === '--cwd' || raw.startsWith('--cwd=')) {
      result.cwd = readValue('--cwd');
    } else if (raw === '--port' || raw.startsWith('--port=')) {
      result.port = parsePortValue(readValue('--port'));
    } else if (raw === '--log' || raw.startsWith('--log=')) {
      result.log = readValue('--log');
    } else if (raw === '--args-b64' || raw.startsWith('--args-b64=')) {
      const encoded = readValue('--args-b64');
      try {
        const decoded = Buffer.from(encoded, 'base64').toString('utf8');
        result.forwardedArgs.push(...splitWindowsCommandLine(decoded));
      } catch {
        // Ignore malformed base64; do not block launching T3 Code.
      }
    } else if (raw === '--node' || raw.startsWith('--node=')) {
      // launch-hidden.vbs strips --node=<path>; tolerate it if invoked directly.
      if (raw === '--node' && index + 1 < args.length) index += 1;
    } else {
      result.forwardedArgs.push(raw);
    }
  }

  return result;
}

export function inferChannelFromExe(exePath) {
  return /nightly/i.test(path.basename(String(exePath ?? ''))) ? 'nightly' : 'stable';
}

function candidateDirs({ env = process.env, home = os.homedir() } = {}) {
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const programFiles = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || env.PROGRAMFILES_X86 || 'C:\\Program Files (x86)';
  const dirs = [];
  const add = (dir) => {
    if (dir) dirs.push(dir);
  };

  const programs = path.join(localAppData, 'Programs');
  add(path.join(programs, 't3code'));
  add(path.join(programs, 't3code-stable'));
  add(path.join(programs, 't3code-nightly'));
  add(path.join(programs, 'T3 Code'));
  add(path.join(localAppData, 't3code'));
  add(path.join(localAppData, 'Programs', 'T3Code'));
  add(path.join(programFiles, 'T3 Code'));
  add(path.join(programFiles, 't3code'));
  add(path.join(programFilesX86, 'T3 Code'));
  add(path.join(programFilesX86, 't3code'));

  try {
    for (const entry of fs.readdirSync(programs, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!/t3/i.test(entry.name)) continue;
      add(path.join(programs, entry.name));
    }
  } catch {
    // The Programs folder is optional.
  }

  const seen = new Set();
  return dirs.filter((dir) => {
    const key = dir.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function findT3Executables({
  channel = null,
  env = process.env,
  home = os.homedir(),
  existsSync = fs.existsSync,
} = {}) {
  const targetChannel = channel ? parseChannelValue(channel) : null;
  const channels = targetChannel ? [targetChannel] : ['stable', 'nightly'];
  const results = [];
  const seen = new Set();

  for (const dir of candidateDirs({ env, home })) {
    for (const currentChannel of channels) {
      const exePath = path.join(dir, CHANNEL_EXE_NAMES[currentChannel]);
      const key = exePath.toLowerCase();
      if (seen.has(key)) continue;
      try {
        if (!existsSync(exePath)) continue;
      } catch {
        continue;
      }
      seen.add(key);
      results.push({ channel: currentChannel, exePath, dir });
    }
  }

  // Prefer Stable when both channels are installed and no explicit channel was requested.
  if (!targetChannel) {
    results.sort((a, b) => (a.channel === b.channel ? 0 : a.channel === 'stable' ? -1 : 1));
  }
  return results;
}

export function detectExecutable({
  channel = null,
  exe = null,
  env = process.env,
  home = os.homedir(),
  existsSync = fs.existsSync,
} = {}) {
  const requestedChannel = channel ? parseChannelValue(channel) : null;

  if (exe) {
    const cleaned = String(exe).trim().replace(/^"(.*)"$/, '$1');
    const exePath = path.resolve(cleaned);
    if (existsSync(exePath)) {
      return {
        channel: requestedChannel ?? inferChannelFromExe(exePath),
        exePath,
        cwd: path.dirname(exePath),
        explicit: true,
      };
    }
    // If the recorded --exe path no longer exists (e.g. T3 Code moved on update),
    // fall back to auto-detecting the same channel before giving up.
    const fallbackChannel = requestedChannel ?? inferChannelFromExe(exePath);
    const fallbackCandidates = findT3Executables({
      channel: fallbackChannel,
      env,
      home,
      existsSync,
    });
    if (fallbackCandidates.length > 0) {
      const selected = fallbackCandidates[0];
      return { ...selected, cwd: selected.dir, explicit: false, fallbackFrom: exePath };
    }
    throw new Error(`T3 Code executable not found: ${exePath}`);
  }

  const candidates = findT3Executables({
    channel: requestedChannel,
    env,
    home,
    existsSync,
  });
  if (candidates.length === 0) {
    const label = requestedChannel ? `T3 Code (${requestedChannel})` : 'T3 Code';
    throw new Error(
      `${label} executable was not found. Install Stable/Nightly or pass --exe="<path>" (or --channel=stable|nightly).`,
    );
  }
  const selected = candidates[0];
  return { ...selected, cwd: selected.dir, explicit: false };
}

export function buildT3Args({ port, forwardedArgs = [] } = {}) {
  const validatedPort = parsePortValue(port);
  // L8: Strip any pre-existing --remote-debugging-port from forwardedArgs so
  // our allocated port always wins in Chromium.
  const filtered = [];
  for (let i = 0; i < forwardedArgs.length; i += 1) {
    const arg = String(forwardedArgs[i]);
    const lower = arg.toLowerCase();
    if (lower.startsWith('--remote-debugging-port=')) continue;
    if (lower === '--remote-debugging-port') {
      if (i + 1 < forwardedArgs.length) i += 1;
      continue;
    }
    filtered.push(arg);
  }
  return [`--remote-debugging-port=${validatedPort}`, ...filtered];
}

export function getFreePort({ host = '127.0.0.1', serverFactory = () => net.createServer() } = {}) {
  return new Promise((resolve, reject) => {
    let server;
    try {
      server = serverFactory();
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      try {
        server.close();
      } catch {
        // Ignore close errors.
      }
      reject(error);
    };
    server.once('error', fail);
    server.listen(0, host, () => {
      if (settled) return;
      let address;
      try {
        address = server.address();
      } catch (error) {
        fail(error);
        return;
      }
      const port = typeof address === 'object' && address ? address.port : null;
      if (!Number.isInteger(port) || port < 1) {
        fail(new Error('Failed to allocate a free local port'));
        return;
      }
      server.close((error) => {
        if (settled) return;
        if (error) {
          settled = true;
          reject(error);
          return;
        }
        settled = true;
        resolve(port);
      });
    });
  });
}

export function createLogger(logPath) {
  if (!logPath) return () => {};
  let directoryReady = false;
  return (message) => {
    try {
      if (!directoryReady) {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        directoryReady = true;
      }
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`, 'utf8');
    } catch {
      // Logging must never break launching.
    }
  };
}

function prepareLogFile(logPath) {
  if (!logPath) return;
  try {
    const stat = fs.statSync(logPath);
    if (stat.size > 512 * 1024) fs.writeFileSync(logPath, '', 'utf8');
  } catch {
    // Missing log file is fine.
  }
}

export function processNameFromExe(exePath) {
  return path.basename(exePath).replace(/\.exe$/i, '');
}

/**
 * Checks whether any process with the same executable name is still running.
 * Implemented with PowerShell Get-Process to avoid external dependencies.
 */
export function defaultProcessChecker(exePath, { execFileImpl = execFile } = {}) {
  const name = processNameFromExe(exePath);
  if (!name) return Promise.resolve(false);
  const script =
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
    '$p = @(Get-Process -Name $env:T3SS_PROCESS_NAME -ErrorAction SilentlyContinue); ' +
    "if ($p.Count -gt 0) { '1' } else { '0' }";
  if (process.platform !== 'win32') {
    return Promise.resolve(false);
  }
  return new Promise((resolve, reject) => {
    try {
      execFileImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        {
          env: { ...process.env, T3SS_PROCESS_NAME: name },
          windowsHide: true,
          timeout: 6000,
        },
        (error, stdout) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(String(stdout || '').trim() === '1');
        },
      );
    } catch (err) {
      reject(err);
    }
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runLauncher(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env ?? process.env;
  const home = deps.home ?? env.USERPROFILE ?? os.homedir();
  let parsed;
  try {
    parsed = parseLauncherArgs(argv);
  } catch (error) {
    console.error(`t3code-show-stats launcher: ${error.message}`);
    return 2;
  }
  if (parsed.help) {
    console.log(HELP_TEXT);
    return 0;
  }

  prepareLogFile(parsed.log);
  const log = deps.log ?? createLogger(parsed.log);

  let detected;
  try {
    detected = detectExecutable({
      channel: parsed.channel,
      exe: parsed.exe,
      env,
      home,
      existsSync: deps.existsSync ?? fs.existsSync,
    });
  } catch (error) {
    log(`[launcher] ${error.message}`);
    console.error(`t3code-show-stats launcher: ${error.message}`);
    return 1;
  }

  let cwd = parsed.cwd ? path.resolve(parsed.cwd) : detected.cwd;
  const cwdExists = deps.existsSync ?? fs.existsSync;
  try {
    if (!cwdExists(cwd)) cwd = detected.cwd;
  } catch {
    cwd = detected.cwd;
  }

  const spawnFn = deps.spawn ?? spawn;
  const fallbackLaunchT3 = async (reason) => {
    log(`[launcher] stats bridge unavailable (${reason}); falling back to plain T3 Code launch`);
    let plain;
    try {
      plain = spawnFn(detected.exePath, parsed.forwardedArgs, {
        cwd,
        env,
        stdio: 'ignore',
        detached: true,
      });
    } catch (spawnError) {
      log(`[launcher] fallback spawn failed: ${spawnError?.message ?? spawnError}`);
      console.error(`t3code-show-stats launcher: ${spawnError?.message ?? spawnError}`);
      return 1;
    }

    // H1: Wait for async `spawn` vs `error` (e.g. ENOENT / EACCES for UAC-elevated exe)
    // before returning 0 so launch-hidden.vbs can fall back via WScript.Shell if Node spawn fails.
    const startedOk = await new Promise((resolve) => {
      if (!plain || typeof plain.once !== 'function') {
        resolve(true);
        return;
      }
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        plain.removeListener?.('spawn', onSpawn);
        plain.removeListener?.('error', onError);
        resolve(ok);
      };
      const onSpawn = () => done(true);
      const onError = (err) => {
        log(`[launcher] fallback T3 Code spawn error: ${err?.message ?? err}`);
        done(false);
      };
      const timer = setTimeout(() => done(true), 250);
      plain.once('spawn', onSpawn);
      plain.once('error', onError);
    });
    try {
      plain?.unref?.();
    } catch {
      // Ignore unref errors on mock children.
    }
    return startedOk ? 0 : 78;
  };

  let port;
  try {
    port = parsed.port ?? (await (deps.getFreePort ?? getFreePort)());
  } catch (error) {
    return await fallbackLaunchT3(`port allocation failed: ${error?.message ?? error}`);
  }

  let bridge;
  try {
    if (deps.bridge) {
      bridge = deps.bridge;
    } else {
      // Load CDP and SQLite modules dynamically so older Node versions (missing
      // node:sqlite) or broken helper files still fall back to launching T3 Code.
      const [{ CdpBridge, loadInjectSource }, { getDefaultDbPath }] = await Promise.all([
        import('./cdp.mjs'),
        import('./stats.mjs'),
      ]);
      bridge = new CdpBridge({
        port,
        dbPath: deps.dbPath ?? getDefaultDbPath(home, env),
        injectSource: deps.injectSource ?? loadInjectSource(),
        log,
        intervalMs: deps.intervalMs,
        statsIntervalMs: deps.statsIntervalMs,
      });
    }
  } catch (error) {
    return await fallbackLaunchT3(`CDP bridge init failed: ${error?.message ?? error}`);
  }

  const t3Args = buildT3Args({ port, forwardedArgs: parsed.forwardedArgs });
  log(
    `[launcher] starting channel=${detected.channel} exe="${detected.exePath}" cwd="${cwd}" args=${JSON.stringify(t3Args)}`,
  );

  // L9: Hook bridge.onStatus BEFORE bridge.start() so synchronous status transitions
  // are captured cleanly.
  let everConnected = Boolean(bridge && bridge._status === 'connected');
  if (bridge && typeof bridge === 'object') {
    const prevOnStatus = bridge.onStatus;
    bridge.onStatus = (status, message) => {
      if (status === 'connected') everConnected = true;
      if (typeof prevOnStatus === 'function') prevOnStatus(status, message);
    };
  }

  try {
    bridge.start();
    if (bridge && bridge._status === 'connected') everConnected = true;
  } catch (error) {
    try {
      await bridge.stop();
    } catch {
      // Ignore bridge shutdown errors.
    }
    return await fallbackLaunchT3(`CDP bridge start failed: ${error?.message ?? error}`);
  }

  let child;
  try {
    child = spawnFn(detected.exePath, t3Args, {
      cwd,
      env,
      stdio: 'ignore',
      detached: true,
    });
  } catch (error) {
    await bridge.stop();
    return await fallbackLaunchT3(`debug spawn failed: ${error?.message ?? error}`);
  }

  const processChecker =
    deps.processChecker ?? ((exePath) => defaultProcessChecker(exePath, {}));
  const checkIntervalMs = Math.max(200, Number(deps.checkIntervalMs) || 1000);
  const quickExitMs = Math.max(0, Number(deps.quickExitMs ?? 8000));
  const disconnectTimeoutMs = Math.max(0, Number(deps.disconnectTimeoutMs ?? 15000));
  const startedAt = Date.now();

  return await new Promise((resolve) => {
    let finished = false;
    let checking = false;

    const finish = async (code) => {
      if (finished) return;
      finished = true;
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      try {
        child?.unref?.();
      } catch {
        // Ignore unref errors on mock children.
      }
      try {
        await bridge.stop();
      } catch {
        // Ignore bridge shutdown errors.
      }
      resolve(code);
    };

    const onSignal = () => {
      log('[launcher] received termination signal; stopping stats bridge');
      void finish(0);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    const waitForT3Exit = async () => {
      if (checking || finished) return;
      checking = true;
      let disconnectedSince = null;
      let consecutiveCheckErrors = 0;
      try {
        while (!finished) {
          // M2: Skip spawning powershell.exe while DevTools is actively connected;
          // the CDP bridge already detects exit within ~300ms when T3 closes.
          if (bridge && bridge._status === 'connected') {
            disconnectedSince = null;
            consecutiveCheckErrors = 0;
            await delay(checkIntervalMs);
            continue;
          }
          let running = false;
          try {
            running = Boolean(await processChecker(detected.exePath));
            consecutiveCheckErrors = 0;
          } catch (error) {
            consecutiveCheckErrors += 1;
            log(`[launcher] process check failed (${consecutiveCheckErrors}): ${error?.message ?? error}`);
            // Treat up to 2 transient process-check failures as still running.
            running = consecutiveCheckErrors < 3;
          }
          if (!running) {
            await finish(0);
            return;
          }
          if (disconnectTimeoutMs > 0) {
            if (disconnectedSince === null) disconnectedSince = Date.now();
            if (Date.now() - disconnectedSince >= disconnectTimeoutMs) {
              log(
                `[launcher] DevTools remained disconnected for ${disconnectTimeoutMs}ms after child exit; stopping stats bridge`,
              );
              await finish(0);
              return;
            }
          }
          await delay(checkIntervalMs);
        }
      } finally {
        checking = false;
      }
    };

    child.once('error', (error) => {
      log(`[launcher] T3 Code failed to start: ${error?.message ?? error}`);
      void (async () => {
        if (finished) return;
        finished = true;
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
        try {
          await bridge.stop();
        } catch {
          // Ignore bridge shutdown errors.
        }
        resolve(await fallbackLaunchT3(`async spawn error: ${error?.message ?? error}`));
      })();
    });

    child.once('exit', (code, signal) => {
      const elapsedMs = Date.now() - startedAt;
      if (bridge && bridge._status === 'connected') everConnected = true;
      const neverConnected = !everConnected;
      if (quickExitMs > 0 && elapsedMs < quickExitMs && neverConnected) {
        if (code === 0) {
          log(
            `[launcher] launched T3 Code process exited quickly (${elapsedMs}ms) without DevTools connection; assuming delegation to an existing instance and exiting`,
          );
          void finish(0);
          return;
        }
        if (code !== null) {
          log(
            `[launcher] launched T3 Code process exited immediately with code=${code} (${elapsedMs}ms) without DevTools connection; falling back to plain T3 Code launch`,
          );
          void (async () => {
            if (finished) return;
            finished = true;
            process.removeListener('SIGINT', onSignal);
            process.removeListener('SIGTERM', onSignal);
            try {
              await bridge.stop();
            } catch {
              // Ignore bridge shutdown errors.
            }
            resolve(await fallbackLaunchT3(`debug launch exited with code ${code}`));
          })();
          return;
        }
      }
      log(
        `[launcher] launched T3 Code process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'}); checking for remaining T3 Code processes`,
      );
      void waitForT3Exit();
    });
  });
}

function resolveRealPath(filePath) {
  try {
    return fs.realpathSync(filePath).toLowerCase();
  } catch {
    return path.resolve(filePath).toLowerCase();
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  resolveRealPath(process.argv[1]) === resolveRealPath(fileURLToPath(import.meta.url));

if (isMain) {
  runLauncher(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`t3code-show-stats launcher: ${error?.stack ?? error}`);
      process.exitCode = 1;
    });
}
