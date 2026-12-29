const CHANNEL_NAME = 'automation-hub-rpc';
const channel = new BroadcastChannel(CHANNEL_NAME);
const handledReqIds = new Set();
const notifiedAlertIds = new Set();
const MAX_NOTIFIED_IDS = 500;

let currentLocale = 'zh-CN';
let lastBadgeState = { synced: false, unread: false, summary: '' };
let watchdogBusy = false;
let watchdogConsecutiveFails = 0;
let cleanupBusy = false;
let retryNotifyTimer = null;
let cachedLocalScheduleIds = new Set();
let schedulesLoaded = false;

const TERMINAL_RUN_STATUSES = new Set(['success', 'completed', 'failed', 'error', 'skipped', 'cancelled', 'canceled', 'timeout']);

function isZh() {
  return String(currentLocale || '').toLowerCase().startsWith('zh');
}

function rememberNotifiedId(id) {
  notifiedAlertIds.add(id);
  while (notifiedAlertIds.size > MAX_NOTIFIED_IDS) {
    const oldest = notifiedAlertIds.values().next().value;
    notifiedAlertIds.delete(oldest);
  }
}

async function refreshLocale() {
  try {
    const res = await cindy.request({ kind: 'app-context' });
    if (res && res.ok && res.context) {
      currentLocale = res.context.uiLocale || res.context.locale || 'en';
    }
  } catch {
    // keep default
  }
}

async function nodeCall(method, params = {}, options = {}) {
  const payload = {
    method,
    params,
    timeoutMs: options.timeoutMs || 25000,
  };
  if (options.callId) payload.callId = options.callId;
  const response = await cindy.node.request(payload);
  if (!response || !response.ok) {
    throw new Error((response && response.message) || `Node RPC failed: ${method}`);
  }
  return response.result;
}

function parseMcpToolResult(res) {
  if (!res) return { ok: false, error: 'Empty MCP response' };
  const textPart = Array.isArray(res.content)
    ? res.content.find((c) => c && c.type === 'text' && typeof c.text === 'string')
    : null;
  let parsed = null;
  if (textPart) {
    try {
      parsed = JSON.parse(textPart.text);
    } catch {
      parsed = null;
    }
  }
  if (res.isError) {
    return {
      ok: false,
      error: (parsed && (parsed.message || parsed.error)) || (textPart && textPart.text.slice(0, 200)) || 'Host tool returned error',
      data: parsed,
    };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'Host tool returned non-JSON or empty payload' };
  }
  if (parsed.ok !== true) {
    return { ok: false, error: parsed.message || parsed.error || 'Host tool did not return ok:true', data: parsed };
  }
  return { ok: true, data: parsed };
}

async function fetchCindySchedules() {
  try {
    if (!cindy.host || typeof cindy.host.call !== 'function') {
      schedulesLoaded = false;
      return { available: false, items: [], error: 'Host scheduler bridge unavailable' };
    }
    const raw = await cindy.host.call('cindy_scheduler', 'schedule_list', { compact: true });
    const check = parseMcpToolResult(raw);
    if (!check.ok) {
      schedulesLoaded = false;
      return { available: false, items: [], error: check.error };
    }
    const parsed = check.data;
    const items = Array.isArray(parsed.data)
      ? parsed.data
      : Array.isArray(parsed.groups)
        ? (parsed.groups.find((g) => g.local)?.data || [])
        : null;
    if (!Array.isArray(items)) {
      schedulesLoaded = false;
      return { available: false, items: [], error: 'Unexpected schedule_list payload shape' };
    }
    cachedLocalScheduleIds = new Set(items.map((s) => String(s.id || '')).filter(Boolean));
    schedulesLoaded = true;
    return { available: true, items };
  } catch (err) {
    schedulesLoaded = false;
    return { available: false, items: [], error: err && err.message ? err.message : String(err) };
  }
}

