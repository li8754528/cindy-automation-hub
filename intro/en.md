View and manage local Windows automations for Cindy from one dashboard:

- **Unified Script Scheduler & Repo Sync**: Runs safe 2-hour fast-forward sync for the local Cindy repo (fetches first, only fast-forwards when on clean `main`) alongside managed local scripts.
- **Logon Autostart + Cindy Startup Watchdog**: Connects via local IPC to a standalone background daemon started by the Windows logon task `Cindy-AutomationHub`, and automatically launches it when Cindy starts if offline.
- **Visibility & Error Alerts**: Shows managed scripts, watched elevated Windows scheduled tasks (polled every 60s on last task status), and local Cindy schedules side by side, with toast alerts, unread badges, and rolling log inspection (256 KB log cap, 16 KB tail preview).
- **Zero-Token Expired One-Shot Schedule Cleanup**: Every 6 hours, automatically archives and deletes expired one-shot (`recurring=false`) Cindy schedules older than 24 hours across online devices, verifying JSONL archive write-back before deletion, with dry-run preview and one-click run in the UI.

Open **Automation Hub** from the left navigation bar, or ask in chat: "Show all my running automation scripts."

> **Requirements & Data Boundaries**: Windows local-only; requires the local background daemon directory. The plugin itself does not upload data, though managed scripts run with current-user permissions according to their own logic, and queried summaries/log tails are visible to the active Agent. Config mutations and run/stop tools require per-call confirmation.
