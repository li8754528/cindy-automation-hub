import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const DEFAULT_HOME_ROOT = path.join(os.homedir(), '.cindy-open-artifact');
const DEFAULT_STATE_FILE =
  process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'cindy-automation-hub', 'logs', 'keepalive-health.json')
    : path.join(
        os.homedir(),
        'Documents',
        'cindy',
        'local-pc',
        'automation-hub',
        'logs',
        'keepalive-health.json'
      );

export const MAX_START_SKEW_MS = 10_000;

const ALLOWED_HOST_NAMES = new Set([
  'node',
  'node.exe',
  'bun',
  'bun.exe',
  'deno',
  'deno.exe',
  'cindy',
  'cindy.exe',
  'electron',
  'electron.exe',
]);

export function resolveHomeRoot(env = process.env) {
  return env.OPEN_ARTIFACT_HOME_ROOT || DEFAULT_HOME_ROOT;
}

export function resolveStateFile(env = process.env) {
  if (env.KEEPALIVE_HEALTH_FILE) return env.KEEPALIVE_HEALTH_FILE;
  if (env.CINDY_AUTOMATION_HUB_DIR) {
    return path.join(env.CINDY_AUTOMATION_HUB_DIR, 'logs', 'keepalive-health.json');
  }
  return DEFAULT_STATE_FILE;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function isAllowedHostExecutable(name) {
  const baseName = path.basename(String(name || '').trim()).toLowerCase();
  if (!baseName) return true;
  return (
    ALLOWED_HOST_NAMES.has(baseName) ||
    baseName.startsWith('cindy') ||
    baseName.startsWith('electron')
  );
}

/**
 * Checks whether an inspected OS process can plausibly be an Open Artifact daemon.
 * On Cindy Desktop, `open-artifact` spawns `node/daemon.cjs` via Electron `utilityProcess.fork`,
 * which runs as `Cindy.exe --type=utility --utility-sub-type=node.mojom.NodeService` (without
 * `daemon.cjs` in its command line). Standalone CLI runs execute under `node` / `bun` / `deno`
 * with `open-artifact` or `daemon.cjs` in the command line.
 */
export function matchesOpenArtifactProcess(procInfo) {
  if (!procInfo || procInfo.status !== 'alive') return false;
  if (!isAllowedHostExecutable(procInfo.name)) {
    return false;
  }
  const cmd = typeof procInfo.commandLine === 'string' ? procInfo.commandLine.trim() : '';
  if (!cmd) {
    // Executable matches a valid runtime host, but commandLine was unavailable (e.g. privilege boundary)
    return true;
  }
  if (/node\.mojom\.NodeService/i.test(cmd)) return true;
  if (/open-artifacts?(?:[\\/.\s"'-]|$)/i.test(cmd)) return true;
  if (/(?:^|[\\/"'\s])daemon\.cjs(?=$|["'\s])/i.test(cmd)) return true;
  return false;
}

/**
 * Verifies whether a live PID still represents the Open Artifact daemon recorded in `daemon.json`,
 * guarding against Windows (and POSIX) PID reuse after an unclean daemon exit.
 */
export function verifyDaemonProcessIdentity(daemon, procInfo, options = {}) {
  const maxSkewMs = Number.isFinite(options.maxSkewMs) ? options.maxSkewMs : MAX_START_SKEW_MS;

  if (!procInfo || procInfo.status === 'unknown') {
    return {
      matched: false,
      stale: false,
      reused: false,
      indeterminate: true,
      reason: 'inspect_failed',
      detail: procInfo?.error || 'process inspection unavailable',
    };
  }

  if (procInfo.status === 'dead') {
    return {
      matched: false,
      stale: true,
      reused: false,
      indeterminate: false,
      reason: 'process_exited',
      detail: `pid=${daemon?.pid ?? '?'} no longer exists`,
    };
  }

  // 1. Creation-time check: a process created strictly after daemon.json's startedAt
  //    (beyond small clock-skew allowance) cannot be the process that wrote daemon.json.
  const daemonStartedMs = daemon?.startedAt ? Date.parse(daemon.startedAt) : Number.NaN;
  const procCreatedMs = procInfo.createdAt ? Date.parse(procInfo.createdAt) : Number.NaN;
  if (Number.isFinite(daemonStartedMs) && Number.isFinite(procCreatedMs)) {
    if (procCreatedMs > daemonStartedMs + maxSkewMs) {
      return {
        matched: false,
        stale: true,
        reused: true,
        indeterminate: false,
        reason: 'created_after_daemon_start',
        detail: `pid=${daemon.pid} (${procInfo.name || 'unknown'}) created at ${procInfo.createdAt} > daemon.startedAt ${daemon.startedAt}`,
      };
    }
  }

  // 2. Process identity check: reject unrelated processes (e.g. chrome.exe, Cindy renderer, other node scripts)
  if (!matchesOpenArtifactProcess(procInfo)) {
    return {
      matched: false,
      stale: true,
      reused: true,
      indeterminate: false,
      reason: 'process_mismatch',
      detail: `pid=${daemon?.pid ?? '?'} is now ${procInfo.name || 'unknown'}`,
    };
  }

  return {
    matched: true,
    stale: false,
    reused: false,
    indeterminate: false,
    reason: 'matched',
    detail: `pid=${daemon?.pid ?? '?'} (${procInfo.name || 'unknown'})`,
  };
}

// Static PowerShell script: reads target PID exclusively from environment variable
// (zero string interpolation; avoids -EncodedCommand which enterprise EDR/AV may block).
const STATIC_INSPECT_PID_PS = `
$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $OutputEncoding
$targetPid = [int]$env:CINDY_INSPECT_PID
$p = Get-CimInstance Win32_Process -Filter "ProcessId = $targetPid" | Select-Object -First 1
if ($null -eq $p) {
  Write-Output '{"status":"dead"}'
} else {
  $createdIso = $null
  if ($null -ne $p.CreationDate) {
    $createdIso = $p.CreationDate.ToUniversalTime().ToString('o')
  }
  [pscustomobject]@{
    status = 'alive'
    pid = [int]$p.ProcessId
    name = [string]$p.Name
    commandLine = if ($null -ne $p.CommandLine) { [string]$p.CommandLine } else { $null }
    createdAt = $createdIso
  } | ConvertTo-Json -Compress
}
`;

export async function inspectProcessWindows(pid, options = {}) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0 || numPid > 0x7fffffff) {
    return { status: 'dead' };
  }
  const timeoutMs = Number(options.timeoutMs) || 8000;
  const execFn = options.execFileAsync || execFileAsync;

  try {
    const { stdout } = await execFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', STATIC_INSPECT_PID_PS],
      {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, CINDY_INSPECT_PID: String(numPid) },
      }
    );
    const trimmed = String(stdout || '').trim();
    if (!trimmed) {
      return { status: 'unknown', error: 'empty process inspection output' };
    }
    const parsed = JSON.parse(trimmed);
    if (parsed && (parsed.status === 'dead' || parsed.status === 'alive')) {
      return parsed;
    }
    return { status: 'unknown', error: 'unexpected process inspection payload' };
  } catch (err) {
    return { status: 'unknown', error: err?.message || String(err) };
  }
}

export async function inspectProcessPosix(pid, options = {}) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) {
    return { status: 'dead' };
  }
  const timeoutMs = Number(options.timeoutMs) || 5000;
  const execFn = options.execFileAsync || execFileAsync;

  try {
    const { stdout } = await execFn(
      'ps',
      ['-p', String(numPid), '-o', 'comm=,lstart=,args='],
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      }
    );
    const line = String(stdout || '').trim();
    if (!line) {
      return isPidAlive(numPid)
        ? { status: 'unknown', error: 'empty ps output for live pid' }
        : { status: 'dead' };
    }
    // Format: "<comm> <Day Mon DD HH:MM:SS YYYY> <args...>"
    const m = /^(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*(.*)$/.exec(line);
    if (!m) {
      return { status: 'unknown', error: 'unparseable ps output' };
    }
    const parsedTime = Date.parse(`${m[2]} UTC`);
    return {
      status: 'alive',
      pid: numPid,
      name: m[1],
      commandLine: m[3] || null,
      createdAt: Number.isFinite(parsedTime) ? new Date(parsedTime).toISOString() : null,
    };
  } catch (err) {
    if (!isPidAlive(numPid)) {
      return { status: 'dead' };
    }
    return { status: 'unknown', error: err?.message || String(err) };
  }
}

export async function inspectProcess(pid, options = {}) {
  const platform = options.platform || process.platform;
  if (platform === 'win32') {
    return inspectProcessWindows(pid, options);
  }
  return inspectProcessPosix(pid, options);
}

function readHealth(stateFile) {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return { consecutiveUnreachable: 0 };
  }
}

