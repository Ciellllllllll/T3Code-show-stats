# T3Code Show Stats

Live `tok/s`, cache hit rate, TTL, cost, and context usage bar injected under every chat composer in the **T3 Code** desktop app (**Windows**, Stable & Nightly).

![Demo](docs/assets/demo.gif)

[MP4](docs/assets/demo.mp4)

## Highlights

- **Update-safe** — never touches `app.asar`, `server.asar`, or T3 Code binaries.
- **Auto start / stop** — launches with T3 Code via shortcut wrapper and exits when T3 Code closes.
- **Zero dependencies** — pure Node.js 24 (`node:sqlite`, `WebSocket`, `fetch`).
- **All composers** — works independently on main threads, draft screens, pop-outs, and subagent side panels.
- **Live telemetry** — live streaming `tok/s` while running (turn average including tool time when idle), with slot-style rolling digits and speed tiers (`50+` sky blue, `100+` emerald).

## Screenshots

![Stats bar](docs/assets/preview-bar.png)

Click the bar (or chevron) for the thread breakdown popover (`Esc` or outside click to close):

![Thread details popover](docs/assets/preview-details.png)

## Quick Start

Requires **Windows 10/11** (with Windows Script Host / VBScript enabled) and **Node.js 24+**.

```powershell
git clone https://github.com/Ciellllllllll/T3Code-show-stats.git
cd T3Code-show-stats

# Preview shortcut changes
npm run dry-run

# Apply to Start Menu, Desktop, and Taskbar shortcuts (backs up originals automatically)
npm run install-plugin
```

Fully quit T3 Code and reopen it from its normal shortcut.

### Uninstall

```powershell
npm run uninstall-plugin
```

Restores wrapper shortcuts from `%USERPROFILE%\.t3\t3code-show-stats-backup.json` (user-modified shortcuts are skipped; missing shortcuts stay recorded in the backup until restored).

## How It Works

```text
T3 Code shortcut (.lnk)
  └─ wscript.exe → %USERPROFILE%\.t3\t3code-show-stats-launch.vbs
       └─ node src/launcher.mjs
            ├─ Spawns T3 Code with --remote-debugging-port=<free-port>
            ├─ Injects src/ui-inject.js via CDP (src/cdp.mjs)
            ├─ Reads statev2.sqlite & usage-model-rates.json read-only (src/stats.mjs)
            └─ Exits when T3 Code exits
```

- **Security note**: Launching T3 Code with `--remote-debugging-port` exposes an unauthenticated localhost CDP endpoint while T3 Code is running. Any local process on the same machine—including shell commands executed by AI agents running inside T3 Code—can inspect or evaluate JavaScript in T3 Code windows (which could potentially interact with UI controls such as approval prompts). Only install this plugin in environments where you accept that tradeoff.
- **Local DB scope**: Telemetry is read from the local `%USERPROFILE%\.t3\userdata\statev2.sqlite` (or `%T3CODE_HOME%\userdata\statev2.sqlite`); remote/linked threads that have no local DB rows will show empty/unavailable stats. Live `tok/s` uses WebSocket deltas when attached before the app's socket opens, and falls back to DOM/SQLite estimation otherwise.
- The installer copies the hidden VBS shim to `%USERPROFILE%\.t3\t3code-show-stats-launch.vbs`, so if this repository folder is moved or deleted, shortcuts still fall back to launching T3 Code plainly (run `npm run uninstall-plugin` beforehand to restore shortcuts cleanly).
- After an in-app **Update and Restart**, T3 Code may restart once without the debug port; close and reopen from the shortcut to reattach.
- Logs: `%USERPROFILE%\.t3\t3code-show-stats.log`

## Development

```powershell
npm test
node src/launcher.mjs --channel=nightly
node src/launcher.mjs --channel=stable
```
