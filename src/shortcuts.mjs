import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const BACKUP_VERSION = 1;
export const BACKUP_FILE_NAME = 't3code-show-stats-backup.json';
export const LOG_FILE_NAME = 't3code-show-stats.log';
export const LAUNCHER_VBS_NAME = 't3code-show-stats-launch.vbs';

export function defaultHome() {
  return process.env.USERPROFILE || os.homedir();
}

export function defaultBackupPath(home = defaultHome()) {
  return path.join(home, '.t3', BACKUP_FILE_NAME);
}

export function defaultLogPath(home = defaultHome()) {
  return path.join(home, '.t3', LOG_FILE_NAME);
}

export function defaultLauncherVbsPath(home = defaultHome()) {
  return path.join(home, '.t3', LAUNCHER_VBS_NAME);
}

export function defaultWscriptPath() {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return path.join(systemRoot, 'System32', 'wscript.exe');
}

/**
 * Quote one argument according to Windows CommandLineToArgvW / MSVCRT rules.
 */
export function quoteWindowsArg(value) {
  const text = String(value ?? '');
  let result = '"';
  let backslashes = 0;
  for (const ch of text) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      result += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
      continue;
    }
    result += '\\'.repeat(backslashes) + ch;
    backslashes = 0;
  }
  result += '\\'.repeat(backslashes * 2) + '"';
  return result;
}

export function isT3ShortcutTarget(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath) return false;
  return /^T3 Code(?: \(Nightly\))?\.exe$/i.test(path.basename(targetPath));
}

export function channelFromTarget(targetPath) {
  return /nightly/i.test(path.basename(String(targetPath ?? ''))) ? 'nightly' : 'stable';
}

export function isWrapperShortcut(shortcut) {
  if (!shortcut) return false;
  const target = String(shortcut.targetPath ?? shortcut.TargetPath ?? '');
  const args = String(shortcut.arguments ?? shortcut.Arguments ?? '');
  if (!/^wscript\.exe$/i.test(path.basename(target))) return false;
  if (/t3code-show-stats-launch\.vbs/i.test(args)) return true;
  // L3: For legacy `launch-hidden.vbs`, require our launcher flags so unrelated
  // apps using a generic `launch-hidden.vbs` name are never misidentified.
  return /launch-hidden\.vbs/i.test(args) && /--(?:exe|channel)=/i.test(args);
}

/**
 * Splits a Windows command-line argument string according to CommandLineToArgvW rules.
 */
export function parseWindowsArgs(commandLine) {
  const input = String(commandLine ?? '');
  const args = [];
  let i = 0;
  const len = input.length;
  while (i < len) {
    while (i < len && (input[i] === ' ' || input[i] === '\t')) i += 1;
    if (i >= len) break;
    let current = '';
    let inQuotes = false;
    while (i < len) {
      const ch = input[i];
      if (ch === '\\') {
        let bs = 0;
        while (i < len && input[i] === '\\') {
          bs += 1;
          i += 1;
        }
        if (i < len && input[i] === '"') {
          current += '\\'.repeat(Math.floor(bs / 2));
          if (bs % 2 === 1) {
            current += '"';
          } else {
            inQuotes = !inQuotes;
          }
          i += 1;
        } else {
          current += '\\'.repeat(bs);
        }
      } else if (ch === '"') {
        inQuotes = !inQuotes;
        i += 1;
      } else if (!inQuotes && (ch === ' ' || ch === '\t')) {
        break;
      } else {
        current += ch;
        i += 1;
      }
    }
    args.push(current);
  }
  return args;
}

/**
 * Recovers original shortcut fields from a wrapper shortcut's own arguments
 * (used to restore duplicated wrapper shortcuts not listed in backup.json).
 */
