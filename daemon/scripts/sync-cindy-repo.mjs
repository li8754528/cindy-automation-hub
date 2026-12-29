import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const execFileAsync = promisify(execFile);

const repoDir = process.argv[2] || process.cwd();
const targetBranch = process.argv[3] || 'main';
const remoteName = process.argv[4] || 'origin';
const TOTAL_BUDGET_MS = Math.max(45000, (Number(process.env.SYNC_BUDGET_SEC) || 260) * 1000);
const MIN_MERGE_BUDGET_MS = 30000;
const startedAtMs = Date.now();

function remainingBudgetMs() {
  return Math.max(0, TOTAL_BUDGET_MS - (Date.now() - startedAtMs));
}

async function git(args, minTimeoutMs = 5000) {
  const rem = remainingBudgetMs();
  if (rem < minTimeoutMs) {
    throw Object.assign(new Error(`Remaining time budget (${rem}ms) too low for git ${args[0]}`), {
      code: 'BUDGET_EXHAUSTED',
    });
  }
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

  // 1. Always fetch remote refs first
  const fetchRes = await git(['fetch', remoteName, '--prune'], 10000);
  if (fetchRes.stderr) {
    console.log(fetchRes.stderr);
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
  const mergeRes = await git(['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', remoteOid], MIN_MERGE_BUDGET_MS);
  if (mergeRes.stdout) {
    console.log(mergeRes.stdout);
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

main().catch((err) => {
  const detail = err?.stderr ? String(err.stderr).trim() : err?.message || String(err);
  const lockExists = fs.existsSync(path.join(repoDir, '.git', 'index.lock'));
  const lockHint = lockExists ? '（检测到 .git/index.lock 存在，未自动删除，请手动核查）' : '';
  console.error(`[SYNC_ERROR] ${detail}${lockHint}`);
  process.exit(1);
});