function resolveScheduleFinishedAtMs(schedule, runs) {
  if (Array.isArray(runs)) {
    const hasInFlight = runs.some((r) => {
      if (!r || typeof r !== 'object') return false;
      const st = String(r.status || '').toLowerCase();
      if (st && !TERMINAL_RUN_STATUSES.has(st)) return true;
      if (!r.finishedAt && !TERMINAL_RUN_STATUSES.has(st)) return true;
      return false;
    });
    if (hasInFlight) {
      return { ok: false, reason: '存在尚未结束的运行记录' };
    }
  }
  const direct = Number(schedule && schedule.lastFinishedAt);
  if (Number.isFinite(direct) && direct > 0) {
    return { ok: true, finishedAtMs: direct };
  }
  if (Array.isArray(runs) && runs.length > 0) {
    let latest = 0;
    for (const r of runs) {
      const f = Number(r && (r.finishedAt || r.completedAt || r.endedAt));
      if (Number.isFinite(f) && f > latest) latest = f;
    }
    if (latest > 0) {
      return { ok: true, finishedAtMs: latest };
    }
  }
  return { ok: false, reason: '无法确认完成时间（缺少 lastFinishedAt 与有效 run 结束时间）' };
}

async function runExpiredScheduleCleanup(options = {}) {
  if (cleanupBusy) {
    return { ok: false, code: 'BUSY', message: '清理任务正在执行中，请稍候。' };
  }
  cleanupBusy = true;
  const trigger = options.trigger || 'manual';
  const dryRun = Boolean(options.dryRun);
  const callId = options.callId;
  const ranAt = new Date().toISOString();

  try {
    if (!cindy.host || typeof cindy.host.call !== 'function') {
      throw new Error('宿主 cindy_scheduler 通道不可用');
    }
    const cfgRes = await nodeCall('hub/getCleanupConfig', {}, { callId });
    const cfg = cfgRes.config;
    const minAgeHours =
      options.minAgeHours !== undefined && Number.isFinite(Number(options.minAgeHours))
        ? Math.max(1, Math.min(720, Math.round(Number(options.minAgeHours))))
        : cfg.minAgeHours;
    const deviceScope = options.deviceScope || cfg.deviceScope || 'all';
    const minAgeMs = minAgeHours * 3600 * 1000;
    const nowMs = Date.now();

    const listArgs =
      deviceScope === 'local'
        ? { status: 'expired', compact: true }
        : { device: 'all', status: 'expired', compact: true };
    const listRaw = await cindy.host.call('cindy_scheduler', 'schedule_list', listArgs);
    const listCheck = parseMcpToolResult(listRaw);
    if (!listCheck.ok) {
      throw new Error(`查询已过期任务失败：${listCheck.error}`);
    }

    const listData = listCheck.data;
    const groups = Array.isArray(listData.groups)
      ? listData.groups
      : [{ deviceId: 'local', deviceName: 'local', local: true, available: true, ok: true, data: listData.data || [] }];

    const offlineDevices = [];
    const candidates = [];
    const deleted = [];
    const skipped = [];
    const errors = [];
    const archivePaths = new Set();

    for (const g of groups) {
      if (!g || g.ok !== true || g.available === false) {
        offlineDevices.push({
          deviceId: g?.deviceId || 'unknown',
          deviceName: g?.deviceName || g?.deviceId || 'unknown',
          reason: g?.unavailableReason || g?.code || 'OFFLINE',
        });
        continue;
      }

      const targetDevice = g.local ? 'local' : g.deviceId;
      const items = Array.isArray(g.data) ? g.data : [];

      for (const item of items) {
        // Strict filter: ONLY expired AND one-shot (recurring === false)
        if (!item || item.status !== 'expired' || item.recurring !== false) {
          continue;
        }
        const id = String(item.id || '').trim();
        if (!id) continue;

        // Fetch full schedule definition
        const getRaw = await cindy.host.call('cindy_scheduler', 'schedule_get', {
          id,
          device: targetDevice,
        });
        const getCheck = parseMcpToolResult(getRaw);
        if (!getCheck.ok || !getCheck.data || !getCheck.data.data) {
          errors.push({
            deviceName: g.deviceName,
            id,
            name: item.name || id,
            reason: `schedule_get 失败：${getCheck.error || '任务不存在'}`,
          });
          continue;
        }
        const fullSchedule = getCheck.data.data;
        if (fullSchedule.status !== 'expired' || fullSchedule.recurring !== false) {
          skipped.push({
            deviceName: g.deviceName,
            id,
            name: fullSchedule.name || id,
            reason: `二次核对不满足一次性过期条件 (status=${fullSchedule.status}, recurring=${fullSchedule.recurring})`,
          });
          continue;
        }

        // Fetch run history (limit 500)
        const runsRaw = await cindy.host.call('cindy_scheduler', 'schedule_list_runs', {
          scheduleId: id,
          device: targetDevice,
          limit: 500,
        });
        const runsCheck = parseMcpToolResult(runsRaw);
        if (!runsCheck.ok) {
          errors.push({
            deviceName: g.deviceName,
            id,
            name: fullSchedule.name || id,
            reason: `schedule_list_runs 失败：${runsCheck.error}`,
          });
          continue;
        }
        const runs = Array.isArray(runsCheck.data.data) ? runsCheck.data.data : [];
        if (runs.length >= 500) {
          skipped.push({
            deviceName: g.deviceName,
            id,
            name: fullSchedule.name || id,
            reason: '历史 runs 达到 500 条上限，可能存在截断，跳过删除待人工确认',
          });
          continue;
        }

        const fin = resolveScheduleFinishedAtMs(fullSchedule, runs);
        if (!fin.ok) {
          skipped.push({
            deviceName: g.deviceName,
            id,
            name: fullSchedule.name || id,
            reason: fin.reason,
          });
          continue;
        }

        const ageMs = nowMs - fin.finishedAtMs;
        if (ageMs <= minAgeMs) {
          skipped.push({
            deviceName: g.deviceName,
            id,
            name: fullSchedule.name || id,
            finishedAt: new Date(fin.finishedAtMs).toISOString(),
            reason: `完成未满 ${minAgeHours} 小时（已过 ${(ageMs / 3600000).toFixed(1)}h）`,
          });
          continue;
        }

        const entry = {
          deviceId: targetDevice,
          deviceName: g.deviceName || targetDevice,
          id,
          name: fullSchedule.name || id,
          finishedAt: new Date(fin.finishedAtMs).toISOString(),
          ageHours: Number((ageMs / 3600000).toFixed(1)),
          runsCount: runs.length,
        };
        candidates.push(entry);

        if (dryRun) continue;

        // Step 1: Archive strictly before delete and verify read-back
        let archiveRes;
        try {
          archiveRes = await nodeCall(
            'hub/archiveExpiredSchedule',
            {
              deviceId: targetDevice,
              deviceName: g.deviceName || targetDevice,
              schedule: fullSchedule,
              runs,
            },
            { callId, timeoutMs: 20000 }
          );
        } catch (archErr) {
          errors.push({
            deviceName: entry.deviceName,
            id,
            name: entry.name,
            reason: `归档写入/校验失败，已中止删除：${archErr.message}`,
          });
          continue;
        }
        if (!archiveRes || !archiveRes.ok || !archiveRes.verified) {
          errors.push({
            deviceName: entry.deviceName,
            id,
            name: entry.name,
            reason: '归档未通过回读校验，已中止删除',
          });
          continue;
        }
        archivePaths.add(archiveRes.archivePath);

        // Step 2: Delete expired one-shot schedule only after verified archive
        const delRaw = await cindy.host.call('cindy_scheduler', 'schedule_delete', {
          id,
          device: targetDevice,
        });
        const delCheck = parseMcpToolResult(delRaw);
        if (!delCheck.ok) {
          errors.push({
            deviceName: entry.deviceName,
            id,
            name: entry.name,
            reason: `已归档但 schedule_delete 失败：${delCheck.error}`,
          });
          continue;
        }
        deleted.push({
          ...entry,
          archivePath: archiveRes.archivePath,
          previousFailure: delCheck.data?.previousFailure || null,
        });
      }
    }

    const truncatedSkips = skipped.filter((s) => s.reason.includes('500'));
    const summary = {
      ok: true,
      dryRun,
      trigger,
      ranAt,
      minAgeHours,
      deviceScope,
      candidateCount: candidates.length,
      deletedCount: deleted.length,
      skippedCount: skipped.length,
      errorCount: errors.length,
      offlineDevices,
      archivePaths: Array.from(archivePaths),
      candidates: dryRun ? candidates.slice(0, 100) : undefined,
      deleted: deleted.slice(0, 100),
      skipped: skipped.slice(0, 50),
      errors: errors.slice(0, 50),
    };

    if (!dryRun) {
      await nodeCall('hub/recordCleanupRun', { summary }, { callId });

      // Notify only when something was deleted, failed, or hit 500-run truncation warning
      const hasNotice =
        deleted.length > 0 ||
        errors.length > 0 ||
        truncatedSkips.length > 0 ||
        deleted.some((d) => Boolean(d.previousFailure));

      if (hasNotice) {
        const tone = errors.length > 0 ? 'error' : 'info';
        const text = isZh()
          ? `定时任务归档清理完成：已删 ${deleted.length} 条一次性过期任务${errors.length ? `，失败 ${errors.length} 条` : ''}${truncatedSkips.length ? `，截断跳过 ${truncatedSkips.length} 条` : ''}`
          : `Expired schedule cleanup: deleted ${deleted.length} one-shot task(s)${errors.length ? `, ${errors.length} error(s)` : ''}`;
        await sendNotify(tone, text);
      }
    }

    return summary;
  } finally {
    cleanupBusy = false;
  }
}

