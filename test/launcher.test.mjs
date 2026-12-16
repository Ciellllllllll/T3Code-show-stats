import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  buildT3Args,
  createLogger,
  detectExecutable,
  findT3Executables,
  getFreePort,
  inferChannelFromExe,
  parseLauncherArgs,
  processNameFromExe,
  runLauncher,
} from '../src/launcher.mjs';

test('parseLauncherArgs handles options, forwarded args and errors', () => {
  const parsed = parseLauncherArgs([
    '--channel=nightly',
    '--port=9333',
    '--cwd',
    'D:\\Work\\Project',
    '--node=C:\\Program Files\\nodejs\\node.exe',
    '--disable-gpu',
    '--',
    '--updated',
    '--foo=bar baz',
  ]);
  assert.equal(parsed.channel, 'nightly');
  assert.equal(parsed.port, 9333);
  assert.equal(parsed.cwd, 'D:\\Work\\Project');
  assert.deepEqual(parsed.forwardedArgs, ['--disable-gpu', '--updated', '--foo=bar baz']);
  assert.equal(parsed.help, false);

  const spaced = parseLauncherArgs([
    '--channel',
    'stable',
    '--exe',
    '"C:\\Program Files\\T3 Code\\T3 Code.exe"',
    '--log',
    'C:\\temp\\t3.log',
  ]);
  assert.equal(spaced.channel, 'stable');
  assert.equal(spaced.exe, '"C:\\Program Files\\T3 Code\\T3 Code.exe"');
  assert.equal(spaced.log, 'C:\\temp\\t3.log');

  assert.equal(parseLauncherArgs(['--help']).help, true);
  assert.throws(() => parseLauncherArgs(['--channel=beta']), /Invalid --channel/);
  assert.throws(() => parseLauncherArgs(['--channel']), /Missing value/);
  assert.throws(() => parseLauncherArgs(['--port=0']), /Invalid --port/);
  assert.throws(() => parseLauncherArgs(['--port=abc']), /Invalid --port/);
});

test('buildT3Args includes the remote debugging port and forwarded arguments', () => {
  assert.deepEqual(buildT3Args({ port: 9222 }), ['--remote-debugging-port=9222']);
  assert.deepEqual(buildT3Args({ port: 9333, forwardedArgs: ['--updated', '--foo'] }), [
    '--remote-debugging-port=9333',
    '--updated',
    '--foo',
  ]);
  assert.throws(() => buildT3Args({ port: 0 }), /Invalid --port/);
  assert.throws(() => buildT3Args({ port: 70000 }), /Invalid --port/);

  assert.equal(inferChannelFromExe('C:\\Apps\\T3 Code (Nightly).exe'), 'nightly');
  assert.equal(inferChannelFromExe('C:\\Apps\\T3 Code.exe'), 'stable');
  assert.equal(processNameFromExe('C:\\Apps\\T3 Code (Nightly).exe'), 'T3 Code (Nightly)');
});

