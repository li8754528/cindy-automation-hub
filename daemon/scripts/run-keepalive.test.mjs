import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  matchesOpenArtifactProcess,
  verifyDaemonProcessIdentity,
  inspectProcessWindows,
  inspectProcessPosix,
  runKeepalive,
} from './run-keepalive.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'keepalive-test-'));
}

function writeDaemonJson(homeRoot, instanceId, data) {
  const dir = path.join(homeRoot, instanceId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'daemon.json'), JSON.stringify(data, null, 2), 'utf8');
}

test('matchesOpenArtifactProcess accepts Cindy utilityProcess NodeService and standalone open-artifact node processes', () => {
  assert.equal(
    matchesOpenArtifactProcess({
      status: 'alive',
      pid: 25284,
      name: 'Cindy.exe',
      commandLine:
        '"C:\\Users\\u\\AppData\\Local\\Programs\\Cindy\\Cindy.exe" --type=utility --utility-sub-type=node.mojom.NodeService --lang=zh-CN',
    }),
    true
  );

  assert.equal(
    matchesOpenArtifactProcess({
      status: 'alive',
      pid: 1234,
      name: 'node.exe',
      commandLine: '"C:\\nvm4w\\nodejs\\node.exe" "C:\\Users\\u\\.cindy-open-artifact\\runtime-0.26.3\\scripts\\open-artifacts.mjs" daemon run',
    }),
    true
  );

  assert.equal(
    matchesOpenArtifactProcess({
      status: 'alive',
      pid: 1235,
      name: 'node.exe',
      commandLine: '"C:\\nvm4w\\nodejs\\node.exe" "C:\\plugins\\open-artifact\\node\\daemon.cjs" "C:\\home"',
    }),
    true
  );

  // Command line unavailable (privilege boundary) on valid host executable falls back to creation-time check
  assert.equal(
    matchesOpenArtifactProcess({
      status: 'alive',
      pid: 1236,
      name: 'Cindy.exe',
      commandLine: null,
    }),
    true
  );
});

test('matchesOpenArtifactProcess rejects unrelated processes even when args mention open-artifact', () => {
  assert.equal(
    matchesOpenArtifactProcess({
      status: 'alive',
      pid: 10948,
      name: 'chrome.exe',
      commandLine: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --type=renderer',
    }),
    false
  );

  // Real counterexample: claude.exe / powershell.exe carrying --plugin-dir=...open-artifact
  assert.equal(
    matchesOpenArtifactProcess({
      status: 'alive',
      pid: 29768,
      name: 'claude.exe',
      commandLine: 'claude.exe --plugin-dir=C:\\Temp\\cindy-plugin-_root__open-artifact',
    }),
    false
  );

  // Cindy renderer or network utility is NOT a NodeService worker
  assert.equal(
    matchesOpenArtifactProcess({
      status: 'alive',
      pid: 15904,
      name: 'Cindy.exe',
      commandLine: '"C:\\Users\\u\\Cindy\\Cindy.exe" --type=renderer --lang=zh-CN',
    }),
    false
  );

  assert.equal(
    matchesOpenArtifactProcess({
      status: 'alive',
      pid: 11332,
      name: 'Cindy.exe',
      commandLine: '"C:\\Users\\u\\Cindy\\Cindy.exe" --type=utility --utility-sub-type=network.mojom.NetworkService',
    }),
    false
  );

  // Unrelated node script
  assert.equal(
    matchesOpenArtifactProcess({
      status: 'alive',
      pid: 14132,
      name: 'node.exe',
      commandLine: '"C:\\nvm4w\\nodejs\\node.exe" "C:\\Users\\u\\automation-hub\\daemon.mjs"',
    }),
    false
  );

  // Unrelated process with null commandLine
  assert.equal(
    matchesOpenArtifactProcess({
      status: 'alive',
      pid: 888,
      name: 'svchost.exe',
      commandLine: null,
    }),
    false
  );
});

