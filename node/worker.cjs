const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { spawn, execFileSync } = require('node:child_process');

const DEFAULT_HUB_DIR = path.resolve(
  process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'cindy-automation-hub')
    : path.join(os.homedir(), 'Documents', 'cindy', 'local-pc', 'automation-hub')
);
const HUB_DIR = path.resolve(process.env.CINDY_AUTOMATION_HUB_DIR || DEFAULT_HUB_DIR);
const JOBS_FILE = path.join(HUB_DIR, 'jobs.json');
const STATE_FILE = path.join(HUB_DIR, 'state.json');
const LOGS_DIR = path.join(HUB_DIR, 'logs');
const CLEANUP_CONFIG_FILE = path.join(HUB_DIR, 'cleanup-config.json');
const SCHEDULE_ARCHIVE_DIR =
  process.platform === 'darwin'
    ? path.join(HUB_DIR, 'schedule-archive')
    : path.join(os.homedir(), 'Documents', 'cindy', 'local-pc', 'logs', 'schedule-archive');
const DAEMON_SCRIPT = path.join(HUB_DIR, 'daemon.mjs');
const LAUNCHER_VBS = path.join(HUB_DIR, 'launch-daemon.vbs');
const LAUNCHER_SH = path.join(HUB_DIR, 'launch-daemon.sh');
const DEFAULT_LAUNCHD_LABEL = process.env.CINDY_AUTOMATION_HUB_LAUNCHD_LABEL || 'com.cindy.automation-hub';

function resolvePipePath(hubDir, platform = process.platform, env = process.env) {
  if (env && env.CINDY_AUTOMATION_HUB_PIPE) {
    return env.CINDY_AUTOMATION_HUB_PIPE;
  }
  const resolved = path.resolve(hubDir);
  const hash = crypto.createHash('sha256').update(resolved.toLowerCase()).digest('hex').slice(0, 12);
  if (platform === 'win32') {
    return `\\\\.\\pipe\\cindy-automation-hub-${hash}`;
  }
  const localSock = path.join(resolved, 'daemon.sock');
  // macOS sockaddr_un.sun_path max is 104 bytes (103 + NUL)
  if (Buffer.byteLength(localSock, 'utf8') <= 96) {
    return localSock;
  }
  const tmpSock = path.join(os.tmpdir(), `cindy-hub-${hash}.sock`);
  if (Buffer.byteLength(tmpSock, 'utf8') <= 96) {
    return tmpSock;
  }
  return `/tmp/cindy-hub-${hash}.sock`;
}