export function extractOriginalFromWrapper(shortcut) {
  if (!isWrapperShortcut(shortcut)) return null;
  const args = parseWindowsArgs(shortcut.arguments ?? shortcut.Arguments ?? '');
  let exe = '';
  let cwd = '';
  let argsB64 = '';
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    const lower = token.toLowerCase();
    if (lower.startsWith('--exe=')) exe = token.slice(6);
    else if (lower === '--exe' && i + 1 < args.length) exe = args[++i];
    else if (lower.startsWith('--cwd=')) cwd = token.slice(6);
    else if (lower === '--cwd' && i + 1 < args.length) cwd = args[++i];
    else if (lower.startsWith('--args-b64=')) argsB64 = token.slice(11);
    else if (lower === '--args-b64' && i + 1 < args.length) argsB64 = args[++i];
  }
  if (!isT3ShortcutTarget(exe)) return null;
  let decodedArgs = '';
  if (argsB64) {
    try {
      decodedArgs = Buffer.from(argsB64, 'base64').toString('utf8');
    } catch {
      decodedArgs = '';
    }
  }
  const workingDirectory =
    cwd ||
    String(shortcut.workingDirectory ?? shortcut.WorkingDirectory ?? '') ||
    path.dirname(exe);
  const iconLocation =
    String(shortcut.iconLocation ?? shortcut.IconLocation ?? '').trim() || `${exe},0`;
  return {
    TargetPath: exe,
    Arguments: decodedArgs,
    WorkingDirectory: workingDirectory,
    IconLocation: iconLocation,
  };
}

export function normalizeOriginalShortcut(shortcut) {
  const original = shortcut?.original ?? shortcut ?? {};
  return {
    TargetPath: String(original.TargetPath ?? original.targetPath ?? ''),
    Arguments: String(original.Arguments ?? original.arguments ?? ''),
    WorkingDirectory: String(
      original.WorkingDirectory ?? original.workingDirectory ?? '',
    ),
    IconLocation: String(original.IconLocation ?? original.iconLocation ?? ''),
  };
}

export function buildWrapperArguments({
  installDir,
  original,
  channel,
  nodeExe = process.execPath,
  home = defaultHome(),
  logPath = defaultLogPath(home),
  vbsPath = defaultLauncherVbsPath(home),
}) {
  const normalized = normalizeOriginalShortcut(original);
  const launcherPath = path.join(installDir, 'src', 'launcher.mjs');
  const workingDirectory =
    normalized.WorkingDirectory || path.dirname(normalized.TargetPath);
  const parts = [
    quoteWindowsArg(vbsPath),
    quoteWindowsArg(`--launcher=${launcherPath}`),
    quoteWindowsArg(`--exe=${normalized.TargetPath}`),
    quoteWindowsArg(`--channel=${channel}`),
    quoteWindowsArg(`--cwd=${workingDirectory}`),
    quoteWindowsArg(`--node=${nodeExe}`),
    quoteWindowsArg(`--log=${logPath}`),
  ];
  const originalArgs = normalized.Arguments.trim();
  if (originalArgs) {
    const encoded = Buffer.from(originalArgs, 'utf8').toString('base64');
    parts.push(quoteWindowsArg(`--args-b64=${encoded}`));
  }
  return parts.join(' ');
}

export function buildInstalledShortcut({
  installDir,
  original,
  channel,
  nodeExe = process.execPath,
  home = defaultHome(),
  logPath = defaultLogPath(home),
  vbsPath = defaultLauncherVbsPath(home),
  wscriptPath = defaultWscriptPath(),
}) {
  const normalized = normalizeOriginalShortcut(original);
  const workingDirectory =
    normalized.WorkingDirectory || path.dirname(normalized.TargetPath);
  const trimmedIcon = normalized.IconLocation.trim();
  const hasIconPath = trimmedIcon !== '' && !trimmedIcon.startsWith(',');
  const iconLocation = hasIconPath ? trimmedIcon : `${normalized.TargetPath},0`;
  return {
    targetPath: wscriptPath,
    arguments: buildWrapperArguments({
      installDir,
      original: normalized,
      channel,
      nodeExe,
      home,
      logPath,
      vbsPath,
    }),
    workingDirectory,
    iconLocation,
  };
}

