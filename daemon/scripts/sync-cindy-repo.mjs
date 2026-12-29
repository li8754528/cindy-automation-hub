import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const repoDir = process.argv[2] || process.cwd();
const targetBranch = process.argv[3] || 'main';
const remoteName = process.argv[4] || 'origin';
const MIN_MERGE_BUDGET_MS = 30000;
const FETCH_RETRY_DELAYS_MS = [5000, 15000];
const startedAtMs = Date.now();

export function resolveBudgetMs(env = process.env) {
  const explicitSec = Number(env?.SYNC_BUDGET_SEC);
  if (Number.isFinite(explicitSec) && explicitSec > 0) {
    return Math.max(45000, Math.round(explicitSec * 1000));
  }
  const jobTimeoutSec = Number(env?.CINDY_JOB_TIMEOUT_SEC);
  if (Number.isFinite(jobTimeoutSec) && jobTimeoutSec > 0) {
    const marginSec = jobTimeoutSec > 60 ? 30 : 10;
    return Math.max(45000, Math.round((jobTimeoutSec - marginSec) * 1000));
  }
  return 540000;
}

const TOTAL_BUDGET_MS = resolveBudgetMs(process.env);

export function cleanGitOutput(raw) {
  if (!raw) return [];
  return String(raw)
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line.trim();
      const parts = line.split('\r').map((p) => p.trim()).filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : '';
    })
    .filter(Boolean);
}

const TRANSIENT_FETCH_PATTERNS = [
  /schannel:/i,
  /ssl\/tls connection failed/i,
  /ssl_connect|openssl|tls connect error|gnutls_handshake/i,
  /could not resolve host/i,
  /failed to connect/i,
  /connection (?:reset|refused|aborted|timed out)/i,
  /operation timed out/i,
  /recv failure|send failure/i,
  /empty reply from server/i,
  /http\/2 stream|curl 16|curl 28|curl 35|curl 52|curl 56/i,
  /rpc failed/i,
  /the remote end hung up unexpectedly/i,
  /the requested url returned error:\s*(?:429|500|502|503|504)\b/i,
];

const NON_RETRYABLE_FETCH_PATTERNS = [
  /authentication failed/i,
  /permission denied/i,
  /repository not found/i,
  /the requested url returned error:\s*(?:401|403|404)\b/i,
  /does not appear to be a git repository/i,
];

export function isTransientFetchError(err) {
  if (!err || err.code === 'BUDGET_EXHAUSTED') return false;
  const text = [...cleanGitOutput(err.stderr), err.message || ''].join('\n');
  if (!text) return false;
  if (NON_RETRYABLE_FETCH_PATTERNS.some((re) => re.test(text))) return false;
  return TRANSIENT_FETCH_PATTERNS.some((re) => re.test(text));
}