function buildPosixPath(currentPath = process.env.PATH || '') {
  const parts = [];
  const seen = new Set();
  const add = (dir) => {
    const clean = String(dir || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    parts.push(clean);
  };
  for (const dir of String(currentPath || '').split(':')) add(dir);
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

function findMacLaunchAgentPlist() {
  if (process.platform !== 'darwin') return null;
  const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', `${DEFAULT_LAUNCHD_LABEL}.plist`);
  if (!fs.existsSync(plistPath)) return null;
  // Only manage the LaunchAgent if it targets this HUB_DIR (or HUB_DIR is the default path)
  if (HUB_DIR === DEFAULT_HUB_DIR) {
    return { label: DEFAULT_LAUNCHD_LABEL, plistPath };
  }
  try {
    const content = fs.readFileSync(plistPath, 'utf8');
    if (content.includes(HUB_DIR)) {
      return { label: DEFAULT_LAUNCHD_LABEL, plistPath };
    }
  } catch {
    // ignore
  }
  return null;
}

function tryKickstartMacLaunchAgent(agent) {
  if (!agent) return false;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
  const domain = `gui/${uid}`;
  const target = `${domain}/${agent.label}`;
  try {
    execFileSync('launchctl', ['kickstart', '-k', target], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    // Not loaded yet — try bootstrap then kickstart
    try {
      execFileSync('launchctl', ['bootstrap', domain, agent.plistPath], { stdio: 'ignore', timeout: 5000 });
      try {
        execFileSync('launchctl', ['kickstart', '-k', target], { stdio: 'ignore', timeout: 5000 });
      } catch {
        // RunAtLoad may have already started it
      }
      return true;
    } catch {
      return false;
    }
  }
}

function resolvePosixNodeCommand() {
  if (process.env.CINDY_NODE_BIN && fs.existsSync(process.env.CINDY_NODE_BIN)) {
    return { cmd: process.env.CINDY_NODE_BIN, extraEnv: {} };
  }
  const candidates = ['/opt/homebrew/bin/node', '/usr/local/bin/node'];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { cmd: candidate, extraEnv: {} };
    }
  }
  // Check nvm installations for newest available node binary
  try {
    const nvmDir = path.join(os.homedir(), '.nvm', 'versions', 'node');
    if (fs.existsSync(nvmDir)) {
      const versions = fs.readdirSync(nvmDir).sort().reverse();
      for (const ver of versions) {
        const bin = path.join(nvmDir, ver, 'bin', 'node');
        if (fs.existsSync(bin)) {
          return { cmd: bin, extraEnv: {} };
        }
      }
    }
  } catch {
    // ignore
  }
  // Fall back to current runtime; set ELECTRON_RUN_AS_NODE=1 when hosted inside Electron
  const extraEnv = process.versions && process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {};
  return { cmd: process.execPath, extraEnv };
}

const PIPE_PATH = resolvePipePath(HUB_DIR, process.platform, process.env);

const RESERVED_IDS = new Set([
  '__proto__', 'constructor', 'prototype',
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

let ensureInFlight = null;

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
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
        // brief retry backoff
      }
    }
  }
  try { fs.unlinkSync(tmp); } catch {}
  throw lastErr || new Error(`Failed to atomically write ${filePath}`);
}

const DEFAULT_CLEANUP_CONFIG = {
  enabled: true,
  intervalHours: 6,
  minAgeHours: 24,
  deviceScope: 'all',
  lastRunAt: null,
  lastResult: null,
  history: [],
};

function getCleanupConfig() {
  if (!fs.existsSync(CLEANUP_CONFIG_FILE)) {
    return { ok: true, config: { ...DEFAULT_CLEANUP_CONFIG }, archiveDir: SCHEDULE_ARCHIVE_DIR };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(CLEANUP_CONFIG_FILE, 'utf8'));
  } catch (err) {
    throw new Error(`cleanup-config.json 损坏，请检查文件：${err.message}`);
  }
  const config = {
    enabled: raw.enabled !== false,
    intervalHours: Math.max(1, Math.min(168, Number(raw.intervalHours) || 6)),
    minAgeHours: Math.max(1, Math.min(720, Number(raw.minAgeHours) || 24)),
    deviceScope: raw.deviceScope === 'local' ? 'local' : 'all',
    lastRunAt: raw.lastRunAt || null,
    lastResult: raw.lastResult || null,
    history: Array.isArray(raw.history) ? raw.history.slice(0, 20) : [],
  };
  return { ok: true, config, archiveDir: SCHEDULE_ARCHIVE_DIR };
}

function saveCleanupConfig(patch) {
  if (!patch || typeof patch !== 'object') {
    throw new Error('Cleanup config patch is required.');
  }
  const current = getCleanupConfig().config;
  const next = { ...current };
  if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
  if (patch.intervalHours !== undefined) {
    const ih = Number(patch.intervalHours);
    if (!Number.isFinite(ih) || ih < 1 || ih > 168) {
      throw new Error('intervalHours 必须在 1 到 168 小时之间。');
    }
    next.intervalHours = Math.round(ih);
  }
  if (patch.minAgeHours !== undefined) {
    const mh = Number(patch.minAgeHours);
    if (!Number.isFinite(mh) || mh < 1 || mh > 720) {
      throw new Error('minAgeHours 必须在 1 到 720 小时之间。');
    }
    next.minAgeHours = Math.round(mh);
  }
  if (patch.deviceScope !== undefined) {
    if (!['all', 'local'].includes(patch.deviceScope)) {
      throw new Error('deviceScope 仅支持 all 或 local。');
    }
    next.deviceScope = patch.deviceScope;
  }
  atomicWriteJson(CLEANUP_CONFIG_FILE, next);
  return { ok: true, config: next, archiveDir: SCHEDULE_ARCHIVE_DIR };
}