function scanPowerShellScript() {
  return [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$ErrorActionPreference = 'Stop'",
    "$ws = New-Object -ComObject WScript.Shell",
    "$roots = New-Object 'System.Collections.Generic.List[string]'",
    "$homeOverride = $env:T3SS_HOME_OVERRIDE",
    'if (-not [string]::IsNullOrWhiteSpace($homeOverride)) {',
    "  $roots.Add((Join-Path $homeOverride 'Desktop'))",
    "  $roots.Add((Join-Path $homeOverride 'AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs'))",
    "  $roots.Add((Join-Path $homeOverride 'AppData\\Roaming\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar'))",
    '} else {',
    "  $roots.Add([Environment]::GetFolderPath('Desktop'))",
    "  $roots.Add([Environment]::GetFolderPath('CommonDesktopDirectory'))",
    "  $roots.Add([Environment]::GetFolderPath('StartMenu'))",
    "  $roots.Add([Environment]::GetFolderPath('CommonStartMenu'))",
    "  $roots.Add((Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar'))",
    '}',
    "$seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)",
    '$items = New-Object System.Collections.ArrayList',
    'foreach ($root in $roots) {',
    '  if ([string]::IsNullOrWhiteSpace($root) -or -not (Test-Path -LiteralPath $root)) { continue }',
    "  $files = @(Get-ChildItem -LiteralPath $root -Filter '*.lnk' -Recurse -File -ErrorAction SilentlyContinue)",
    '  foreach ($file in $files) {',
    '    if (-not $seen.Add($file.FullName)) { continue }',
    '    try {',
    '      $lnk = $ws.CreateShortcut($file.FullName)',
    '      [void]$items.Add([pscustomobject]@{',
    '        path = [string]$file.FullName',
    '        targetPath = [string]$lnk.TargetPath',
    '        arguments = [string]$lnk.Arguments',
    '        workingDirectory = [string]$lnk.WorkingDirectory',
    '        iconLocation = [string]$lnk.IconLocation',
    '      })',
    '    } catch { }',
    '  }',
    '}',
    "ConvertTo-Json -InputObject @($items) -Compress -Depth 4",
  ].join('\n');
}

function updatePowerShellScript() {
  return [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$ErrorActionPreference = 'Stop'",
    '$parsed = $env:T3SS_SHORTCUT_UPDATES | ConvertFrom-Json',
    '$updates = @()',
    'if ($parsed -is [System.Array]) { $updates = $parsed } elseif ($null -ne $parsed) { $updates = @($parsed) }',
    '$ws = New-Object -ComObject WScript.Shell',
    '$updated = New-Object System.Collections.ArrayList',
    '$errors = New-Object System.Collections.ArrayList',
    'foreach ($u in $updates) {',
    '  try {',
    '    if ([string]$u.targetPath -match "\\?" -or [string]$u.workingDirectory -match "\\?") { throw "Path contains invalid ? character (non-ANSI encoding)" }',
    '    if (([string]$u.arguments).Length -gt 1023) { throw "Shortcut arguments exceed Windows 1023-character limit" }',
    '    if (-not (Test-Path -LiteralPath ([string]$u.path))) { throw "Shortcut no longer exists" }',
    '    $lnk = $ws.CreateShortcut([string]$u.path)',
    '    $prevTarget = [string]$lnk.TargetPath',
    '    $prevArgs = [string]$lnk.Arguments',
    '    $prevCwd = [string]$lnk.WorkingDirectory',
    '    $prevIcon = [string]$lnk.IconLocation',
    '    $lnk.TargetPath = [string]$u.targetPath',
    '    $lnk.Arguments = [string]$u.arguments',
    '    if ($null -ne $u.workingDirectory) { $lnk.WorkingDirectory = [string]$u.workingDirectory }',
    '    if ($null -ne $u.iconLocation) { $lnk.IconLocation = [string]$u.iconLocation }',
    '    $lnk.Save()',
    '    $verify = $ws.CreateShortcut([string]$u.path)',
    '    if ([string]$verify.TargetPath -ne [string]$u.targetPath -or [string]$verify.Arguments -ne [string]$u.arguments) {',
    '      $lnk.TargetPath = $prevTarget',
    '      $lnk.Arguments = $prevArgs',
    '      $lnk.WorkingDirectory = $prevCwd',
    '      $lnk.IconLocation = $prevIcon',
    '      $lnk.Save()',
    '      throw "Shortcut verification failed after save (non-ANSI characters or Windows argument length limit)"',
    '    }',
    '    [void]$updated.Add([string]$u.path)',
    '  } catch {',
    '    [void]$errors.Add([pscustomobject]@{ path = [string]$u.path; error = $_.Exception.Message })',
    '  }',
    '}',
    "ConvertTo-Json -InputObject ([pscustomobject]@{ updated = @($updated); errors = @($errors) }) -Compress -Depth 5",
  ].join('\n');
}

