#!/usr/bin/env bash
set -euo pipefail

# Idempotent macOS installer / updater for the Automation Hub background daemon.
# Copies daemon files, initializes jobs.json if absent (never overwrites existing config),
# installs a user LaunchAgent plist, starts it via launchctl, and verifies IPC health.

if [ "$(uname -s)" != "Darwin" ]; then
  echo "[install-mac] Error: This installer is intended for macOS (Darwin)." >&2
  exit 1
fi

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Default to ~/Library/Application Support/cindy-automation-hub (NOT ~/Documents, which macOS TCC blocks under launchd)
HUB_DIR="${CINDY_AUTOMATION_HUB_DIR:-$HOME/Library/Application Support/cindy-automation-hub}"
LAUNCHD_LABEL="${CINDY_AUTOMATION_HUB_LAUNCHD_LABEL:-com.cindy.automation-hub}"
NODE_BIN="${CINDY_NODE_BIN:-}"
NO_START="0"

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]
  --dir <path>      Target hub directory (default: \$HOME/Library/Application Support/cindy-automation-hub)
  --label <label>   LaunchAgent label (default: com.cindy.automation-hub)
  --node <path>     Explicit Node.js binary path (auto-detected if omitted)
  --no-start        Deploy files and plist without loading/starting launchd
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
    --node)
      NODE_BIN="$2"
      shift 2
      ;;
    --no-start)
      NO_START="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[install-mac] Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# Validate launchd label format
if [[ ! "$LAUNCHD_LABEL" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "[install-mac] Error: Invalid launchd label: $LAUNCHD_LABEL" >&2
  exit 2
fi

# Resolve Node.js binary
if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node || true)"
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  for cand in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$cand" ]; then
      NODE_BIN="$cand"
      break
    fi
  done
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  if [ -d "$HOME/.nvm/versions/node" ]; then
    CAND_BIN="$(find "$HOME/.nvm/versions/node" -maxdepth 3 -type f -name node 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$CAND_BIN" ] && [ -x "$CAND_BIN" ]; then
      NODE_BIN="$CAND_BIN"
    fi
  fi
fi

if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "[install-mac] Error: Node.js (>= 18) not found. Pass --node /path/to/node or install Node.js first." >&2
  exit 1
fi

NODE_MAJOR="$("$NODE_BIN" -p "Number(process.versions.node.split('.')[0])")"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "[install-mac] Error: Node.js >= 18 is required (found $("$NODE_BIN" -v) at $NODE_BIN)." >&2
  exit 1
fi

mkdir -p "$HUB_DIR/scripts" "$HUB_DIR/logs" "$HOME/Library/LaunchAgents"
HUB_DIR="$(cd "$HUB_DIR" && pwd)"

case "$HUB_DIR" in
  "$HOME/Documents"|"$HOME/Documents/"*|"$HOME/Desktop"|"$HOME/Desktop/"*|"$HOME/Downloads"|"$HOME/Downloads/"*)
    echo "[install-mac] Warning: $HUB_DIR is inside a macOS TCC-protected folder; launchd may fail with 'Operation not permitted'. Prefer ~/Library/Application Support/cindy-automation-hub." >&2
    ;;
esac

echo "[install-mac] Deploying daemon files to: $HUB_DIR"
cp "$SOURCE_DIR/daemon.mjs" "$HUB_DIR/daemon.mjs"
cp "$SOURCE_DIR/launch-daemon.sh" "$HUB_DIR/launch-daemon.sh"
cp "$SOURCE_DIR/uninstall-mac.sh" "$HUB_DIR/uninstall-mac.sh"
cp "$SOURCE_DIR/jobs.mac.example.json" "$HUB_DIR/jobs.mac.example.json"
chmod 755 "$HUB_DIR/launch-daemon.sh" "$HUB_DIR/uninstall-mac.sh"