function recordCleanupRun(summary) {
  const current = getCleanupConfig().config;
  const ranAt = (summary && summary.ranAt) || new Date().toISOString();
  const next = {
    ...current,
    lastRunAt: ranAt,
    lastResult: summary,
    history: [summary, ...(Array.isArray(current.history) ? current.history : [])].slice(0, 20),
  };
  atomicWriteJson(CLEANUP_CONFIG_FILE, next);
  return { ok: true, config: next };
}

function formatLocalIsoWithOffset(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const tzMin = -d.getTimezoneOffset();
  const sign = tzMin >= 0 ? '+' : '-';
  const absMin = Math.abs(tzMin);
  const offH = pad(Math.floor(absMin / 60));
  const offM = pad(absMin % 60);
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${ms}${sign}${offH}:${offM}`;
}

function archiveExpiredSchedule(params) {
  const deviceId = String(params?.deviceId || '').trim();
  const deviceName = String(params?.deviceName || deviceId).trim();
  const schedule = params?.schedule;
  const runs = params?.runs;
  if (!deviceId || !schedule || typeof schedule !== 'object' || !schedule.id) {
    throw new Error('归档参数无效：缺少 deviceId 或 schedule.id');
  }
  if (!Array.isArray(runs)) {
    throw new Error('归档参数无效：runs 必须是数组');
  }
  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  fs.mkdirSync(SCHEDULE_ARCHIVE_DIR, { recursive: true });
  const archivePath = path.join(SCHEDULE_ARCHIVE_DIR, `expired-schedules-${ym}.jsonl`);

  const record = {
    archivedAt: formatLocalIsoWithOffset(now),
    deviceId,
    deviceName,
    schedule,
    runs,
    runsCount: runs.length,
  };
  const line = JSON.stringify(record) + '\n';
  const lineBuf = Buffer.from(line, 'utf8');

  // Append and read back the exact written byte range for strict verification
  const fd = fs.openSync(archivePath, 'a+');
  try {
    const statBefore = fs.fstatSync(fd);
    const writeOffset = statBefore.size;
    let written = 0;
    while (written < lineBuf.length) {
      written += fs.writeSync(fd, lineBuf, written, lineBuf.length - written, writeOffset + written);
    }
    fs.fsyncSync(fd);

    const verifyBuf = Buffer.alloc(lineBuf.length);
    let readTotal = 0;
    while (readTotal < lineBuf.length) {
      const n = fs.readSync(fd, verifyBuf, readTotal, lineBuf.length - readTotal, writeOffset + readTotal);
      if (n <= 0) break;
      readTotal += n;
    }
    if (readTotal !== lineBuf.length) {
      throw new Error('归档回读字节数不匹配，取消删除');
    }
    const parsed = JSON.parse(verifyBuf.toString('utf8').trim());
    if (
      !parsed ||
      parsed.deviceId !== deviceId ||
      !parsed.schedule ||
      parsed.schedule.id !== schedule.id ||
      !Array.isArray(parsed.runs) ||
      parsed.runs.length !== runs.length
    ) {
      throw new Error('归档内容回读校验不匹配，取消删除');
    }
    return {
      ok: true,
      verified: true,
      archivePath,
      scheduleId: schedule.id,
      deviceId,
      runsCount: runs.length,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isValidLogId(raw) {
  if (typeof raw !== 'string') return false;
  if (raw === 'daemon') return true;
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(raw)) return false;
  if (RESERVED_IDS.has(raw.toLowerCase())) return false;
  return true;
}

function ipcRequest(action, params = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const reqId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const socket = net.createConnection(PIPE_PATH);
    let buf = '';
    let settled = false;

    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      if (err) reject(err);
      else resolve(data);
    };

    const timer = setTimeout(() => {
      finish(Object.assign(new Error(`Daemon IPC timeout (${action})`), { code: 'IPC_TIMEOUT' }));
    }, timeoutMs);

    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(JSON.stringify({ id: reqId, action, params }) + '\n');
    });
    socket.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        try {
          const msg = JSON.parse(line);
          if (!msg.ok) {
            finish(new Error(msg.error || `Daemon rejected ${action}`));
          } else {
            finish(null, msg.result);
          }
        } catch (parseErr) {
          finish(parseErr);
        }
      }
    });
    socket.on('error', (err) => {
      finish(err);
    });
    socket.on('end', () => {
      if (!settled) {
        finish(new Error('Daemon closed IPC connection unexpectedly'));
      }
    });
  });
}

async function pingDaemon() {
  try {
    const res = await ipcRequest('ping', {}, 2500);
    if (res && res.ok) {
      return {
        running: true,
        pid: res.pid,
        startedAt: res.startedAt,
        heartbeatAt: res.heartbeatAt,
        version: res.version,
        platform: res.platform || process.platform,
        hubDir: res.hubDir || HUB_DIR,
        daemonInstalled: true,
      };
    }
  } catch {
    // offline
  }
  return {
    running: false,
    pid: null,
    startedAt: null,
    heartbeatAt: null,
    version: null,
    platform: process.platform,
    hubDir: HUB_DIR,
    daemonInstalled: fs.existsSync(DAEMON_SCRIPT),
  };
}

function ensureDaemonRunning() {
  if (ensureInFlight) return ensureInFlight;
  ensureInFlight = (async () => {
    const before = await pingDaemon();
    if (before.running) {
      return { ok: true, startedNow: false, daemon: before };
    }
    if (!fs.existsSync(DAEMON_SCRIPT)) {
      const hint =
        process.platform === 'darwin'
          ? `Daemon script not found at ${DAEMON_SCRIPT}. Run daemon/install-mac.sh to deploy.`
          : `Daemon script not found at ${DAEMON_SCRIPT}`;
      return {
        ok: false,
        startedNow: false,
        error: hint,
        daemon: before,
      };
    }

    let spawnError = null;
    let launchedViaLaunchd = false;
    if (process.platform === 'darwin') {
      const macAgent = findMacLaunchAgentPlist();
      if (macAgent && tryKickstartMacLaunchAgent(macAgent)) {
        launchedViaLaunchd = true;
        for (let i = 0; i < 12; i++) {
          await sleep(300);
          const after = await pingDaemon();
          if (after.running) {
            return { ok: true, startedNow: true, launchedBy: 'launchd', daemon: after };
          }
        }
      }
    }

    if (!launchedViaLaunchd) {
      try {
        let cmd;
        let args;
        let spawnEnv = { ...process.env, CINDY_AUTOMATION_HUB_DIR: HUB_DIR };
        if (process.platform === 'win32') {
          cmd = fs.existsSync(LAUNCHER_VBS) ? 'wscript.exe' : process.execPath;
          args = cmd === 'wscript.exe' ? [LAUNCHER_VBS] : [DAEMON_SCRIPT];
        } else if (fs.existsSync(LAUNCHER_SH)) {
          cmd = '/bin/bash';
          args = [LAUNCHER_SH];
          spawnEnv.PATH = buildPosixPath(spawnEnv.PATH);
        } else {
          const resolved = resolvePosixNodeCommand();
          cmd = resolved.cmd;
          args = [DAEMON_SCRIPT];
          spawnEnv = {
            ...spawnEnv,
            ...resolved.extraEnv,
            PATH: buildPosixPath(spawnEnv.PATH),
          };
        }
        const child = spawn(cmd, args, {
          cwd: HUB_DIR,
          windowsHide: true,
          detached: true,
          stdio: 'ignore',
          env: spawnEnv,
        });
        child.on('error', (err) => {
          spawnError = err;
        });
        child.unref();
      } catch (err) {
        return { ok: false, startedNow: false, error: err.message, daemon: before };
      }

      for (let i = 0; i < 16; i++) {
        await sleep(300);
        if (spawnError) {
          return { ok: false, startedNow: false, error: spawnError.message, daemon: before };
        }
        const after = await pingDaemon();
        if (after.running) {
          return { ok: true, startedNow: true, launchedBy: 'spawn', daemon: after };
        }
      }
    }

    const finalStatus = await pingDaemon();
    return {
      ok: finalStatus.running,
      startedNow: finalStatus.running,
      error: finalStatus.running ? null : 'Daemon launch timed out while waiting for IPC socket/pipe.',
      daemon: finalStatus,
    };
  })().finally(() => {
    ensureInFlight = null;
  });
  return ensureInFlight;
}

async function getOverview() {
  try {
    const live = await ipcRequest('overview', {}, 5000);
    if (live && live.ok) return live;
  } catch {
    // Fallback to read-only snapshot when daemon is offline
  }

  const config = readJsonSafe(JOBS_FILE, null);
  const state = readJsonSafe(STATE_FILE, { jobs: {}, watchedTasks: {}, watchedLaunchAgents: {}, alerts: [] });
  const configError = !config ? `无法读取或解析 ${JOBS_FILE}` : null;

  const managedJobs = (config && Array.isArray(config.managedJobs) ? config.managedJobs : []).map((job) => {
    const { env: _omitEnv, ...safeJob } = job;
    return {
      ...safeJob,
      hasCustomEnv: Boolean(_omitEnv && Object.keys(_omitEnv).length > 0),
      runtime: (state.jobs && state.jobs[job.id]) || {
        status: job.enabled ? 'idle' : 'disabled',
        runCount: 0,
        failCount: 0,
      },
    };
  });

  const watchedWindowsTasks = (config && Array.isArray(config.watchedWindowsTasks) ? config.watchedWindowsTasks : []).map((cfg) => ({
    ...cfg,
    runtime: (state.watchedTasks && state.watchedTasks[cfg.taskName]) || {
      taskName: cfg.taskName,
      label: cfg.label || cfg.taskName,
      exists: true,
      state: 'Unknown',
      ok: false,
      stale: true,
      resultText: '守护器未运行，状态可能过期',
    },
  }));

  const watchedLaunchAgents = (config && Array.isArray(config.watchedLaunchAgents) ? config.watchedLaunchAgents : []).map((cfg) => {
    const key = String(cfg.taskName || cfg.label || '').trim();
    const display = String(cfg.name || (cfg.taskName ? cfg.label : '') || key).trim();
    return {
      ...cfg,
      taskName: key,
      label: display,
      runtime: (state.watchedLaunchAgents && state.watchedLaunchAgents[key]) || {
        taskName: key,
        label: display,
        exists: true,
        state: 'Unknown',
        ok: false,
        stale: true,
        resultText: '守护器未运行，状态可能过期',
      },
    };
  });

  const alerts = Array.isArray(state.alerts) ? state.alerts : [];
  return {
    ok: true,
    platform: process.platform,
    capturedAt: new Date().toISOString(),
    configError,
    daemon: {
      running: false,
      pid: null,
      startedAt: state.daemon?.startedAt || null,
      heartbeatAt: state.daemon?.heartbeatAt || null,
      version: state.daemon?.version || null,
      platform: process.platform,
      hubDir: HUB_DIR,
      daemonInstalled: fs.existsSync(DAEMON_SCRIPT),
    },
    settings: (config && config.settings) || {},
    managedJobs,
    watchedWindowsTasks,
    watchedLaunchAgents,
    watchedSystemTasks: process.platform === 'darwin' ? watchedLaunchAgents : watchedWindowsTasks,
    alerts,
    unreadAlertCount: alerts.filter((a) => !a.acknowledged).length,
  };
}

function getLogs(jobId, maxBytes = 16384) {
  const id = jobId === undefined || jobId === null ? 'daemon' : String(jobId);
  if (id !== id.trim() || !isValidLogId(id)) {
    throw new Error(`Invalid log jobId: "${jobId}"`);
  }
  const target = path.resolve(LOGS_DIR, `${id}.log`);
  const rel = path.relative(LOGS_DIR, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path traversal rejected for jobId: "${jobId}"`);
  }
  if (!fs.existsSync(target)) {
    return { ok: true, jobId: id, filePath: target, content: '', exists: false };
  }
  const st = fs.statSync(target);
  const safeMax = Math.max(1024, Math.min(65536, Number(maxBytes) || 16384));
  const start = Math.max(0, st.size - safeMax);
  const fd = fs.openSync(target, 'r');
  try {
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    return {
      ok: true,
      jobId: id,
      filePath: target,
      exists: true,
      truncated: start > 0,
      sizeBytes: st.size,
      content: buf.toString('utf8'),
    };
  } finally {
    fs.closeSync(fd);
  }
}