test('detectExecutable finds Stable / Nightly with --channel or --exe', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-exe-'));
  try {
    const localAppData = path.join(tempRoot, 'Local');
    const programFiles = path.join(tempRoot, 'PF');
    const programFilesX86 = path.join(tempRoot, 'PF86');
    fs.mkdirSync(path.join(localAppData, 'Programs', 't3code'), { recursive: true });
    fs.mkdirSync(path.join(localAppData, 'Programs', 't3code-stable'), { recursive: true });
    fs.mkdirSync(programFiles, { recursive: true });
    fs.mkdirSync(programFilesX86, { recursive: true });

    const nightlyExe = path.join(
      localAppData,
      'Programs',
      't3code',
      'T3 Code (Nightly).exe',
    );
    const stableExe = path.join(
      localAppData,
      'Programs',
      't3code-stable',
      'T3 Code.exe',
    );
    fs.writeFileSync(nightlyExe, '');
    fs.writeFileSync(stableExe, '');

    const env = {
      LOCALAPPDATA: localAppData,
      ProgramFiles: programFiles,
      'ProgramFiles(x86)': programFilesX86,
      USERPROFILE: path.join(tempRoot, 'Home'),
    };

    const all = findT3Executables({ env });
    assert.equal(all.length, 2);
    assert.equal(all[0].channel, 'stable', 'stable is preferred when no channel is requested');
    assert.equal(all[1].channel, 'nightly');

    const explicitStable = detectExecutable({ channel: 'stable', env });
    assert.equal(explicitStable.exePath, path.resolve(stableExe));
    assert.equal(explicitStable.channel, 'stable');
    assert.equal(explicitStable.explicit, false);

    const explicitNightly = detectExecutable({ channel: 'nightly', env });
    assert.equal(explicitNightly.exePath, path.resolve(nightlyExe));
    assert.equal(explicitNightly.cwd, path.dirname(path.resolve(nightlyExe)));

    const auto = detectExecutable({ env });
    assert.equal(auto.channel, 'stable');

    const direct = detectExecutable({
      exe: `"${nightlyExe}"`,
      channel: null,
      env,
    });
    assert.equal(direct.exePath, path.resolve(nightlyExe));
    assert.equal(direct.channel, 'nightly');
    assert.equal(direct.explicit, true);

    // Missing --exe falls back to auto-detecting an installed executable for the channel.
    const fallbackDetected = detectExecutable({
      exe: path.join(tempRoot, 'missing-nightly', 'T3 Code (Nightly).exe'),
      channel: 'nightly',
      env,
    });
    assert.equal(fallbackDetected.exePath, path.resolve(nightlyExe));
    assert.equal(fallbackDetected.channel, 'nightly');
    assert.equal(fallbackDetected.explicit, false);

    const emptyEnv = {
      LOCALAPPDATA: path.join(tempRoot, 'EmptyLocal'),
      ProgramFiles: path.join(tempRoot, 'EmptyPF'),
      'ProgramFiles(x86)': path.join(tempRoot, 'EmptyPF86'),
      USERPROFILE: path.join(tempRoot, 'EmptyHome'),
    };
    assert.throws(
      () => detectExecutable({ exe: path.join(tempRoot, 'missing.exe'), env: emptyEnv }),
      /executable not found/i,
    );

    fs.rmSync(stableExe);
    assert.throws(() => detectExecutable({ channel: 'stable', env }), /was not found/);
    assert.equal(detectExecutable({ env }).channel, 'nightly');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('getFreePort allocates a usable local port and createLogger appends lines', async () => {
  const port = await getFreePort();
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-log-'));
  try {
    const logPath = path.join(tempDir, 'logs', 'launcher.log');
    const log = createLogger(logPath);
    log('first line');
    log('second line');
    const text = fs.readFileSync(logPath, 'utf8');
    assert.match(text, /first line/);
    assert.match(text, /second line/);
    assert.equal(text.trim().split('\n').length, 2);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('runLauncher spawns T3 with the debug port, keeps the bridge alive while T3 runs, then stops', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-run-ok-'));
  try {
    const fakeExe = path.join(tempRoot, 'T3 Code (Nightly).exe');
    fs.writeFileSync(fakeExe, '');
    const spawnCalls = [];
    const bridgeEvents = [];
    let fakeChild = null;
    const logs = [];
    const checkerCalls = [];
    const startedAt = Date.now();

    const code = await runLauncher(
      ['--exe=' + fakeExe, '--port=9222', '--', '--updated', '--foo=bar'],
      {
        env: { ...process.env, USERPROFILE: tempRoot },
        home: tempRoot,
        log: (line) => logs.push(line),
        spawn: (exePath, args, options) => {
          spawnCalls.push({ exePath, args, options });
          fakeChild = new EventEmitter();
          setImmediate(() => fakeChild.emit('exit', 0, null));
          return fakeChild;
        },
        bridge: {
          _status: 'waiting',
          start() {
            bridgeEvents.push('start');
          },
          async stop() {
            bridgeEvents.push('stop');
          },
        },
        quickExitMs: 0,
        processChecker: async (exePath) => {
          checkerCalls.push(exePath);
          return checkerCalls.length === 1; // one remaining helper process, then gone
        },
        checkIntervalMs: 200,
      },
    );

    assert.equal(code, 0);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].exePath, path.resolve(fakeExe));
    assert.deepEqual(spawnCalls[0].args, ['--remote-debugging-port=9222', '--updated', '--foo=bar']);
    assert.equal(spawnCalls[0].options.cwd, path.dirname(path.resolve(fakeExe)));
    assert.deepEqual(bridgeEvents, ['start', 'stop']);
    assert.equal(checkerCalls.length, 2);
    assert.ok(Date.now() - startedAt >= 150, 'waits for remaining T3 Code processes before stopping');
    assert.ok(logs.some((line) => line.includes('checking for remaining T3 Code processes')));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('runLauncher exits immediately when T3 delegates to an existing instance without DevTools connection', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-run-dup-'));
  try {
    const fakeExe = path.join(tempRoot, 'T3 Code (Nightly).exe');
    fs.writeFileSync(fakeExe, '');
    const bridgeEvents = [];
    const checkerCalls = [];

    const code = await runLauncher(['--exe=' + fakeExe, '--port=9223'], {
      env: { ...process.env, USERPROFILE: tempRoot },
      home: tempRoot,
      spawn: () => {
        const fakeChild = new EventEmitter();
        setImmediate(() => fakeChild.emit('exit', 0, null));
        return fakeChild;
      },
      bridge: {
        _status: 'waiting',
        start() {
          bridgeEvents.push('start');
        },
        async stop() {
          bridgeEvents.push('stop');
        },
      },
      processChecker: async (exePath) => {
        checkerCalls.push(exePath);
        return true;
      },
      checkIntervalMs: 200,
    });

    assert.equal(code, 0);
    assert.deepEqual(bridgeEvents, ['start', 'stop']);
    assert.equal(checkerCalls.length, 0, 'should not poll forever after delegating to an existing instance');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('runLauncher falls back to launching T3 Code plainly when DevTools port allocation fails', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-fallback-'));
  try {
    const fakeExe = path.join(tempRoot, 'T3 Code (Nightly).exe');
    fs.writeFileSync(fakeExe, '');
    const spawnCalls = [];
    const code = await runLauncher(['--exe=' + fakeExe, '--', '--foo'], {
      env: { ...process.env, USERPROFILE: tempRoot },
      home: tempRoot,
      getFreePort: async () => {
        throw new Error('EACCES');
      },
      spawn: (exePath, args, options) => {
        spawnCalls.push({ exePath, args, options });
        return { unref() {} };
      },
    });
    assert.equal(code, 0);
    assert.equal(spawnCalls.length, 1);
    assert.deepEqual(spawnCalls[0].args, ['--foo']);
    assert.equal(spawnCalls[0].options.detached, true);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('runLauncher stops monitoring if DevTools stays disconnected after child exit', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-disc-'));
  try {
    const fakeExe = path.join(tempRoot, 'T3 Code (Nightly).exe');
    fs.writeFileSync(fakeExe, '');
    const bridge = {
      _status: 'waiting',
      stopped: false,
      start() {},
      async stop() {
        this.stopped = true;
      },
    };
    const code = await runLauncher(['--exe=' + fakeExe, '--port=9224'], {
      env: { ...process.env, USERPROFILE: tempRoot },
      home: tempRoot,
      bridge,
      quickExitMs: 0,
      disconnectTimeoutMs: 120,
      checkIntervalMs: 50,
      processChecker: async () => true,
      spawn: () => {
        const fakeChild = new EventEmitter();
        setImmediate(() => fakeChild.emit('exit', 0, null));
        return fakeChild;
      },
    });
    assert.equal(code, 0);
    assert.equal(bridge.stopped, true);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('runLauncher fails cleanly when T3 Code is not installed and never spawns a process', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-run-'));
  const originalError = console.error;
  const errors = [];
  console.error = (line) => errors.push(String(line));
  try {
    const env = {
      LOCALAPPDATA: path.join(tempRoot, 'Local'),
      ProgramFiles: path.join(tempRoot, 'PF'),
      'ProgramFiles(x86)': path.join(tempRoot, 'PF86'),
      USERPROFILE: path.join(tempRoot, 'Home'),
    };
    const logs = [];
    let spawned = false;
    const code = await runLauncher(['--channel=nightly', '--port=9999'], {
      env,
      home: env.USERPROFILE,
      log: (line) => logs.push(line),
      spawn: () => {
        spawned = true;
        throw new Error('spawn must not be called');
      },
    });
    assert.equal(code, 1);
    assert.equal(spawned, false);
    assert.ok(logs.some((line) => line.includes('executable was not found')));
    assert.ok(errors.some((line) => line.includes('executable was not found')));
  } finally {
    console.error = originalError;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('H1/M4: runLauncher spawns T3 Code detached and falls back on async spawn error', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-h1-'));
  try {
    const fakeExe = path.join(tempRoot, 'T3 Code (Nightly).exe');
    fs.writeFileSync(fakeExe, '');
    const calls = [];
    const bridge = {
      _status: 'waiting',
      stopped: false,
      start() {},
      async stop() {
        this.stopped = true;
      },
    };
    const code = await runLauncher(['--exe=' + fakeExe, '--port=9225'], {
      env: { ...process.env, USERPROFILE: tempRoot },
      home: tempRoot,
      bridge,
      spawn: (exe, args, opts) => {
        calls.push({ exe, args, opts });
        const child = new EventEmitter();
        child.unref = () => {};
        if (calls.length === 1) {
          setImmediate(() => child.emit('error', new Error('ENOENT async')));
        }
        return child;
      },
    });
    assert.equal(code, 0);
    assert.equal(bridge.stopped, true);
    assert.equal(calls.length, 2, 'should attempt fallback plain launch on async spawn error');
    assert.equal(calls[0].opts.detached, true, 'H1: primary spawn must be detached');
    assert.equal(calls[1].opts.detached, true, 'fallback spawn must be detached');
    assert.ok(!calls[1].args.some((a) => a.startsWith('--remote-debugging-port=')));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('M3: runLauncher falls back to plain launch when debug spawn exits immediately with non-zero code', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-m3-'));
  try {
    const fakeExe = path.join(tempRoot, 'T3 Code (Nightly).exe');
    fs.writeFileSync(fakeExe, '');
    const calls = [];
    const bridge = {
      _status: 'waiting',
      stopped: false,
      start() {},
      async stop() {
        this.stopped = true;
      },
    };
    const code = await runLauncher(['--exe=' + fakeExe, '--port=9226'], {
      env: { ...process.env, USERPROFILE: tempRoot },
      home: tempRoot,
      bridge,
      quickExitMs: 5000,
      spawn: (exe, args, opts) => {
        calls.push({ exe, args, opts });
        const child = new EventEmitter();
        child.unref = () => {};
        if (calls.length === 1) {
          setImmediate(() => child.emit('exit', 1, null));
        }
        return child;
      },
    });
    assert.equal(code, 0);
    assert.equal(bridge.stopped, true);
    assert.equal(calls.length, 2, 'non-zero quick exit must trigger plain fallback launch');
    assert.ok(!calls[1].args.some((a) => a.startsWith('--remote-debugging-port=')));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('M2/L8: buildT3Args strips existing debug port and waitForT3Exit skips processChecker while connected', async () => {
  assert.deepEqual(
    buildT3Args({ port: 9222, forwardedArgs: ['--remote-debugging-port=9999', '--foo'] }),
    ['--remote-debugging-port=9222', '--foo'],
  );
  assert.deepEqual(
    buildT3Args({ port: 9222, forwardedArgs: ['--remote-debugging-port', '9999', '--bar'] }),
    ['--remote-debugging-port=9222', '--bar'],
  );

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-m2-'));
  try {
    const fakeExe = path.join(tempRoot, 'T3 Code (Nightly).exe');
    fs.writeFileSync(fakeExe, '');
    let checkerCalls = 0;
    const bridge = {
      _status: 'connected',
      start() {},
      async stop() {},
    };
    setTimeout(() => {
      bridge._status = 'waiting';
    }, 120);
    const code = await runLauncher(['--exe=' + fakeExe, '--port=9227'], {
      env: { ...process.env, USERPROFILE: tempRoot },
      home: tempRoot,
      bridge,
      quickExitMs: 0,
      checkIntervalMs: 40,
      processChecker: async () => {
        checkerCalls += 1;
        return false;
      },
      spawn: () => {
        const child = new EventEmitter();
        child.unref = () => {};
        setImmediate(() => child.emit('exit', 0, null));
        return child;
      },
    });
    assert.equal(code, 0);
    assert.equal(checkerCalls, 1, 'processChecker should only run after DevTools disconnects');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('L4: non-zero exit within 8s AFTER DevTools connected does not relaunch T3 Code', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-l4-'));
  try {
    const fakeExe = path.join(tempRoot, 'T3 Code (Nightly).exe');
    fs.writeFileSync(fakeExe, '');
    const calls = [];
    const bridge = {
      _status: 'waiting',
      start() {
        this._status = 'connected';
        this.onStatus?.('connected');
      },
      async stop() {},
    };
    const code = await runLauncher(['--exe=' + fakeExe, '--port=9228'], {
      env: { ...process.env, USERPROFILE: tempRoot },
      home: tempRoot,
      bridge,
      quickExitMs: 8000,
      checkIntervalMs: 40,
      processChecker: async () => false,
      spawn: (exe, args, opts) => {
        calls.push({ exe, args, opts });
        const child = new EventEmitter();
        child.unref = () => {};
        setImmediate(() => {
          bridge._status = 'waiting';
          child.emit('exit', 1, null);
        });
        return child;
      },
    });
    assert.equal(code, 0);
    assert.equal(calls.length, 1, 'must NOT relaunch T3 Code if DevTools had already connected');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('H1: runLauncher returns exit code 1 when fallback spawn also fails asynchronously (e.g. EACCES)', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-r9h1-'));
  try {
    const fakeExe = path.join(tempRoot, 'T3 Code (Nightly).exe');
    fs.writeFileSync(fakeExe, '');
    const bridge = {
      _status: 'waiting',
      start() {},
      async stop() {},
    };
    const code = await runLauncher(['--exe=' + fakeExe, '--port=9229'], {
      env: { ...process.env, USERPROFILE: tempRoot },
      home: tempRoot,
      bridge,
      spawn: () => {
        const child = new EventEmitter();
        child.unref = () => {};
        setImmediate(() => child.emit('error', new Error('EACCES')));
        return child;
      },
    });
    assert.equal(code, 78, 'H1/L2: async fallback spawn error must return dedicated exit code 78 for VBS fallback');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