export function formatSyncError(err, totalElapsedMs = Date.now() - startedAtMs, totalBudgetMs = TOTAL_BUDGET_MS) {
  if (err?.code === 'BUDGET_EXHAUSTED') {
    return err.message || `同步总超时预算耗尽（${Math.round(totalBudgetMs / 1000)}s）`;
  }
  const stderrLines = cleanGitOutput(err?.stderr);
  const stdoutLines = cleanGitOutput(err?.stdout);
  const lastLine = stderrLines[stderrLines.length - 1] || stdoutLines[stdoutLines.length - 1] || '';

  if (err?.gitTimedOut || err?.killed || err?.code === 'ETIMEDOUT') {
    const cmd = err?.gitCommand || 'git';
    const elapsedSec = Math.round(totalElapsedMs / 1000);
    const budgetSec = Math.round(totalBudgetMs / 1000);
    const sigPart = err?.signal ? `, signal=${err.signal}` : '';
    const tailPart = lastLine ? `，最后输出：${lastLine}` : '';
    return `${cmd} 超时中止（已耗时 ${elapsedSec}s / 预算 ${budgetSec}s${sigPart}${tailPart}）`;
  }

  if (stderrLines.length > 0) {
    const fatalLines = stderrLines.filter((l) => /^(?:fatal:|error:)/i.test(l));
    const picked = (fatalLines.length > 0 ? fatalLines : stderrLines).slice(-3).join(' | ');
    return picked;
  }
  return err?.message || String(err);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function remainingBudgetMs() {
  return Math.max(0, TOTAL_BUDGET_MS - (Date.now() - startedAtMs));
}

async function git(args, minTimeoutMs = 5000) {
  const rem = remainingBudgetMs();
  const cmdLabel = `git ${args[0] || ''}`.trim();
  if (rem < minTimeoutMs) {
    throw Object.assign(
      new Error(`剩余超时预算不足（${Math.round(rem / 1000)}s < ${Math.round(minTimeoutMs / 1000)}s），无法执行 ${cmdLabel}`),
      { code: 'BUDGET_EXHAUSTED', gitCommand: cmdLabel }
    );
  }
  const cmdStartedMs = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync('git', ['-C', repoDir, ...args], {
      windowsHide: true,
      timeout: rem,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return {
      stdout: String(stdout || '').trim(),
      stderr: String(stderr || '').trim(),
    };
  } catch (err) {
    const timedOut = Boolean(err?.killed || err?.signal === 'SIGTERM' || err?.signal === 'SIGKILL' || err?.code === 'ETIMEDOUT');
    throw Object.assign(err, {
      gitCommand: cmdLabel,
      gitTimedOut: timedOut,
      gitElapsedMs: Date.now() - cmdStartedMs,
    });
  }
}

async function fetchWithRetry(remote) {
  const maxAttempts = FETCH_RETRY_DELAYS_MS.length + 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await git(['fetch', remote, '--prune', '--no-progress'], 10000);
    } catch (err) {
      const delayMs = FETCH_RETRY_DELAYS_MS[attempt - 1];
      const canRetry =
        attempt < maxAttempts &&
        delayMs !== undefined &&
        !err.gitTimedOut &&
        isTransientFetchError(err) &&
        remainingBudgetMs() >= delayMs + 20000;
      if (!canRetry) {
        throw err;
      }
      const brief = formatSyncError(err);
      console.log(
        `[FETCH_RETRY] git fetch 遇瞬态网络/TLS 异常（第 ${attempt}/${maxAttempts} 次）：${brief}；${Math.round(delayMs / 1000)}s 后重试...`
      );
      await sleep(delayMs);
    }
  }
}

function detectBusyMarker(gitDir) {
  const markers = [
    'index.lock',
    'HEAD.lock',
    'MERGE_HEAD',
    'REBASE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'BISECT_LOG',
    'sequencer',
    'rebase-merge',
    'rebase-apply',
  ];
  return markers.find((m) => fs.existsSync(path.join(gitDir, m))) || null;
}

async function inspectWorkingTree() {
  const gitDirRaw = (await git(['rev-parse', '--git-dir'])).stdout;
  const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(repoDir, gitDirRaw);

  // Run slower working-tree status check FIRST, then check busy markers,
  // then read symbolic-ref and HEAD OID last (closest to merge) to minimize switch-branch window.
  const statusOut = (await git(['status', '--porcelain=v1', '--untracked-files=all'])).stdout;
  const dirtyLines = statusOut ? statusOut.split(/\r?\n/).filter(Boolean) : [];
  const activeOp = detectBusyMarker(gitDir);

  let symbolicRef = '';
  try {
    symbolicRef = (await git(['symbolic-ref', '--quiet', 'HEAD'])).stdout;
  } catch {
    symbolicRef = '';
  }
  const headOid = (await git(['rev-parse', '--verify', 'HEAD'])).stdout;

  return {
    gitDir,
    activeOp,
    symbolicRef,
    headOid,
    isDirty: dirtyLines.length > 0,
    dirtyCount: dirtyLines.length,
  };
}

