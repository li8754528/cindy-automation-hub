# Automation Hub (`automation-hub`)

A local Cindy plugin + unified Windows background scheduler to manage and monitor local automation scripts, Git repository auto-sync, Windows Scheduled Tasks, and native Cindy schedules in one dashboard — with zero-token expired one-shot schedule archiving and instant error alerts.

## Features

- **Unified Local Script Daemon (`daemon/`)**
  - Single-instance background daemon enforced by a Windows OS-level exclusive Named Pipe (`exclusive: true`) + full-duplex local IPC.
  - Supports `interval`, `daily` (with monotonic slot watermark & configurable catch-up window), and `manual` triggers.
  - Config validation with last-known-good backup (`jobs.json.bak`), rolling logs (256 KB cap), configurable startup grace & stagger (`settings.startupGraceSec`, default 15s), `\r`/ANSI-safe summary extraction, `CINDY_JOB_TIMEOUT_SEC` propagation, process-tree timeout termination, stuck-process isolation, and Windows Toast error fallback.
- **Safe Git Repository Auto-Sync (`daemon/scripts/sync-cindy-repo.mjs`)**
  - Runs `git fetch --prune --no-progress` first with bounded backoff retries on transient network/TLS handshake errors, inspects working tree (`status --porcelain=v1 --untracked-files=all`) and 10 Git busy/in-progress markers (`index.lock`, `MERGE_HEAD`, `REBASE_HEAD`, `sequencer`, etc.), verifies `symbolic-ref` & `HEAD` immediately before merge, and fast-forwards with `--ff-only --no-stat --no-progress --no-autostash --no-overwrite-ignore`.
  - Automatically aligns its internal timeout budget with `CINDY_JOB_TIMEOUT_SEC` (default 540s) and reports explicit timeout diagnostics without getting buried under Git `\r` progress output.
  - Never overwrites uncommitted changes, non-target branches, or sibling worktrees.
- **Cindy Plugin Dashboard (`mainView` + `panel`)**
  - **Resident Startup Watchdog**: Automatically checks the background daemon via IPC when Cindy launches and restarts it if stopped.
  - **All-in-One Overview**: Displays managed scripts, watched elevated Windows Scheduled Tasks (polled via static PowerShell stdin JSON + `[uint32]`), native Cindy schedules, and alert history.
  - **Zero-Token Expired One-Shot Schedule Cleanup**: Periodically archives expired one-shot (`recurring=false`) Cindy schedules older than 24h across online devices to `expired-schedules-YYYY-MM.jsonl`, verifies exact byte-range read-back, and then deletes them — with dry-run preview and instant auto-save numeric controls in the UI.
  - **Bilingual & Theme-Aware**: Follows Cindy host locale (`zh-CN` / `en`), Light/Dark modes, and transparent wallpaper mode.

## Repository Structure

```text
├── ghost.json                  # Cindy plugin manifest (schemaVersion 3)
├── main.js                     # Resident sandbox brain (watchdog, alerts, scheduler bridge)
├── node/worker.cjs             # Bundled JSON-RPC stdio worker (Named Pipe IPC & archive verifier)
├── main-view.{html,css,js}     # Main navigation view & tab panel UI
├── assets/                     # Plugin icon (PNG) & navigation icon (SVG)
├── locales/{zh-CN,en}.json     # Localized manifest & tool descriptions
├── intro/{zh-CN,en}.md         # Plugin details README
└── daemon/                     # Standalone Windows background daemon & helper scripts
    ├── daemon.mjs
    ├── launch-daemon.vbs
    ├── jobs.example.json
    └── scripts/
        ├── sync-cindy-repo.mjs
        └── run-keepalive.mjs
```

## Quick Start (Windows)

1. Copy `daemon/` to `%USERPROFILE%\Documents\cindy\local-pc\automation-hub\`, copy `jobs.example.json` to `jobs.json`, and customize your scripts and watched Windows tasks.
2. Register a Windows logon Scheduled Task running `wscript.exe "launch-daemon.vbs"` (synchronous exit code propagation lets Task Scheduler auto-restart on crash).
3. Pack or install this plugin directory via Cindy Forge (`ghost_forge_pack` / `ghost_forge_install`).
