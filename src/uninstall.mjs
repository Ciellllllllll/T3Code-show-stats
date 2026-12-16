import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyShortcutUpdates,
  defaultBackupPath,
  defaultHome,
  defaultLauncherVbsPath,
  extractOriginalFromWrapper,
  isT3ShortcutTarget,
  isWrapperShortcut,
  loadBackup,
  normalizeOriginalShortcut,
  saveBackup,
  scanShortcuts,
} from './shortcuts.mjs';

export const UNINSTALL_HELP = `T3 Code Show Stats — shortcut uninstaller

Usage:
  node src/uninstall.mjs [--dry-run] [--home=<dir>] [--backup=<path>]

Options:
  --dry-run        Show what would be restored without modifying anything.
  --home=<dir>     Override the user profile (used to locate the backup).
  --backup=<path>  Override the backup JSON path.
  --help           Show this help.

Restores TargetPath, Arguments, WorkingDirectory and IconLocation of every
shortcut recorded in the backup, then removes the backup file.
`;

export function parseUninstallArgs(argv = []) {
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

export function formatUninstallPlan({ items, backupPath, dryRun }) {
  const lines = [];
  lines.push(`T3 Code Show Stats — shortcut uninstall plan${dryRun ? ' (DRY RUN)' : ''}`);
  lines.push(`Backup file: ${backupPath}`);
  if (items.length === 0) {
    lines.push('The backup contains no shortcuts.');
  } else {
    items.forEach((item, index) => {
      lines.push('');
      lines.push(`[${index + 1}] Restore — ${item.path}`);
      lines.push(`    Target: ${item.original.TargetPath}`);
      lines.push(`    Arguments: ${item.original.Arguments || '(empty)'}`);
      lines.push(`    WorkingDirectory: ${item.original.WorkingDirectory || '(empty)'}`);
      lines.push(`    IconLocation: ${item.original.IconLocation || '(empty)'}`);
      lines.push(
        `    Status: ${
          item.status === 'missing'
            ? 'shortcut file not found (will be skipped and kept in backup)'
            : item.status === 'unverified'
              ? 'could not verify current target (will be skipped and kept in backup)'
              : item.status === 'modified'
                ? 'modified by user / no longer points to wrapper (will be skipped)'
                : item.status === 'untracked-wrapper'
                  ? 'untracked wrapper copy detected (will be restored from wrapper arguments)'
                  : item.status === 'untracked-unrestorable'
                    ? 'untracked wrapper copy could not be parsed (will be skipped; launcher VBS kept)'
                    : 'will be restored'
        }`,
      );
    });
  }
  if (dryRun) {
    lines.push('');
    lines.push('Dry run only: no shortcuts or backup files were modified.');
  }
  return lines.join('\n');
}

export function runUninstall(argv = process.argv.slice(2), deps = {}) {
  let options;
  try {
    options = parseUninstallArgs(argv);
  } catch (error) {
    console.error(`t3code-show-stats uninstall: ${error.message}`);
    return 2;
  }
  if (options.help) {
    console.log(UNINSTALL_HELP);
    return 0;
  }

  const home = options.home ? path.resolve(options.home) : defaultHome();
  const backupPath = options.backup
    ? path.resolve(options.backup)
    : (deps.backupPath ?? defaultBackupPath(home));
  const existsSync = deps.existsSync ?? fs.existsSync;

  let backup = null;
  let corruptBackupError = null;
  try {
    backup = loadBackup(backupPath);
  } catch (error) {
    corruptBackupError = error;
    console.error(
      `t3code-show-stats uninstall: warning: ${error.message}. Proceeding to recover wrapper shortcuts from their arguments.`,
    );
  }

  let scannedByPath;
  try {
    const scanned = (deps.scanShortcuts ?? scanShortcuts)({
      homeOverride: options.home ? home : null,
    });
    scannedByPath = new Map(
      (Array.isArray(scanned) ? scanned : []).map((s) => [String(s.path).toLowerCase(), s]),
    );
  } catch (error) {
    console.error(
      `t3code-show-stats uninstall: failed to verify current shortcuts (${error?.message ?? error}). Aborting to avoid overwriting user-modified shortcuts.`,
    );
    return 1;
  }

  const backupPaths = new Set();
  const items = (backup?.shortcuts ?? []).map((entry) => {
    const shortcutPath = String(entry.path);
    const key = shortcutPath.toLowerCase();
    backupPaths.add(key);
    const exists = existsSync(shortcutPath);
    const current = scannedByPath.get(key) ?? null;
    let original = normalizeOriginalShortcut(entry.original);
    // L1: If a backup entry has a corrupted/empty TargetPath, recover from the
    // wrapper shortcut's own arguments instead of writing an empty TargetPath.
    if (!isT3ShortcutTarget(original.TargetPath) && current && isWrapperShortcut(current)) {
      const recovered = extractOriginalFromWrapper(current);
      if (recovered) original = recovered;
    }
    const status = !exists
      ? 'missing'
      : !current
        ? 'unverified'
        : !isWrapperShortcut(current)
          ? 'modified'
          : isT3ShortcutTarget(original.TargetPath)
            ? 'wrapper'
            : 'untracked-unrestorable';
    return {
      entry,
      path: shortcutPath,
      original,
      exists,
      status,
      isWrapper: status === 'wrapper',
    };
  });

  // Also detect duplicated or orphaned wrapper shortcuts not recorded in backup.json
  // (including when backup.json itself was deleted) so uninstall can still restore them.
  for (const [key, current] of scannedByPath.entries()) {
    if (backupPaths.has(key)) continue;
    if (!isWrapperShortcut(current)) continue;
    const recovered = extractOriginalFromWrapper(current);
    if (recovered) {
      items.push({
        entry: null,
        path: current.path,
        original: recovered,
        exists: true,
        status: 'untracked-wrapper',
        isWrapper: true,
      });
    } else {
      items.push({
        entry: null,
        path: current.path,
        original: normalizeOriginalShortcut(current),
        exists: true,
        status: 'untracked-unrestorable',
        isWrapper: true,
      });
    }
  }

  if (!backup && items.length === 0) {
    if (corruptBackupError) {
      console.error(
        `No wrapper shortcuts found. Remove the corrupted backup manually if no longer needed: ${backupPath}`,
      );
      return 1;
    }
    console.log(`No backup file found at ${backupPath} and no wrapper shortcuts detected. Nothing to restore.`);
    return 0;
  }

  console.log(formatUninstallPlan({ items, backupPath, dryRun: options.dryRun }));
  if (options.dryRun) return 0;

  const restorable = items.filter(
    (item) => item.status === 'wrapper' || item.status === 'untracked-wrapper',
  );
  const updates = restorable.map((item) => ({
    path: item.path,
    targetPath: item.original.TargetPath,
    arguments: item.original.Arguments,
    workingDirectory: item.original.WorkingDirectory,
    iconLocation: item.original.IconLocation,
  }));

  let result = { updated: [], errors: [] };
  try {
    result = (deps.applyShortcutUpdates ?? applyShortcutUpdates)(updates);
  } catch (error) {
    console.error(`t3code-show-stats uninstall: failed to restore shortcuts: ${error?.message ?? error}`);
    return 1;
  }

  if (result.errors.length > 0) {
    console.error('Some shortcuts could not be restored:');
    for (const item of result.errors) {
      console.error(`  - ${item.path}: ${item.error}`);
    }
    console.error(`Backup kept at ${backupPath}; fix the issue and run uninstall again.`);
    return 1;
  }

  const missingItems = items.filter((item) => item.status === 'missing');
  const unverifiedItems = items.filter((item) => item.status === 'unverified');
  const unrestorableWrappers = items.filter((item) => item.status === 'untracked-unrestorable');
  const unrestorableBackupItems = unrestorableWrappers.filter((item) => item.entry !== null);
  const skippedModified = items.filter((item) => item.status === 'modified');
  const keepItems = [...missingItems, ...unverifiedItems, ...unrestorableBackupItems];

  if (keepItems.length > 0) {
    // Keep missing or unverified entries in backup so the original settings are never lost.
    const remainingBackup = {
      ...backup,
      updatedAt: new Date().toISOString(),
      shortcuts: keepItems.map((item) => item.entry),
    };
    try {
      (deps.saveBackup ?? saveBackup)(backupPath, remainingBackup);
    } catch (error) {
      console.error(`t3code-show-stats uninstall: restored shortcuts but failed to update backup: ${error?.message ?? error}`);
      return 1;
    }
    console.log('');
    const parts = [`Restored ${result.updated.length} shortcut(s)`];
    if (missingItems.length > 0) parts.push(`kept ${missingItems.length} missing shortcut(s) in backup`);
    if (unverifiedItems.length > 0) parts.push(`kept ${unverifiedItems.length} unverified shortcut(s) in backup`);
    if (skippedModified.length > 0) parts.push(`skipped ${skippedModified.length} user-modified shortcut(s)`);
    console.log(`${parts.join('; ')}.`);
    return unverifiedItems.length > 0 || unrestorableWrappers.length > 0 ? 1 : 0;
  }

  if (backup || corruptBackupError) {
    try {
      (deps.removeBackup ?? ((file) => fs.rmSync(file, { force: true })))(backupPath);
    } catch (error) {
      console.error(`t3code-show-stats uninstall: restored shortcuts but failed to remove backup: ${error?.message ?? error}`);
      return 1;
    }
  }
  if (unrestorableWrappers.length === 0) {
    try {
      const vbsPath = deps.vbsPath ?? defaultLauncherVbsPath(home);
      fs.rmSync(vbsPath, { force: true });
    } catch {
      // Best-effort removal of copied launcher script.
    }
  } else {
    console.error(
      `Kept launcher VBS because ${unrestorableWrappers.length} untracked wrapper shortcut(s) could not be restored.`,
    );
    return 1;
  }

  console.log('');
  console.log(
    `Restored ${result.updated.length} shortcut(s)${skippedModified.length > 0 ? `; skipped ${skippedModified.length} user-modified shortcut(s)` : ''}.`,
  );
  if (backup) {
    console.log(`Removed backup ${backupPath}.`);
  } else if (corruptBackupError) {
    console.log(`Removed corrupted backup ${backupPath}.`);
  }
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
  process.exitCode = runUninstall(process.argv.slice(2));
}
