import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_DIR = path.resolve(process.env.CINDY_AUTOMATION_HUB_DIR || __dirname);
const JOBS_FILE = path.join(HUB_DIR, 'jobs.json');
const JOBS_BACKUP = path.join(HUB_DIR, 'jobs.json.bak');
const STATE_FILE = path.join(HUB_DIR, 'state.json');
const LOCK_FILE = path.join(HUB_DIR, 'daemon.lock');
const LOGS_DIR = path.join(HUB_DIR, 'logs');
const DAEMON_LOG = path.join(LOGS_DIR, 'daemon.log');
const VERSION = '1.2.1';
const DEFAULT_STARTUP_GRACE_SEC = 15;
const STARTUP_STAGGER_MS = 2000;
const DEFAULT_TICK_INTERVAL_MS = 5000;
export const DEFAULT_HEARTBEAT_FILE_INTERVAL_SEC = 180;
export const MIN_HEARTBEAT_FILE_INTERVAL_SEC = 60;
export const MAX_HEARTBEAT_FILE_INTERVAL_SEC = 300;

export function resolvePipePath(hubDir = HUB_DIR, platform = process.platform, env = process.env) {
  if (env && env.CINDY_AUTOMATION_HUB_PIPE) {
    return env.CINDY_AUTOMATION_HUB_PIPE;
  }
  const resolved = path.resolve(hubDir);
  const hash = crypto.createHash('sha256').update(resolved.toLowerCase()).digest('hex').slice(0, 12);
  if (platform === 'win32') {
    return `\\\\.\\pipe\\cindy-automation-hub-${hash}`;
  }
  const localSock = path.join(resolved, 'daemon.sock');
  // macOS sockaddr_un.sun_path limit is 104 bytes (103 + NUL)
  if (Buffer.byteLength(localSock, 'utf8') <= 96) {
    return localSock;
  }
  const tmpSock = path.join(os.tmpdir(), `cindy-hub-${hash}.sock`);
  if (Buffer.byteLength(tmpSock, 'utf8') <= 96) {
    return tmpSock;
  }
  return `/tmp/cindy-hub-${hash}.sock`;
}