async function main() {
  if (!fs.existsSync(path.join(repoDir, '.git'))) {
    console.error(`[SYNC_ERROR] Repository not found or not a git repo: ${repoDir}`);
    process.exit(1);
  }

  const expectedRef = `refs/heads/${targetBranch}`;
  const remoteRef = `refs/remotes/${remoteName}/${targetBranch}`;

  // 1. Always fetch remote refs first (with bounded retries for transient network/TLS glitches)
  const fetchRes = await fetchWithRetry(remoteName);
  const fetchLines = cleanGitOutput(fetchRes.stderr);
  if (fetchLines.length > 0) {
    console.log(fetchLines.join('\n'));
  }

  let remoteOid = '';
  try {
    remoteOid = (await git(['rev-parse', '--verify', remoteRef])).stdout;
  } catch (err) {
    console.error(`[SYNC_ERROR] Remote ref ${remoteRef} not found after fetch: ${err.message}`);
    process.exit(1);
  }

  // 2. First inspection AFTER fetch
  const snap1 = await inspectWorkingTree();
  if (snap1.activeOp) {
    console.log(
      `[SKIP_MERGE] 已完成 git fetch (${remoteRef}=${remoteOid.slice(0, 11)})；仓库存在忙/进行中标记 (${snap1.activeOp})，跳过合并。`
    );
    return;
  }
  if (snap1.symbolicRef !== expectedRef) {
    console.log(
      `[SKIP_MERGE] 已完成 git fetch (${remoteRef}=${remoteOid.slice(0, 11)})；当前引用为 ${snap1.symbolicRef || 'DETACHED_HEAD'}（非 ${expectedRef}），跳过工作区合并。`
    );
    return;
  }
  if (snap1.isDirty) {
    console.log(
      `[SKIP_MERGE] 已完成 git fetch (${remoteRef}=${remoteOid.slice(0, 11)})；工作区存在 ${snap1.dirtyCount} 项未提交/未跟踪变更，跳过快进合并以保护本地代码。`
    );
    return;
  }

  const counts = (await git(['rev-list', '--left-right', '--count', `${snap1.headOid}...${remoteOid}`])).stdout;
  const [aheadStr = '0', behindStr = '0'] = counts.split(/\s+/);
  const ahead = Number(aheadStr) || 0;
  const behind = Number(behindStr) || 0;

  if (behind === 0) {
    console.log(`[UP_TO_DATE] ${targetBranch} 已是最新 (${snap1.headOid.slice(0, 11)}，领先 ${ahead} 个提交)。`);
    return;
  }
  if (ahead > 0) {
    console.error(
      `[DIVERGED] 本地 ${targetBranch} (${snap1.headOid.slice(0, 11)}) 与 ${remoteRef} (${remoteOid.slice(0, 11)}) 存在分叉（领先 ${ahead}、落后 ${behind}），拒绝非快进合并，请手动处理。`
    );
    process.exit(1);
  }

  // 3. Budget check before merge
  if (remainingBudgetMs() < MIN_MERGE_BUDGET_MS) {
    console.log(
      `[SKIP_MERGE] 已完成 git fetch，但剩余超时预算不足（${Math.round(remainingBudgetMs() / 1000)}s < 30s），跳过本次工作区合并，留待下轮执行。`
    );
    return;
  }

  // 4. Final inspection immediately before merge (status FIRST, then busy markers, then symbolic-ref + HEAD last)
  const snap2 = await inspectWorkingTree();
  if (
    snap2.isDirty ||
    snap2.activeOp ||
    snap2.symbolicRef !== expectedRef ||
    snap2.headOid !== snap1.headOid
  ) {
    console.log(
      `[SKIP_MERGE] 合并前二次核验发现工作区或分支已变化（ref=${snap2.symbolicRef || 'DETACHED'}, head=${snap2.headOid.slice(0, 11)}, dirty=${snap2.dirtyCount}, op=${snap2.activeOp || 'none'}），安全跳过合并。`
    );
    return;
  }

  // 5. Fast-forward merge to pinned verified OID with strict safety flags
  // --no-stat skips diffstat computation & log flooding across large commit spans; --no-progress suppresses \r progress noise
  const mergeRes = await git(
    ['merge', '--ff-only', '--no-stat', '--no-progress', '--no-autostash', '--no-overwrite-ignore', remoteOid],
    MIN_MERGE_BUDGET_MS
  );
  const mergeLines = cleanGitOutput(mergeRes.stdout);
  if (mergeLines.length > 0) {
    console.log(mergeLines.join('\n'));
  }

  // 6. Post-merge verification
  const snapAfter = await inspectWorkingTree();
  if (snapAfter.symbolicRef !== expectedRef || snapAfter.headOid !== remoteOid) {
    console.error(
      `[SYNC_ERROR] 合并后校验异常：ref=${snapAfter.symbolicRef || 'DETACHED'} (期望 ${expectedRef}), head=${snapAfter.headOid.slice(0, 11)} (期望 ${remoteOid.slice(0, 11)})。`
    );
    process.exit(1);
  }

  console.log(
    `[UPDATED] 已快进更新 ${targetBranch}: ${snap1.headOid.slice(0, 11)} -> ${snapAfter.headOid.slice(0, 11)} (+${behind} commits)`
  );
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    const detail = formatSyncError(err, Date.now() - startedAtMs, TOTAL_BUDGET_MS);
    const lockExists = fs.existsSync(path.join(repoDir, '.git', 'index.lock'));
    const lockHint = lockExists ? '（检测到 .git/index.lock 存在，未自动删除，请手动核查）' : '';
    console.error(`[SYNC_ERROR] ${detail}${lockHint}`);
    process.exit(1);
  });
}
