import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  applyShortcutUpdates,
  defaultBackupPath,
  defaultHome,
  defaultLauncherVbsPath,
  defaultLogPath,
  defaultWscriptPath,
  formatInstallPlan,
  loadBackup,
  planInstall,
  saveBackup,
  scanShortcuts,
} from './shortcuts.mjs';

function defaultCheckVbScript() {
  if (process.platform !== 'win32') return { ok: false, reason: 'Windows only' };
  const wscript = defaultWscriptPath();
  if (!fs.existsSync(wscript)) {
    return { ok: false, reason: `wscript.exe not found at ${wscript}` };
  }
  const cscript = path.join(path.dirname(wscript), 'cscript.exe');
  if (!fs.existsSync(cscript)) return { ok: true };
  const probeFile = path.join(os.tmpdir(), `t3ss-vbs-probe-${process.pid}-${Date.now()}.vbs`);
  try {
    fs.writeFileSync(probeFile, 'WScript.Quit 0\r\n', 'utf8');
    const res = spawnSync(cscript, ['//NoLogo', '//B', probeFile], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    if (res.error || res.status !== 0) {
      return {
        ok: false,
        reason: res.error?.message || String(res.stderr || res.stdout || `exit ${res.status}`).trim(),
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) };
  } finally {
    try {
      fs.rmSync(probeFile, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

const INSTALL_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

export const INSTALL_HELP = `T3 Code Show Stats — shortcut installer

Usage:
  node src/install.mjs [--dry-run] [--home=<dir>] [--backup=<path>]

Options:
  --dry-run        Show which shortcuts would change without modifying anything.
  --home=<dir>     Override the user profile (used for scanning, backup and logs).
  --backup=<path>  Override the backup JSON path.
  --help           Show this help.

The installer detects T3 Code Stable/Nightly shortcuts on the Desktop, in the
Start Menu and in the taskbar pinned folder. Original shortcut settings are
backed up to %USERPROFILE%\\.t3\\t3code-show-stats-backup.json before the
shortcuts are redirected through wscript.exe + launch-hidden.vbs. T3 Code's
own installation files are never modified.
`;

export function parseInstallArgs(argv = []) {
  const options = {
    dryRun: false,
    home: null,
    backup: null,
    help: false,
  };
  const args = Array.isArray(argv) ? argv.map(String) : [];
  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index];
    const readValue = (name) => {
      const eq = raw.indexOf('=');
      if (eq >= 0) return raw.slice(eq + 1);
      if (index + 1 >= args.length) throw new Error(`Missing value for ${name}`);
      index += 1;
      return args[index];
    };
    if (raw === '--dry-run') options.dryRun = true;
    else if (raw === '--help' || raw === '-h') options.help = true;
    else if (raw === '--home' || raw.startsWith('--home=')) options.home = readValue('--home');
    else if (raw === '--backup' || raw.startsWith('--backup=')) options.backup = readValue('--backup');
    else if (raw === '--no-color') {
      // Accepted for compatibility; output is plain text.
    } else {
      throw new Error(`Unknown option: ${raw}`);
    }
  }
  return options;
}

export function runInstall(argv = process.argv.slice(2), deps = {}) {
  let options;
  try {
    options = parseInstallArgs(argv);
  } catch (error) {
    console.error(`t3code-show-stats install: ${error.message}`);
    return 2;
  }
  if (options.help) {
    console.log(INSTALL_HELP);
    return 0;
  }

  const home = options.home ? path.resolve(options.home) : defaultHome();
  const backupPath = options.backup
    ? path.resolve(options.backup)
    : (deps.backupPath ?? defaultBackupPath(home));
  const installDir = deps.installDir ?? INSTALL_DIR;
  const nodeExe = deps.nodeExe ?? process.execPath;
  const logPath = deps.logPath ?? defaultLogPath(home);

  let existingBackup = null;
  try {
    existingBackup = loadBackup(backupPath);
  } catch (error) {
    console.error(`t3code-show-stats install: ${error.message}`);
    return 1;
  }

  let shortcuts;
  try {
    shortcuts = (deps.scanShortcuts ?? scanShortcuts)({
      homeOverride: options.home ? home : null,
    });
  } catch (error) {
    console.error(`t3code-show-stats install: failed to scan shortcuts: ${error?.message ?? error}`);
    return 1;
  }

  const plan = planInstall({
    shortcuts,
    existingBackup,
    installDir,
    home,
    nodeExe,
    logPath,
    now: new Date().toISOString(),
  });

  console.log(
    formatInstallPlan({
      entries: plan.entries,
      backup: plan.backup,
      warnings: plan.warnings,
      backupPath,
      dryRun: options.dryRun,
      home,
    }),
  );

  if (options.dryRun) {
    console.log(
      'Security note: shortcuts launch T3 Code with --remote-debugging-port on localhost (unauthenticated while T3 Code is running; any local process—including shell commands run by AI agents inside T3 Code—can inspect or control T3 Code windows).',
    );
    return 0;
  }

  if (plan.entries.length === 0) {
    console.error(
      'No T3 Code shortcuts were updated. Create or repair a T3 Code shortcut and run the installer again.',
    );
    return 1;
  }

  // M3: Verify Windows Script Host (VBScript) is available before modifying shortcuts.
  const vbsCheck = (deps.checkVbScript ?? defaultCheckVbScript)();
  if (!vbsCheck || vbsCheck.ok === false) {
    console.error(
      `t3code-show-stats install: Windows Script Host (VBScript) is unavailable (${vbsCheck?.reason ?? 'disabled'}). Aborting without modifying shortcuts.`,
    );
    return 1;
  }

  try {
    const vbsSource = path.join(installDir, 'src', 'launch-hidden.vbs');
    const vbsDest = deps.vbsPath ?? defaultLauncherVbsPath(home);
    fs.mkdirSync(path.dirname(vbsDest), { recursive: true });
    fs.copyFileSync(vbsSource, vbsDest);
  } catch (error) {
    console.error(`t3code-show-stats install: failed to install launcher script: ${error?.message ?? error}`);
    return 1;
  }

  try {
    saveBackup(backupPath, plan.backup);
  } catch (error) {
    console.error(`t3code-show-stats install: failed to write backup: ${error?.message ?? error}`);
    return 1;
  }

  const updates = plan.entries
    .filter((entry) => entry.changed)
    .map((entry) => ({
      path: entry.path,
      targetPath: entry.after.targetPath,
      arguments: entry.after.arguments,
      workingDirectory: entry.after.workingDirectory,
      iconLocation: entry.after.iconLocation,
    }));

  let result = { updated: [], errors: [] };
  try {
    result = (deps.applyShortcutUpdates ?? applyShortcutUpdates)(updates);
  } catch (error) {
    console.error(`t3code-show-stats install: failed to update shortcuts: ${error?.message ?? error}`);
    return 1;
  }

  if (result.errors.length > 0) {
    if (result.updated.length > 0) {
      console.log(`Updated ${result.updated.length} shortcut(s) successfully.`);
    }
    console.error('Some shortcuts could not be updated:');
    for (const item of result.errors) {
      console.error(`  - ${item.path}: ${item.error}`);
    }
    console.error(
      `Backup saved at ${backupPath}; fix permissions/paths and re-run install, or run uninstall to revert updated shortcuts.`,
    );
    return 1;
  }

  console.log('');
  console.log(
    `Installed: ${result.updated.length} shortcut(s) updated, ${plan.entries.length - updates.length} already up to date.`,
  );
  console.log(`Backup saved to ${backupPath}.`);
  console.log(
    'Security note: shortcuts launch T3 Code with --remote-debugging-port on localhost (unauthenticated while T3 Code is running; any local process—including shell commands run by AI agents inside T3 Code—can inspect or control T3 Code windows).',
  );
  console.log('Fully quit T3 Code and start it from the shortcut to enable the stats bar.');
  return 0;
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
  process.exitCode = runInstall(process.argv.slice(2));
}