export function buildPosixPath(currentPath = process.env.PATH || '', extraDirs = []) {
  const parts = [];
  const seen = new Set();
  const add = (dir) => {
    const clean = String(dir || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    parts.push(clean);
  };
  for (const dir of String(currentPath || '').split(':')) add(dir);
  for (const dir of extraDirs) add(dir);
  add(path.dirname(process.execPath));
  add('/opt/homebrew/bin');
  add('/opt/homebrew/sbin');
  add('/usr/local/bin');
  add('/usr/local/sbin');
  add('/usr/bin');
  add('/bin');
  add('/usr/sbin');
  add('/sbin');
  return parts.join(':');
}

const PIPE_PATH = resolvePipePath(HUB_DIR, process.platform, process.env);

const RESERVED_IDS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'daemon',
  'con',
  'prn',
  'aux',
  'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

fs.mkdirSync(LOGS_DIR, { recursive: true });

const MAX_IPC_LINE_BYTES = 256 * 1024;
const IPC_SOCKET_IDLE_MS = 30000;

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function sanitizeJobForDto(job) {
  if (!job || typeof job !== 'object') return job;
  const { env: _omitEnv, ...safeJob } = job;
  return {
    ...safeJob,
    hasCustomEnv: Boolean(_omitEnv && Object.keys(_omitEnv).length > 0),
  };
}

function nowIso() {
  return new Date().toISOString();
}

function localStamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function localDateKey(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function appendLog(filePath, text, maxBytes = 262144) {
  try {
    fs.appendFileSync(filePath, text, 'utf8');
    const st = fs.statSync(filePath);
    if (st.size > maxBytes) {
      const buf = fs.readFileSync(filePath);
      const keep = buf.subarray(Math.max(0, buf.length - Math.floor(maxBytes * 0.7)));
      fs.writeFileSync(filePath, keep);
    }
  } catch {
    // ignore log write errors
  }
}

function logDaemon(msg) {
  appendLog(DAEMON_LOG, `[${localStamp()}] ${msg}\n`, 262144);
}

function safeResolveLogPath(jobId) {
  if (!isValidJobId(jobId) && jobId !== 'daemon') {
    throw new Error(`Invalid log jobId: ${jobId}`);
  }
  const target = path.resolve(LOGS_DIR, `${jobId}.log`);
  const rel = path.relative(LOGS_DIR, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path traversal rejected for jobId: ${jobId}`);
  }
  return target;
}

function atomicWriteJson(filePath, obj) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const waitUntil = Date.now() + 25 * (attempt + 1);
      while (Date.now() < waitUntil) {
        // brief synchronous backoff for transient Windows AV/reader lock
      }
    }
  }
  try { fs.unlinkSync(tmp); } catch {}
  throw lastErr || new Error(`Failed to atomically write ${filePath}`);
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function isValidJobId(raw) {
  if (typeof raw !== 'string') return false;
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(raw)) return false;
  if (RESERVED_IDS.has(raw.toLowerCase())) return false;
  return true;
}

export function parseDailyTime(raw) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw || '').trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null;
  }
  return { hh, mm, normalized: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}` };
}

export function validateConfig(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Root config must be a JSON object.');
  }
  if (!Array.isArray(parsed.managedJobs)) {
    throw new Error('managedJobs must be an array.');
  }
  const seenIds = new Set();
  const managedJobs = [];
  for (const rawJob of parsed.managedJobs) {
    if (!rawJob || typeof rawJob !== 'object') {
      throw new Error('Each managed job must be an object.');
    }
    const id = String(rawJob.id || '').trim();
    if (!isValidJobId(id)) {
      throw new Error(`Invalid or reserved job id: "${id}"`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate job id: "${id}"`);
    }
    seenIds.add(id);

    const name = String(rawJob.name || '').trim();
    if (!name) throw new Error(`Job "${id}" missing name.`);
    const command = String(rawJob.command || '').trim();
    if (!command) throw new Error(`Job "${id}" missing command.`);

    const sch = rawJob.schedule || { type: 'manual' };
    if (!['interval', 'daily', 'manual'].includes(sch.type)) {
      throw new Error(`Job "${id}" has invalid schedule.type: ${sch.type}`);
    }
    let normalizedSchedule;
    if (sch.type === 'interval') {
      const intervalSec = Math.round(Number(sch.intervalSec));
      if (!Number.isFinite(intervalSec) || intervalSec < 10 || intervalSec > 86400 * 30) {
        throw new Error(`Job "${id}" has invalid intervalSec: ${sch.intervalSec}`);
      }
      normalizedSchedule = { type: 'interval', intervalSec };
    } else if (sch.type === 'daily') {
      const rawTimes = Array.isArray(sch.times) ? sch.times : [];
      const normalizedTimes = [];
      for (const rt of rawTimes) {
        const pt = parseDailyTime(rt);
        if (!pt) throw new Error(`Job "${id}" has invalid daily time: "${rt}"`);
        if (!normalizedTimes.includes(pt.normalized)) normalizedTimes.push(pt.normalized);
      }
      if (normalizedTimes.length === 0) {
        throw new Error(`Job "${id}" daily schedule requires at least one valid HH:MM time.`);
      }
      normalizedSchedule = { type: 'daily', times: normalizedTimes };
      if (Array.isArray(sch.weekdays) && sch.weekdays.length > 0) {
        const wd = sch.weekdays.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
        if (wd.length > 0) normalizedSchedule.weekdays = Array.from(new Set(wd));
      }
      if (sch.catchUpWindowSec !== undefined) {
        const cw = Math.round(Number(sch.catchUpWindowSec));
        if (Number.isFinite(cw) && cw >= 0 && cw <= 86400) {
          normalizedSchedule.catchUpWindowSec = cw;
        }
      }
    } else {
      normalizedSchedule = { type: 'manual' };
    }

    managedJobs.push({
      id,
      name,
      description: String(rawJob.description || '').trim(),
      category: String(rawJob.category || 'script').trim(),
      enabled: rawJob.enabled !== false,
      schedule: normalizedSchedule,
      runOnStart: Boolean(rawJob.runOnStart),
      command,
      args: Array.isArray(rawJob.args) ? rawJob.args.map((a) => String(a)) : [],
      cwd: String(rawJob.cwd || '').trim(),
      env: rawJob.env && typeof rawJob.env === 'object' && !Array.isArray(rawJob.env) ? rawJob.env : undefined,
      timeoutSec: Math.max(5, Math.min(7200, Math.round(Number(rawJob.timeoutSec) || 180))),
      quietSuccess: Boolean(rawJob.quietSuccess),
    });
  }

  const watchedWindowsTasks = [];
  if (Array.isArray(parsed.watchedWindowsTasks)) {
    for (const w of parsed.watchedWindowsTasks) {
      if (!w || typeof w !== 'object' || !String(w.taskName || '').trim()) continue;
      watchedWindowsTasks.push({
        taskName: String(w.taskName).trim(),
        label: String(w.label || w.taskName).trim(),
        description: String(w.description || '').trim(),
        scriptPath: String(w.scriptPath || '').trim(),
        alertOnError: w.alertOnError !== false,
      });
    }
  }

  const watchedLaunchAgents = [];
  const seenLaunchLabels = new Set();
  if (Array.isArray(parsed.watchedLaunchAgents)) {
    for (const w of parsed.watchedLaunchAgents) {
      if (!w || typeof w !== 'object') continue;
      const serviceLabel = String(w.taskName || w.label || '').trim();
      if (!serviceLabel || !/^[A-Za-z0-9._@-]{1,200}$/.test(serviceLabel)) continue;
      if (seenLaunchLabels.has(serviceLabel)) continue;
      seenLaunchLabels.add(serviceLabel);
      const displayLabel = String(w.name || (w.taskName ? w.label : '') || serviceLabel).trim();
      const domain = w.domain === 'system' ? 'system' : 'gui';
      const rawPlist = String(w.plistPath || '').trim();
      watchedLaunchAgents.push({
        taskName: serviceLabel,
        label: displayLabel,
        description: String(w.description || '').trim(),
        plistPath: rawPlist,
        scriptPath: String(w.scriptPath || '').trim(),
        domain,
        alertOnError: w.alertOnError !== false,
      });
    }
  }

  return {
    version: parsed.version || 1,
    settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {},
    managedJobs,
    watchedWindowsTasks,
    watchedLaunchAgents,
  };
}

// Static PowerShell script: reads title & body exclusively from environment variables (zero string interpolation!)
const STATIC_TOAST_PS = `
$ErrorActionPreference = 'Stop'
$title = [string]$env:CINDY_TOAST_TITLE
$body = [string]$env:CINDY_TOAST_BODY
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
$template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$nodes = $template.GetElementsByTagName('text')
$null = $nodes.Item(0).AppendChild($template.CreateTextNode($title))
$null = $nodes.Item(1).AppendChild($template.CreateTextNode($body))
$toast = [Windows.UI.Notifications.ToastNotification]::new($template)
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Windows PowerShell')
$notifier.Show($toast)
`;

// Static AppleScript: reads title & body exclusively from argv (zero string interpolation!)
const STATIC_MAC_NOTIFY_AS = [
  'on run argv',
  '  set t to item 1 of argv',
  '  set b to item 2 of argv',
  '  display notification b with title t',
  'end run',
].join('\n');

function sendMacNotification(title, body) {
  if (process.platform !== 'darwin') return;
  const cleanTitle = String(title || '自动化管家').replace(/[\x00-\x1f]/g, ' ').slice(0, 80);
  const cleanBody = String(body || '').replace(/[\x00-\x1f]/g, ' ').slice(0, 200);
  try {
    const child = spawn(
      'osascript',
      ['-e', STATIC_MAC_NOTIFY_AS, '--', cleanTitle, cleanBody],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
      }
    );
    let errBuf = '';
    child.stderr?.on('data', (c) => { errBuf = (errBuf + c.toString('utf8')).slice(-500); });
    child.on('error', (err) => {
      logDaemon(`macOS notification spawn error: ${err.message}`);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        logDaemon(`macOS notification exited with code ${code}: ${errBuf.trim() || 'no stderr'}`);
      }
    });
  } catch (err) {
    logDaemon(`macOS notification exception: ${err.message}`);
  }
}

function sendDesktopNotification(title, body) {
  if (process.platform === 'win32') {
    sendWindowsToast(title, body);
  } else if (process.platform === 'darwin') {
    sendMacNotification(title, body);
  }
}

function expandHomePath(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

export function parseLaunchctlPrint(stdout) {
  const text = String(stdout || '');
  if (!text.trim()) return { exists: false };

  const grab = (re) => {
    const m = re.exec(text);
    return m ? m[1].trim() : null;
  };

  const state = grab(/^\s*(?:job )?state\s*=\s*(.+)$/m) || 'unknown';
  const type = grab(/^\s*type\s*=\s*(.+)$/m) || 'LaunchAgent';
  const plistPath = grab(/^\s*path\s*=\s*(.+)$/m);
  const program = grab(/^\s*program\s*=\s*(.+)$/m);
  const pidRaw = grab(/^\s*pid\s*=\s*(\d+)\s*$/m);
  const runsRaw = grab(/^\s*runs\s*=\s*(\d+)\s*$/m);
  const lastExitRaw = grab(/^\s*last exit code\s*=\s*(.+)$/m);
  const properties = grab(/^\s*properties\s*=\s*(.+)$/m) || '';

  let lastExitCode = null;
  if (lastExitRaw && !/never exited/i.test(lastExitRaw)) {
    const numMatch = /^(-?\d+)/.exec(lastExitRaw);
    if (numMatch) {
      lastExitCode = Number(numMatch[1]);
    }
  }

  return {
    exists: true,
    state,
    type,
    path: plistPath,
    program,
    pid: pidRaw ? Number(pidRaw) : null,
    runs: runsRaw ? Number(runsRaw) : 0,
    lastExitCode,
    lastExitRaw,
    properties,
  };
}

export function formatLaunchdTriggers(plistObj) {
  if (!plistObj || typeof plistObj !== 'object') return '';
  const parts = [];
  if (plistObj.KeepAlive) parts.push('KeepAlive');
  if (plistObj.RunAtLoad) parts.push('RunAtLoad');
  if (Number.isFinite(Number(plistObj.StartInterval)) && Number(plistObj.StartInterval) > 0) {
    const sec = Number(plistObj.StartInterval);
    if (sec % 3600 === 0) parts.push(`Every ${sec / 3600}h`);
    else if (sec % 60 === 0) parts.push(`Every ${sec / 60}m`);
    else parts.push(`Every ${sec}s`);
  }
  const cal = plistObj.StartCalendarInterval;
  if (cal) {
    const entries = Array.isArray(cal) ? cal : [cal];
    const fmt = entries.slice(0, 4).map((e) => {
      if (!e || typeof e !== 'object') return '';
      const hh = e.Hour !== undefined ? String(e.Hour).padStart(2, '0') : '*';
      const mm = e.Minute !== undefined ? String(e.Minute).padStart(2, '0') : '00';
      const wd = e.Weekday !== undefined ? `W${e.Weekday} ` : '';
      return `${wd}${hh}:${mm}`;
    }).filter(Boolean);
    if (fmt.length > 0) parts.push(`Calendar(${fmt.join(', ')})`);
  }
  if (Array.isArray(plistObj.WatchPaths) && plistObj.WatchPaths.length > 0) {
    parts.push('WatchPaths');
  }
  if (Array.isArray(plistObj.QueueDirectories) && plistObj.QueueDirectories.length > 0) {
    parts.push('QueueDirectories');
  }
  return parts.join(' / ');
}

export function translateLaunchdResult(info) {
  if (!info || !info.exists) {
    return { ok: false, status: 'missing', text: '未在 launchd 中加载' };
  }
  const stateLower = String(info.state || '').toLowerCase();
  if (stateLower === 'running') {
    return {
      ok: true,
      status: 'running',
      text: info.pid ? `运行中 (PID ${info.pid})` : '运行中',
    };
  }
  if (info.lastExitCode === null || info.lastExitCode === undefined) {
    return { ok: true, status: 'idle', text: '已加载 / 尚未退出' };
  }
  if (info.lastExitCode === 0) {
    return { ok: true, status: 'ok', text: '成功 (0)' };
  }
  return {
    ok: false,
    status: 'error',
    text: `异常退出 (${info.lastExitRaw || info.lastExitCode})`,
  };
}

function execFileSimple(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(cmd, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTree(child.pid);
      reject(new Error(`${cmd} timed out (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);
    child.stdout?.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr?.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function readPlistJson(plistPath) {
  if (!plistPath || !fs.existsSync(plistPath)) return null;
  try {
    const res = await execFileSimple('plutil', ['-convert', 'json', '-o', '-', plistPath], 4000);
    if (res.code !== 0 || !res.stdout.trim()) return null;
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

function probeUnixSocketAlive(sockPath, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.createConnection(sockPath);
    let buf = '';
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => done({ alive: false, code: 'TIMEOUT' }), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      try {
        socket.write(JSON.stringify({ id: 'probe', action: 'ping', params: {} }) + '\n');
      } catch {
        done({ alive: true });
      }
    });
    socket.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        try {
          const msg = JSON.parse(buf.slice(0, idx).trim());
          done({ alive: Boolean(msg && msg.ok) });
        } catch {
          done({ alive: true });
        }
      }
    });
    socket.on('error', (err) => {
      done({ alive: false, code: err && err.code ? err.code : 'ERROR' });
    });
    socket.on('end', () => {
      done({ alive: false, code: 'EOF' });
    });
  });
}