async function maybeRunScheduledCleanup() {
  if (cleanupBusy) return;
  try {
    const cfgRes = await nodeCall('hub/getCleanupConfig', {}, { timeoutMs: 10000 });
    const cfg = cfgRes && cfgRes.config;
    if (!cfg || !cfg.enabled) return;
    const intervalMs = Math.max(1, Number(cfg.intervalHours) || 6) * 3600 * 1000;
    const lastMs = cfg.lastRunAt ? Date.parse(cfg.lastRunAt) : 0;
    if (!lastMs || Date.now() - lastMs >= intervalMs) {
      await runExpiredScheduleCleanup({ trigger: 'schedule', dryRun: false });
    }
  } catch {
    // non-fatal, retry on next check
  }
}

async function syncBadgeFromAlerts(alerts, daemonOffline = false) {
  const unread = (Array.isArray(alerts) ? alerts : []).filter((a) => !a.acknowledged);
  const count = unread.length;
  const wantUnread = count > 0 || daemonOffline;
  const summary = daemonOffline && count === 0
    ? (isZh() ? '自动化后台守护器离线' : 'Automation daemon offline')
    : wantUnread
      ? (isZh()
          ? `${count} 条自动化报错：${unread[0].jobName}`
          : `${count} automation error(s): ${unread[0].jobName}`
        ).slice(0, 76)
      : '';

  // Always force first sync after boot so stale historical badge gets cleared if unread=0
  if (
    lastBadgeState.synced &&
    lastBadgeState.unread === wantUnread &&
    lastBadgeState.summary === summary
  ) {
    return;
  }
  try {
    const res = await cindy.send(
      wantUnread
        ? { type: 'badge', unread: true, summary }
        : { type: 'badge', unread: false }
    );
    if (res && res.ok) {
      lastBadgeState = { synced: true, unread: wantUnread, summary };
    }
  } catch {
    // keep synced state unchanged so next cycle retries
  }
}

