import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const homeRoot = path.join(os.homedir(), '.cindy-open-artifact');
const stateFile = path.join(
  os.homedir(),
  'Documents',
  'cindy',
  'local-pc',
  'automation-hub',
  'logs',
  'keepalive-health.json'
);

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function readHealth() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return { consecutiveUnreachable: 0 };
  }
}

function writeHealth(obj) {
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(obj, null, 2), 'utf8');
  } catch {
    // ignore
  }
}

async function fetchJson(url, options = {}) {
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

async function main() {
  if (!fs.existsSync(homeRoot)) {
    writeHealth({ consecutiveUnreachable: 0, updatedAt: new Date().toISOString() });
    console.log('[IDLE] 未检测到 Open Artifact 根目录，无需保活。');
    return;
  }

  const dirs = fs.readdirSync(homeRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  let staleCount = 0;
  let activeDaemons = 0;
  let sharedTotal = 0;
  let openedAlready = 0;
  let reopenedCount = 0;
  const activeErrors = [];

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

    // Distinguish stale daemon.json left by dead PID from live unreachable daemon
    if (daemon.pid && !isPidAlive(Number(daemon.pid))) {
      staleCount++;
      continue;
    }

    activeDaemons++;
    const base = `http://127.0.0.1:${daemon.port}`;
    const headers = { Authorization: `Bearer ${daemon.token}` };

    let list;
    try {
      list = await fetchJson(`${base}/api/open-artifact.artifacts`, { headers, timeoutMs: 12000 });
    } catch (err) {
      activeErrors.push(`存活端点 port=${daemon.port} (pid=${daemon.pid || '?'}) 不可达: ${err.message}`);
      continue;
    }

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

  const prev = readHealth();
  if (activeErrors.length > 0) {
    const streak = (prev.consecutiveUnreachable || 0) + 1;
    writeHealth({ consecutiveUnreachable: streak, lastErrors: activeErrors, updatedAt: new Date().toISOString() });
    if (streak >= 3 || activeErrors.some((e) => e.includes('重开共享页'))) {
      console.error(`[KEEPALIVE_ERROR] 连续 ${streak} 次异常：${activeErrors.join('; ')}`);
      process.exit(1);
    }
    console.log(`[KEEPALIVE_WARN] 第 ${streak} 次探测异常（满 3 次触发告警）：${activeErrors.join('; ')}`);
    return;
  }

  writeHealth({ consecutiveUnreachable: 0, updatedAt: new Date().toISOString() });
  if (activeDaemons === 0) {
    console.log(`[IDLE] 当前无运行中的 Open Artifact 守护进程${staleCount ? `（忽略 ${staleCount} 个已退出陈旧端点）` : ''}。`);
    return;
  }
  console.log(
    `[OK] 活跃端点 ${activeDaemons} 个，共享页 ${sharedTotal} 个（已开 ${openedAlready}，本次重开 ${reopenedCount}${staleCount ? `，忽略陈旧端点 ${staleCount}` : ''}）。`
  );
}

main().catch((err) => {
  console.error(`[KEEPALIVE_ERROR] ${err?.message || String(err)}`);
  process.exit(1);
});