function runPowerShell(script, extraEnv = {}, { execFileSyncImpl = execFileSync } = {}) {
  if (process.platform !== 'win32') {
    throw new Error('Shortcut installation is supported on Windows only.');
  }
  const stdout = execFileSyncImpl(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    {
      env: { ...process.env, ...extraEnv },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  const text = String(stdout ?? '').trim();
  if (!text) return null;
  return JSON.parse(text);
}

/**
 * Reads all .lnk files from Desktop, Start Menu and the taskbar pinned folder
 * using PowerShell + WScript.Shell. When `homeOverride` is given, only paths
 * below that directory are scanned (used by tests and --home).
 */
export function scanShortcuts({ homeOverride = null, execFileSyncImpl } = {}) {
  const env = {};
  if (homeOverride) env.T3SS_HOME_OVERRIDE = homeOverride;
  const parsed = runPowerShell(scanPowerShellScript(), env, { execFileSyncImpl });
  const list = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  return list.map((item) => ({
    path: String(item.path ?? ''),
    targetPath: String(item.targetPath ?? ''),
    arguments: String(item.arguments ?? ''),
    workingDirectory: String(item.workingDirectory ?? ''),
    iconLocation: String(item.iconLocation ?? ''),
  }));
}

export function applyShortcutUpdates(updates, { execFileSyncImpl } = {}) {
  if (!Array.isArray(updates) || updates.length === 0) {
    return { updated: [], errors: [] };
  }
  const payload = JSON.stringify(updates);
  const parsed = runPowerShell(
    updatePowerShellScript(),
    { T3SS_SHORTCUT_UPDATES: payload },
    { execFileSyncImpl },
  );
  const updated = Array.isArray(parsed?.updated)
    ? parsed.updated
    : parsed?.updated
      ? [parsed.updated]
      : [];
  const errors = Array.isArray(parsed?.errors)
    ? parsed.errors
    : parsed?.errors
      ? [parsed.errors]
      : [];
  return { updated, errors };
}

export function loadBackup(backupPath) {
  if (!fs.existsSync(backupPath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  } catch (error) {
    throw new Error(`Backup file is not valid JSON (${backupPath}): ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.shortcuts)) {
    throw new Error(`Backup file has an unexpected format: ${backupPath}`);
  }
  return parsed;
}

export function saveBackup(backupPath, backup) {
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  const tempPath = `${backupPath}.tmp-${process.pid}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(backup, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tempPath, backupPath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Ignore temp cleanup errors.
    }
    throw error;
  }
}

/**
 * Builds the install plan and the next backup document.
 * Returns { entries, backup, warnings }.
 */
export function planInstall({
  shortcuts,
  existingBackup = null,
  installDir,
  home = defaultHome(),
  nodeExe = process.execPath,
  logPath = defaultLogPath(home),
  wscriptPath = defaultWscriptPath(),
  now = new Date().toISOString(),
}) {
  const scanned = Array.isArray(shortcuts) ? shortcuts : [];
  const backupByPath = new Map(
    (existingBackup?.shortcuts ?? []).map((entry) => [
      String(entry.path).toLowerCase(),
      entry,
    ]),
  );
  const entries = [];
  const warnings = [];
  const matchedBackupPaths = new Set();

  for (const shortcut of scanned) {
    const key = String(shortcut.path).toLowerCase();
    const backupEntry = backupByPath.get(key) ?? null;
    const directMatch = isT3ShortcutTarget(shortcut.targetPath);
    const wrapperMatch = isWrapperShortcut(shortcut);

    if (!directMatch && !wrapperMatch) continue;

    // L4: Recover from wrapper arguments when backup is absent OR its TargetPath is corrupted.
    let recoveredOriginal = null;
    if (
      wrapperMatch &&
      (!backupEntry || !isT3ShortcutTarget(normalizeOriginalShortcut(backupEntry.original).TargetPath))
    ) {
      recoveredOriginal = extractOriginalFromWrapper(shortcut);
      if (!recoveredOriginal && !backupEntry) {
        warnings.push(
          `Skipping ${shortcut.path}: it already points to a launcher wrapper but no backup entry exists and original target could not be recovered.`,
        );
        continue;
      }
    }

    // If the shortcut points directly to T3 Code (e.g. recreated after an update),
    // treat the current shortcut as the fresh original instead of stale backup data.
    const original = directMatch
      ? normalizeOriginalShortcut(shortcut)
      : recoveredOriginal
        ? normalizeOriginalShortcut(recoveredOriginal)
        : backupEntry
          ? normalizeOriginalShortcut(backupEntry.original)
          : normalizeOriginalShortcut(shortcut);
    if (!isT3ShortcutTarget(original.TargetPath)) {
      warnings.push(
        `Skipping ${shortcut.path}: backup entry does not point to T3 Code.`,
      );
      continue;
    }
    const iconPathPart = String(original.IconLocation ?? '').split(',')[0];
    if (
      original.TargetPath.includes('?') ||
      original.WorkingDirectory.includes('?') ||
      iconPathPart.includes('?')
    ) {
      warnings.push(
        `Skipping ${shortcut.path}: shortcut path contains '?' (non-ANSI characters are not supported by WScript.Shell and would corrupt the shortcut).`,
      );
      continue;
    }

    const channel = directMatch
      ? channelFromTarget(original.TargetPath)
      : (backupEntry && backupEntry.channel) || channelFromTarget(original.TargetPath);
    const after = buildInstalledShortcut({
      installDir,
      original,
      channel,
      nodeExe,
      home,
      logPath,
      wscriptPath,
    });
    if (after.arguments.length > 1023) {
      warnings.push(
        `Skipping ${shortcut.path}: wrapper arguments (${after.arguments.length} chars) exceed Windows WScript.Shell 1023-character limit.`,
      );
      continue;
    }
    const before = {
      targetPath: shortcut.targetPath,
      arguments: shortcut.arguments,
      workingDirectory: shortcut.workingDirectory,
      iconLocation: shortcut.iconLocation,
    };
    const changed =
      before.targetPath !== after.targetPath ||
      before.arguments !== after.arguments ||
      before.workingDirectory !== after.workingDirectory ||
      before.iconLocation !== after.iconLocation;

    matchedBackupPaths.add(key);
    entries.push({
      path: shortcut.path,
      channel,
      original,
      before,
      after,
      changed,
    });
  }

  // Preserve backup entries whose shortcuts were not discovered in this scan.
  const nextShortcuts = [];
  const seen = new Set();
  for (const entry of existingBackup?.shortcuts ?? []) {
    const key = String(entry.path).toLowerCase();
    if (matchedBackupPaths.has(key) || seen.has(key)) continue;
    seen.add(key);
    nextShortcuts.push(entry);
  }
  for (const entry of entries) {
    const key = String(entry.path).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    nextShortcuts.push({
      path: entry.path,
      channel: entry.channel,
      original: entry.original,
      installedAt: backupByPath.get(key)?.installedAt ?? now,
    });
  }
  nextShortcuts.sort((a, b) => String(a.path).localeCompare(String(b.path)));

  const nextBackup = {
    version: BACKUP_VERSION,
    createdAt: existingBackup?.createdAt ?? now,
    updatedAt: now,
    installDir,
    shortcuts: nextShortcuts,
  };

  return { entries, backup: nextBackup, warnings };
}

export function formatInstallPlan({ entries, backup, warnings = [], backupPath, dryRun, home }) {
  const lines = [];
  lines.push(
    `T3 Code Show Stats — shortcut install plan${dryRun ? ' (DRY RUN)' : ''}`,
  );
  lines.push(`Backup file: ${backupPath}`);
  if (entries.length === 0) {
    lines.push(
      'No T3 Code (Stable / Nightly) shortcuts were found in Desktop, Start Menu, or taskbar pinned locations.',
    );
  } else {
    entries.forEach((entry, index) => {
      lines.push('');
      lines.push(
        `[${index + 1}] ${entry.channel === 'nightly' ? 'Nightly' : 'Stable'} — ${entry.path}`,
      );
      lines.push(`    Target: ${entry.original.TargetPath}`);
      lines.push(`         -> ${entry.after.targetPath}`);
      lines.push(`    Arguments: ${entry.after.arguments}`);
      lines.push(`    WorkingDirectory: ${entry.after.workingDirectory}`);
      lines.push(
        `    IconLocation: ${entry.after.iconLocation} (preserved from original)`,
      );
      lines.push(
        `    Status: ${entry.changed ? 'will be updated' : 'already up to date'}`,
      );
    });
    lines.push('');
    lines.push(`Total shortcuts: ${entries.length}; backup entries: ${backup.shortcuts.length}`);
  }
  if (warnings.length > 0) {
    lines.push('');
    for (const warning of warnings) lines.push(`Warning: ${warning}`);
  }
  if (dryRun) {
    lines.push('');
    lines.push('Dry run only: no shortcuts or backup files were modified.');
  } else if (entries.length > 0) {
    lines.push('');
    lines.push(
      'Log file for the hidden launcher: ' + path.join(home, '.t3', LOG_FILE_NAME),
    );
  }
  return lines.join('\n');
}
