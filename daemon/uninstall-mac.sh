#!/usr/bin/env bash
set -euo pipefail

# Cleanly stop and unregister the Automation Hub macOS LaunchAgent.
# Preserves jobs.json and logs by default unless --purge is passed.

if [ "$(uname -s)" != "Darwin" ]; then
  echo "[uninstall-mac] Error: This script is intended for macOS (Darwin)." >&2
  exit 1
fi

HUB_DIR="${CINDY_AUTOMATION_HUB_DIR:-$HOME/Library/Application Support/cindy-automation-hub}"
LAUNCHD_LABEL="${CINDY_AUTOMATION_HUB_LAUNCHD_LABEL:-com.cindy.automation-hub}"
PURGE="0"

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]
  --dir <path>      Target hub directory (default: \$HOME/Library/Application Support/cindy-automation-hub)
  --label <label>   LaunchAgent label (default: com.cindy.automation-hub)
  --purge           Also remove the hub directory (including jobs.json and logs)
  -h, --help        Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)
      HUB_DIR="$2"
      shift 2
      ;;
    --label)
      LAUNCHD_LABEL="$2"
      shift 2
      ;;
    --purge)
      PURGE="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[uninstall-mac] Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

UID_NUM="$(id -u)"
SERVICE="gui/${UID_NUM}/${LAUNCHD_LABEL}"
PLIST_PATH="$HOME/Library/LaunchAgents/${LAUNCHD_LABEL}.plist"

echo "[uninstall-mac] Stopping LaunchAgent: $SERVICE"
launchctl bootout "$SERVICE" >/dev/null 2>&1 || true

if [ -f "$PLIST_PATH" ]; then
  rm -f "$PLIST_PATH"
  echo "[uninstall-mac] Removed plist: $PLIST_PATH"
fi

if [ -S "$HUB_DIR/daemon.sock" ]; then
  rm -f "$HUB_DIR/daemon.sock"
fi

if [ "$PURGE" = "1" ]; then
  if [ -d "$HUB_DIR" ]; then
    rm -rf "$HUB_DIR"
    echo "[uninstall-mac] Purged hub directory: $HUB_DIR"
  fi
else
  echo "[uninstall-mac] Done. Preserved config and logs in: $HUB_DIR"
fi
