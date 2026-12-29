import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  resolvePipePath,
  buildPosixPath,
  validateConfig,
  parseLaunchctlPrint,
  translateLaunchdResult,
  formatLaunchdTriggers,
  getHeartbeatFileIntervalMs,
  computeStateFingerprint,
  DEFAULT_HEARTBEAT_FILE_INTERVAL_SEC,
} from './daemon.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_PATH = path.join(__dirname, 'daemon.mjs');

function ipcCall(sockPath, action, params = {}, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    let buf = '';
    let settled = false;
    const done = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      if (err) reject(err);
      else resolve(data);
    };
    const timer = setTimeout(() => done(new Error(`IPC timeout: ${action}`)), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(JSON.stringify({ id: `t-${Date.now()}`, action, params }) + '\n');
    });
    socket.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        try {
          const msg = JSON.parse(buf.slice(0, idx).trim());
          if (!msg.ok) done(new Error(msg.error || 'IPC error'));
          else done(null, msg.result);
        } catch (err) {
          done(err);
        }
      }
    });
    socket.on('error', (err) => done(err));
  });
}

async function waitForPing(sockPath, maxWaitMs = 6000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const res = await ipcCall(sockPath, 'ping', {}, 1000);
      if (res && res.ok) return res;
    } catch {
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  throw new Error(`Daemon did not respond on ${sockPath} within ${maxWaitMs}ms`);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

test('resolvePipePath handles Windows, short macOS paths, long macOS paths, and env override', () => {
  const winPipe = resolvePipePath('/Users/alice/hub', 'win32', {});
  assert.match(winPipe, /^\\\\\.\\pipe\\cindy-automation-hub-[0-9a-f]{12}$/);

  const shortMac = resolvePipePath('/tmp/hub-short', 'darwin', {});
  assert.equal(shortMac, path.join(path.resolve('/tmp/hub-short'), 'daemon.sock'));

  const longDir = path.join('/tmp', 'a'.repeat(50), 'b'.repeat(50), 'automation-hub');
  const longMac = resolvePipePath(longDir, 'darwin', {});
  assert.ok(Buffer.byteLength(longMac, 'utf8') <= 96, `Expected <= 96 bytes, got ${longMac}`);
  assert.match(longMac, /cindy-hub-[0-9a-f]{12}\.sock$/);

  const override = resolvePipePath('/tmp/hub-short', 'darwin', { CINDY_AUTOMATION_HUB_PIPE: '/tmp/custom.sock' });
  assert.equal(override, '/tmp/custom.sock');
});

test('buildPosixPath appends Homebrew and standard dirs without duplicating existing entries', () => {
  const built = buildPosixPath('/usr/bin:/opt/homebrew/bin:/custom/bin', ['/extra/bin']);
  const parts = built.split(':');
  assert.equal(parts[0], '/usr/bin');
  assert.equal(parts.filter((p) => p === '/opt/homebrew/bin').length, 1);
  assert.ok(parts.includes('/extra/bin'));
  assert.ok(parts.includes('/usr/local/bin'));
});

test('validateConfig normalizes watchedLaunchAgents while keeping watchedWindowsTasks', () => {
  const cfg = validateConfig({
    version: 1,
    managedJobs: [],
    watchedWindowsTasks: [
      { taskName: 'WinTask', label: 'Win Label' },
    ],
    watchedLaunchAgents: [
      { taskName: 'app.cindycn.remote-daemon', label: 'Cindy Remote', domain: 'gui' },
      { label: 'com.example.daemon', name: 'Example System', domain: 'system' },
      { taskName: 'app.cindycn.remote-daemon', label: 'Duplicate ignored' },
      { taskName: 'bad label with spaces', label: 'Rejected' },
    ],
  });
  assert.equal(cfg.watchedWindowsTasks.length, 1);
  assert.equal(cfg.watchedLaunchAgents.length, 2);
  assert.equal(cfg.watchedLaunchAgents[0].taskName, 'app.cindycn.remote-daemon');
  assert.equal(cfg.watchedLaunchAgents[0].label, 'Cindy Remote');
  assert.equal(cfg.watchedLaunchAgents[1].taskName, 'com.example.daemon');
  assert.equal(cfg.watchedLaunchAgents[1].label, 'Example System');
  assert.equal(cfg.watchedLaunchAgents[1].domain, 'system');
});

test('parseLaunchctlPrint, translateLaunchdResult, and formatLaunchdTriggers handle real macOS outputs', () => {
  const runningSample = `
gui/501/app.cindycn.remote-daemon = {
\tactive count = 1
\tpath = /Users/alice/Library/LaunchAgents/app.cindycn.remote-daemon.plist
\ttype = LaunchAgent
\tstate = running
\truns = 1
\tpid = 25979
\tlast exit code = (never exited)
\tproperties = keepalive | runatload
}
`;
  const parsedRunning = parseLaunchctlPrint(runningSample);
  assert.equal(parsedRunning.exists, true);
  assert.equal(parsedRunning.state, 'running');
  assert.equal(parsedRunning.pid, 25979);
  assert.equal(parsedRunning.lastExitCode, null);
  const resRunning = translateLaunchdResult(parsedRunning);
  assert.equal(resRunning.ok, true);
  assert.equal(resRunning.status, 'running');

  const failedSample = `
gui/501/com.example.job = {
\ttype = LaunchAgent
\tstate = not running
\truns = 3
\tlast exit code = 78: EX_CONFIG
}
`;
  const parsedFailed = parseLaunchctlPrint(failedSample);
  assert.equal(parsedFailed.lastExitCode, 78);
  const resFailed = translateLaunchdResult(parsedFailed);
  assert.equal(resFailed.ok, false);
  assert.equal(resFailed.status, 'error');

  const triggers = formatLaunchdTriggers({
    KeepAlive: { SuccessfulExit: false },
    RunAtLoad: true,
    StartInterval: 3600,
    StartCalendarInterval: { Hour: 9, Minute: 30 },
  });
  assert.equal(triggers, 'KeepAlive / RunAtLoad / Every 1h / Calendar(09:30)');
});

test(
  'macOS daemon integration: stale socket recovery, single instance, IPC job run, and process-tree kill',
  { skip: process.platform === 'win32' },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-hub-test-'));
    const sockPath = resolvePipePath(tmpDir, process.platform, {});
    const grandchildPidFile = path.join(tmpDir, 'grandchild.pid');

    // Create initial jobs.json with a quick job and a process-tree job
    const jobsConfig = {
      version: 1,
      settings: {
        desktopNotifyOnError: false,
        startupGraceSec: 0,
      },
      managedJobs: [
        {
          id: 'echo-test',
          name: 'Echo Test',
          enabled: true,
          schedule: { type: 'manual' },
          runOnStart: false,
          command: process.execPath,
          args: ['-e', 'console.log("hello-from-mac-daemon")'],
          cwd: tmpDir,
          timeoutSec: 15,
        },
        {
          id: 'tree-sleep',
          name: 'Tree Sleep',
          enabled: true,
          schedule: { type: 'manual' },
          runOnStart: false,
          command: '/bin/sh',
          args: ['-c', `sleep 60 & echo $! > "${grandchildPidFile}"; wait`],
          cwd: tmpDir,
          timeoutSec: 30,
        },
      ],
      watchedLaunchAgents: [],
    };
    fs.writeFileSync(path.join(tmpDir, 'jobs.json'), JSON.stringify(jobsConfig, null, 2), 'utf8');

    // 1. Pre-create a stale Unix socket file to simulate unclean crash recovery
    await new Promise((resolve, reject) => {
      const staleSrv = net.createServer();
      staleSrv.on('error', reject);
      staleSrv.listen(sockPath, () => {
        // Close underlying fd without unlinking by copying? Actually Node unlinks on close,
        // so create a real stale socket via a short-lived child that gets SIGKILLed!
        staleSrv.close(() => resolve());
      });
    });
    const staleHolder = spawn(
      process.execPath,
      [
        '-e',
        `const net=require('net');const s=net.createServer();s.listen(${JSON.stringify(sockPath)},()=>console.log('BOUND'));setInterval(()=>{},1000);`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('stale holder timeout')), 3000);
      staleHolder.stdout.on('data', (d) => {
        if (String(d).includes('BOUND')) {
          clearTimeout(t);
          resolve();
        }
      });
    });
    staleHolder.kill('SIGKILL');
    await new Promise((resolve) => staleHolder.on('close', resolve));
    assert.ok(fs.lstatSync(sockPath).isSocket(), 'Stale Unix socket should remain on disk after SIGKILL');

    // 2. Start daemon #1 — it should detect & remove the stale socket and bind cleanly
    const daemon1 = spawn(process.execPath, [DAEMON_PATH], {
      cwd: tmpDir,
      env: { ...process.env, CINDY_AUTOMATION_HUB_DIR: tmpDir },
      stdio: 'ignore',
    });

    try {
      const ping1 = await waitForPing(sockPath, 6000);
      assert.equal(ping1.ok, true);
      assert.equal(ping1.pid, daemon1.pid);
      assert.equal(ping1.platform, process.platform);

      // Verify socket permission is 0600 (user-only)
      const sockMode = fs.lstatSync(sockPath).mode & 0o777;
      assert.equal(sockMode, 0o600);

      // 3. Start daemon #2 — single-instance guard must exit cleanly with code 0
      const daemon2 = spawn(process.execPath, [DAEMON_PATH], {
        cwd: tmpDir,
        env: { ...process.env, CINDY_AUTOMATION_HUB_DIR: tmpDir },
        stdio: 'ignore',
      });
      const exitCode2 = await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('daemon2 did not exit')), 5000);
        daemon2.on('close', (code) => {
          clearTimeout(t);
          resolve(code);
        });
      });
      assert.equal(exitCode2, 0);

      // Daemon #1 must still own the socket
      const pingAfter = await ipcCall(sockPath, 'ping');
      assert.equal(pingAfter.pid, daemon1.pid);

      // 4. Trigger echo-test via IPC and verify summary
      const runRes = await ipcCall(sockPath, 'run_now', { jobId: 'echo-test' });
      assert.equal(runRes.ok, true);
      let overview = null;
      for (let i = 0; i < 30; i++) {
        overview = await ipcCall(sockPath, 'overview');
        const job = overview.managedJobs.find((j) => j.id === 'echo-test');
        if (job && job.runtime && job.runtime.status === 'ok') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const echoJob = overview.managedJobs.find((j) => j.id === 'echo-test');
      assert.equal(echoJob.runtime.status, 'ok');
      assert.equal(echoJob.runtime.lastSummary, 'hello-from-mac-daemon');
      assert.equal(overview.platform, process.platform);

      // 5. Process-tree kill test: start tree-sleep, wait for grandchild pid, call stop_job, confirm grandchild dies
      const treeRun = await ipcCall(sockPath, 'run_now', { jobId: 'tree-sleep' });
      assert.equal(treeRun.ok, true);
      let grandchildPid = 0;
      for (let i = 0; i < 40; i++) {
        if (fs.existsSync(grandchildPidFile)) {
          const raw = fs.readFileSync(grandchildPidFile, 'utf8').trim();
          if (/^\d+$/.test(raw)) {
            grandchildPid = Number(raw);
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(grandchildPid > 0, 'Grandchild sleep process should have written its PID');
      assert.equal(isPidAlive(grandchildPid), true);

      const stopRes = await ipcCall(sockPath, 'stop_job', { jobId: 'tree-sleep' });
      assert.equal(stopRes.ok, true);

      let grandchildDead = false;
      for (let i = 0; i < 30; i++) {
        if (!isPidAlive(grandchildPid)) {
          grandchildDead = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(grandchildDead, true, `Grandchild PID ${grandchildPid} should be terminated with its process group`);

      // 6. Clean SIGTERM shutdown removes socket & lock
      daemon1.kill('SIGTERM');
      await new Promise((resolve) => daemon1.on('close', resolve));
      assert.equal(fs.existsSync(sockPath), false, 'Unix socket should be unlinked on clean SIGTERM shutdown');
    } finally {
      if (isPidAlive(daemon1.pid)) {
        try { daemon1.kill('SIGKILL'); } catch {}
      }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      try { if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath); } catch {}
    }
  }
);

test('getHeartbeatFileIntervalMs defaults to 180s, clamps to 60-300s, and supports 0/false for IPC-only mode', () => {
  assert.equal(DEFAULT_HEARTBEAT_FILE_INTERVAL_SEC, 180);
  assert.equal(getHeartbeatFileIntervalMs({}, {}), 180_000);
  assert.equal(getHeartbeatFileIntervalMs({ heartbeatFileIntervalSec: 10 }, {}), 60_000);
  assert.equal(getHeartbeatFileIntervalMs({ heartbeatFileIntervalSec: 120 }, {}), 120_000);
  assert.equal(getHeartbeatFileIntervalMs({ heartbeatFileIntervalSec: 999 }, {}), 300_000);
  assert.equal(getHeartbeatFileIntervalMs({ heartbeatFileIntervalSec: 0 }, {}), 0);
  assert.equal(getHeartbeatFileIntervalMs({ heartbeatFileIntervalSec: false }, {}), 0);
  assert.equal(getHeartbeatFileIntervalMs({ heartbeatFileIntervalSec: -5 }, {}), 0);
  assert.equal(
    getHeartbeatFileIntervalMs({ heartbeatFileIntervalSec: 180 }, { CINDY_AUTOMATION_HUB_HEARTBEAT_MS: '250' }),
    250
  );
  assert.equal(
    getHeartbeatFileIntervalMs({ heartbeatFileIntervalSec: 180 }, { CINDY_AUTOMATION_HUB_HEARTBEAT_MS: '0' }),
    0
  );
});

test('computeStateFingerprint ignores volatile heartbeatAt and polledAt while detecting real state changes', () => {
  const base = {
    daemon: {
      pid: 1234,
      instanceToken: 'tok-1',
      pipePath: '/tmp/test.sock',
      startedAt: '2026-12-29T00:00:00.000Z',
      heartbeatAt: '2026-12-29T00:00:05.000Z',
      version: '1.2.1',
      platform: 'darwin',
      host: 'mac',
      hubDir: '/tmp/hub',
      configPath: '/tmp/hub/jobs.json',
    },
    jobs: {
      a: { status: 'idle', runCount: 0, nextRunAt: null },
    },
    watchedTasks: {
      WinTask: { state: 'Ready', ok: true, lastTaskResult: 0, polledAt: '2026-12-29T00:00:05.000Z' },
    },
    watchedLaunchAgents: {
      'app.cindycn.remote-daemon': {
        state: 'running',
        pid: 999,
        runs: 1,
        ok: true,
        polledAt: '2026-12-29T00:00:05.000Z',
      },
    },
    alerts: [],
  };

  const volatileOnly = structuredClone(base);
  volatileOnly.daemon.heartbeatAt = '2026-12-29T01:00:00.000Z';
  volatileOnly.watchedTasks.WinTask.polledAt = '2026-12-29T01:00:00.000Z';
  volatileOnly.watchedLaunchAgents['app.cindycn.remote-daemon'].polledAt = '2026-12-29T01:00:00.000Z';

  assert.equal(computeStateFingerprint(base), computeStateFingerprint(volatileOnly));

  const jobChanged = structuredClone(base);
  jobChanged.jobs.a.runCount = 1;
  assert.notEqual(computeStateFingerprint(base), computeStateFingerprint(jobChanged));

  const agentPidChanged = structuredClone(base);
  agentPidChanged.watchedLaunchAgents['app.cindycn.remote-daemon'].pid = 1000;
  assert.notEqual(computeStateFingerprint(base), computeStateFingerprint(agentPidChanged));

  const alertAdded = structuredClone(base);
  alertAdded.alerts.push({ id: 'alert-1', acknowledged: false });
  assert.notEqual(computeStateFingerprint(base), computeStateFingerprint(alertAdded));
});

test(
  'daemon skips disk writes on idle ticks, persists on state change, and decouples daemon.lock heartbeat',
  { skip: process.platform === 'win32' },
  async () => {
    // Subtest A: IPC-only mode (heartbeatFileIntervalSec: 0) -> zero idle writes to both state.json and daemon.lock
    {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-hub-idle-ipc-'));
      const sockPath = resolvePipePath(tmpDir, process.platform, {});
      const statePath = path.join(tmpDir, 'state.json');
      const lockPath = path.join(tmpDir, 'daemon.lock');
      fs.writeFileSync(
        path.join(tmpDir, 'jobs.json'),
        JSON.stringify(
          {
            version: 1,
            settings: {
              desktopNotifyOnError: false,
              startupGraceSec: 0,
              heartbeatFileIntervalSec: 0,
            },
            managedJobs: [
              {
                id: 'echo-idle',
                name: 'Echo Idle Test',
                enabled: true,
                schedule: { type: 'manual' },
                runOnStart: false,
                command: process.execPath,
                args: ['-e', 'console.log("state-changed")'],
                cwd: tmpDir,
                timeoutSec: 15,
              },
            ],
            watchedLaunchAgents: [],
          },
          null,
          2
        ),
        'utf8'
      );

      const daemon = spawn(process.execPath, [DAEMON_PATH], {
        cwd: tmpDir,
        env: {
          ...process.env,
          CINDY_AUTOMATION_HUB_DIR: tmpDir,
          CINDY_AUTOMATION_HUB_TICK_MS: '80',
        },
        stdio: 'ignore',
      });

      try {
        const ping1 = await waitForPing(sockPath, 6000);
        assert.equal(ping1.ok, true);
        assert.equal(ping1.heartbeatFileIntervalSec, 0);

        // Wait one tick after startup to ensure initial startup settles
        await new Promise((r) => setTimeout(r, 120));
        const stateStat1 = fs.statSync(statePath);
        const lockStat1 = fs.statSync(lockPath);

        // Wait across ~6 idle ticks (500ms at 80ms tick)
        await new Promise((r) => setTimeout(r, 500));
        const stateStat2 = fs.statSync(statePath);
        const lockStat2 = fs.statSync(lockPath);

        assert.equal(stateStat2.ino, stateStat1.ino, 'state.json must not be rewritten during idle ticks');
        assert.equal(stateStat2.mtimeMs, stateStat1.mtimeMs, 'state.json mtime must remain unchanged when idle');
        assert.equal(lockStat2.ino, lockStat1.ino, 'daemon.lock must not be rewritten when heartbeatFileIntervalSec=0');
        assert.equal(lockStat2.mtimeMs, lockStat1.mtimeMs, 'daemon.lock mtime must remain unchanged in IPC-only mode');

        // IPC ping still reports live memory heartbeat without touching disk
        const ping2 = await ipcCall(sockPath, 'ping');
        assert.equal(ping2.ok, true);
        assert.ok(Date.parse(ping2.heartbeatAt) > Date.parse(ping1.heartbeatAt));
        assert.equal(fs.statSync(statePath).ino, stateStat1.ino);
        assert.equal(fs.statSync(lockPath).ino, lockStat1.ino);

        // Trigger a real state transition -> state.json MUST persist
        const runRes = await ipcCall(sockPath, 'run_now', { jobId: 'echo-idle' });
        assert.equal(runRes.ok, true);
        for (let i = 0; i < 30; i++) {
          const ov = await ipcCall(sockPath, 'overview');
          const j = ov.managedJobs.find((x) => x.id === 'echo-idle');
          if (j && j.runtime && j.runtime.status === 'ok') break;
          await new Promise((r) => setTimeout(r, 80));
        }

        const stateStatAfterRun = fs.statSync(statePath);
        const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        assert.equal(persisted.jobs['echo-idle'].runCount, 1);
        assert.equal(persisted.jobs['echo-idle'].status, 'ok');
        assert.ok(
          stateStatAfterRun.ino !== stateStat1.ino || stateStatAfterRun.mtimeMs !== stateStat1.mtimeMs,
          'state.json must update after a real job transition'
        );

        // Wait another ~4 idle ticks -> state.json should stop writing again
        await new Promise((r) => setTimeout(r, 380));
        const stateStatIdleAgain = fs.statSync(statePath);
        assert.equal(stateStatIdleAgain.ino, stateStatAfterRun.ino);
        assert.equal(stateStatIdleAgain.mtimeMs, stateStatAfterRun.mtimeMs);

        daemon.kill('SIGTERM');
        await new Promise((resolve) => daemon.on('close', resolve));
      } finally {
        if (isPidAlive(daemon.pid)) {
          try { daemon.kill('SIGKILL'); } catch {}
        }
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
        try { if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath); } catch {}
      }
    }

    // Subtest B: Periodic lock heartbeat mode -> daemon.lock refreshes on schedule while state.json stays idle
    {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-hub-hb-periodic-'));
      const sockPath = resolvePipePath(tmpDir, process.platform, {});
      const statePath = path.join(tmpDir, 'state.json');
      const lockPath = path.join(tmpDir, 'daemon.lock');
      fs.writeFileSync(
        path.join(tmpDir, 'jobs.json'),
        JSON.stringify(
          {
            version: 1,
            settings: {
              desktopNotifyOnError: false,
              startupGraceSec: 0,
              heartbeatFileIntervalSec: 180,
            },
            managedJobs: [],
            watchedLaunchAgents: [],
          },
          null,
          2
        ),
        'utf8'
      );

      const daemon = spawn(process.execPath, [DAEMON_PATH], {
        cwd: tmpDir,
        env: {
          ...process.env,
          CINDY_AUTOMATION_HUB_DIR: tmpDir,
          CINDY_AUTOMATION_HUB_TICK_MS: '80',
          CINDY_AUTOMATION_HUB_HEARTBEAT_MS: '220',
        },
        stdio: 'ignore',
      });

      try {
        await waitForPing(sockPath, 6000);
        await new Promise((r) => setTimeout(r, 60));
        const stateStat1 = fs.statSync(statePath);
        const lockBefore = JSON.parse(fs.readFileSync(lockPath, 'utf8'));

        // Wait long enough for at least one periodic lock heartbeat
        await new Promise((r) => setTimeout(r, 520));
        const stateStat2 = fs.statSync(statePath);
        const lockAfter = JSON.parse(fs.readFileSync(lockPath, 'utf8'));

        assert.equal(stateStat2.ino, stateStat1.ino, 'state.json must stay untouched while lock heartbeat ticks');
        assert.equal(stateStat2.mtimeMs, stateStat1.mtimeMs);
        assert.ok(
          Date.parse(lockAfter.heartbeatAt) > Date.parse(lockBefore.heartbeatAt),
          'daemon.lock heartbeatAt must advance on configured heartbeat interval'
        );

        daemon.kill('SIGTERM');
        await new Promise((resolve) => daemon.on('close', resolve));
      } finally {
        if (isPidAlive(daemon.pid)) {
          try { daemon.kill('SIGKILL'); } catch {}
        }
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
        try { if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath); } catch {}
      }
    }
  }
);