test('verifyDaemonProcessIdentity detects PID reuse by creation time even when reused by another NodeService', () => {
  const daemon = {
    pid: 10948,
    port: 58966,
    startedAt: '2026-12-27T04:58:16.542Z',
  };

  // Reused 45 hours later by another Cindy NodeService process
  const verdict = verifyDaemonProcessIdentity(daemon, {
    status: 'alive',
    pid: 10948,
    name: 'Cindy.exe',
    commandLine: '"C:\\Cindy\\Cindy.exe" --type=utility --utility-sub-type=node.mojom.NodeService',
    createdAt: '2026-12-29T02:27:43.080Z',
  });
  assert.equal(verdict.stale, true);
  assert.equal(verdict.reused, true);
  assert.equal(verdict.reason, 'created_after_daemon_start');

  // Genuine daemon created 1.5s BEFORE daemon.json startedAt
  const genuine = verifyDaemonProcessIdentity(daemon, {
    status: 'alive',
    pid: 10948,
    name: 'Cindy.exe',
    commandLine: '"C:\\Cindy\\Cindy.exe" --type=utility --utility-sub-type=node.mojom.NodeService',
    createdAt: '2026-12-27T04:58:15.000Z',
  });
  assert.equal(genuine.matched, true);
  assert.equal(genuine.stale, false);

  // Small clock skew (+5s within 10s tolerance) still treated as genuine
  const withinSkew = verifyDaemonProcessIdentity(daemon, {
    status: 'alive',
    pid: 10948,
    name: 'Cindy.exe',
    commandLine: '"C:\\Cindy\\Cindy.exe" --type=utility --utility-sub-type=node.mojom.NodeService',
    createdAt: '2026-12-27T04:58:21.000Z',
  });
  assert.equal(withinSkew.matched, true);
  assert.equal(withinSkew.stale, false);
});

test('verifyDaemonProcessIdentity fails safe when inspection fails, and marks dead processes stale', () => {
  const daemon = { pid: 10948, port: 58966, startedAt: '2026-12-27T04:58:16.542Z' };

  const unknownVerdict = verifyDaemonProcessIdentity(daemon, { status: 'unknown', error: 'WMI timeout' });
  assert.equal(unknownVerdict.stale, false);
  assert.equal(unknownVerdict.indeterminate, true);

  const deadVerdict = verifyDaemonProcessIdentity(daemon, { status: 'dead' });
  assert.equal(deadVerdict.stale, true);
  assert.equal(deadVerdict.reused, false);
  assert.equal(deadVerdict.reason, 'process_exited');
});