function writeHealth(stateFile, obj) {
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(obj, null, 2), 'utf8');
  } catch {
    // ignore
  }
}

async function defaultFetchJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 15000);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function runKeepalive(options = {}) {
  const homeRoot = options.homeRoot || resolveHomeRoot();
  const stateFile = options.stateFile || resolveStateFile();
  const fetchJson = options.fetchJson || defaultFetchJson;
  const checkPidAlive = options.isPidAlive || isPidAlive;
  const inspectPid = options.inspectProcess || inspectProcess;
  const log = options.log || console.log;
  const logError = options.logError || console.error;
  const nowIso = (options.now || (() => new Date()))().toISOString();

  if (!fs.existsSync(homeRoot)) {
    writeHealth(stateFile, { consecutiveUnreachable: 0, updatedAt: nowIso });
    log('[IDLE] 未检测到 Open Artifact 根目录，无需保活。');
    return { exitCode: 0, status: 'idle', activeDaemons: 0, staleCount: 0, reusedPidCount: 0 };
  }

  const dirs = fs.readdirSync(homeRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  let staleCount = 0;
  let reusedPidCount = 0;
  let activeDaemons = 0;
  let sharedTotal = 0;
  let openedAlready = 0;
  let reopenedCount = 0;
  const activeErrors = [];
  const reusedPids = [];

  for (const d of dirs) {
    const daemonFile = path.join(homeRoot, d.name, 'daemon.json');
    if (!fs.existsSync(daemonFile)) continue;

    let daemon;
    try {
      daemon = JSON.parse(fs.readFileSync(daemonFile, 'utf8'));
    } catch {
      staleCount++;
      continue;
    }
    if (!daemon || !daemon.port || !daemon.token) {
      staleCount++;
      continue;
    }

    let numericPid = null;
    if (daemon.pid !== undefined && daemon.pid !== null && daemon.pid !== '') {
      const parsedPid = Number(daemon.pid);
      if (!Number.isInteger(parsedPid) || parsedPid <= 0) {
        staleCount++;
        continue;
      }
      numericPid = parsedPid;
    }
    if (numericPid !== null && !checkPidAlive(numericPid)) {
      staleCount++;
      continue;
    }

    const base = `http://127.0.0.1:${daemon.port}`;
    const headers = { Authorization: `Bearer ${daemon.token}` };

    let list;
    try {
      list = await fetchJson(`${base}/api/open-artifact.artifacts`, { headers, timeoutMs: 12000 });
    } catch (err) {
      // On probe failure, verify whether the live PID is genuinely the Open Artifact daemon
      // or a stale endpoint whose PID was recycled by the OS for an unrelated process.
      if (numericPid !== null) {
        const procInfo = await inspectPid(numericPid);
        const verdict = verifyDaemonProcessIdentity(daemon, procInfo);
        if (verdict.stale) {
          staleCount++;
          if (verdict.reused) {
            reusedPidCount++;
            reusedPids.push({
              dir: d.name,
              pid: numericPid,
              port: daemon.port,
              reason: verdict.reason,
              detail: verdict.detail,
            });
          }
          continue;
        }
      }

      activeDaemons++;
      activeErrors.push(`存活端点 port=${daemon.port} (pid=${daemon.pid || '?'}) 不可达: ${err.message}`);
      continue;
    }

    activeDaemons++;
    const artifacts = Array.isArray(list?.artifacts) ? list.artifacts : [];
    const shared = artifacts.filter((a) => a && a.shared);
    sharedTotal += shared.length;

    for (const a of shared) {
      if (a.open === true) {
        openedAlready++;
        continue;
      }
      try {
        await fetchJson(`${base}/api/open-artifact.artifacts.open`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: a.id, host: false }),
          timeoutMs: 20000,
        });
        reopenedCount++;
      } catch (err) {
        activeErrors.push(`重开共享页 "${a.title || a.id}" 失败: ${err.message}`);
      }
    }
  }

  const prev = readHealth(stateFile);
  if (activeErrors.length > 0) {
    const streak = (prev.consecutiveUnreachable || 0) + 1;
    writeHealth(stateFile, {
      consecutiveUnreachable: streak,
      lastErrors: activeErrors,
      updatedAt: nowIso,
    });
    if (streak >= 3 || activeErrors.some((e) => e.includes('重开共享页'))) {
      logError(`[KEEPALIVE_ERROR] 连续 ${streak} 次异常：${activeErrors.join('; ')}`);
      return { exitCode: 1, status: 'error', streak, activeDaemons, staleCount, reusedPidCount, activeErrors };
    }
    log(`[KEEPALIVE_WARN] 第 ${streak} 次探测异常（满 3 次触发告警）：${activeErrors.join('; ')}`);
    return { exitCode: 0, status: 'warn', streak, activeDaemons, staleCount, reusedPidCount, activeErrors };
  }

  const healthRecord = { consecutiveUnreachable: 0, updatedAt: nowIso };
  if (reusedPids.length > 0) {
    healthRecord.ignoredReusedPids = reusedPids;
  }
  writeHealth(stateFile, healthRecord);

  if (activeDaemons === 0) {
    const staleDetail = staleCount
      ? `（忽略 ${staleCount} 个已退出陈旧端点${reusedPidCount ? `，其中 ${reusedPidCount} 个 PID 已被其他进程复用` : ''}）`
      : '';
    log(`[IDLE] 当前无运行中的 Open Artifact 守护进程${staleDetail}。`);
    return { exitCode: 0, status: 'idle', activeDaemons, staleCount, reusedPidCount };
  }

  const okStaleDetail = staleCount
    ? `，忽略陈旧端点 ${staleCount}${reusedPidCount ? `（含 PID 复用 ${reusedPidCount}）` : ''}`
    : '';
  log(
    `[OK] 活跃端点 ${activeDaemons} 个，共享页 ${sharedTotal} 个（已开 ${openedAlready}，本次重开 ${reopenedCount}${okStaleDetail}）。`
  );
  return {
    exitCode: 0,
    status: 'ok',
    activeDaemons,
    sharedTotal,
    openedAlready,
    reopenedCount,
    staleCount,
    reusedPidCount,
  };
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

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return normalizePathForCompare(process.argv[1]) === normalizePathForCompare(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  runKeepalive()
    .then((result) => {
      if (result && result.exitCode !== 0) {
        process.exit(result.exitCode);
      }
    })
    .catch((err) => {
      console.error(`[KEEPALIVE_ERROR] ${err?.message || String(err)}`);
      process.exit(1);
    });
}
