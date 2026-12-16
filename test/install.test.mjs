import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildInstalledShortcut,
  buildWrapperArguments,
  channelFromTarget,
  isT3ShortcutTarget,
  isWrapperShortcut,
  normalizeOriginalShortcut,
  planInstall,
  quoteWindowsArg,
  scanShortcuts,
} from '../src/shortcuts.mjs';

const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

test('quoteWindowsArg follows Windows command-line escaping rules', () => {
  assert.equal(quoteWindowsArg('simple'), '"simple"');
  assert.equal(quoteWindowsArg('a b'), '"a b"');
  assert.equal(quoteWindowsArg(''), '""');
  assert.equal(quoteWindowsArg('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
  assert.equal(quoteWindowsArg('a"b'), '"a\\"b"');
  assert.equal(
    quoteWindowsArg('C:\\Program Files\\nodejs\\node.exe'),
    '"C:\\Program Files\\nodejs\\node.exe"',
  );
});

test('shortcut target helpers detect Stable and Nightly wrappers', () => {
  assert.equal(isT3ShortcutTarget('C:\\Users\\me\\AppData\\Local\\Programs\\t3code\\T3 Code (Nightly).exe'), true);
  assert.equal(isT3ShortcutTarget('C:\\Users\\me\\AppData\\Local\\Programs\\t3code\\T3 Code.exe'), true);
  assert.equal(isT3ShortcutTarget('C:\\Windows\\notepad.exe'), false);
  assert.equal(isT3ShortcutTarget(''), false);
  assert.equal(channelFromTarget('T3 Code (Nightly).exe'), 'nightly');
  assert.equal(channelFromTarget('T3 Code.exe'), 'stable');
  assert.equal(
    isWrapperShortcut({
      targetPath: 'C:\\Windows\\System32\\wscript.exe',
      arguments: '"D:\\plugin\\src\\launch-hidden.vbs" --channel=nightly',
    }),
    true,
  );
  assert.equal(
    isWrapperShortcut({
      targetPath: 'C:\\Windows\\System32\\wscript.exe',
      arguments: '"C:\\other\\script.vbs"',
    }),
    false,
  );
});

test('buildInstalledShortcut keeps the original icon, working dir and arguments', () => {
  const original = {
    TargetPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\t3code\\T3 Code (Nightly).exe',
    Arguments: '--updated "hello world"',
    WorkingDirectory: 'C:\\Users\\me\\AppData\\Local\\Programs\\t3code',
    IconLocation: 'C:\\Users\\me\\AppData\\Local\\Programs\\t3code\\T3 Code (Nightly).exe,0',
  };
  const installed = buildInstalledShortcut({
    installDir: 'D:\\Git\\T3 Code Show Stats',
    original,
    channel: 'nightly',
    nodeExe: 'C:\\Program Files\\nodejs\\node.exe',
    home: 'C:\\Users\\me',
    wscriptPath: 'C:\\Windows\\System32\\wscript.exe',
  });

  assert.equal(installed.targetPath, 'C:\\Windows\\System32\\wscript.exe');
  assert.equal(installed.workingDirectory, original.WorkingDirectory);
  assert.equal(installed.iconLocation, original.IconLocation);
  const args = installed.arguments;
  assert.ok(args.startsWith('"C:\\Users\\me\\.t3\\t3code-show-stats-launch.vbs"'));
  assert.ok(args.includes('"--launcher=D:\\Git\\T3 Code Show Stats\\src\\launcher.mjs"'));
  assert.ok(args.includes(`"--exe=${original.TargetPath}"`));
  assert.ok(args.includes('"--channel=nightly"'));
  assert.ok(args.includes(`"--cwd=${original.WorkingDirectory}"`));
  assert.ok(args.includes('"--node=C:\\Program Files\\nodejs\\node.exe"'));
  assert.ok(args.includes('"--log=C:\\Users\\me\\.t3\\t3code-show-stats.log"'));
  const expectedB64 = Buffer.from('--updated "hello world"', 'utf8').toString('base64');
  assert.ok(args.includes(`"--args-b64=${expectedB64}"`));

  // Empty IconLocation or path-less ",0" falls back to the original exe icon.
  const fallbackIcon = buildInstalledShortcut({
    installDir: 'D:\\plugin',
    original: { ...original, Arguments: '', IconLocation: ',0' },
    channel: 'nightly',
    nodeExe: 'C:\\node\\node.exe',
    home: 'C:\\Users\\me',
    wscriptPath: 'C:\\Windows\\System32\\wscript.exe',
  });
  assert.equal(fallbackIcon.iconLocation, `${original.TargetPath},0`);
  assert.ok(!fallbackIcon.arguments.includes(' -- '));
  assert.equal(
    buildWrapperArguments({
      installDir: 'D:\\plugin',
      original,
      channel: 'nightly',
      nodeExe: 'C:\\node\\node.exe',
      home: 'C:\\Users\\me',
    }),
    installed.arguments.replace('D:\\Git\\T3 Code Show Stats', 'D:\\plugin').replace(
      '"--node=C:\\Program Files\\nodejs\\node.exe"',
      '"--node=C:\\node\\node.exe"',
    ),
  );
});

test('planInstall backs up original fields, preserves existing backups and skips orphan wrappers', () => {
  const installDir = 'D:\\Git\\T3Code-show-stats';
  const home = 'C:\\Users\\me';
  const exe = 'C:\\Users\\me\\AppData\\Local\\Programs\\t3code\\T3 Code (Nightly).exe';
  const lnk = 'C:\\Users\\me\\Desktop\\T3 Code (Nightly).lnk';
  const original = {
    TargetPath: exe,
    Arguments: '--updated',
    WorkingDirectory: 'C:\\Users\\me\\AppData\\Local\\Programs\\t3code',
    IconLocation: `${exe},0`,
  };
  const directShortcut = {
    path: lnk,
    targetPath: exe,
    arguments: '--updated',
    workingDirectory: original.WorkingDirectory,
    iconLocation: original.IconLocation,
  };

  const first = planInstall({
    shortcuts: [
      directShortcut,
      {
        path: 'C:\\Users\\me\\Desktop\\Other.lnk',
        targetPath: 'C:\\Windows\\notepad.exe',
        arguments: '',
        workingDirectory: 'C:\\Windows',
        iconLocation: 'C:\\Windows\\notepad.exe,0',
      },
    ],
    existingBackup: null,
    installDir,
    home,
    nodeExe: 'C:\\Program Files\\nodejs\\node.exe',
    wscriptPath: 'C:\\Windows\\System32\\wscript.exe',
    now: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(first.entries.length, 1);
  assert.equal(first.entries[0].channel, 'nightly');
  assert.equal(first.entries[0].changed, true);
  assert.deepEqual(first.entries[0].original, original);
  assert.deepEqual(first.backup.shortcuts[0].original, original);
  assert.equal(first.backup.version, 1);
  assert.deepEqual(first.warnings, []);

  // Reinstall sees the wrapper shortcut; original settings come from backup.
  const wrappedShortcut = {
    path: lnk,
    targetPath: 'C:\\Windows\\System32\\wscript.exe',
    arguments: first.entries[0].after.arguments,
    workingDirectory: first.entries[0].after.workingDirectory,
    iconLocation: first.entries[0].after.iconLocation,
  };
  const second = planInstall({
    shortcuts: [wrappedShortcut],
    existingBackup: first.backup,
    installDir,
    home,
    nodeExe: 'C:\\Program Files\\nodejs\\node.exe',
    wscriptPath: 'C:\\Windows\\System32\\wscript.exe',
    now: '2026-01-02T00:00:00.000Z',
  });
  assert.equal(second.entries.length, 1);
  assert.equal(second.entries[0].changed, false);
  assert.deepEqual(second.backup.shortcuts[0].original, original, 'backup must not nest wrapper values');
  assert.equal(second.backup.shortcuts[0].installedAt, '2026-01-01T00:00:00.000Z');

  // M4: Wrapper without a backup entry recovers its original target from wrapper arguments.
  const recovered = planInstall({
    shortcuts: [wrappedShortcut],
    existingBackup: null,
    installDir,
    home,
    nodeExe: 'C:\\node\\node.exe',
    wscriptPath: 'C:\\Windows\\System32\\wscript.exe',
  });
  assert.equal(recovered.entries.length, 1);
  assert.deepEqual(recovered.entries[0].original, original);

  // Unparseable orphan wrapper without backup is skipped with a warning.
  const orphan = planInstall({
    shortcuts: [{ ...wrappedShortcut, arguments: '"C:\\x\\t3code-show-stats-launch.vbs" --broken' }],
    existingBackup: null,
    installDir,
    home,
    nodeExe: 'C:\\node\\node.exe',
    wscriptPath: 'C:\\Windows\\System32\\wscript.exe',
  });
  assert.equal(orphan.entries.length, 0);
  assert.equal(orphan.warnings.length, 1);
  assert.match(orphan.warnings[0], /no backup entry exists/);

  // L3: Unrelated app using generic `launch-hidden.vbs` without our flags is NOT treated as our wrapper.
  assert.equal(
    isWrapperShortcut({
      targetPath: 'C:\\Windows\\System32\\wscript.exe',
      arguments: '"C:\\Tools\\OtherApp\\launch-hidden.vbs" --other-flag',
    }),
    false,
  );
  assert.deepEqual(normalizeOriginalShortcut(original), original);

  // H1: Non-ANSI paths corrupted to '?' by WScript.Shell are refused instead of corrupting the shortcut.
  const corrupted = planInstall({
    shortcuts: [
      {
        path: 'C:\\Users\\me\\Desktop\\T3 Code.lnk',
        targetPath: 'C:\\Users\\me\\Apps??\\T3 Code.exe',
        arguments: '',
        workingDirectory: 'C:\\Users\\me\\Apps??',
        iconLocation: 'C:\\Users\\me\\Apps??\\T3 Code.exe,0',
      },
    ],
    existingBackup: null,
    installDir,
    home,
  });
  assert.equal(corrupted.entries.length, 0);
  assert.equal(corrupted.warnings.length, 1);
  assert.match(corrupted.warnings[0], /non-ANSI/i);

  // M4: Wrapper arguments exceeding Windows 1023-char limit are skipped with a warning.
  const tooLong = planInstall({
    shortcuts: [
      {
        path: 'C:\\Users\\me\\Desktop\\T3 Code.lnk',
        targetPath: 'C:\\Users\\me\\Apps\\T3 Code.exe',
        arguments: '--arg=' + 'a'.repeat(700),
        workingDirectory: 'C:\\Users\\me\\Apps',
        iconLocation: 'C:\\Users\\me\\Apps\\T3 Code.exe,0',
      },
    ],
    existingBackup: null,
    installDir,
    home,
  });
  assert.equal(tooLong.entries.length, 0);
  assert.equal(tooLong.warnings.length, 1);
  assert.match(tooLong.warnings[0], /1023-character limit/i);
});

function createTestShortcut(lnkPath, props) {
  fs.mkdirSync(path.dirname(lnkPath), { recursive: true });
  const payload = JSON.stringify({ path: lnkPath, ...props });
  const script = [
    '$d = $env:T3SS_TEST_SHORTCUT | ConvertFrom-Json',
    '$ws = New-Object -ComObject WScript.Shell',
    '$lnk = $ws.CreateShortcut([string]$d.path)',
    '$lnk.TargetPath = [string]$d.targetPath',
    '$lnk.Arguments = [string]$d.arguments',
    '$lnk.WorkingDirectory = [string]$d.workingDirectory',
    '$lnk.IconLocation = [string]$d.iconLocation',
    '$lnk.Save()',
  ].join('\n');
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    {
      env: { ...process.env, T3SS_TEST_SHORTCUT: payload },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000,
    },
  );
}

function runPluginCli(scriptName, args) {
  return spawnSync(process.execPath, [path.join(PROJECT_ROOT, 'src', scriptName), ...args], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
}

test(
  'CLI --dry-run, install, idempotent reinstall and uninstall restore temporary shortcuts',
  { skip: process.platform !== 'win32', timeout: 120000 },
  () => {
    const tempRoot = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-install-')),
    );
    const tempHome = path.join(tempRoot, 'Home');
    const backupPath = path.join(tempHome, '.t3', 't3code-show-stats-backup.json');
    try {
      const nightlyDir = path.join(tempHome, 'Apps', 'T3 Code Nightly');
      const stableDir = path.join(tempHome, 'Apps', 'T3 Code Stable');
      fs.mkdirSync(nightlyDir, { recursive: true });
      fs.mkdirSync(stableDir, { recursive: true });
      const nightlyExe = path.join(nightlyDir, 'T3 Code (Nightly).exe');
      const stableExe = path.join(stableDir, 'T3 Code.exe');
      fs.writeFileSync(nightlyExe, '');
      fs.writeFileSync(stableExe, '');

      const desktopNightlyLnk = path.join(tempHome, 'Desktop', 'T3 Code (Nightly).lnk');
      const pinnedNightlyLnk = path.join(
        tempHome,
        'AppData',
        'Roaming',
        'Microsoft',
        'Internet Explorer',
        'Quick Launch',
        'User Pinned',
        'TaskBar',
        'T3 Code (Nightly).lnk',
      );
      const startMenuStableLnk = path.join(
        tempHome,
        'AppData',
        'Roaming',
        'Microsoft',
        'Windows',
        'Start Menu',
        'Programs',
        'T3 Code',
        'T3 Code.lnk',
      );
      const unrelatedLnk = path.join(tempHome, 'Desktop', 'Notepad.lnk');

      const originals = new Map([
        [
          desktopNightlyLnk.toLowerCase(),
          {
            TargetPath: nightlyExe,
            Arguments: '--updated "hello world"',
            WorkingDirectory: nightlyDir,
            IconLocation: `${nightlyExe},0`,
          },
        ],
        [
          pinnedNightlyLnk.toLowerCase(),
          {
            TargetPath: nightlyExe,
            Arguments: '',
            WorkingDirectory: nightlyDir,
            IconLocation: `${nightlyExe},0`,
          },
        ],
        [
          startMenuStableLnk.toLowerCase(),
          {
            TargetPath: stableExe,
            Arguments: '--stable-flag',
            WorkingDirectory: stableDir,
            IconLocation: `${stableExe},0`,
          },
        ],
      ]);

      createTestShortcut(desktopNightlyLnk, {
        targetPath: nightlyExe,
        arguments: '--updated "hello world"',
        workingDirectory: nightlyDir,
        iconLocation: `${nightlyExe},0`,
      });
      createTestShortcut(pinnedNightlyLnk, {
        targetPath: nightlyExe,
        arguments: '',
        workingDirectory: nightlyDir,
        iconLocation: `${nightlyExe},0`,
      });
      createTestShortcut(startMenuStableLnk, {
        targetPath: stableExe,
        arguments: '--stable-flag',
        workingDirectory: stableDir,
        iconLocation: `${stableExe},0`,
      });
      createTestShortcut(unrelatedLnk, {
        targetPath: 'C:\\Windows\\System32\\notepad.exe',
        arguments: '',
        workingDirectory: 'C:\\Windows\\System32',
        iconLocation: 'C:\\Windows\\System32\\notepad.exe,0',
      });

      const scanMap = () => {
        const list = scanShortcuts({ homeOverride: tempHome });
        return new Map(list.map((item) => [item.path.toLowerCase(), item]));
      };
      const initialScan = scanMap();
      assert.equal(initialScan.size, 4, 'fake home should expose our four test shortcuts');
      assert.equal(initialScan.get(desktopNightlyLnk.toLowerCase()).targetPath, nightlyExe);
      const notepadBefore = initialScan.get(unrelatedLnk.toLowerCase());

      // 1. Dry run: reports plan, modifies nothing, writes no backup.
      const dryRun = runPluginCli('install.mjs', ['--dry-run', `--home=${tempHome}`]);
      assert.equal(dryRun.status, 0, dryRun.stderr);
      assert.match(dryRun.stdout, /DRY RUN/);
      assert.match(dryRun.stdout, /Dry run only: no shortcuts or backup files were modified/);
      assert.match(dryRun.stdout, /Nightly/);
      assert.match(dryRun.stdout, /Stable/);
      assert.ok(dryRun.stdout.includes(desktopNightlyLnk));
      assert.ok(dryRun.stdout.includes(startMenuStableLnk));
      assert.equal(fs.existsSync(backupPath), false, 'dry-run must not write backup');
      const afterDryRun = scanMap();
      assert.equal(afterDryRun.get(desktopNightlyLnk.toLowerCase()).targetPath, nightlyExe);
      assert.equal(afterDryRun.get(startMenuStableLnk.toLowerCase()).targetPath, stableExe);

      // 2. Real install against the temporary home only.
      const install = runPluginCli('install.mjs', [`--home=${tempHome}`]);
      assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);
      assert.match(install.stdout, /Installed: 3 shortcut\(s\) updated/);
      assert.equal(fs.existsSync(backupPath), true, 'backup must be written');
      const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
      assert.equal(backup.version, 1);
      assert.equal(backup.shortcuts.length, 3);
      for (const entry of backup.shortcuts) {
        assert.deepEqual(entry.original, originals.get(entry.path.toLowerCase()));
      }

      const wrapped = scanMap();
      for (const [lnkPath, original] of originals) {
        const shortcut = wrapped.get(lnkPath);
        assert.match(shortcut.targetPath, /\\wscript\.exe$/i);
        assert.ok(shortcut.arguments.includes('t3code-show-stats-launch.vbs'));
        assert.ok(shortcut.arguments.includes('--launcher='));
        assert.ok(shortcut.arguments.includes(`--exe=${original.TargetPath}`));
        assert.ok(shortcut.arguments.includes(`--node=${process.execPath}`));
        assert.ok(shortcut.arguments.includes('--channel='));
        assert.ok(shortcut.arguments.includes(`--log=${path.join(tempHome, '.t3', 't3code-show-stats.log')}`));
        assert.equal(shortcut.iconLocation, original.IconLocation, 'icon must be preserved');
        assert.equal(shortcut.workingDirectory, original.WorkingDirectory);
      }
      const wrappedNightly = wrapped.get(desktopNightlyLnk.toLowerCase());
      assert.ok(wrappedNightly.arguments.includes('--channel=nightly'));
      const nightlyB64 = Buffer.from('--updated "hello world"', 'utf8').toString('base64');
      assert.ok(wrappedNightly.arguments.includes(`--args-b64=${nightlyB64}`));
      const wrappedPinned = wrapped.get(pinnedNightlyLnk.toLowerCase());
      assert.ok(!wrappedPinned.arguments.includes('--args-b64='));
      const wrappedStable = wrapped.get(startMenuStableLnk.toLowerCase());
      assert.ok(wrappedStable.arguments.includes('--channel=stable'));
      const stableB64 = Buffer.from('--stable-flag', 'utf8').toString('base64');
      assert.ok(wrappedStable.arguments.includes(`--args-b64=${stableB64}`));
      const notepadAfter = wrapped.get(unrelatedLnk.toLowerCase());
      assert.deepEqual(notepadAfter, notepadBefore, 'unrelated shortcuts must not change');

      // 3. Reinstall is idempotent and never nests wrapper values into the backup.
      const reinstall = runPluginCli('install.mjs', [`--home=${tempHome}`]);
      assert.equal(reinstall.status, 0, `${reinstall.stdout}\n${reinstall.stderr}`);
      assert.match(reinstall.stdout, /Installed: 0 shortcut\(s\) updated, 3 already up to date/);
      const backupAfterReinstall = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
      for (const entry of backupAfterReinstall.shortcuts) {
        assert.deepEqual(entry.original, originals.get(entry.path.toLowerCase()));
      }

      // 3.5. User-modified shortcut (no longer a wrapper) is skipped on uninstall.
      const userModifiedPath = pinnedNightlyLnk;
      createTestShortcut(userModifiedPath, {
        targetPath: 'C:\\Windows\\System32\\notepad.exe',
        arguments: '--custom-user-arg',
        workingDirectory: 'C:\\Windows\\System32',
        iconLocation: 'C:\\Windows\\System32\\notepad.exe,0',
      });
      const uninstallWithModified = runPluginCli('uninstall.mjs', [`--home=${tempHome}`]);
      assert.equal(uninstallWithModified.status, 0, `${uninstallWithModified.stdout}\n${uninstallWithModified.stderr}`);
      assert.match(uninstallWithModified.stdout, /Restored 2 shortcut\(s\)/);
      const afterPartialUninstall = scanMap();
      assert.equal(
        afterPartialUninstall.get(userModifiedPath.toLowerCase()).targetPath,
        'C:\\Windows\\System32\\notepad.exe',
        'user-modified shortcut must not be overwritten',
      );
      // Restore test fixture back to nightlyExe for clean reinstall/uninstall flow.
      createTestShortcut(userModifiedPath, {
        targetPath: nightlyExe,
        arguments: '',
        workingDirectory: nightlyDir,
        iconLocation: `${nightlyExe},0`,
      });
      // Re-install so steps 4 and 5 test the full 3-shortcut dry-run & restore path.
      const reinstallForRestore = runPluginCli('install.mjs', [`--home=${tempHome}`]);
      assert.equal(reinstallForRestore.status, 0, `${reinstallForRestore.stdout}\n${reinstallForRestore.stderr}`);

      // 4. Uninstall dry run: no changes, backup kept.
      const uninstallDry = runPluginCli('uninstall.mjs', ['--dry-run', `--home=${tempHome}`]);
      assert.equal(uninstallDry.status, 0, uninstallDry.stderr);
      assert.match(uninstallDry.stdout, /DRY RUN/);
      assert.match(uninstallDry.stdout, /Restore/);
      assert.equal(fs.existsSync(backupPath), true);
      assert.match(scanMap().get(desktopNightlyLnk.toLowerCase()).targetPath, /\\wscript\.exe$/i);

      // 5. Uninstall restores every original field and removes the backup.
      const uninstall = runPluginCli('uninstall.mjs', [`--home=${tempHome}`]);
      assert.equal(uninstall.status, 0, `${uninstall.stdout}\n${uninstall.stderr}`);
      assert.match(uninstall.stdout, /Restored 3 shortcut\(s\)/);
      assert.equal(fs.existsSync(backupPath), false, 'backup should be removed after restore');
      const restored = scanMap();
      for (const [lnkPath, original] of originals) {
        assert.deepEqual(restored.get(lnkPath), { path: restored.get(lnkPath).path, ...{
          targetPath: original.TargetPath,
          arguments: original.Arguments,
          workingDirectory: original.WorkingDirectory,
          iconLocation: original.IconLocation,
        } });
      }
      assert.deepEqual(restored.get(unrelatedLnk.toLowerCase()), notepadBefore);

      // Running uninstall again is harmless.
      const uninstallAgain = runPluginCli('uninstall.mjs', [`--home=${tempHome}`]);
      assert.equal(uninstallAgain.status, 0, uninstallAgain.stderr);
      assert.match(uninstallAgain.stdout, /Nothing to restore/);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test('runUninstall preserves backup and exits non-zero when an existing shortcut is unverified by scan', async () => {
  const { runUninstall } = await import('../src/uninstall.mjs');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-m1-'));
  try {
    const backupPath = path.join(tempRoot, 'backup.json');
    const lnkPath = path.join(tempRoot, 'T3 Code.lnk');
    fs.writeFileSync(lnkPath, 'dummy');
    fs.writeFileSync(
      backupPath,
      JSON.stringify({
        version: 1,
        shortcuts: [
          {
            path: lnkPath,
            channel: 'stable',
            original: {
              TargetPath: 'C:\\Apps\\T3 Code.exe',
              Arguments: '',
              WorkingDirectory: 'C:\\Apps',
              IconLocation: 'C:\\Apps\\T3 Code.exe,0',
            },
          },
        ],
      }),
    );

    let removed = false;
    const code = runUninstall([`--backup=${backupPath}`, `--home=${tempRoot}`], {
      vbsPath: path.join(tempRoot, 't3code-show-stats-launch.vbs'),
      scanShortcuts: () => [],
      applyShortcutUpdates: () => ({ updated: [], errors: [] }),
      removeBackup: () => {
        removed = true;
      },
    });
    assert.equal(code, 1);
    assert.equal(removed, false, 'backup must not be deleted when shortcut is unverified');
    const kept = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    assert.equal(kept.shortcuts.length, 1);
    assert.equal(kept.shortcuts[0].path, lnkPath);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('H3/L3: uninstall restores duplicated untracked wrapper shortcuts and reinstall updates changed channel', async () => {
  const { runUninstall } = await import('../src/uninstall.mjs');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-h3-'));
  try {
    const backupPath = path.join(tempRoot, 'backup.json');
    const vbsPath = path.join(tempRoot, 't3code-show-stats-launch.vbs');
    fs.writeFileSync(vbsPath, "' vbs");
    const origLnk = path.join(tempRoot, 'Original.lnk');
    const dupLnk = path.join(tempRoot, 'Copy.lnk');
    fs.writeFileSync(origLnk, 'lnk');
    fs.writeFileSync(dupLnk, 'lnk');

    const exePath = 'C:\\Users\\me\\AppData\\Local\\Programs\\t3code\\T3 Code (Nightly).exe';
    const wrapper = buildInstalledShortcut({
      installDir: 'D:\\plugin',
      original: {
        TargetPath: exePath,
        Arguments: '--flag 1',
        WorkingDirectory: 'C:\\Users\\me\\AppData\\Local\\Programs\\t3code',
        IconLocation: `${exePath},0`,
      },
      channel: 'nightly',
      home: tempRoot,
      vbsPath,
      wscriptPath: 'C:\\Windows\\System32\\wscript.exe',
    });

    fs.writeFileSync(
      backupPath,
      JSON.stringify({
        version: 1,
        shortcuts: [
          {
            path: origLnk,
            channel: 'nightly',
            original: {
              TargetPath: exePath,
              Arguments: '--flag 1',
              WorkingDirectory: 'C:\\Users\\me\\AppData\\Local\\Programs\\t3code',
              IconLocation: `${exePath},0`,
            },
          },
        ],
      }),
    );

    const applied = [];
    const code = runUninstall([`--backup=${backupPath}`, `--home=${tempRoot}`], {
      vbsPath,
      scanShortcuts: () => [
        { path: origLnk, ...wrapper },
        { path: dupLnk, ...wrapper },
      ],
      applyShortcutUpdates: (updates) => {
        applied.push(...updates);
        return { updated: updates.map((u) => u.path), errors: [] };
      },
    });
    assert.equal(code, 0);
    assert.equal(applied.length, 2, 'both tracked and duplicated untracked wrapper must be restored');
    const dupUpdate = applied.find((u) => u.path === dupLnk);
    assert.equal(dupUpdate.targetPath, exePath);
    assert.equal(dupUpdate.arguments, '--flag 1');
    assert.equal(fs.existsSync(vbsPath), false, 'VBS can be removed once all wrappers are restored');

    // L3: Switching a shortcut directly from Stable to Nightly updates channel to nightly.
    const plan = planInstall({
      shortcuts: [
        {
          path: origLnk,
          targetPath: exePath,
          arguments: '',
          workingDirectory: path.dirname(exePath),
          iconLocation: `${exePath},0`,
        },
      ],
      existingBackup: {
        version: 1,
        shortcuts: [{ path: origLnk, channel: 'stable', original: { TargetPath: 'C:\\T3 Code.exe' } }],
      },
      installDir: 'D:\\plugin',
      home: tempRoot,
    });
    assert.equal(plan.entries[0].channel, 'nightly');

    // M4: Uninstall still restores wrapper shortcuts even when backup.json is completely missing.
    const missingBackupPath = path.join(tempRoot, 'missing-backup.json');
    const appliedNoBackup = [];
    const noBackupCode = runUninstall([`--backup=${missingBackupPath}`, `--home=${tempRoot}`], {
      vbsPath,
      scanShortcuts: () => [{ path: dupLnk, ...wrapper }],
      applyShortcutUpdates: (updates) => {
        appliedNoBackup.push(...updates);
        return { updated: updates.map((u) => u.path), errors: [] };
      },
    });
    assert.equal(noBackupCode, 0);
    assert.equal(appliedNoBackup.length, 1);
    assert.equal(appliedNoBackup[0].targetPath, exePath);

    // L5: Uninstall recovers wrappers and deletes a corrupted backup.json so reinstall can succeed.
    const corruptBackupPath = path.join(tempRoot, 'corrupt-backup.json');
    fs.writeFileSync(corruptBackupPath, '{ not valid json');
    const corruptCode = runUninstall([`--backup=${corruptBackupPath}`, `--home=${tempRoot}`], {
      vbsPath,
      scanShortcuts: () => [{ path: dupLnk, ...wrapper }],
      applyShortcutUpdates: (updates) => ({ updated: updates.map((u) => u.path), errors: [] }),
    });
    assert.equal(corruptCode, 0);
    assert.equal(fs.existsSync(corruptBackupPath), false, 'L5: corrupted backup should be removed after recovery');

    // M3: Install aborts cleanly without modifying shortcuts if VBScript is disabled.
    const { runInstall } = await import('../src/install.mjs');
    let updatedWhenDisabled = false;
    const vbsDisabledCode = runInstall([`--home=${tempRoot}`], {
      checkVbScript: () => ({ ok: false, reason: 'disabled by policy' }),
      scanShortcuts: () => [
        {
          path: origLnk,
          targetPath: exePath,
          arguments: '',
          workingDirectory: path.dirname(exePath),
          iconLocation: `${exePath},0`,
        },
      ],
      applyShortcutUpdates: () => {
        updatedWhenDisabled = true;
        return { updated: [], errors: [] };
      },
    });
    assert.equal(vbsDisabledCode, 1);
    assert.equal(updatedWhenDisabled, false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test(
  'M5: launch-hidden.vbs fallback preserves --cwd and --args-b64 when launcher.mjs is missing',
  { skip: process.platform !== 'win32', timeout: 20000 },
  () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-show-stats-vbs-'));
    try {
      const workDir = path.join(tempRoot, 'workdir');
      fs.mkdirSync(workDir, { recursive: true });
      const outFile = path.join(workDir, 'fallback-out.txt');
      const vbsPath = path.join(PROJECT_ROOT, 'src', 'launch-hidden.vbs');
      const cmdExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
      const argsB64 = Buffer.from(`/c cd > "${outFile}"`, 'utf8').toString('base64');

      const res = spawnSync(
        'cscript.exe',
        [
          '//NoLogo',
          vbsPath,
          `--launcher=${path.join(tempRoot, 'nonexistent-launcher.mjs')}`,
          `--exe=${cmdExe}`,
          `--cwd=${workDir}`,
          `--args-b64=${argsB64}`,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 15000 },
      );
      assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
      // Wait briefly for the detached cmd.exe fallback to finish writing.
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(outFile) && Date.now() < deadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
      assert.equal(fs.existsSync(outFile), true, 'fallback command should have executed');
      const written = fs.readFileSync(outFile, 'utf8').trim();
      assert.equal(written.toLowerCase(), workDir.toLowerCase(), 'fallback should preserve --cwd');

      // M3: When launcher.mjs exists but exits non-zero (e.g. broken script), VBS still falls back!
      const brokenLauncher = path.join(tempRoot, 'broken-launcher.mjs');
      fs.writeFileSync(brokenLauncher, 'process.exit(1);\n');
      const outFile2 = path.join(workDir, 'fallback-out-2.txt');
      const argsB64_2 = Buffer.from(`/c cd > "${outFile2}"`, 'utf8').toString('base64');
      const res2 = spawnSync(
        'cscript.exe',
        [
          '//NoLogo',
          vbsPath,
          `--node=${process.execPath}`,
          `--launcher=${brokenLauncher}`,
          `--exe=${cmdExe}`,
          `--cwd=${workDir}`,
          `--args-b64=${argsB64_2}`,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 15000 },
      );
      assert.equal(res2.status, 0, `${res2.stdout}\n${res2.stderr}`);
      const deadline2 = Date.now() + 3000;
      while (!fs.existsSync(outFile2) && Date.now() < deadline2) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
      assert.equal(fs.existsSync(outFile2), true, 'M3: VBS must fall back when launcher.mjs exits non-zero');

      // M1: Delayed non-zero exit (>3s, i.e. launcher crashed while T3 was already running) must NOT relaunch!
      const delayedCrashLauncher = path.join(tempRoot, 'delayed-crash.mjs');
      fs.writeFileSync(delayedCrashLauncher, 'setTimeout(() => process.exit(1), 3200);\n');
      const outFile3 = path.join(workDir, 'fallback-out-3.txt');
      const argsB64_3 = Buffer.from(`/c cd > "${outFile3}"`, 'utf8').toString('base64');
      const res3 = spawnSync(
        'cscript.exe',
        [
          '//NoLogo',
          vbsPath,
          `--node=${process.execPath}`,
          `--launcher=${delayedCrashLauncher}`,
          `--exe=${cmdExe}`,
          `--cwd=${workDir}`,
          `--args-b64=${argsB64_3}`,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 15000 },
      );
      assert.equal(res3.status, 1);
      assert.equal(fs.existsSync(outFile3), false, 'M1: VBS must NOT relaunch T3 Code on a delayed crash (>3s)');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);
