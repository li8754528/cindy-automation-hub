#!/usr/bin/env bash
set -euo pipefail

# macOS / POSIX launcher for Automation Hub daemon.
# Runs `exec node daemon.mjs` so launchd tracks the daemon PID and exit code directly.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HUB_DIR="${CINDY_AUTOMATION_HUB_DIR:-$SCRIPT_DIR}"
DAEMON_SCRIPT="$HUB_DIR/daemon.mjs"

# Enrich PATH for launchd's minimal environment (/usr/bin:/bin:/usr/sbin:/sbin)
EXTRA_PATHS=(
  "/opt/homebrew/bin"
  "/opt/homebrew/sbin"
  "/usr/local/bin"
  "/usr/local/sbin"
  "$HOME/.volta/bin"
  "$HOME/.fnm/current/bin"
  "$HOME/.asdf/shims"
)

# Add latest nvm node bin if present
if [ -d "$HOME/.nvm/versions/node" ]; then
  LATEST_NVM_BIN="$(find "$HOME/.nvm/versions/node" -maxdepth 2 -type d -name bin 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$LATEST_NVM_BIN" ]; then
    EXTRA_PATHS=("$LATEST_NVM_BIN" "${EXTRA_PATHS[@]}")
  fi
fi

for dir in "${EXTRA_PATHS[@]}"; do
  if [ -d "$dir" ] && [[ ":${PATH:-}:" != *":$dir:"* ]]; then
    PATH="${PATH:+$PATH:}$dir"
  fi
done
export PATH

NODE_BIN="${CINDY_NODE_BIN:-}"
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node || true)"
fi

if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "[automation-hub] Error: Node.js binary not found in PATH ($PATH)" >&2
  exit 127
fi

if [ ! -f "$DAEMON_SCRIPT" ]; then
  echo "[automation-hub] Error: daemon.mjs not found at $DAEMON_SCRIPT" >&2
  exit 1
fi

export CINDY_AUTOMATION_HUB_DIR="$HUB_DIR"
cd "$HUB_DIR"
exec "$NODE_BIN" "$DAEMON_SCRIPT"
