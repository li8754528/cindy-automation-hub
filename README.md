# Automation Hub (`automation-hub`)

A local Cindy plugin + unified cross-platform (Windows & macOS) background scheduler to manage and monitor local automation scripts, Git repository auto-sync, native system scheduled tasks (Windows Scheduled Tasks & macOS `launchd` LaunchAgents), and native Cindy schedules in one dashboard — with zero-token expired one-shot schedule archiving and instant error alerts.

## Features

- **Unified Local Script Daemon (`daemon/`)**
  - Single-instance background daemon enforced by an OS-level exclusive Named Pipe on Windows (`exclusive: true`) or an init-locked, `0600`-permissioned Unix domain socket on macOS/Linux (with automatic stale-socket recovery after unclean crash/reboot and safe `< 96`-byte `sun_path` fallback).
  - Supports `interval`, `daily` (with monotonic slot watermark & configurable catch-up window), and `manual` triggers.
  - Config validation with last-known-good backup (`jobs.json.bak`), rolling logs (256 KB cap), dirty-checked `state.json` persistence (writes to disk only on actual state transitions, skipping idle ticks and unchanged system-task polls), decoupled `daemon.lock` heartbeat (`settings.heartbeatFileIntervalSec`, default 180s, 60–300s or `0` for pure IPC `ping` liveness), configurable startup grace & stagger (`settings.startupGraceSec`, default 15s), `\r`/ANSI-safe summary extraction, `CINDY_JOB_TIMEOUT_SEC` propagation, process-tree timeout termination (`taskkill /T /F` on Windows; detached process group `SIGKILL` on macOS/Linux), stuck-process isolation, and native desktop error notifications (Windows Toast / macOS `osascript` with zero string interpolation).
- **Safe Git Repository Auto-Sync (`daemon/scripts/sync-cindy-repo.mjs`)**
  - Runs `git fetch --prune --no-progress` first with bounded backoff retries on transient network/TLS handshake errors, inspects working tree (`status --porcelain=v1 --untracked-files=all`) and 10 Git busy/in-progress markers (`index.lock`, `MERGE_HEAD`, `REBASE_HEAD`, `sequencer`, etc.), verifies `symbolic-ref` & `HEAD` immediately before merge, and fast-forwards with `--ff-only --no-stat --no-progress --no-autostash --no-overwrite-ignore`.
  - Automatically aligns its internal timeout budget with `CINDY_JOB_TIMEOUT_SEC` (default 540s) and reports explicit timeout diagnostics without getting buried under Git `\r` progress output.
  - Never overwrites uncommitted changes, non-target branches, or sibling worktrees.
- **Cindy Plugin Dashboard (`mainView` + `panel`)**
  - **Resident Startup Watchdog**: Automatically checks the background daemon via IPC when Cindy launches and restarts it if stopped (via `launchctl kickstart` / `launch-daemon.sh` on macOS, or `launch-daemon.vbs` on Windows).
  - **All-in-One Overview**: Displays managed scripts, watched system tasks (Windows Scheduled Tasks via static PowerShell stdin JSON + `[uint32]`, or macOS `launchd` LaunchAgents/LaunchDaemons via `launchctl print` + `plutil`), native Cindy schedules, and alert history.
  - **Zero-Token Expired One-Shot Schedule Cleanup**: Periodically archives expired one-shot (`recurring=false`) Cindy schedules older than 24h across online devices to `expired-schedules-YYYY-MM.jsonl`, verifies exact byte-range read-back, and then deletes them — with dry-run preview and instant auto-save numeric controls in the UI.
  - **Bilingual & Theme-Aware**: Follows Cindy host locale (`zh-CN` / `en`), Light/Dark modes, and transparent wallpaper mode.

## Repository Structure

```text
├── ghost.json                  # Cindy plugin manifest (schemaVersion 3)
├── main.js                     # Resident sandbox brain (watchdog, alerts, scheduler bridge)
├── node/worker.cjs             # Bundled JSON-RPC stdio worker (Named Pipe / Unix socket IPC & archive verifier)
├── main-view.{html,css,js}     # Main navigation view & tab panel UI
├── assets/                     # Plugin icon (PNG) & navigation icon (SVG)
├── locales/{zh-CN,en}.json     # Localized manifest & tool descriptions
├── intro/{zh-CN,en}.md         # Plugin details README
└── daemon/                     # Standalone background daemon & helper scripts (Windows & macOS)
    ├── daemon.mjs              # Cross-platform background scheduler & IPC server
    ├── launch-daemon.vbs       # Windows hidden synchronous launcher
    ├── launch-daemon.sh        # macOS / POSIX PATH-aware launcher (exec node daemon.mjs)
    ├── install-mac.sh          # One-command macOS LaunchAgent installer / updater
    ├── uninstall-mac.sh        # Clean macOS LaunchAgent uninstaller
    ├── jobs.example.json       # Windows sample jobs config
    ├── jobs.mac.example.json   # macOS sample jobs config
    └── scripts/
        ├── sync-cindy-repo.mjs
        └── run-keepalive.mjs
```

## Quick Start (macOS)

1. Run the idempotent macOS installer (requires Node.js >= 18):
   ```bash
   ./daemon/install-mac.sh
   ```
   This deploys `daemon/` to `~/Library/Application Support/cindy-automation-hub/` (avoiding macOS TCC restrictions on `~/Documents` under `launchd`), creates a default `jobs.json` if one does not exist (never overwrites existing config), registers `~/Library/LaunchAgents/com.cindy.automation-hub.plist` (`RunAtLoad` + `KeepAlive` on crash), starts it with `launchctl`, and verifies IPC health.
2. Customize `~/Library/Application Support/cindy-automation-hub/jobs.json` (or manage jobs directly from the Cindy UI).
3. Pack or install this plugin directory via Cindy Forge (`ghost_forge_pack` / `ghost_forge_install`).
4. To stop and unregister the LaunchAgent later (preserving config & logs):
   ```bash
   ./daemon/uninstall-mac.sh
   ```

## Quick Start (Windows)

1. Copy `daemon/` to `%USERPROFILE%\Documents\cindy\local-pc\automation-hub\`, copy `jobs.example.json` to `jobs.json`, and customize your scripts and watched Windows tasks.
2. Register a Windows logon Scheduled Task running `wscript.exe "launch-daemon.vbs"` (synchronous exit code propagation lets Task Scheduler auto-restart on crash).
3. Pack or install this plugin directory via Cindy Forge (`ghost_forge_pack` / `ghost_forge_install`).
