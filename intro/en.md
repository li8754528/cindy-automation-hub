View and manage local automations for Cindy on Windows and macOS from one dashboard:

- **Unified Script Scheduler & Repo Sync**: Runs safe 2-hour fast-forward sync for local git repos (fetches first, only fast-forwards on a clean target branch) alongside Open Artifact keepalive and custom local scripts.
- **Logon Autostart + Cindy Startup Watchdog**: Connects via local IPC (Named Pipe on Windows, Unix domain socket on macOS) to a standalone background daemon managed by Windows Task Scheduler (`Cindy-AutomationHub`) or macOS `launchd` (`com.cindy.automation-hub`), and automatically launches it when Cindy starts if offline.
- **Visibility & Error Alerts**: Shows managed scripts, watched native system tasks (Windows Scheduled Tasks or macOS LaunchAgents, polled every 60s), and local Cindy schedules side by side, with toast alerts, unread badges, and rolling log inspection (256 KB log cap, 16 KB tail preview).
- **Zero-Token Expired One-Shot Schedule Cleanup**: Every 6 hours, automatically archives and deletes expired one-shot (`recurring=false`) Cindy schedules older than 24 hours across online devices, verifying JSONL archive write-back before deletion, with dry-run preview and one-click run in the UI.

Open **Automation Hub** from the left navigation bar, or ask in chat: "Show all my running automation scripts."

> **Requirements & Data Boundaries**: Supports local Windows and macOS environments with the local background daemon deployed (on macOS, run `daemon/install-mac.sh`). The plugin itself does not upload data, though managed scripts run with current-user permissions according to their own logic, and queried summaries/log tails are visible to the active Agent. Config mutations and run/stop tools require per-call confirmation.