async function ipcWithDaemon(action, params, timeoutMs = 15000) {
  const ensure = await ensureDaemonRunning();
  if (!ensure.ok) {
    throw new Error(ensure.error || '自动化守护器未运行且拉起失败');
  }
  const res = await ipcRequest(action, params, timeoutMs);
  if (res && res.ok === false) {
    throw new Error(res.message || res.error || `Daemon action ${action} failed`);
  }
  return res;
}

async function handleRequest(request) {
  const method = request.method;
  const params = request.params || {};
  switch (method) {
    case 'hub/overview':
      return await getOverview();
    case 'hub/ensureDaemon':
      return await ensureDaemonRunning();
    case 'hub/runJob': {
      const jobId = String(params.jobId || '').trim();
      if (!jobId) throw new Error('jobId is required');
      return await ipcWithDaemon('run_now', { jobId });
    }
    case 'hub/stopJob': {
      const jobId = String(params.jobId || '').trim();
      if (!jobId) throw new Error('jobId is required');
      return await ipcWithDaemon('stop_job', { jobId });
    }
    case 'hub/saveJob':
      return await ipcWithDaemon('save_job', { job: params.job, mode: params.mode || 'upsert' });
    case 'hub/toggleJob':
      return await ipcWithDaemon('toggle_job', {
        jobId: String(params.jobId || '').trim(),
        enabled: params.enabled,
      });
    case 'hub/deleteJob':
      return await ipcWithDaemon('delete_job', { jobId: String(params.jobId || '').trim() });
    case 'hub/getLogs':
      return getLogs(params.jobId, Number(params.maxBytes) || 16384);
    case 'hub/ackAlerts':
      return await ipcWithDaemon('ack_alerts', { ids: params.ids });
    case 'hub/refreshWindowsTasks':
    case 'hub/refreshSystemTasks':
      return await ipcWithDaemon('refresh_system_tasks', {}, 30000);
    case 'hub/getCleanupConfig':
      return getCleanupConfig();
    case 'hub/saveCleanupConfig':
      return saveCleanupConfig(params.patch);
    case 'hub/archiveExpiredSchedule':
      return archiveExpiredSchedule(params);
    case 'hub/recordCleanupRun':
      return recordCleanupRun(params.summary);
    default:
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  try {
    const result = await handleRequest(request);
    reply({ jsonrpc: '2.0', id: request.id, result });
  } catch (err) {
    reply({
      jsonrpc: '2.0',
      id: request.id,
      error: {
        code: typeof err.code === 'number' ? err.code : -32000,
        message: err && err.message ? err.message : String(err),
      },
    });
  }
});