async function withSocketInitLock(lockPath, fn) {
  const deadline = Date.now() + 5000;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      // Check if existing init lock is stale (dead PID or older than 15s)
      let stale = false;
      try {
        const st = fs.statSync(lockPath);
        const content = readJsonSafe(lockPath, null);
        if (Date.now() - st.mtimeMs > 15000) stale = true;
        else if (content && Number.isInteger(content.pid) && !isPidAlive(content.pid)) stale = true;
      } catch {
        stale = true;
      }
      if (stale) {
        try { fs.unlinkSync(lockPath); } catch {}
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for socket init lock: ${lockPath}`);
      }
      await new Promise((r) => setTimeout(r, 80));
    }
  }
  try {
    return await fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

function sendWindowsToast(title, body) {
  if (process.platform !== 'win32') return;
  const cleanTitle = String(title || '自动化管家').replace(/[\x00-\x1f]/g, ' ').slice(0, 80);
  const cleanBody = String(body || '').replace(/[\x00-\x1f]/g, ' ').slice(0, 200);
  try {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', STATIC_TOAST_PS],
      {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: {
          ...process.env,
          CINDY_TOAST_TITLE: cleanTitle,
          CINDY_TOAST_BODY: cleanBody,
        },
      }
    );
    let errBuf = '';
    child.stderr?.on('data', (c) => { errBuf = (errBuf + c.toString('utf8')).slice(-500); });
    child.on('error', (err) => {
      logDaemon(`Windows Toast spawn error: ${err.message}`);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        logDaemon(`Windows Toast exited with code ${code}: ${errBuf.trim() || 'no stderr'}`);
      }
    });
  } catch (err) {
    logDaemon(`Windows Toast exception: ${err.message}`);
  }
}

// Static PowerShell script: reads JSON task list exclusively from stdin (zero string interpolation!)
const STATIC_POLL_TASKS_PS = `
$ErrorActionPreference = 'Stop'
$inputJson = [Console]::In.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($inputJson)) { Write-Output '[]'; exit 0 }
$names = @()
$parsedNames = $inputJson | ConvertFrom-Json
if ($parsedNames -is [System.Array]) {
  foreach ($item in $parsedNames) { $names += [string]$item }
} elseif ($null -ne $parsedNames) {
  $names += [string]$parsedNames
}
$out = @()
foreach ($n in $names) {
  $t = Get-ScheduledTask -TaskName ([string]$n) -TaskPath '\\' -ErrorAction SilentlyContinue
  if (-not $t) {
    $out += [PSCustomObject]@{ taskName = [string]$n; exists = $false }
    continue
  }
  $i = Get-ScheduledTaskInfo -TaskName ([string]$n) -TaskPath '\\' -ErrorAction SilentlyContinue
  $trigs = @($t.Triggers | ForEach-Object {
    $rep = if ($_.Repetition -and $_.Repetition.Interval) { ' / ' + $_.Repetition.Interval } else { '' }
    ($_.CimClass.CimClassName -replace '^MSFT_Task', '') + $rep
  })
  $lastCode = $null
  if ($i -and $null -ne $i.LastTaskResult) {
    $lastCode = [uint32]$i.LastTaskResult
  }
  $out += [PSCustomObject]@{
    taskName = [string]$t.TaskName
    exists = $true
    state = [string]$t.State
    runLevel = [string]$t.Principal.RunLevel
    userId = [string]$t.Principal.UserId
    triggers = ($trigs -join ', ')
    lastRunAt = if ($i -and $i.LastRunTime -and $i.LastRunTime.Year -gt 2000) { $i.LastRunTime.ToString('o') } else { $null }
    nextRunAt = if ($i -and $i.NextRunTime -and $i.NextRunTime.Year -gt 2000) { $i.NextRunTime.ToString('o') } else { $null }
    lastTaskResult = $lastCode
  }
}
$out | ConvertTo-Json -Depth 4 -Compress
`;

function translateWinTaskResult(code, state) {
  if (state === 'Disabled') {
    return { ok: false, status: 'disabled', text: '计划任务已被禁用' };
  }
  if (code === null || code === undefined) {
    return { ok: false, status: 'unknown', text: '结果未知 (未返回退出码)' };
  }
  const n = Number(code) >>> 0;
  if (n === 0) return { ok: true, status: 'ok', text: '成功 (0)' };
  if (n === 267009) return { ok: true, status: 'running', text: '正在运行 (0x41301)' };
  if (n === 267011) return { ok: true, status: 'idle', text: '尚未运行 (0x41303)' };
  if (n === 267014) return { ok: false, status: 'terminated', text: '上次运行被终止 (0x41306)' };
  return { ok: false, status: 'error', text: `异常退出 (${n} / 0x${n.toString(16)})` };
}

function killProcessTree(pid, onDone) {
  if (!pid) {
    if (onDone) onDone(new Error('Missing PID'));
    return;
  }
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let errText = '';
    killer.stderr?.on('data', (c) => { errText = (errText + c.toString('utf8')).slice(-400); });
    killer.on('error', (err) => {
      logDaemon(`taskkill spawn error for PID ${pid}: ${err.message}`);
      if (onDone) onDone(err);
    });
    killer.on('close', (code) => {
      if (code !== 0 && errText.trim()) {
        logDaemon(`taskkill PID ${pid} exited ${code}: ${errText.trim()}`);
      }
      if (onDone) onDone(null, code);
    });
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch {}
    try { process.kill(pid, 'SIGKILL'); } catch {}
    if (onDone) onDone(null, 0);
  }
}

export function computeNextRun(job, jobState, nowMs) {
  if (!job.enabled) return { nextRunAt: null, nextSlotKey: null };
  const sch = job.schedule || { type: 'manual' };
  if (sch.type === 'interval') {
    const intervalMs = Math.max(10, Number(sch.intervalSec) || 3600) * 1000;
    const base = jobState.lastRunAt ? Date.parse(jobState.lastRunAt) : 0;
    if (!base) {
      return {
        nextRunAt: job.runOnStart ? nowMs + 3000 : nowMs + intervalMs,
        nextSlotKey: null,
      };
    }
    return { nextRunAt: base + intervalMs, nextSlotKey: null };
  }
  if (sch.type === 'daily') {
    const times = Array.isArray(sch.times) ? sch.times : [];
    const weekdays =
      Array.isArray(sch.weekdays) && sch.weekdays.length > 0
        ? new Set(sch.weekdays.map(Number))
        : null;
    const catchUpMs = Math.max(60, Number(sch.catchUpWindowSec ?? 300)) * 1000;
    const consumedWatermark = Number(jobState.lastDailySlotAtMs) || 0;
    if (times.length === 0) return { nextRunAt: null, nextSlotKey: null };
    const now = new Date(nowMs);
    let best = null;
    for (let dayOffset = 0; dayOffset <= 7; dayOffset++) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, 0, 0, 0, 0);
      if (weekdays && !weekdays.has(d.getDay())) continue;
      for (const hm of times) {
        const pt = parseDailyTime(hm);
        if (!pt) continue;
        const cand = new Date(d.getFullYear(), d.getMonth(), d.getDate(), pt.hh, pt.mm, 0, 0).getTime();
        const slotKey = `${localDateKey(new Date(cand))} ${pt.normalized}`;
        if (cand <= consumedWatermark || jobState.lastDailySlot === slotKey) continue;
        if (cand < nowMs - catchUpMs) continue;
        if (!best || cand < best.nextRunAt) {
          best = { nextRunAt: cand, nextSlotKey: slotKey };
        }
      }
      if (best) break;
    }
    return best || { nextRunAt: null, nextSlotKey: null };
  }
  return { nextRunAt: null, nextSlotKey: null };
}

export function getStartupGraceMs(settings) {
  const raw = settings && settings.startupGraceSec;
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_STARTUP_GRACE_SEC * 1000;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_STARTUP_GRACE_SEC * 1000;
  return Math.max(0, Math.min(300, Math.round(n))) * 1000;
}

export function getHeartbeatFileIntervalMs(settings, env = process.env) {
  if (env && env.CINDY_AUTOMATION_HUB_HEARTBEAT_MS !== undefined && env.CINDY_AUTOMATION_HUB_HEARTBEAT_MS !== '') {
    const envMs = Number(env.CINDY_AUTOMATION_HUB_HEARTBEAT_MS);
    if (Number.isFinite(envMs) && envMs >= 0) {
      return Math.round(envMs);
    }
  }
  const raw = settings && settings.heartbeatFileIntervalSec;
  if (raw === false || raw === 0 || raw === '0') {
    return 0;
  }
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_HEARTBEAT_FILE_INTERVAL_SEC * 1000;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    return DEFAULT_HEARTBEAT_FILE_INTERVAL_SEC * 1000;
  }
  if (n <= 0) return 0;
  return (
    Math.max(MIN_HEARTBEAT_FILE_INTERVAL_SEC, Math.min(MAX_HEARTBEAT_FILE_INTERVAL_SEC, Math.round(n))) *
    1000
  );
}

function getTickIntervalMs(env = process.env) {
  if (env && env.CINDY_AUTOMATION_HUB_TICK_MS !== undefined && env.CINDY_AUTOMATION_HUB_TICK_MS !== '') {
    const envMs = Number(env.CINDY_AUTOMATION_HUB_TICK_MS);
    if (Number.isFinite(envMs) && envMs >= 50 && envMs <= 60000) {
      return Math.round(envMs);
    }
  }
  return DEFAULT_TICK_INTERVAL_MS;
}

function stripPolledAtMap(map) {
  if (!map || typeof map !== 'object') return {};
  const out = {};
  for (const key of Object.keys(map).sort()) {
    const rec = map[key];
    if (!rec || typeof rec !== 'object') {
      out[key] = rec;
      continue;
    }
    const { polledAt: _omitPolledAt, ...rest } = rec;
    out[key] = rest;
  }
  return out;
}

export function computeStateFingerprint(state) {
  if (!state || typeof state !== 'object') return '';
  const d = state.daemon && typeof state.daemon === 'object' ? state.daemon : {};
  const stableDaemon = {
    pid: d.pid ?? null,
    instanceToken: d.instanceToken ?? null,
    pipePath: d.pipePath ?? null,
    startedAt: d.startedAt ?? null,
    version: d.version ?? null,
    platform: d.platform ?? null,
    host: d.host ?? null,
    hubDir: d.hubDir ?? null,
    configPath: d.configPath ?? null,
  };
  return JSON.stringify({
    daemon: stableDaemon,
    jobs: state.jobs || {},
    watchedTasks: stripPolledAtMap(state.watchedTasks),
    watchedLaunchAgents: stripPolledAtMap(state.watchedLaunchAgents),
    alerts: Array.isArray(state.alerts) ? state.alerts : [],
  });
}

export function normalizeTerminalOutput(text) {
  if (!text) return '';
  return String(text)
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line.trim();
      const parts = line.split('\r').map((p) => p.trim()).filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : '';
    })
    .filter(Boolean)
    .join('\n');
}

export function summarizeOutput(stdout, stderr) {
  const combined = normalizeTerminalOutput(`${stdout || ''}\n${stderr || ''}`)
    .split('\n')
    .filter(Boolean);
  if (combined.length === 0) return '';
  return combined[combined.length - 1].slice(0, 260);
}

class AutomationDaemon {
  constructor() {
    this.instanceToken = crypto.randomUUID();
    this.startedAtMs = Date.now();
    this.startedAt = new Date(this.startedAtMs).toISOString();
    this.configMtimeMs = 0;
    this.config = { version: 1, settings: {}, managedJobs: [], watchedWindowsTasks: [], watchedLaunchAgents: [] };
    this.prevJobSignatures = new Map();
    this.runningJobs = new Map(); // jobId -> { child, cancelled, timedOut, slotKey, settled }
    this.state = this.loadInitialState();
    this.lastWinTaskPollMs = 0;
    this.pollingWinTasks = false;
    this.ipcServer = null;
    this.ownedUnixSocket = false;
    this.shuttingDown = false;
    this.lastConfigErrorKey = null;
    this.lastWinPollErrorAlertAt = 0;
    this.lastPersistedStateFingerprint = null;
    this.lastHeartbeatWriteMs = 0;
    this.lastHeartbeatAt = this.startedAt;
  }

  loadInitialState() {
    const prev = readJsonSafe(STATE_FILE, null);
    const base = {
      daemon: {
        pid: process.pid,
        instanceToken: this.instanceToken,
        pipePath: PIPE_PATH,
        startedAt: this.startedAt,
        heartbeatAt: nowIso(),
        version: VERSION,
        platform: process.platform,
        host: os.hostname(),
        hubDir: HUB_DIR,
        configPath: JOBS_FILE,
      },
      jobs: prev && prev.jobs && typeof prev.jobs === 'object' ? prev.jobs : {},
      watchedTasks: prev && prev.watchedTasks && typeof prev.watchedTasks === 'object' ? prev.watchedTasks : {},
      watchedLaunchAgents: prev && prev.watchedLaunchAgents && typeof prev.watchedLaunchAgents === 'object' ? prev.watchedLaunchAgents : {},
      alerts: Array.isArray(prev && prev.alerts) ? prev.alerts.slice(0, 50) : [],
    };
    for (const id of Object.keys(base.jobs)) {
      if (base.jobs[id].status === 'running') {
        base.jobs[id].status = 'interrupted';
        base.jobs[id].lastError = '守护器上次异常退出，任务运行被中断（已解除锁定）';
        logDaemon(`Recovered interrupted job state on startup: ${id}`);
      }
    }
    return base;
  }

  jobScheduleSignature(job) {
    return JSON.stringify({ enabled: job.enabled, schedule: job.schedule, runOnStart: job.runOnStart });
  }

  loadConfig(force = false, options = {}) {
    const persist = options.persist !== false;
    let mtimeMs = 0;
    try {
      const st = fs.statSync(JOBS_FILE);
      mtimeMs = st.mtimeMs;
      if (!force && mtimeMs === this.configMtimeMs) return { ok: true, changed: false };
      const rawText = fs.readFileSync(JOBS_FILE, 'utf8');
      const parsed = JSON.parse(rawText);
      const validated = validateConfig(parsed);
      this.config = validated;
      this.configMtimeMs = mtimeMs;
      this.lastConfigErrorKey = null;
      this.syncJobStatesWithConfig();
      if (persist) {
        this.persistState();
      }
      logDaemon(
        `Loaded jobs.json (${validated.managedJobs.length} managed jobs, ${validated.watchedWindowsTasks.length} watched Windows tasks, ${validated.watchedLaunchAgents.length} watched LaunchAgents).`
      );
      return { ok: true, changed: true };
    } catch (err) {
      const errKey = `${mtimeMs}:${err.message}`;
      if (this.lastConfigErrorKey !== errKey) {
        this.lastConfigErrorKey = errKey;
        logDaemon(`Rejected invalid jobs.json (keeping previous valid config): ${err.message}`);
        this.pushAlert({
          jobId: 'daemon:config',
          jobName: '自动化管家配置校验',
          source: 'daemon',
          severity: 'error',
          message: `jobs.json 校验失败，已保留上一版有效配置：${err.message}`,
        });
      }
      return { ok: false, error: err.message };
    }
  }

  syncJobStatesWithConfig() {
    const nowMs = Date.now();
    const activeIds = new Set();
    for (const job of this.config.managedJobs) {
      activeIds.add(job.id);
      const sig = this.jobScheduleSignature(job);
      const prevSig = this.prevJobSignatures.get(job.id);
      const sigChanged = prevSig !== sig;
      this.prevJobSignatures.set(job.id, sig);

      if (!this.state.jobs[job.id]) {
        this.state.jobs[job.id] = {
          status: job.enabled ? 'idle' : 'disabled',
          lastRunAt: null,
          lastFinishedAt: null,
          lastDurationMs: null,
          lastExitCode: null,
          lastSummary: '',
          lastError: '',
          nextRunAt: null,
          nextSlotKey: null,
          runCount: 0,
          failCount: 0,
          consecutiveFails: 0,
          lastDailySlot: null,
          recentRuns: [],
        };
      }
      const js = this.state.jobs[job.id];
      if (!job.enabled && js.status !== 'running') {
        js.status = 'disabled';
        js.nextRunAt = null;
        js.nextSlotKey = null;
      } else if (job.enabled && js.status === 'disabled') {
        js.status = 'idle';
      }
      // Only recompute nextRunAt when schedule/enabled changed or nextRunAt is unset
      if (job.enabled && js.status !== 'running' && (sigChanged || !js.nextRunAt)) {
        const next = computeNextRun(job, js, nowMs);
        js.nextRunAt = next.nextRunAt ? new Date(next.nextRunAt).toISOString() : null;
        js.nextSlotKey = next.nextSlotKey;
      }
    }
    for (const id of Object.keys(this.state.jobs)) {
      if (!activeIds.has(id)) {
        delete this.state.jobs[id];
        this.prevJobSignatures.delete(id);
      }
    }
    const activeWinTasks = new Set(this.config.watchedWindowsTasks.map((w) => w.taskName));
    for (const key of Object.keys(this.state.watchedTasks)) {
      if (!activeWinTasks.has(key)) {
        delete this.state.watchedTasks[key];
      }
    }
    const activeMacTasks = new Set(this.config.watchedLaunchAgents.map((w) => w.taskName));
    for (const key of Object.keys(this.state.watchedLaunchAgents)) {
      if (!activeMacTasks.has(key)) {
        delete this.state.watchedLaunchAgents[key];
      }
    }
  }

  persistState(options = {}) {
    const force = Boolean(options && options.force);
    const stamp = nowIso();
    this.lastHeartbeatAt = stamp;
    this.state.daemon = {
      pid: process.pid,
      instanceToken: this.instanceToken,
      pipePath: PIPE_PATH,
      startedAt: this.startedAt,
      heartbeatAt: stamp,
      version: VERSION,
      platform: process.platform,
      host: os.hostname(),
      hubDir: HUB_DIR,
      configPath: JOBS_FILE,
    };
    const fingerprint = computeStateFingerprint(this.state);
    if (!force && fingerprint === this.lastPersistedStateFingerprint) {
      return false;
    }
    try {
      atomicWriteJson(STATE_FILE, this.state);
      this.lastPersistedStateFingerprint = fingerprint;
      return true;
    } catch (err) {
      logDaemon(`persistState failed: ${err.message}`);
      return false;
    }
  }

  writeLockFile(nowMs = Date.now()) {
    const heartbeatAt = new Date(nowMs).toISOString();
    this.lastHeartbeatAt = heartbeatAt;
    try {
      atomicWriteJson(LOCK_FILE, {
        pid: process.pid,
        instanceToken: this.instanceToken,
        pipePath: PIPE_PATH,
        startedAt: this.startedAt,
        heartbeatAt,
        version: VERSION,
        hubDir: HUB_DIR,
      });
      this.lastHeartbeatWriteMs = nowMs;
      return true;
    } catch (err) {
      logDaemon(`writeLockFile failed: ${err.message}`);
      return false;
    }
  }

  maybeWriteHeartbeatFile(nowMs = Date.now()) {
    const intervalMs = getHeartbeatFileIntervalMs(this.config.settings);
    if (intervalMs <= 0) return false;
    if (nowMs - this.lastHeartbeatWriteMs < intervalMs) return false;
    return this.writeLockFile(nowMs);
  }

  pushAlert({ jobId, jobName, source, severity = 'error', message, stderrSnippet = '' }, options = {}) {
    const persist = options.persist !== false;
    const cleanMsg = normalizeTerminalOutput(message || '执行异常').replace(/\n+/g, ' ');
    const cleanStderr = normalizeTerminalOutput(stderrSnippet || '');
    const alert = {
      id: crypto.randomUUID(),
      jobId,
      jobName,
      source,
      severity,
      message: (cleanMsg || '执行异常').slice(0, 300),
      stderrSnippet: cleanStderr.slice(-800),
      createdAt: nowIso(),
      acknowledged: false,
    };
    this.state.alerts.unshift(alert);
    if (this.state.alerts.length > 50) {
      this.state.alerts = this.state.alerts.slice(0, 50);
    }
    const notifyEnabled =
      this.config.settings?.desktopNotifyOnError !== undefined
        ? Boolean(this.config.settings.desktopNotifyOnError)
        : this.config.settings?.windowsToastOnError !== false;
    if (notifyEnabled) {
      sendDesktopNotification(`自动化报错 · ${jobName}`, alert.message);
    }
    if (persist) {
      this.persistState();
    }
  }

  runJob(job, trigger = 'schedule') {
    if (this.runningJobs.has(job.id)) {
      const existingCtx = this.runningJobs.get(job.id);
      if (existingCtx && existingCtx.stuck) {
        return { ok: false, code: 'STUCK', message: `任务 ${job.id} 上次强杀未退出，已隔离等待进程结束` };
      }
      return { ok: false, code: 'ALREADY_RUNNING', message: `任务 ${job.id} 正在运行中` };
    }
    const js = this.state.jobs[job.id];
    if (!js) return { ok: false, code: 'NOT_FOUND', message: `任务 ${job.id} 不存在` };

    let logFile;
    try {
      logFile = safeResolveLogPath(job.id);
    } catch (err) {
      return { ok: false, code: 'INVALID_ID', message: err.message };
    }

    const startedMs = Date.now();
    const slotKey = trigger === 'schedule' ? js.nextSlotKey : null;
    const slotAtMs = trigger === 'schedule' && js.nextRunAt ? Date.parse(js.nextRunAt) : null;
    js.status = 'running';
    js.lastRunAt = new Date(startedMs).toISOString();
    js.lastError = '';
    if (slotKey && slotAtMs) {
      js.lastDailySlot = slotKey;
      js.lastDailySlotAtMs = Math.max(Number(js.lastDailySlotAtMs) || 0, slotAtMs);
    }
    this.persistState();

    const maxLogBytes = Number(this.config.settings?.maxLogBytes) || 262144;
    appendLog(logFile, `\n=== [${localStamp()}] START (${trigger}) job=${job.id} cmd=${job.command} ===\n`, maxLogBytes);

    let stdout = '';
    let stderr = '';
    const runCtx = {
      child: null,
      cancelled: false,
      timedOut: false,
      stuck: false,
      settled: false,
      slotKey,
      timeoutTimer: null,
      orphanTimer: null,
    };

    const settle = (exitCode) => {
      if (runCtx.settled) return;
      runCtx.settled = true;
      clearTimeout(runCtx.timeoutTimer);
      clearTimeout(runCtx.orphanTimer);
      this.runningJobs.delete(job.id);
      appendLog(
        logFile,
        `=== [${localStamp()}] END exit=${exitCode} cancelled=${runCtx.cancelled} timedOut=${runCtx.timedOut} duration=${Date.now() - startedMs}ms ===\n`,
        maxLogBytes
      );
      this.finishJob(job.id, startedMs, exitCode, stdout, stderr, runCtx.timedOut, runCtx.cancelled, trigger);
    };

    const cwd = job.cwd && fs.existsSync(job.cwd) ? job.cwd : HUB_DIR;
    const baseEnv = {
      ...process.env,
      CINDY_JOB_TIMEOUT_SEC: String(job.timeoutSec),
      ...(job.env || {}),
    };
    if (process.platform !== 'win32') {
      baseEnv.PATH = buildPosixPath(baseEnv.PATH);
    }
    let child;
    try {
      child = spawn(job.command, Array.isArray(job.args) ? job.args : [], {
        cwd,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: baseEnv,
      });
    } catch (spawnErr) {
      const msg = `启动失败: ${spawnErr.message}`;
      appendLog(logFile, `[SPAWN_ERROR] ${msg}\n`, maxLogBytes);
      stderr = msg;
      settle(-1);
      return { ok: true, jobId: job.id, started: false, error: msg };
    }

    runCtx.child = child;
    this.runningJobs.set(job.id, runCtx);

    const timeoutMs = Math.max(5, Number(job.timeoutSec) || 180) * 1000;
    runCtx.timeoutTimer = setTimeout(() => {
      if (runCtx.settled) return;
      runCtx.timedOut = true;
      appendLog(logFile, `[TIMEOUT] 超过 ${Math.round(timeoutMs / 1000)} 秒，终止进程 PID=${child.pid}\n`, maxLogBytes);
      killProcessTree(child.pid);
      runCtx.orphanTimer = setTimeout(() => {
        if (runCtx.settled) return;
        if (isPidAlive(child.pid)) {
          // Process survived kill: keep running lock isolated and alert loudly
          runCtx.stuck = true;
          js.status = 'error';
          js.lastError = `超时强杀失败：PID ${child.pid} 仍在存活，已隔离阻止重复启动`;
          this.pushAlert({
            jobId: job.id,
            jobName: job.name || job.id,
            source: 'managed',
            severity: 'error',
            message: js.lastError,
          });
          return;
        }
        stderr = `${stderr}\n[ORPHAN_CLOSED] 进程已退出但关闭事件延迟，已安全释放锁`.trim();
        settle(-2);
      }, 10000);
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stdout = (stdout + s).slice(-16384);
      appendLog(logFile, s, maxLogBytes);
    });

    child.stderr?.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stderr = (stderr + s).slice(-16384);
      appendLog(logFile, s, maxLogBytes);
    });

    child.on('error', (err) => {
      stderr = (stderr + `\n${err.message}`).slice(-16384);
      appendLog(logFile, `[PROCESS_ERROR] ${err.message}\n`, maxLogBytes);
      settle(-1);
    });

    child.on('close', (code) => {
      const exitCode = runCtx.timedOut ? -2 : (typeof code === 'number' ? code : -1);
      settle(exitCode);
    });

    return { ok: true, jobId: job.id, pid: child.pid, startedAt: js.lastRunAt };
  }

  stopJob(jobId) {
    const runCtx = this.runningJobs.get(jobId);
    if (!runCtx || runCtx.settled) {
      return { ok: false, code: 'NOT_RUNNING', message: `任务 ${jobId} 当前未在运行` };
    }
    runCtx.cancelled = true;
    const targetPid = runCtx.child?.pid;
    logDaemon(`User requested stop for running job ${jobId} (PID=${targetPid})`);
    killProcessTree(targetPid);
    clearTimeout(runCtx.orphanTimer);
    runCtx.orphanTimer = setTimeout(() => {
      if (runCtx.settled) return;
      if (isPidAlive(targetPid)) {
        runCtx.stuck = true;
        const js = this.state.jobs[jobId];
        if (js) {
          js.status = 'error';
          js.lastError = `停止失败：PID ${targetPid} 仍在运行，已隔离阻止重复启动`;
        }
        this.pushAlert({
          jobId,
          jobName: jobId,
          source: 'managed',
          severity: 'error',
          message: `手动停止任务 ${jobId} 失败：PID ${targetPid} 仍存活，请手动结束进程`,
        });
        return;
      }
      runCtx.settled = true;
      clearTimeout(runCtx.timeoutTimer);
      this.runningJobs.delete(jobId);
      this.finishJob(jobId, Date.now(), -3, '', '用户手动停止（进程已确认退出）', false, true, 'manual');
    }, 8000);
    return { ok: true, jobId, stopping: true };
  }

  finishJob(jobId, startedMs, exitCode, stdout, stderr, timedOut, cancelled, trigger) {
    const latestJob = this.config.managedJobs.find((j) => j.id === jobId);
    const js = this.state.jobs[jobId];
    if (!js) return;

    const finishedMs = Date.now();
    const durationMs = finishedMs - startedMs;
    const ok = exitCode === 0 && !timedOut && !cancelled;
    const summary = cancelled
      ? '已手动停止'
      : summarizeOutput(stdout, stderr) || (ok ? '执行成功' : `退出码 ${exitCode}`);

    const enabled = latestJob ? latestJob.enabled : false;
    if (cancelled) {
      js.status = enabled ? 'idle' : 'disabled';
      js.lastError = '';
    } else {
      js.status = enabled ? (ok ? 'ok' : 'error') : 'disabled';
    }
    js.lastFinishedAt = new Date(finishedMs).toISOString();
    js.lastDurationMs = durationMs;
    js.lastExitCode = exitCode;
    js.lastSummary = summary;
    js.runCount = (js.runCount || 0) + 1;

    if (ok || cancelled) {
      js.lastError = '';
      if (ok) js.consecutiveFails = 0;
    } else {
      const errMsg = timedOut
        ? `执行超时（>${(latestJob && latestJob.timeoutSec) || 180}s）`
        : summarizeOutput('', stderr) || summary || `退出码 ${exitCode}`;
      js.lastError = errMsg;
      js.failCount = (js.failCount || 0) + 1;
      js.consecutiveFails = (js.consecutiveFails || 0) + 1;
      this.pushAlert(
        {
          jobId,
          jobName: (latestJob && latestJob.name) || jobId,
          source: 'managed',
          severity: 'error',
          message: errMsg,
          stderrSnippet: normalizeTerminalOutput(stderr).slice(-800),
        },
        { persist: false }
      );
    }

    js.recentRuns = Array.isArray(js.recentRuns) ? js.recentRuns : [];
    js.recentRuns.unshift({
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: js.lastFinishedAt,
      durationMs,
      exitCode,
      ok,
      cancelled,
      trigger,
      summary,
    });
    if (js.recentRuns.length > 15) {
      js.recentRuns = js.recentRuns.slice(0, 15);
    }

    if (latestJob && latestJob.enabled) {
      const next = computeNextRun(latestJob, js, finishedMs);
      js.nextRunAt = next.nextRunAt ? new Date(next.nextRunAt).toISOString() : null;
      js.nextSlotKey = next.nextSlotKey;
    } else {
      js.nextRunAt = null;
      js.nextSlotKey = null;
    }
    this.persistState();
  }

  pollSystemTasks(force = false) {
    if (process.platform === 'win32') {
      return this.pollWindowsTasks(force);
    }
    if (process.platform === 'darwin') {
      return this.pollMacLaunchAgents(force);
    }
    return Promise.resolve({ ok: true, skipped: true });
  }

  async pollMacLaunchAgents(force = false) {
    if (process.platform !== 'darwin') return { ok: true, skipped: true };
    if (this.pollingWinTasks) return { ok: false, code: 'BUSY', message: '正在采集中' };
    const intervalMs =
      Math.max(
        15,
        Number(this.config.settings?.watchSystemTasksIntervalSec ?? this.config.settings?.watchWindowsTasksIntervalSec) || 60
      ) * 1000;
    if (!force && Date.now() - this.lastWinTaskPollMs < intervalMs) {
      return { ok: true, skipped: true };
    }

    const list = this.config.watchedLaunchAgents || [];
    if (list.length === 0) return { ok: true, count: 0 };

    this.pollingWinTasks = true;
    this.lastWinTaskPollMs = Date.now();
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;

    try {
      const polledAt = nowIso();
      for (const cfg of list) {
        const domainTarget = cfg.domain === 'system' ? `system/${cfg.taskName}` : `gui/${uid}/${cfg.taskName}`;
        const prev = this.state.watchedLaunchAgents[cfg.taskName] || null;
        let info = { exists: false };

        try {
          const res = await execFileSimple('launchctl', ['print', domainTarget], 8000);
          if (res.code === 0) {
            info = parseLaunchctlPrint(res.stdout);
          } else {
            info = { exists: false };
          }
        } catch (err) {
          this.state.watchedLaunchAgents[cfg.taskName] = {
            ...(prev || {}),
            taskName: cfg.taskName,
            label: cfg.label || cfg.taskName,
            description: cfg.description || '',
            plistPath: cfg.plistPath || '',
            scriptPath: cfg.scriptPath || '',
            domain: cfg.domain || 'gui',
            exists: true,
            state: 'Unknown',
            ok: false,
            stale: true,
            pollError: err.message,
            resultText: `采集失败：${err.message}`,
            polledAt,
          };
          continue;
        }

        const resolvedPlist =
          info.path ||
          expandHomePath(cfg.plistPath) ||
          (cfg.domain === 'system'
            ? path.join('/Library/LaunchDaemons', `${cfg.taskName}.plist`)
            : path.join(os.homedir(), 'Library', 'LaunchAgents', `${cfg.taskName}.plist`));
        const plistObj = await readPlistJson(resolvedPlist);
        const triggers = formatLaunchdTriggers(plistObj) || (info.properties ? info.properties : '-');
        const scriptFromPlist =
          Array.isArray(plistObj?.ProgramArguments) && plistObj.ProgramArguments.length > 0
            ? plistObj.ProgramArguments.join(' ')
            : (plistObj?.Program || info.program || '');

        if (!info.exists) {
          const plistExists = Boolean(resolvedPlist && fs.existsSync(resolvedPlist));
          const missingRec = {
            taskName: cfg.taskName,
            label: cfg.label || cfg.taskName,
            description: cfg.description || '',
            plistPath: resolvedPlist,
            scriptPath: cfg.scriptPath || scriptFromPlist,
            domain: cfg.domain || 'gui',
            exists: false,
            state: plistExists ? 'Unloaded' : 'Missing',
            runLevel: cfg.domain === 'system' ? 'LaunchDaemon (system)' : `LaunchAgent (gui/${uid})`,
            userId: cfg.domain === 'system' ? 'root' : os.userInfo().username,
            triggers,
            ok: false,
            stale: false,
            resultText: plistExists ? 'plist 存在但未加载到 launchd' : '未在 launchd 中找到该任务',
            polledAt,
          };
          this.state.watchedLaunchAgents[cfg.taskName] = missingRec;
          if (cfg.alertOnError !== false && (!prev || prev.exists !== false)) {
            this.pushAlert({
              jobId: `mac:${cfg.taskName}`,
              jobName: missingRec.label,
              source: 'launchd-task',
              severity: 'error',
              message: `监控中的 macOS 系统任务 ${cfg.taskName} 未加载或不存在`,
            });
          }
          continue;
        }

        const resInfo = translateLaunchdResult(info);
        const statusKey = `${info.state}:${info.lastExitCode}:${info.runs}`;
        const prevAlertedKey = prev ? prev.lastAlertedStatusKey || null : null;
        const shouldAlert =
          cfg.alertOnError !== false &&
          !resInfo.ok &&
          statusKey !== prevAlertedKey;

        const nextRec = {
          taskName: cfg.taskName,
          label: cfg.label || cfg.taskName,
          description: cfg.description || '',
          plistPath: resolvedPlist,
          scriptPath: cfg.scriptPath || scriptFromPlist,
          domain: cfg.domain || 'gui',
          exists: true,
          state: info.state,
          pid: info.pid,
          runs: info.runs,
          runLevel: `${info.type || 'LaunchAgent'} (${cfg.domain === 'system' ? 'system' : `gui/${uid}`})`,
          userId: cfg.domain === 'system' ? 'root' : os.userInfo().username,
          triggers,
          lastRunAt: null,
          nextRunAt: null,
          lastTaskResult: info.lastExitCode,
          ok: resInfo.ok,
          stale: false,
          resultText: resInfo.text,
          lastAlertedStatusKey: shouldAlert ? statusKey : (resInfo.ok ? null : prevAlertedKey),
          polledAt,
        };
        this.state.watchedLaunchAgents[cfg.taskName] = nextRec;

        if (shouldAlert) {
          this.pushAlert({
            jobId: `mac:${cfg.taskName}`,
            jobName: nextRec.label,
            source: 'launchd-task',
            severity: 'error',
            message: `macOS 系统任务 ${cfg.taskName} 状态异常：${nextRec.resultText}`,
          });
        }
      }
      this.persistState();
      return { ok: true, count: list.length };
    } finally {
      this.pollingWinTasks = false;
    }
  }

  pollWindowsTasks(force = false) {
    if (process.platform !== 'win32') return Promise.resolve({ ok: true, skipped: true });
    if (this.pollingWinTasks) return Promise.resolve({ ok: false, code: 'BUSY', message: '正在采集中' });
    const intervalMs =
      Math.max(
        15,
        Number(this.config.settings?.watchSystemTasksIntervalSec ?? this.config.settings?.watchWindowsTasksIntervalSec) || 60
      ) * 1000;
    if (!force && Date.now() - this.lastWinTaskPollMs < intervalMs) {
      return Promise.resolve({ ok: true, skipped: true });
    }

    const list = this.config.watchedWindowsTasks || [];
    if (list.length === 0) return Promise.resolve({ ok: true, count: 0 });

    this.pollingWinTasks = true;
    this.lastWinTaskPollMs = Date.now();

    return new Promise((resolve) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', STATIC_POLL_TASKS_PS],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
      );

      let stdout = '';
      let stderr = '';
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        killProcessTree(child.pid);
        finishPoll(new Error('Windows 任务轮询超时 (25s)'));
      }, 25000);

      const finishPoll = (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.pollingWinTasks = false;
        if (err) {
          logDaemon(`pollWindowsTasks failed: ${err.message}`);
          for (const cfg of list) {
            if (this.state.watchedTasks[cfg.taskName]) {
              this.state.watchedTasks[cfg.taskName].stale = true;
              this.state.watchedTasks[cfg.taskName].pollError = err.message;
            } else {
              this.state.watchedTasks[cfg.taskName] = {
                taskName: cfg.taskName,
                label: cfg.label || cfg.taskName,
                description: cfg.description || '',
                scriptPath: cfg.scriptPath || '',
                exists: true,
                state: 'Unknown',
                ok: false,
                stale: true,
                pollError: err.message,
                resultText: `采集失败：${err.message}`,
              };
            }
          }
          if (Date.now() - this.lastWinPollErrorAlertAt > 300000) {
            this.lastWinPollErrorAlertAt = Date.now();
            this.pushAlert({
              jobId: 'daemon:windows-poll',
              jobName: '系统计划任务采集',
              source: 'daemon',
              severity: 'error',
              message: `Windows 计划任务状态采集失败：${err.message}`,
            });
          }
          this.persistState();
          resolve({ ok: false, error: err.message });
          return;
        }
        resolve({ ok: true, count: list.length });
      };

      child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
      child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
      child.on('error', (err) => finishPoll(err));

      child.on('close', (code) => {
        if (done) return;
        if (code !== 0) {
          finishPoll(new Error(`PowerShell exit ${code}: ${stderr.trim().slice(0, 200)}`));
          return;
        }
        try {
          const raw = stdout.trim();
          const parsed = raw ? JSON.parse(raw) : [];
          const rows = Array.isArray(parsed) ? parsed : [parsed];
          const polledAt = nowIso();

          for (const cfg of list) {
            const row = rows.find((r) => r.taskName === cfg.taskName);
            const prev = this.state.watchedTasks[cfg.taskName] || null;

            if (!row || !row.exists) {
              const missingRec = {
                taskName: cfg.taskName,
                label: cfg.label || cfg.taskName,
                description: cfg.description || '',
                scriptPath: cfg.scriptPath || '',
                exists: false,
                state: 'Missing',
                ok: false,
                stale: false,
                resultText: '未在 Windows 计划任务中找到',
                polledAt,
              };
              this.state.watchedTasks[cfg.taskName] = missingRec;
              if (cfg.alertOnError !== false && (!prev || prev.exists !== false)) {
                this.pushAlert({
                  jobId: `win:${cfg.taskName}`,
                  jobName: missingRec.label,
                  source: 'windows-task',
                  severity: 'error',
                  message: `监控中的 Windows 计划任务 ${cfg.taskName} 不存在或已被删除`,
                });
              }
              continue;
            }

            const resInfo = translateWinTaskResult(row.lastTaskResult, row.state);
            const statusKey = `${row.state}:${row.lastTaskResult}:${row.lastRunAt || 'none'}`;
            const prevAlertedKey = prev ? prev.lastAlertedStatusKey || null : null;
            const shouldAlert =
              cfg.alertOnError !== false &&
              !resInfo.ok &&
              statusKey !== prevAlertedKey;

            const nextRec = {
              taskName: cfg.taskName,
              label: cfg.label || cfg.taskName,
              description: cfg.description || '',
              scriptPath: cfg.scriptPath || '',
              exists: true,
              state: row.state,
              runLevel: row.runLevel,
              userId: row.userId,
              triggers: row.triggers,
              lastRunAt: row.lastRunAt,
              nextRunAt: row.nextRunAt,
              lastTaskResult: row.lastTaskResult,
              ok: resInfo.ok,
              stale: false,
              resultText: resInfo.text,
              lastAlertedStatusKey: shouldAlert ? statusKey : (resInfo.ok ? null : prevAlertedKey),
              polledAt,
            };
            this.state.watchedTasks[cfg.taskName] = nextRec;

            if (shouldAlert) {
              this.pushAlert({
                jobId: `win:${cfg.taskName}`,
                jobName: nextRec.label,
                source: 'windows-task',
                severity: 'error',
                message: `Windows 计划任务 ${cfg.taskName} 状态异常：${nextRec.resultText}`,
              });
            }
          }
          this.persistState();
          finishPoll(null);
        } catch (parseErr) {
          finishPoll(parseErr);
        }
      });

      try {
        child.stdin.end(JSON.stringify(list.map((t) => t.taskName)), 'utf8');
      } catch (writeErr) {
        finishPoll(writeErr);
      }
    });
  }

  // Sole writer for jobs.json mutations via IPC; saves previous valid config to jobs.json.bak before writing
  mutateConfig(mutator) {
    let parsed;
    let prevValid;
    try {
      parsed = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8'));
      prevValid = validateConfig(parsed);
    } catch (err) {
      throw new Error(`现有 jobs.json 损坏，已拒绝覆写以防止配置丢失：${err.message}`);
    }
    const result = mutator(parsed);
    const validated = validateConfig(parsed);
    try {
      atomicWriteJson(JOBS_BACKUP, prevValid);
    } catch {
      // non-fatal
    }
    atomicWriteJson(JOBS_FILE, validated);
    this.loadConfig(true, { persist: false });
    this.persistState();
    return result;
  }

  async handleIpcCommand(req) {
    const action = req && req.action;
    const params = (req && req.params) || {};
    switch (action) {
      case 'ping':
        return {
          ok: true,
          pid: process.pid,
          instanceToken: this.instanceToken,
          startedAt: this.startedAt,
          heartbeatAt: nowIso(),
          heartbeatFileIntervalSec: Math.round(getHeartbeatFileIntervalMs(this.config.settings) / 1000),
          version: VERSION,
          platform: process.platform,
          hubDir: HUB_DIR,
        };
      case 'overview': {
        const winTasks = this.config.watchedWindowsTasks.map((w) => ({
          ...w,
          runtime: this.state.watchedTasks[w.taskName] || {
            taskName: w.taskName,
            label: w.label,
            exists: true,
            state: 'Pending',
            ok: true,
            stale: false,
            resultText: '等待首次采集',
          },
        }));
        const macTasks = this.config.watchedLaunchAgents.map((w) => ({
          ...w,
          runtime: this.state.watchedLaunchAgents[w.taskName] || {
            taskName: w.taskName,
            label: w.label,
            exists: true,
            state: 'Pending',
            ok: true,
            stale: false,
            resultText: '等待首次采集',
          },
        }));
        return {
          ok: true,
          platform: process.platform,
          capturedAt: nowIso(),
          daemon: {
            running: true,
            pid: process.pid,
            startedAt: this.startedAt,
            heartbeatAt: nowIso(),
            version: VERSION,
            platform: process.platform,
            hubDir: HUB_DIR,
            daemonInstalled: true,
          },
          settings: this.config.settings || {},
          managedJobs: this.config.managedJobs.map((j) => ({
            ...sanitizeJobForDto(j),
            runtime: this.state.jobs[j.id] || null,
          })),
          watchedWindowsTasks: winTasks,
          watchedLaunchAgents: macTasks,
          watchedSystemTasks: process.platform === 'darwin' ? macTasks : winTasks,
          alerts: this.state.alerts,
          unreadAlertCount: this.state.alerts.filter((a) => !a.acknowledged).length,
        };
      }
      case 'run_now': {
        this.loadConfig(false);
        const job = this.config.managedJobs.find((j) => j.id === params.jobId);
        if (!job) return { ok: false, code: 'NOT_FOUND', message: `任务不存在：${params.jobId}` };
        return this.runJob(job, 'manual');
      }
      case 'stop_job':
        return this.stopJob(String(params.jobId || ''));
      case 'save_job': {
        const input = params.job;
        const mode = params.mode || 'upsert'; // 'create' | 'update' | 'upsert'
        if (!input || typeof input !== 'object') throw new Error('Job payload is required.');
        const rawId = typeof input.id === 'string' ? input.id : '';
        if (rawId !== rawId.trim() || !isValidJobId(rawId)) {
          throw new Error('任务 ID 不合法：仅允许小写字母、数字、- 和 _，不能含首尾空格或大写，且不可使用保留名。');
        }
        const id = rawId;
        return this.mutateConfig((cfg) => {
          const idx = cfg.managedJobs.findIndex((j) => j.id === id);
          if (mode === 'create' && idx >= 0) {
            throw new Error(`任务 ID "${id}" 已存在，禁止覆盖；请更换新 ID 或使用编辑模式。`);
          }
          if (mode === 'update' && idx < 0) {
            throw new Error(`任务 ID "${id}" 不存在。`);
          }
          const existing = idx >= 0 ? cfg.managedJobs[idx] : {};
          const mergedSchedule = { ...(input.schedule || {}) };
          // Preserve weekdays and catchUpWindowSec when editing daily jobs if UI did not overwrite them
          if (mergedSchedule.type === 'daily' && existing.schedule?.type === 'daily') {
            if (mergedSchedule.weekdays === undefined && existing.schedule.weekdays) {
              mergedSchedule.weekdays = existing.schedule.weekdays;
            }
            if (mergedSchedule.catchUpWindowSec === undefined && existing.schedule.catchUpWindowSec !== undefined) {
              mergedSchedule.catchUpWindowSec = existing.schedule.catchUpWindowSec;
            }
          }
          const nextJob = {
            ...existing,
            id,
            name: String(input.name || '').trim(),
            description: String(input.description || '').trim(),
            category: input.category !== undefined ? String(input.category).trim() : (existing.category || 'script'),
            enabled: input.enabled !== false,
            schedule: mergedSchedule,
            runOnStart: Boolean(input.runOnStart),
            command: String(input.command || '').trim(),
            args: Array.isArray(input.args) ? input.args.map(String) : [],
            cwd: String(input.cwd || '').trim(),
            timeoutSec: Math.max(5, Math.min(7200, Math.round(Number(input.timeoutSec) || 180))),
            quietSuccess: input.quietSuccess !== undefined ? Boolean(input.quietSuccess) : Boolean(existing.quietSuccess),
          };
          if (idx >= 0) cfg.managedJobs[idx] = nextJob;
          else cfg.managedJobs.push(nextJob);
          return { ok: true, job: sanitizeJobForDto(nextJob) };
        });
      }
      case 'toggle_job': {
        const jobId = String(params.jobId || '').trim();
        return this.mutateConfig((cfg) => {
          const job = cfg.managedJobs.find((j) => j.id === jobId);
          if (!job) throw new Error(`任务不存在：${jobId}`);
          job.enabled = typeof params.enabled === 'boolean' ? params.enabled : !job.enabled;
          return { ok: true, jobId, enabled: job.enabled };
        });
      }
      case 'delete_job': {
        const jobId = String(params.jobId || '').trim();
        if (this.runningJobs.has(jobId)) {
          throw new Error(`任务 "${jobId}" 正在运行或处于隔离状态，请先停止并等待退出后再删除。`);
        }
        return this.mutateConfig((cfg) => {
          const before = cfg.managedJobs.length;
          cfg.managedJobs = cfg.managedJobs.filter((j) => j.id !== jobId);
          if (cfg.managedJobs.length === before) throw new Error(`任务不存在：${jobId}`);
          return { ok: true, deletedJobId: jobId };
        });
      }
      case 'ack_alerts': {
        const ids = Array.isArray(params.ids) ? params.ids.map(String) : null;
        if (!ids || ids.length === 0) {
          return { ok: true, ackedCount: 0, remainingUnread: this.state.alerts.filter((a) => !a.acknowledged).length };
        }
        const idSet = new Set(ids);
        let ackedCount = 0;
        for (const a of this.state.alerts) {
          if (!a.acknowledged && idSet.has(a.id)) {
            a.acknowledged = true;
            ackedCount++;
          }
        }
        if (ackedCount > 0) {
          this.persistState();
        }
        return {
          ok: true,
          ackedCount,
          remainingUnread: this.state.alerts.filter((a) => !a.acknowledged).length,
        };
      }
      case 'refresh_windows_tasks':
      case 'refresh_system_tasks':
        return await this.pollSystemTasks(true);
      case 'reload':
        return this.loadConfig(true);
      default:
        return { ok: false, code: 'UNKNOWN_ACTION', message: `Unknown IPC action: ${action}` };
    }
  }

  startIpcServer() {
    const createServerInstance = () =>
      net.createServer((socket) => {
        let buf = '';
        socket.setEncoding('utf8');
        socket.setTimeout(IPC_SOCKET_IDLE_MS, () => {
          try { socket.destroy(); } catch {}
        });
        socket.on('data', async (chunk) => {
          buf += chunk;
          if (Buffer.byteLength(buf, 'utf8') > MAX_IPC_LINE_BYTES) {
            try {
              socket.end(JSON.stringify({ ok: false, error: 'IPC payload exceeds 256 KB limit' }) + '\n');
            } catch {}
            socket.destroy();
            return;
          }
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            let req;
            try {
              req = JSON.parse(line);
            } catch {
              socket.write(JSON.stringify({ ok: false, error: 'Invalid JSON' }) + '\n');
              continue;
            }
            try {
              const res = await this.handleIpcCommand(req);
              socket.write(JSON.stringify({ id: req.id, ok: true, result: res }) + '\n');
            } catch (err) {
              socket.write(
                JSON.stringify({
                  id: req.id,
                  ok: false,
                  error: err && err.message ? err.message : String(err),
                }) + '\n'
              );
            }
          }
        });
        socket.on('error', () => {});
      });

    if (process.platform === 'win32') {
      return new Promise((resolve, reject) => {
        const server = createServerInstance();
        server.on('error', (err) => {
          if (err && err.code === 'EADDRINUSE') {
            logDaemon(`Exclusive pipe ${PIPE_PATH} already owned by another daemon instance; exiting cleanly.`);
            process.exit(0);
          }
          reject(err);
        });
        server.listen({ path: PIPE_PATH, exclusive: true }, () => {
          this.ipcServer = server;
          resolve();
        });
      });
    }

    // POSIX (macOS / Linux): guard socket probe + stale unlink + bind with an atomic init lock
    const initLockPath = `${PIPE_PATH}.initlock`;
    fs.mkdirSync(path.dirname(PIPE_PATH), { recursive: true });
    return withSocketInitLock(initLockPath, async () => {
      let stat = null;
      try {
        stat = fs.lstatSync(PIPE_PATH);
      } catch {
        stat = null;
      }
      if (stat) {
        if (!stat.isSocket()) {
          throw new Error(`IPC path exists and is not a Unix domain socket: ${PIPE_PATH}`);
        }
        const probe = await probeUnixSocketAlive(PIPE_PATH, 1500);
        if (probe.alive) {
          logDaemon(`Unix socket ${PIPE_PATH} already owned by another live daemon instance; exiting cleanly.`);
          return { alreadyRunning: true };
        }
        try {
          fs.unlinkSync(PIPE_PATH);
          logDaemon(`Removed stale Unix socket ${PIPE_PATH} (probe=${probe.code || 'dead'}).`);
        } catch (unlinkErr) {
          if (unlinkErr && unlinkErr.code !== 'ENOENT') throw unlinkErr;
        }
      }

      return await new Promise((resolve, reject) => {
        const server = createServerInstance();
        server.on('error', (err) => {
          if (err && err.code === 'EADDRINUSE') {
            logDaemon(`Unix socket ${PIPE_PATH} already in use; exiting cleanly.`);
            resolve({ alreadyRunning: true });
            return;
          }
          reject(err);
        });
        server.listen(PIPE_PATH, () => {
          try {
            fs.chmodSync(PIPE_PATH, 0o600);
          } catch {
            // best-effort permission tightening
          }
          this.ipcServer = server;
          this.ownedUnixSocket = true;
          resolve({ alreadyRunning: false });
        });
      });
    }).then((res) => {
      if (res && res.alreadyRunning) {
        process.exit(0);
      }
    });
  }

  applyStartupGraceSchedule() {
    const graceMs = getStartupGraceMs(this.config.settings);
    if (graceMs <= 0) return;
    const nowMs = Date.now();
    const earliestMs = this.startedAtMs + graceMs;
    let dueIndex = 0;

    for (const job of this.config.managedJobs) {
      if (!job.enabled || job.schedule?.type === 'manual') continue;
      const js = this.state.jobs[job.id];
      if (!js || js.status === 'running') continue;
      if (!js.nextRunAt) {
        const next = computeNextRun(job, js, nowMs);
        js.nextRunAt = next.nextRunAt ? new Date(next.nextRunAt).toISOString() : null;
        js.nextSlotKey = next.nextSlotKey;
      }
      if (!js.nextRunAt) continue;
      const scheduledMs = Date.parse(js.nextRunAt);
      if (!Number.isFinite(scheduledMs) || scheduledMs >= earliestMs) continue;

      if (job.schedule?.type === 'daily') {
        const catchUpMs = Math.max(60, Number(job.schedule.catchUpWindowSec ?? 300)) * 1000;
        if (earliestMs - scheduledMs > catchUpMs) {
          // Expired daily slot beyond catch-up window: advance watermark instead of deferring an outdated slot
          js.lastDailySlotAtMs = Math.max(Number(js.lastDailySlotAtMs) || 0, scheduledMs);
          const next = computeNextRun(job, js, earliestMs);
          js.nextRunAt = next.nextRunAt ? new Date(next.nextRunAt).toISOString() : null;
          js.nextSlotKey = next.nextSlotKey;
          continue;
        }
      }

      js.nextRunAt = new Date(earliestMs + dueIndex * STARTUP_STAGGER_MS).toISOString();
      dueIndex++;
    }

    if (dueIndex > 0) {
      logDaemon(
        `Deferred ${dueIndex} startup-due job(s) by ${Math.round(graceMs / 1000)}s startup grace window (${Math.round(STARTUP_STAGGER_MS / 1000)}s stagger).`
      );
    }
  }

  tick() {
    const cfgRes = this.loadConfig(false, { persist: false });
    let stateMutated = Boolean(cfgRes && cfgRes.changed);

    const nowMs = Date.now();
    this.lastHeartbeatAt = new Date(nowMs).toISOString();
    const graceEndMs = this.startedAtMs + getStartupGraceMs(this.config.settings);
    const inStartupGrace = nowMs < graceEndMs;

    for (const job of this.config.managedJobs) {
      if (!job.enabled) continue;
      const js = this.state.jobs[job.id];
      if (!js || js.status === 'running') continue;
      if (!js.nextRunAt) {
        const next = computeNextRun(job, js, nowMs);
        const nextIso = next.nextRunAt ? new Date(next.nextRunAt).toISOString() : null;
        if (js.nextRunAt !== nextIso || js.nextSlotKey !== next.nextSlotKey) {
          js.nextRunAt = nextIso;
          js.nextSlotKey = next.nextSlotKey;
          stateMutated = true;
        }
      }
      if (inStartupGrace) continue;
      if (js.nextRunAt && nowMs >= Date.parse(js.nextRunAt)) {
        if (job.schedule?.type === 'daily') {
          const slotMs = Date.parse(js.nextRunAt);
          const catchUpMs = Math.max(60, Number(job.schedule.catchUpWindowSec ?? 300)) * 1000;
          if (nowMs - slotMs > catchUpMs) {
            // Missed daily slot beyond catch-up window (e.g., long system sleep): advance watermark and skip
            js.lastDailySlotAtMs = Math.max(Number(js.lastDailySlotAtMs) || 0, slotMs);
            const next = computeNextRun(job, js, nowMs);
            js.nextRunAt = next.nextRunAt ? new Date(next.nextRunAt).toISOString() : null;
            js.nextSlotKey = next.nextSlotKey;
            stateMutated = true;
            logDaemon(`Skipped expired daily slot for ${job.id} (missed by ${Math.round((nowMs - slotMs) / 1000)}s > catchUpWindow).`);
            continue;
          }
        }
        this.runJob(job, 'schedule');
      }
    }

    if (stateMutated) {
      this.persistState();
    }
    this.pollSystemTasks(false);
    this.maybeWriteHeartbeatFile(nowMs);
  }

  cleanupLockIfOwned() {
    try {
      const lock = readJsonSafe(LOCK_FILE, null);
      if (lock && lock.instanceToken === this.instanceToken) {
        fs.unlinkSync(LOCK_FILE);
      }
    } catch {
      // ignore
    }
    if (this.ownedUnixSocket && process.platform !== 'win32') {
      try {
        const st = fs.lstatSync(PIPE_PATH);
        if (st.isSocket()) {
          fs.unlinkSync(PIPE_PATH);
        }
      } catch {
        // ignore
      }
    }
  }

  async start() {
    // OS-level exclusive Named Pipe (Windows) or locked Unix socket (macOS/Linux) guarantees single instance
    await this.startIpcServer();
    this.loadConfig(true, { persist: false });
    this.applyStartupGraceSchedule();
    this.persistState({ force: true });
    this.writeLockFile();
    const heartbeatIntervalSec = Math.round(getHeartbeatFileIntervalMs(this.config.settings) / 1000);
    const tickIntervalMs = getTickIntervalMs();
    logDaemon(
      `Automation Hub daemon v${VERSION} started (pid=${process.pid}, platform=${process.platform}, pipe=${PIPE_PATH}, heartbeatFile=${heartbeatIntervalSec > 0 ? `${heartbeatIntervalSec}s` : 'disabled/ipc-only'}).`
    );

    this.pollSystemTasks(true);
    this.tick();

    setInterval(() => {
      try {
        this.tick();
      } catch (err) {
        logDaemon(`tick error: ${err.stack || err.message}`);
      }
    }, tickIntervalMs);

    const shutdown = (sig) => {
      if (this.shuttingDown) return;
      this.shuttingDown = true;
      logDaemon(`Received ${sig}, shutting down daemon.`);
      for (const [jobId, runCtx] of this.runningJobs.entries()) {
        logDaemon(`Terminating active job ${jobId} (pid=${runCtx.child?.pid}).`);
        killProcessTree(runCtx.child?.pid);
      }
      this.persistState();
      try { this.ipcServer?.close(); } catch {}
      this.cleanupLockIfOwned();
      process.exit(0);
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  }
}

function normalizePathForCompare(p) {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // ignore if path cannot be realpathed
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  normalizePathForCompare(process.argv[1]) === normalizePathForCompare(fileURLToPath(import.meta.url));
if (isDirectRun) {
  new AutomationDaemon().start().catch((err) => {
    logDaemon(`Fatal daemon startup error: ${err.stack || err.message}`);
    process.exit(1);
  });
}