test('runKeepalive ignores stale daemon.json whose PID was reused by chrome.exe and resets failure streak', async () => {
  const tmp = makeTempDir();
  try {
    const homeRoot = path.join(tmp, '.cindy-open-artifact');
    const stateFile = path.join(tmp, 'logs', 'keepalive-health.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ consecutiveUnreachable: 19, lastErrors: ['old error'] }),
      'utf8'
    );

    writeDaemonJson(homeRoot, '86acf54b', {
      url: 'http://127.0.0.1:58966',
      port: 58966,
      pid: 10948,
      token: 'tok',
      version: '0.26.3',
      startedAt: '2026-12-27T04:58:16.542Z',
    });

    const logs = [];
    const errors = [];
    const res = await runKeepalive({
      homeRoot,
      stateFile,
      isPidAlive: () => true,
      fetchJson: async () => {
        throw new Error('fetch failed');
      },
      inspectProcess: async () => ({
        status: 'alive',
        pid: 10948,
        name: 'chrome.exe',
        commandLine: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --type=renderer',
        createdAt: '2026-12-29T02:27:43.080Z',
      }),
      log: (m) => logs.push(m),
      logError: (m) => errors.push(m),
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.status, 'idle');
    assert.equal(res.staleCount, 1);
    assert.equal(res.reusedPidCount, 1);
    assert.equal(errors.length, 0);
    assert.match(logs[0], /\[IDLE\].*忽略 1 个已退出陈旧端点，其中 1 个 PID 已被其他进程复用/);

    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(saved.consecutiveUnreachable, 0);
    assert.equal(saved.ignoredReusedPids.length, 1);
    assert.equal(saved.ignoredReusedPids[0].pid, 10948);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runKeepalive alerts after 3 consecutive failures for a genuine hung Open Artifact daemon', async () => {
  const tmp = makeTempDir();
  try {
    const homeRoot = path.join(tmp, '.cindy-open-artifact');
    const stateFile = path.join(tmp, 'logs', 'keepalive-health.json');
    writeDaemonJson(homeRoot, 'inst-live', {
      url: 'http://127.0.0.1:59001',
      port: 59001,
      pid: 25284,
      token: 'tok',
      startedAt: '2026-12-29T02:00:02.000Z',
    });

    const opts = {
      homeRoot,
      stateFile,
      isPidAlive: () => true,
      fetchJson: async () => {
        throw new Error('This operation was aborted');
      },
      inspectProcess: async () => ({
        status: 'alive',
        pid: 25284,
        name: 'Cindy.exe',
        commandLine: '"C:\\Cindy\\Cindy.exe" --type=utility --utility-sub-type=node.mojom.NodeService',
        createdAt: '2026-12-29T02:00:00.500Z',
      }),
      log: () => {},
      logError: () => {},
    };

    const r1 = await runKeepalive(opts);
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.status, 'warn');
    assert.equal(r1.streak, 1);

    const r2 = await runKeepalive(opts);
    assert.equal(r2.exitCode, 0);
    assert.equal(r2.status, 'warn');
    assert.equal(r2.streak, 2);

    const r3 = await runKeepalive(opts);
    assert.equal(r3.exitCode, 1);
    assert.equal(r3.status, 'error');
    assert.equal(r3.streak, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runKeepalive does not invoke inspectProcess when active daemon responds normally', async () => {
  const tmp = makeTempDir();
  try {
    const homeRoot = path.join(tmp, '.cindy-open-artifact');
    const stateFile = path.join(tmp, 'logs', 'keepalive-health.json');
    writeDaemonJson(homeRoot, 'inst-ok', {
      url: 'http://127.0.0.1:59002',
      port: 59002,
      pid: 25284,
      token: 'tok',
      startedAt: '2026-12-29T02:00:02.000Z',
    });

    let inspected = false;
    const reopened = [];
    const logs = [];
    const res = await runKeepalive({
      homeRoot,
      stateFile,
      isPidAlive: () => true,
      inspectProcess: async () => {
        inspected = true;
        return { status: 'unknown' };
      },
      fetchJson: async (url, init) => {
        if (url.endsWith('/api/open-artifact.artifacts')) {
          return {
            artifacts: [
              { id: 'a1', title: 'Page 1', shared: true, open: true },
              { id: 'a2', title: 'Page 2', shared: true, open: false },
              { id: 'a3', title: 'Private', shared: false, open: false },
            ],
          };
        }
        reopened.push(JSON.parse(init.body));
        return { ok: true };
      },
      log: (m) => logs.push(m),
      logError: () => {},
    });

    assert.equal(inspected, false);
    assert.equal(res.exitCode, 0);
    assert.equal(res.status, 'ok');
    assert.equal(res.activeDaemons, 1);
    assert.equal(res.sharedTotal, 2);
    assert.equal(res.openedAlready, 1);
    assert.equal(res.reopenedCount, 1);
    assert.deepEqual(reopened, [{ id: 'a2', host: false }]);
    assert.match(logs[0], /\[OK\] 活跃端点 1 个，共享页 2 个（已开 1，本次重开 1）。/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('inspectProcessWindows and inspectProcessPosix parse outputs and handle failures cleanly', async () => {
  const winAlive = await inspectProcessWindows(10948, {
    execFileAsync: async () => ({
      stdout: '{"status":"alive","pid":10948,"name":"chrome.exe","commandLine":"chrome --type=renderer","createdAt":"2026-12-29T02:27:43.080Z"}\r\n',
    }),
  });
  assert.equal(winAlive.status, 'alive');
  assert.equal(winAlive.name, 'chrome.exe');

  const winDead = await inspectProcessWindows(10948, {
    execFileAsync: async () => ({ stdout: '{"status":"dead"}\r\n' }),
  });
  assert.equal(winDead.status, 'dead');

  const winErr = await inspectProcessWindows(10948, {
    execFileAsync: async () => {
      throw new Error('CIM access denied');
    },
  });
  assert.equal(winErr.status, 'unknown');

  const posixAlive = await inspectProcessPosix(4242, {
    execFileAsync: async () => ({
      stdout: 'node Tue Dec 29 02:27:43 2026 /usr/bin/node /opt/open-artifact/node/daemon.cjs\n',
    }),
  });
  assert.equal(posixAlive.status, 'alive');
  assert.equal(posixAlive.name, 'node');
  assert.equal(posixAlive.createdAt, '2026-12-29T02:27:43.000Z');
  assert.match(posixAlive.commandLine, /daemon\.cjs/);
});

test('inspectProcessWindows live check against current node process and non-existent pid', {
  skip: process.platform !== 'win32',
}, async () => {
  const selfInfo = await inspectProcessWindows(process.pid);
  assert.equal(selfInfo.status, 'alive');
  assert.equal(selfInfo.pid, process.pid);
  assert.match(String(selfInfo.name), /^node(\.exe)?$/i);
  assert.ok(Number.isFinite(Date.parse(selfInfo.createdAt)));

  const deadInfo = await inspectProcessWindows(999999999);
  assert.equal(deadInfo.status, 'dead');
});