for script_file in "$SOURCE_DIR"/scripts/*.mjs; do
  [ -f "$script_file" ] || continue
  base="$(basename "$script_file")"
  case "$base" in
    *.test.mjs) continue ;;
  esac
  cp "$script_file" "$HUB_DIR/scripts/$base"
done

# Initialize jobs.json only if it does not exist yet
JOBS_FILE="$HUB_DIR/jobs.json"
if [ ! -f "$JOBS_FILE" ]; then
  echo "[install-mac] Initializing default macOS jobs.json (first-time setup)"
  "$NODE_BIN" - "$HUB_DIR" "$JOBS_FILE" <<'NODE_EOF'
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const hubDir = process.argv[2];
const jobsFile = process.argv[3];
const watchedLaunchAgents = [];

const cindyRemotePlist = path.join(os.homedir(), 'Library', 'LaunchAgents', 'app.cindycn.remote-daemon.plist');
if (fs.existsSync(cindyRemotePlist)) {
  watchedLaunchAgents.push({
    taskName: 'app.cindycn.remote-daemon',
    label: 'Cindy Remote Daemon',
    description: '监控本机 Cindy 远程守护 LaunchAgent 状态与退出码',
    plistPath: cindyRemotePlist,
    domain: 'gui',
    alertOnError: true,
  });
}

const config = {
  version: 1,
  settings: {
    desktopNotifyOnError: true,
    watchSystemTasksIntervalSec: 60,
    heartbeatFileIntervalSec: 180,
    maxLogBytes: 262144,
    startupGraceSec: 15,
  },
  managedJobs: [
    {
      id: 'open-artifact-keepalive',
      name: 'Open Artifact 共享页保活',
      description: '每 30 秒巡检活跃 Open Artifact 共享页，自动区分陈旧端点与真实异常',
      category: 'keepalive',
      enabled: true,
      schedule: {
        type: 'interval',
        intervalSec: 30,
      },
      runOnStart: true,
      command: 'node',
      args: ['scripts/run-keepalive.mjs'],
      cwd: hubDir,
      timeoutSec: 45,
      quietSuccess: true,
    },
  ],
  watchedLaunchAgents,
};

fs.writeFileSync(jobsFile, JSON.stringify(config, null, 2) + '\n', 'utf8');
NODE_EOF
else
  echo "[install-mac] Preserving existing jobs.json: $JOBS_FILE"
fi

# Build LaunchAgent PATH including Node binary dir and standard Homebrew/system paths
NODE_DIR="$(dirname "$NODE_BIN")"
LAUNCHD_PATH="$NODE_DIR:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin"

PLIST_PATH="$HOME/Library/LaunchAgents/${LAUNCHD_LABEL}.plist"
echo "[install-mac] Writing LaunchAgent plist: $PLIST_PATH"
"$NODE_BIN" - "$PLIST_PATH" "$LAUNCHD_LABEL" "$HUB_DIR" "$NODE_BIN" "$LAUNCHD_PATH" "$HOME" <<'NODE_EOF'
const fs = require('node:fs');
const path = require('node:path');

const [plistPath, label, hubDir, nodeBin, launchdPath, homeDir] = process.argv.slice(2);
const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const launcherSh = path.join(hubDir, 'launch-daemon.sh');
const logPath = path.join(hubDir, 'logs', 'launchd.log');

const plistXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${esc(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${esc(launcherSh)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${esc(hubDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${esc(launchdPath)}</string>
    <key>HOME</key>
    <string>${esc(homeDir)}</string>
    <key>CINDY_AUTOMATION_HUB_DIR</key>
    <string>${esc(hubDir)}</string>
    <key>CINDY_NODE_BIN</key>
    <string>${esc(nodeBin)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${esc(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${esc(logPath)}</string>
</dict>
</plist>
`;

fs.writeFileSync(plistPath, plistXml, { encoding: 'utf8', mode: 0o644 });
NODE_EOF

plutil -lint "$PLIST_PATH" >/dev/null

if [ "$NO_START" = "1" ]; then
  echo "[install-mac] --no-start specified; skipped launchctl bootstrap."
  exit 0
fi

UID_NUM="$(id -u)"
DOMAIN="gui/${UID_NUM}"
SERVICE="${DOMAIN}/${LAUNCHD_LABEL}"

echo "[install-mac] Reloading LaunchAgent: $SERVICE"
launchctl bootout "$SERVICE" >/dev/null 2>&1 || true
sleep 0.5
launchctl bootstrap "$DOMAIN" "$PLIST_PATH"
launchctl kickstart -k "$SERVICE" >/dev/null 2>&1 || true

# Verify daemon responds to IPC ping
echo "[install-mac] Verifying daemon IPC health..."
"$NODE_BIN" - "$HUB_DIR" <<'NODE_EOF'
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const hubDir = path.resolve(process.argv[2]);
const hash = crypto.createHash('sha256').update(hubDir.toLowerCase()).digest('hex').slice(0, 12);
const localSock = path.join(hubDir, 'daemon.sock');
const tmpSock = path.join(os.tmpdir(), `cindy-hub-${hash}.sock`);
const sockPath =
  process.env.CINDY_AUTOMATION_HUB_PIPE ||
  (Buffer.byteLength(localSock, 'utf8') <= 96
    ? localSock
    : Buffer.byteLength(tmpSock, 'utf8') <= 96
      ? tmpSock
      : `/tmp/cindy-hub-${hash}.sock`);

function pingOnce() {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    let buf = '';
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('timeout'));
    }, 1500);
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      sock.write(JSON.stringify({ id: 'install-check', action: 'ping', params: {} }) + '\n');
    });
    sock.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        clearTimeout(timer);
        sock.destroy();
        try {
          const msg = JSON.parse(buf.slice(0, idx).trim());
          if (msg.ok && msg.result && msg.result.ok) resolve(msg.result);
          else reject(new Error(msg.error || 'ping failed'));
        } catch (e) {
          reject(e);
        }
      }
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

(async () => {
  for (let i = 0; i < 20; i++) {
    try {
      const res = await pingOnce();
      console.log(`[install-mac] OK! Daemon v${res.version} running (PID ${res.pid}, socket=${sockPath})`);
      process.exit(0);
    } catch {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  console.error(`[install-mac] Error: Daemon did not respond on ${sockPath}. Check ${path.join(hubDir, 'logs', 'launchd.log')} and daemon.log.`);
  process.exit(1);
})();
NODE_EOF