async function sendNotify(tone, text) {
  try {
    const res = await cindy.send({
      type: 'notify',
      tone,
      text: String(text || '').slice(0, 195),
    });
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
}

async function notifyPendingAlerts(alerts) {
  const unread = (Array.isArray(alerts) ? alerts : []).filter((a) => !a.acknowledged);
  const unseen = unread.filter((a) => !notifiedAlertIds.has(a.id));
  if (unseen.length === 0) return false;

  const latest = unseen[0];
  const text =
    unseen.length === 1
      ? (isZh()
          ? `自动化任务「${latest.jobName}」报错：${latest.message}`
          : `Automation "${latest.jobName}" failed: ${latest.message}`)
      : (isZh()
          ? `发现 ${unseen.length} 条自动化报错，最新：「${latest.jobName}」${latest.message}`
          : `${unseen.length} automation errors. Latest: "${latest.jobName}" — ${latest.message}`);

  const delivered = await sendNotify('error', text);
  if (delivered) {
    for (const a of unseen) rememberNotifiedId(a.id);
    return true;
  }
  // Rate-limited (5s host window): schedule single retry without marking unseen alerts as delivered
  if (!retryNotifyTimer) {
    retryNotifyTimer = setTimeout(async () => {
      retryNotifyTimer = null;
      try {
        const ov = await nodeCall('hub/overview', {}, { timeoutMs: 10000 });
        if (ov && ov.ok) await notifyPendingAlerts(ov.alerts);
      } catch {
        // will retry on next periodic poll
      }
    }, 6000);
  }
  return false;
}

async function runStartupAndHealthCheck() {
  if (watchdogBusy) return;
  watchdogBusy = true;
  try {
    const ensure = await nodeCall('hub/ensureDaemon', {}, { timeoutMs: 15000 });
    const daemonOk = Boolean(ensure && ensure.ok);
    const overview = await nodeCall('hub/overview', {}, { timeoutMs: 15000 });
    const alerts = (overview && overview.ok && Array.isArray(overview.alerts)) ? overview.alerts : [];

    await syncBadgeFromAlerts(alerts, !daemonOk);

    // Priority: error notifications first so info toast never blocks error toast via 5s host rate limit
    const sentError = await notifyPendingAlerts(alerts);
    if (!daemonOk && !sentError) {
      await sendNotify(
        'error',
        isZh()
          ? `自动化后台守护器离线且拉起失败：${(ensure && ensure.error) || '请打开自动化管家查看'}`
          : `Automation daemon offline and failed to start: ${(ensure && ensure.error) || 'open Automation Hub'}`
      );
    } else if (ensure && ensure.startedNow && !sentError) {
      await sendNotify(
        'info',
        isZh()
          ? `已自动拉起自动化后台守护器（PID ${ensure.daemon?.pid || '?'}）`
          : `Started Automation Hub background daemon (PID ${ensure.daemon?.pid || '?'})`
      );
    }
    watchdogConsecutiveFails = 0;
  } catch (err) {
    watchdogConsecutiveFails++;
    if (watchdogConsecutiveFails === 2) {
      await syncBadgeFromAlerts([], true);
      await sendNotify(
        'error',
        isZh()
          ? `自动化管家巡检连续失败：${(err && err.message) || '守护通信异常'}`
          : `Automation Hub health check failed repeatedly: ${(err && err.message) || 'IPC error'}`
      );
    }
  } finally {
    watchdogBusy = false;
  }
}

async function getFullOverview(callId) {
  const [hub, cindySchedules, cleanupCfg] = await Promise.all([
    nodeCall('hub/overview', {}, { callId }),
    fetchCindySchedules(),
    nodeCall('hub/getCleanupConfig', {}, { callId }).catch(() => ({ ok: false, config: null })),
  ]);
  await syncBadgeFromAlerts(hub.alerts, !(hub.daemon && hub.daemon.running));
  return {
    ...hub,
    cindySchedules,
    scheduleCleanup: cleanupCfg && cleanupCfg.ok ? cleanupCfg : { ok: false, config: null },
  };
}

// Handle UI requests from main-view.html / panel
channel.onmessage = async (event) => {
  const msg = event && event.data;
  if (!msg || msg.kind !== 'rpc-req' || !msg.reqId) return;
  if (handledReqIds.has(msg.reqId)) return;
  handledReqIds.add(msg.reqId);
  if (handledReqIds.size > 300) {
    const first = handledReqIds.values().next().value;
    handledReqIds.delete(first);
  }

  try {
    let data;
    switch (msg.action) {
      case 'overview':
        data = await getFullOverview();
        break;
      case 'ensureDaemon':
        data = await nodeCall('hub/ensureDaemon');
        break;
      case 'runJob':
        data = await nodeCall('hub/runJob', { jobId: msg.params?.jobId });
        break;
      case 'stopJob':
        data = await nodeCall('hub/stopJob', { jobId: msg.params?.jobId });
        break;
      case 'saveJob':
        data = await nodeCall('hub/saveJob', {
          job: msg.params?.job,
          mode: msg.params?.mode || 'upsert',
        });
        break;
      case 'toggleJob':
        data = await nodeCall('hub/toggleJob', {
          jobId: msg.params?.jobId,
          enabled: msg.params?.enabled,
        });
        break;
      case 'deleteJob':
        data = await nodeCall('hub/deleteJob', { jobId: msg.params?.jobId });
        break;
      case 'getLogs':
        data = await nodeCall('hub/getLogs', { jobId: msg.params?.jobId });
        break;
      case 'ackAlerts': {
        const ids = Array.isArray(msg.params?.ids) ? msg.params.ids : [];
        data = await nodeCall('hub/ackAlerts', { ids });
        // Recompute badge strictly from fresh overview remaining unread alerts
        const fresh = await nodeCall('hub/overview', {}, { timeoutMs: 10000 });
        if (fresh && fresh.ok) {
          await syncBadgeFromAlerts(fresh.alerts, !(fresh.daemon && fresh.daemon.running));
        }
        break;
      }
      case 'refreshWindowsTasks':
        data = await nodeCall('hub/refreshWindowsTasks', {}, { timeoutMs: 35000 });
        break;
      case 'saveCleanupConfig':
        data = await nodeCall('hub/saveCleanupConfig', { patch: msg.params?.patch });
        break;
      case 'runCleanup':
        data = await runExpiredScheduleCleanup({
          trigger: 'manual',
          dryRun: Boolean(msg.params?.dryRun),
          minAgeHours: msg.params?.minAgeHours,
        });
        break;
      case 'schedulerAction': {
        const op = msg.params?.op;
        const scheduleId = String(msg.params?.id || '').trim();
        if (!scheduleId || !['pause', 'resume', 'run_now'].includes(op)) {
          throw new Error('Invalid schedulerAction parameters');
        }
        if (!schedulesLoaded || !cachedLocalScheduleIds.has(scheduleId)) {
          throw new Error('Target schedule ID is not verified in current local schedule list');
        }
        const toolName =
          op === 'pause' ? 'schedule_pause' : op === 'resume' ? 'schedule_resume' : 'schedule_run_now';
        const raw = await cindy.host.call('cindy_scheduler', toolName, { id: scheduleId });
        const check = parseMcpToolResult(raw);
        if (!check.ok) {
          throw new Error(check.error || `Failed to execute ${toolName}`);
        }
        data = check.data;
        break;
      }
      default:
        throw new Error(`Unknown action: ${msg.action}`);
    }
    channel.postMessage({ kind: 'rpc-res', reqId: msg.reqId, ok: true, data });
  } catch (err) {
    channel.postMessage({
      kind: 'rpc-res',
      reqId: msg.reqId,
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
};

// Handle host messages & Agent tool calls
cindy.onHostMessage(async function (msg) {
  if (!msg) return;

  if (msg.type === 'host-context-changed' && msg.context) {
    currentLocale = msg.context.uiLocale || msg.context.locale || 'en';
    channel.postMessage({ kind: 'locale-changed', locale: currentLocale });
    return;
  }

  if (msg.type !== 'tool-call') return;

  try {
    let result;
    if (msg.tool === 'get_automation_overview') {
      result = await getFullOverview(msg.callId);
    } else if (msg.tool === 'ensure_daemon_running') {
      result = await nodeCall('hub/ensureDaemon', {}, { callId: msg.callId });
    } else if (msg.tool === 'run_managed_job') {
      const jobId = String(msg.args?.jobId || '').trim();
      const action = String(msg.args?.action || '').trim();
      if (!jobId) {
        await cindy.send({
          type: 'tool-result',
          callId: msg.callId,
          ok: false,
          errorCode: 'INVALID_ARGS',
          message: '请提供有效的 jobId（如 cindy-repo-sync、open-artifact-keepalive、xueqiu-daily-fetch 或 daemon）。',
        });
        return;
      }
      if (action === 'run') {
        result = await nodeCall('hub/runJob', { jobId }, { callId: msg.callId });
      } else if (action === 'stop') {
        result = await nodeCall('hub/stopJob', { jobId }, { callId: msg.callId });
      } else if (action === 'logs') {
        result = await nodeCall('hub/getLogs', { jobId }, { callId: msg.callId });
      } else {
        await cindy.send({
          type: 'tool-result',
          callId: msg.callId,
          ok: false,
          errorCode: 'INVALID_ARGS',
          message: 'action 必须是 run、stop 或 logs 之一。',
        });
        return;
      }
    } else if (msg.tool === 'cleanup_expired_schedules') {
      const dryRun = msg.args?.dryRun !== false;
      result = await runExpiredScheduleCleanup({
        trigger: 'tool',
        dryRun,
        minAgeHours: msg.args?.minAgeHours,
        callId: msg.callId,
      });
    } else if (msg.tool === 'manage_job_config') {
      const action = String(msg.args?.action || '').trim();
      if (action === 'upsert') {
        result = await nodeCall('hub/saveJob', { job: msg.args?.job, mode: 'upsert' }, { callId: msg.callId });
      } else if (action === 'toggle') {
        result = await nodeCall(
          'hub/toggleJob',
          { jobId: msg.args?.jobId, enabled: msg.args?.enabled },
          { callId: msg.callId }
        );
      } else if (action === 'delete') {
        result = await nodeCall('hub/deleteJob', { jobId: msg.args?.jobId }, { callId: msg.callId });
      } else {
        await cindy.send({
          type: 'tool-result',
          callId: msg.callId,
          ok: false,
          errorCode: 'INVALID_ARGS',
          message: 'action 必须是 upsert、toggle 或 delete 之一。',
        });
        return;
      }
    } else {
      await cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        ok: false,
        errorCode: 'UNKNOWN_TOOL',
        message: `未知工具：${msg.tool}`,
      });
      return;
    }

    await cindy.send({
      type: 'tool-result',
      callId: msg.callId,
      ok: true,
      result,
    });
  } catch (err) {
    await cindy.send({
      type: 'tool-result',
      callId: msg.callId,
      ok: false,
      errorCode: 'EXECUTION_FAILED',
      message: (err && err.message ? err.message : String(err)) + '。请检查自动化后台调度器状态后重试。',
    });
  }
});

// Resident boot sequence: check daemon immediately on Cindy startup, monitor every 30s,
// and check zero-token expired one-shot schedule cleanup every 5 minutes (runs per configured intervalHours)
(async function boot() {
  await refreshLocale();
  setTimeout(() => {
    runStartupAndHealthCheck();
  }, 1500);
  setInterval(() => {
    runStartupAndHealthCheck();
  }, 30000);
  setTimeout(() => {
    maybeRunScheduledCleanup();
  }, 25000);
  setInterval(() => {
    maybeRunScheduledCleanup();
  }, 300000);
})();
