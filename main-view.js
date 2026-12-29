(function () {
  const CHANNEL_NAME = 'automation-hub-rpc';
  const channel = new BroadcastChannel(CHANNEL_NAME);
  const pending = new Map();

  let locale = 'zh-CN';
  let currentPlatform = 'win32';
  let currentData = null;
  let currentTab = 'managed';
  let cindyFilter = 'active';
  let currentLogJobId = null;
  let editingJobId = null;

  // In-flight guards and sequence counters to avoid stale overwrites or log cross-talk
  let refreshInFlight = false;
  let refreshSeq = 0;
  let logReqSeq = 0;

  const I18N = {
    'zh-CN': {
      title: '自动化管家',
      subtitle: '统一管理本机自动化脚本、仓库自动同步、系统计划任务与 Cindy 定时任务',
      startDaemon: '启动守护器',
      daemonRunning: (pid) => `守护器运行中 · PID ${pid}`,
      daemonStopped: '守护器未运行',
      daemonLog: '守护日志',
      refresh: '刷新',
      addJob: '+ 新增脚本',
      statManaged: '统一托管脚本',
      statWindows: '系统计划任务',
      statMac: 'macOS 系统任务',
      statCindy: 'Cindy 定时任务',
      statAlerts: '未读告警 / 异常项',
      enabledOf: (a, b) => `${a} / ${b} 已启用`,
      healthyOf: (a, b) => `${a} / ${b} 状态正常`,
      activeOf: (a, b) => `${a} 活跃 · 共 ${b} 条`,
      cindyUnavailableSub: '调度查询不可用',
      alertsSubOk: '全部监控项状态正常',
      alertsSubErr: (u, bad) => `${u} 条未读告警 · ${bad} 项当前异常`,
      alertBannerTitle: '检测到脚本执行异常',
      ackAll: '标为已读',
      tabManaged: '托管脚本',
      tabWindows: '系统计划任务',
      tabMac: 'macOS 系统任务',
      tabCindy: 'Cindy 定时任务',
      tabAlerts: '告警记录',
      winHint: '保留高权限 / 系统事件触发的原 Windows 计划任务，在此统一监控状态与报错。',
      macHint: '保留原生 macOS LaunchAgent / LaunchDaemon，通过 launchctl 在此统一监控运行状态与退出码。',
      refreshWin: '立即采集计划任务',
      refreshMac: '立即采集系统任务',
      cindyHint: '同步展示本机 Cindy 定时任务（脚本模式与 Agent 模式）',
      alertsHint: '所有托管脚本与系统计划任务的历史异常告警',
      chipActive: '运行中',
      chipPaused: '已暂停',
      chipAll: '全部',
      runNow: '立即运行',
      stop: '停止',
      logs: '日志',
      edit: '编辑',
      enable: '启用',
      disable: '停用',
      delete: '删除',
      pause: '暂停',
      resume: '恢复',
      close: '关闭',
      reloadLog: '刷新日志',
      retry: '重试',
      scheduleLabel: '执行频率',
      nextRunLabel: '下次执行',
      lastRunLabel: '上次执行',
      statsLabel: '累计 / 失败',
      privLabel: '运行权限',
      resultLabel: '上次结果',
      modeLabel: '执行模式',
      never: '尚未运行',
      none: '无',
      statusRunning: '运行中',
      statusOk: '正常',
      statusError: '报错',
      statusDisabled: '已停用',
      statusInterrupted: '上次中断',
      statusIdle: '待机',
      alertRead: '已读',
      alertUnread: '未读',
      cindyActive: '活跃',
      cindyPaused: '已暂停',
      cindyExpired: '已过期',
      cindyUnavailable: (err) => `无法读取 Cindy 定时任务：${err}`,
      everySec: (n) => `每 ${n} 秒`,
      everyMin: (n) => `每 ${n} 分钟`,
      everyHour: (n) => `每 ${n} 小时`,
      dailyAt: (t) => `每天 ${t}`,
      manualOnly: '仅手动执行',
      emptyManaged: '暂无托管脚本，点击右上角「+ 新增脚本」添加。',
      emptyWindows: '未配置受监控的 Windows 计划任务。',
      emptyMac: '未配置受监控的 macOS LaunchAgent（可在 jobs.json 的 watchedLaunchAgents 中添加）。',
      emptyCindy: '当前筛选下没有 Cindy 定时任务。',
      emptyAlerts: '暂无异常告警记录。',
      modalAddTitle: '新增托管脚本',
      modalEditTitle: '编辑托管脚本',
      lblJobId: '任务 ID',
      lblJobName: '任务名称',
      lblJobDesc: '说明',
      lblScheduleType: '调度模式',
      lblInterval: '执行间隔',
      lblDailyTimes: '每日时间（逗号分隔，00:00–23:59）',
      lblCommand: '可执行程序',
      lblTimeout: '超时（秒）',
      lblArgs: '启动参数（每行一个参数）',
      lblCwd: '工作目录',
      lblEnabled: '启用自动调度',
      lblRunOnStart: '守护器启动后立即跑一次',
      optInterval: '固定间隔',
      optDaily: '每天定时',
      optManual: '仅手动执行',
      optUnitSec: '秒',
      optUnitMin: '分钟',
      optUnitHour: '小时',
      btnCancelJob: '取消',
      btnSaveJob: '保存并热重载',
      phJobName: '例如：定时备份数据',
      phJobDesc: '简述用途与预期结果',
      phDailyTimes: '12:30 或 09:00,21:00',
      confirmDelete: (name) => `确定删除托管脚本「${name}」吗？（不会删除磁盘上的原始脚本文件）`,
      confirmCindyRun: (name) => `确定立即触发 Cindy 定时任务「${name}」吗？`,
      cleanupTitle: '自动归档清理一次性已完成定时任务（零 Token）',
      cleanupDesc: '仅清理全部在线设备上状态为 expired 且非循环（recurring=false）的任务；删前强制归档并回读校验，失败绝不删除。',
      cleanupDryRun: '干跑预览',
      cleanupNow: '立即归档清理',
      cleanupIntervalPre: '每',
      cleanupIntervalPost: '小时巡检一次',
      cleanupAgePre: '清理已完成超过',
      cleanupAgePost: '小时的任务',
      cleanupIntervalInvalid: '巡检间隔需在 1–168 小时之间，已还原',
      cleanupAgeInvalid: '保留时长需在 1–720 小时之间，已还原',
      cleanupEnabled: '自动启用',
      cleanupDisabled: '已停用',
      cleanupConfirm: (h) => `确定立即归档并删除全部在线设备上已完成超过 ${h} 小时的一次性定时任务吗？（删除前会先写入本地 JSONL 归档并校验）`,
      cleanupSaved: '已生效',
      cleanupLastRun: (ts, del, err) => `上次运行：${ts} · 已删 ${del} 条${err ? ` · 异常 ${err} 条` : ''}`,
      cleanupNeverRun: '尚未自动运行过（点击「干跑预览」可先查看候选清单）',
      invalidDailyTime: '每日时间格式无效，请使用 00:00–23:59（如 12:30）',
      triggered: '已执行并刷新状态',
      saved: '已保存并热重载守护器',
      daemonOk: '后台守护调度器已在运行',
      acked: '当前可见告警已标记为已读',
      noLogContent: '（暂无日志内容）',
    },
    en: {
      title: 'Automation Hub',
      subtitle: 'Manage local automation scripts, repo auto-sync, Windows tasks, and Cindy schedules in one place',
      startDaemon: 'Start Daemon',
      daemonRunning: (pid) => `Daemon Running · PID ${pid}`,
      daemonStopped: 'Daemon Stopped',
      daemonLog: 'Daemon Log',
      refresh: 'Refresh',
      addJob: '+ Add Script',
      statManaged: 'Managed Scripts',
      statWindows: 'Windows Tasks',
      statMac: 'macOS LaunchAgents',
      statCindy: 'Cindy Schedules',
      statAlerts: 'Unread / Unhealthy',
      enabledOf: (a, b) => `${a} / ${b} enabled`,
      healthyOf: (a, b) => `${a} / ${b} healthy`,
      activeOf: (a, b) => `${a} active · ${b} total`,
      cindyUnavailableSub: 'Scheduler unavailable',
      alertsSubOk: 'All monitored items healthy',
      alertsSubErr: (u, bad) => `${u} unread · ${bad} unhealthy`,
      alertBannerTitle: 'Script Errors Detected',
      ackAll: 'Mark Read',
      tabManaged: 'Managed Scripts',
      tabWindows: 'Windows Tasks',
      tabMac: 'macOS LaunchAgents',
      tabCindy: 'Cindy Schedules',
      tabAlerts: 'Alert History',
      winHint: 'Elevated and event-driven Windows tasks stay native while monitored here for status and errors.',
      macHint: 'Native macOS LaunchAgents / LaunchDaemons stay managed by launchd while monitored here via launchctl.',
      refreshWin: 'Poll Windows Tasks',
      refreshMac: 'Poll LaunchAgents',
      cindyHint: 'Native local Cindy schedules (script mode and agent mode)',
      alertsHint: 'Recent error alerts across managed scripts and Windows tasks',
      chipActive: 'Active',
      chipPaused: 'Paused',
      chipAll: 'All',
      runNow: 'Run Now',
      stop: 'Stop',
      logs: 'Logs',
      edit: 'Edit',
      enable: 'Enable',
      disable: 'Disable',
      delete: 'Delete',
      pause: 'Pause',
      resume: 'Resume',
      close: 'Close',
      reloadLog: 'Reload Logs',
      retry: 'Retry',
      scheduleLabel: 'Schedule',
      nextRunLabel: 'Next Run',
      lastRunLabel: 'Last Run',
      statsLabel: 'Runs / Fails',
      privLabel: 'Privilege',
      resultLabel: 'Last Result',
      modeLabel: 'Mode',
      never: 'Never',
      none: 'None',
      statusRunning: 'Running',
      statusOk: 'Healthy',
      statusError: 'Error',
      statusDisabled: 'Disabled',
      statusInterrupted: 'Interrupted',
      statusIdle: 'Idle',
      alertRead: 'Read',
      alertUnread: 'Unread',
      cindyActive: 'Active',
      cindyPaused: 'Paused',
      cindyExpired: 'Expired',
      cindyUnavailable: (err) => `Failed to load Cindy schedules: ${err}`,
      everySec: (n) => `Every ${n}s`,
      everyMin: (n) => `Every ${n}m`,
      everyHour: (n) => `Every ${n}h`,
      dailyAt: (t) => `Daily at ${t}`,
      manualOnly: 'Manual only',
      emptyManaged: 'No managed scripts yet. Click "+ Add Script" to create one.',
      emptyWindows: 'No watched Windows tasks configured.',
      emptyMac: 'No watched macOS LaunchAgents configured (add entries to watchedLaunchAgents in jobs.json).',
      emptyCindy: 'No Cindy schedules match this filter.',
      emptyAlerts: 'No alerts recorded.',
      modalAddTitle: 'Add Managed Script',
      modalEditTitle: 'Edit Managed Script',
      lblJobId: 'Job ID',
      lblJobName: 'Job Name',
      lblJobDesc: 'Description',
      lblScheduleType: 'Schedule Type',
      lblInterval: 'Interval',
      lblDailyTimes: 'Daily Times (comma-separated, 00:00–23:59)',
      lblCommand: 'Executable',
      lblTimeout: 'Timeout (sec)',
      lblArgs: 'Arguments (one per line)',
      lblCwd: 'Working Directory',
      lblEnabled: 'Enable automatic schedule',
      lblRunOnStart: 'Run once after daemon starts',
      optInterval: 'Fixed Interval',
      optDaily: 'Daily Time',
      optManual: 'Manual Only',
      optUnitSec: 'Seconds',
      optUnitMin: 'Minutes',
      optUnitHour: 'Hours',
      btnCancelJob: 'Cancel',
      btnSaveJob: 'Save & Reload',
      phJobName: 'e.g. Nightly backup',
      phJobDesc: 'Short purpose and expected output',
      phDailyTimes: '12:30 or 09:00,21:00',
      confirmDelete: (name) => `Delete managed job "${name}"? (Original script files on disk will not be removed.)`,
      confirmCindyRun: (name) => `Run Cindy schedule "${name}" now?`,
      cleanupTitle: 'Auto Archive & Clean Expired One-Shot Schedules (0 Token)',
      cleanupDesc: 'Cleans only expired one-shot (recurring=false) schedules across online devices; archives to JSONL and verifies read-back before any deletion.',
      cleanupDryRun: 'Dry-Run Preview',
      cleanupNow: 'Archive & Clean Now',
      cleanupIntervalPre: 'Check every',
      cleanupIntervalPost: 'h',
      cleanupAgePre: 'Clean finished >',
      cleanupAgePost: 'h ago',
      cleanupIntervalInvalid: 'Interval must be 1–168 hours; reverted',
      cleanupAgeInvalid: 'Min age must be 1–720 hours; reverted',
      cleanupEnabled: 'Enabled',
      cleanupDisabled: 'Disabled',
      cleanupConfirm: (h) => `Archive and delete all expired one-shot schedules older than ${h}h across online devices? (Archive is verified before deletion.)`,
      cleanupSaved: 'Updated',
      cleanupLastRun: (ts, del, err) => `Last run: ${ts} · Deleted ${del}${err ? ` · Errors ${err}` : ''}`,
      cleanupNeverRun: 'Not yet run (click Dry-Run Preview to inspect candidates)',
      invalidDailyTime: 'Invalid daily time. Use 00:00–23:59 (e.g. 12:30).',
      triggered: 'Executed and refreshed',
      saved: 'Saved and reloaded daemon',
      daemonOk: 'Background daemon is running',
      acked: 'Visible alerts marked as read',
      noLogContent: '(No log output yet)',
    },
  };

  function isZhLocale() {
    return String(locale || '').toLowerCase().startsWith('zh');
  }

  function dict() {
    return isZhLocale() ? I18N['zh-CN'] : I18N.en;
  }

  function $(id) {
    return document.getElementById(id);
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.classList.add('hidden'), 2800);
  }

  async function detectLocale() {
    try {
      const r = await (await fetch('/app-context')).json();
      if (r && r.context) {
        locale = r.context.uiLocale || r.context.locale || 'en';
      }
    } catch {
      locale = 'en';
    }
    applyStaticTexts();
  }

  function isMacPlatform() {
    return currentPlatform === 'darwin';
  }

  function applyStaticTexts() {
    const t = dict();
    const isMac = isMacPlatform();
    document.documentElement.lang = isZhLocale() ? 'zh-CN' : 'en';
    document.title = t.title;
    $('pageTitle').textContent = t.title;
    $('pageSubtitle').textContent = t.subtitle;
    $('btnEnsureDaemon').textContent = t.startDaemon;
    $('btnDaemonLog').textContent = t.daemonLog;
    $('btnRefresh').textContent = t.refresh;
    $('btnAddJob').textContent = t.addJob;
    $('lblStatManaged').textContent = t.statManaged;
    $('lblStatWindows').textContent = isMac ? t.statMac : t.statWindows;
    $('lblStatCindy').textContent = t.statCindy;
    $('lblStatAlerts').textContent = t.statAlerts;
    $('alertBannerTitle').textContent = t.alertBannerTitle;
    $('btnAckAll').textContent = t.ackAll;
    $('btnAckAllTab').textContent = t.ackAll;
    $('tabManaged').textContent = t.tabManaged;
    $('tabWindows').textContent = isMac ? t.tabMac : t.tabWindows;
    $('tabCindy').textContent = t.tabCindy;
    $('tabAlerts').textContent = t.tabAlerts;
    $('winHint').textContent = isMac ? t.macHint : t.winHint;
    $('btnRefreshWin').textContent = isMac ? t.refreshMac : t.refreshWin;
    $('cindyHint').textContent = t.cindyHint;
    $('alertsHint').textContent = t.alertsHint;
    $('chipCindyActive').textContent = t.chipActive;
    $('chipCindyPaused').textContent = t.chipPaused;
    $('chipCindyAll').textContent = t.chipAll;
    $('btnReloadLog').textContent = t.reloadLog;
    $('btnCloseLog').textContent = t.close;
    $('btnCloseJobModal').textContent = t.close;
    $('lblJobId').textContent = t.lblJobId;
    $('lblJobName').textContent = t.lblJobName;
    $('lblJobDesc').textContent = t.lblJobDesc;
    $('lblScheduleType').textContent = t.lblScheduleType;
    $('lblInterval').textContent = t.lblInterval;
    $('lblDailyTimes').textContent = t.lblDailyTimes;
    $('lblCommand').textContent = t.lblCommand;
    $('lblTimeout').textContent = t.lblTimeout;
    $('lblArgs').textContent = t.lblArgs;
    $('lblCwd').textContent = t.lblCwd;
    $('lblEnabled').textContent = t.lblEnabled;
    $('lblRunOnStart').textContent = t.lblRunOnStart;
    $('optInterval').textContent = t.optInterval;
    $('optDaily').textContent = t.optDaily;
    $('optManual').textContent = t.optManual;
    $('optUnitSec').textContent = t.optUnitSec;
    $('optUnitMin').textContent = t.optUnitMin;
    $('optUnitHour').textContent = t.optUnitHour;
    $('btnCancelJob').textContent = t.btnCancelJob;
    $('btnSaveJob').textContent = t.btnSaveJob;
    $('fJobName').placeholder = t.phJobName;
    $('fJobDesc').placeholder = t.phJobDesc;
    $('fDailyTimes').placeholder = t.phDailyTimes;
    $('fCommand').placeholder = isMac ? 'node / /bin/zsh / python3' : 'node / powershell.exe / python';
    $('fArgs').placeholder = isMac
      ? 'scripts/my-job.mjs\n--flag'
      : '-NoProfile\n-ExecutionPolicy\nBypass\n-File\nC:\\path\\to\\script.ps1';
    $('fCwd').placeholder = isMac
      ? '~/Library/Application Support/cindy-automation-hub'
      : 'C:\\path\\to\\workdir';
    $('cleanupTitle').textContent = t.cleanupTitle;
    $('cleanupDesc').textContent = t.cleanupDesc;
    $('btnCleanupDryRun').textContent = t.cleanupDryRun;
    $('btnCleanupNow').textContent = t.cleanupNow;
    $('lblCleanupIntervalPre').textContent = t.cleanupIntervalPre;
    $('lblCleanupIntervalPost').textContent = t.cleanupIntervalPost;
    $('lblCleanupAgePre').textContent = t.cleanupAgePre;
    $('lblCleanupAgePost').textContent = t.cleanupAgePost;
  }

  channel.onmessage = (event) => {
    const msg = event && event.data;
    if (!msg) return;
    if (msg.kind === 'locale-changed') {
      locale = msg.locale || 'en';
      applyStaticTexts();
      if (currentData) renderAll(currentData);
      return;
    }
    if (msg.kind === 'rpc-res' && msg.reqId && pending.has(msg.reqId)) {
      const entry = pending.get(msg.reqId);
      pending.delete(msg.reqId);
      clearInterval(entry.retryTimer);
      clearTimeout(entry.timeoutTimer);
      if (msg.ok) entry.resolve(msg.data);
      else entry.reject(new Error(msg.error || 'RPC error'));
    }
  };

  async function rpc(action, params = {}) {
    try {
      await fetch('/wake');
    } catch {
      // rely on BroadcastChannel retry
    }
    const reqId = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    return new Promise((resolve, reject) => {
      const send = () => channel.postMessage({ kind: 'rpc-req', reqId, action, params });
      const retryTimer = setInterval(send, 450);
      const timeoutTimer = setTimeout(() => {
        clearInterval(retryTimer);
        pending.delete(reqId);
        reject(new Error('Request timed out'));
      }, 30000);
      pending.set(reqId, { resolve, reject, retryTimer, timeoutTimer });
      send();
    });
  }

  function formatTime(isoOrMs) {
    if (!isoOrMs) return dict().never;
    const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
    if (Number.isNaN(d.getTime())) return dict().never;
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatDuration(ms) {
    if (ms === null || ms === undefined) return '';
    const n = Number(ms);
    if (!Number.isFinite(n)) return '';
    if (n < 1000) return `${Math.round(n)}ms`;
    return `${(n / 1000).toFixed(1)}s`;
  }

  function formatSchedule(sch) {
    const t = dict();
    if (!sch) return t.manualOnly;
    if (sch.type === 'interval') {
      const s = Number(sch.intervalSec) || 0;
      if (s % 3600 === 0 && s >= 3600) return t.everyHour(s / 3600);
      if (s % 60 === 0 && s >= 60) return t.everyMin(s / 60);
      return t.everySec(s);
    }
    if (sch.type === 'daily') {
      return t.dailyAt((sch.times || []).join(', '));
    }
    return t.manualOnly;
  }

  function statusBadge(status) {
    const t = dict();
    switch (status) {
      case 'running': return `<span class="pill pill-info"><span class="dot"></span>${esc(t.statusRunning)}</span>`;
      case 'ok': return `<span class="pill pill-ok"><span class="dot"></span>${esc(t.statusOk)}</span>`;
      case 'error': return `<span class="pill pill-err"><span class="dot"></span>${esc(t.statusError)}</span>`;
      case 'interrupted': return `<span class="pill pill-warn"><span class="dot"></span>${esc(t.statusInterrupted)}</span>`;
      case 'disabled': return `<span class="pill pill-muted"><span class="dot"></span>${esc(t.statusDisabled)}</span>`;
      default: return `<span class="pill pill-muted"><span class="dot"></span>${esc(t.statusIdle)}</span>`;
    }
  }

  function renderAll(data) {
    currentData = data;
    const detectedPlatform = data.platform || (data.daemon && data.daemon.platform);
    if (detectedPlatform && detectedPlatform !== currentPlatform) {
      currentPlatform = detectedPlatform;
      applyStaticTexts();
    }
    const t = dict();

    const daemonPill = $('daemonPill');
    const running = Boolean(data.daemon && data.daemon.running);
    daemonPill.className = `pill ${running ? 'pill-ok' : 'pill-err'}`;
    $('daemonPillText').textContent = running ? t.daemonRunning(Number(data.daemon.pid) || 0) : t.daemonStopped;
    $('btnEnsureDaemon').classList.toggle('hidden', running);

    const managed = data.managedJobs || [];
    const enabledManaged = managed.filter((j) => j.enabled).length;
    const unhealthyManaged = managed.filter((j) => j.runtime && (j.runtime.status === 'error' || j.runtime.status === 'interrupted')).length;
    $('statManaged').textContent = String(managed.length);
    $('statManagedSub').textContent = t.enabledOf(enabledManaged, managed.length);

    const winTasks = Array.isArray(data.watchedSystemTasks)
      ? data.watchedSystemTasks
      : isMacPlatform()
        ? (data.watchedLaunchAgents || [])
        : (data.watchedWindowsTasks || []);
    const healthyWin = winTasks.filter((w) => w.runtime && w.runtime.ok === true && !w.runtime.stale).length;
    const unhealthyWin = winTasks.length - healthyWin;
    $('statWindows').textContent = String(winTasks.length);
    $('statWindowsSub').textContent = t.healthyOf(healthyWin, winTasks.length);

    const cindyBlock = data.cindySchedules || { available: false, items: [] };
    const cindyItems = Array.isArray(cindyBlock.items) ? cindyBlock.items : [];
    const activeCindy = cindyItems.filter((c) => c.status === 'active').length;
    $('statCindy').textContent = cindyBlock.available ? String(activeCindy) : '!';
    $('statCindySub').textContent = cindyBlock.available
      ? t.activeOf(activeCindy, cindyItems.length)
      : t.cindyUnavailableSub;

    const unreadCount = Number(data.unreadAlertCount) || 0;
    const totalUnhealthy = unhealthyManaged + unhealthyWin + (running ? 0 : 1);
    $('statAlerts').textContent = `${unreadCount} / ${totalUnhealthy}`;
    $('statAlertsSub').textContent =
      unreadCount > 0 || totalUnhealthy > 0
        ? t.alertsSubErr(unreadCount, totalUnhealthy)
        : t.alertsSubOk;
    $('statAlertCard').classList.toggle('has-alert', unreadCount > 0 || totalUnhealthy > 0);

    const unreadAlerts = (data.alerts || []).filter((a) => !a.acknowledged);
    const banner = $('alertBanner');
    banner.classList.toggle('hidden', unreadAlerts.length === 0);
    if (unreadAlerts.length > 0) {
      $('alertList').innerHTML = unreadAlerts
        .slice(0, 5)
        .map((a) => `
          <div class="alert-row">
            <div class="alert-row-text">
              <div class="alert-row-title">${esc(a.jobName)} · <span class="muted-text">${esc(formatTime(a.createdAt))}</span></div>
              <div class="alert-row-msg">${esc(a.message)}</div>
            </div>
            ${a.source === 'managed'
              ? `<button class="btn btn-sm btn-secondary" data-open-log="${esc(a.jobId)}">${esc(t.logs)}</button>`
              : ''}
          </div>
        `)
        .join('');
    }

    renderManaged(managed);
    renderWindows(winTasks);
    renderCleanupCard(data.scheduleCleanup);
    renderCindy(cindyBlock);
    renderAlertsHistory(data.alerts || []);
  }

  function renderCleanupCard(cleanupBlock) {
    const t = dict();
    const cfg = cleanupBlock && cleanupBlock.config;
    if (!cfg) return;
    const enabled = Boolean(cfg.enabled);
    const pill = $('cleanupStatusPill');
    pill.className = `pill ${enabled ? 'pill-ok' : 'pill-muted'}`;
    $('cleanupStatusText').textContent = enabled ? t.cleanupEnabled : t.cleanupDisabled;
    $('btnCleanupToggle').textContent = enabled ? t.disable : t.enable;
    $('btnCleanupToggle').setAttribute('data-cleanup-next', enabled ? '0' : '1');
    const intervalVal = String(cfg.intervalHours || 6);
    const ageVal = String(cfg.minAgeHours || 24);
    $('fCleanupInterval').dataset.prevVal = intervalVal;
    $('fCleanupAge').dataset.prevVal = ageVal;
    if (document.activeElement !== $('fCleanupInterval')) {
      $('fCleanupInterval').value = intervalVal;
    }
    if (document.activeElement !== $('fCleanupAge')) {
      $('fCleanupAge').value = ageVal;
    }
    if (cfg.lastRunAt && cfg.lastResult) {
      $('cleanupLastMeta').textContent = t.cleanupLastRun(
        formatTime(cfg.lastRunAt),
        Number(cfg.lastResult.deletedCount) || 0,
        Number(cfg.lastResult.errorCount) || 0
      );
    } else {
      $('cleanupLastMeta').textContent = t.cleanupNeverRun;
    }
  }

  function renderCleanupResultBox(res) {
    const box = $('cleanupOutput');
    if (!res) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    box.classList.toggle('error', (res.errorCount || 0) > 0);
    const lines = [];
    if (res.dryRun) {
      lines.push(
        isZhLocale()
          ? `[预览] 阈值 >${res.minAgeHours}h：发现 ${res.candidateCount} 条可归档清理的一次性过期任务，跳过 ${res.skippedCount} 条${res.offlineDevices?.length ? `，离线设备 ${res.offlineDevices.length} 台` : ''}`
          : `[Preview] >${res.minAgeHours}h: ${res.candidateCount} eligible one-shot expired task(s), ${res.skippedCount} skipped`
      );
      for (const c of (res.candidates || []).slice(0, 12)) {
        lines.push(`• [${c.deviceName}] ${c.name} (已完成 ${c.ageHours}h, runs=${c.runsCount})`);
      }
      if ((res.candidates || []).length > 12) {
        lines.push(`... 还有 ${res.candidates.length - 12} 条`);
      }
    } else {
      lines.push(
        isZhLocale()
          ? `[已执行] 归档并删除 ${res.deletedCount} 条，跳过 ${res.skippedCount} 条，异常 ${res.errorCount} 条`
          : `[Completed] Archived & deleted ${res.deletedCount}, skipped ${res.skippedCount}, errors ${res.errorCount}`
      );
      if (res.archivePaths && res.archivePaths.length) {
        lines.push(`归档文件：${res.archivePaths.join(', ')}`);
      }
      for (const e of (res.errors || []).slice(0, 8)) {
        lines.push(`! [${e.deviceName}] ${e.name}: ${e.reason}`);
      }
    }
    box.textContent = lines.join('\n');
    box.style.whiteSpace = 'pre-wrap';
  }

  function renderManaged(jobs) {
    const t = dict();
    const container = $('managedList');
    if (!jobs.length) {
      container.innerHTML = `<div class="empty-state">${esc(t.emptyManaged)}</div>`;
      return;
    }
    container.innerHTML = jobs
      .map((job) => {
        const rt = job.runtime || {};
        const isRunning = rt.status === 'running';
        const isErr = rt.status === 'error' || rt.status === 'interrupted';
        const lastRunStr = rt.lastRunAt
          ? `${formatTime(rt.lastRunAt)}${rt.lastDurationMs != null ? ' (' + formatDuration(rt.lastDurationMs) + ')' : ''}`
          : t.never;
        const summaryText = isErr ? rt.lastError || rt.lastSummary : rt.lastSummary;
        const runs = Number(rt.runCount) || 0;
        const fails = Number(rt.failCount) || 0;
        return `
          <article class="job-card ${isErr ? 'is-error' : ''}">
            <div class="job-card-head">
              <div>
                <div class="job-title-wrap">
                  <span class="job-title">${esc(job.name)}</span>
                  <span class="job-id">${esc(job.id)}</span>
                  ${statusBadge(rt.status)}
                </div>
                ${job.description ? `<p class="job-desc">${esc(job.description)}</p>` : ''}
              </div>
              <div class="job-actions">
                ${isRunning
                  ? `<button class="btn btn-sm btn-danger-outline" data-stop-job="${esc(job.id)}">${esc(t.stop)}</button>`
                  : `<button class="btn btn-sm btn-primary" data-run-job="${esc(job.id)}">${esc(t.runNow)}</button>`}
                <button class="btn btn-sm btn-secondary" data-open-log="${esc(job.id)}">${esc(t.logs)}</button>
                <button class="btn btn-sm btn-ghost" data-edit-job="${esc(job.id)}">${esc(t.edit)}</button>
                <button class="btn btn-sm btn-ghost" data-toggle-job="${esc(job.id)}" data-next-enabled="${job.enabled ? '0' : '1'}">
                  ${esc(job.enabled ? t.disable : t.enable)}
                </button>
                <button class="btn btn-sm btn-ghost" data-delete-job="${esc(job.id)}">${esc(t.delete)}</button>
              </div>
            </div>
            <div class="job-meta-grid">
              <div class="meta-item">
                <span class="meta-key">${esc(t.scheduleLabel)}</span>
                <span class="meta-val">${esc(formatSchedule(job.schedule))}</span>
              </div>
              <div class="meta-item">
                <span class="meta-key">${esc(t.nextRunLabel)}</span>
                <span class="meta-val">${esc(rt.nextRunAt ? formatTime(rt.nextRunAt) : t.none)}</span>
              </div>
              <div class="meta-item">
                <span class="meta-key">${esc(t.lastRunLabel)}</span>
                <span class="meta-val">${esc(lastRunStr)}</span>
              </div>
              <div class="meta-item">
                <span class="meta-key">${esc(t.statsLabel)}</span>
                <span class="meta-val">${runs} / ${fails}</span>
              </div>
            </div>
            ${summaryText ? `<div class="summary-box ${isErr ? 'error' : ''}">${esc(summaryText)}</div>` : ''}
          </article>
        `;
      })
      .join('');
  }

  function renderWindows(tasks) {
    const t = dict();
    const container = $('windowsList');
    if (!tasks.length) {
      container.innerHTML = `<div class="empty-state">${esc(isMacPlatform() ? t.emptyMac : t.emptyWindows)}</div>`;
      return;
    }
    container.innerHTML = tasks
      .map((item) => {
        const rt = item.runtime || {};
        const isStale = Boolean(rt.stale);
        const ok = rt.ok === true && !isStale;
        const badgeLabel = isStale
          ? (isZhLocale() ? '数据已过期' : 'Stale')
          : (ok ? (rt.state || t.statusOk) : (rt.resultText || t.statusError));
        const badge = ok
          ? `<span class="pill pill-ok"><span class="dot"></span>${esc(badgeLabel)}</span>`
          : `<span class="pill ${isStale ? 'pill-warn' : 'pill-err'}"><span class="dot"></span>${esc(badgeLabel)}</span>`;
        return `
          <article class="job-card ${ok ? '' : 'is-error'}">
            <div class="job-card-head">
              <div>
                <div class="job-title-wrap">
                  <span class="job-title">${esc(item.label || item.taskName)}</span>
                  <span class="job-id">${esc(item.taskName)}</span>
                  ${badge}
                </div>
                ${item.description ? `<p class="job-desc">${esc(item.description)}</p>` : ''}
              </div>
            </div>
            <div class="job-meta-grid">
              <div class="meta-item">
                <span class="meta-key">${esc(t.scheduleLabel)}</span>
                <span class="meta-val">${esc(rt.triggers || '-')}</span>
              </div>
              <div class="meta-item">
                <span class="meta-key">${esc(t.privLabel)}</span>
                <span class="meta-val">${esc([rt.userId, rt.runLevel].filter(Boolean).join(' · ') || '-')}</span>
              </div>
              <div class="meta-item">
                <span class="meta-key">${esc(t.lastRunLabel)}</span>
                <span class="meta-val">${esc(formatTime(rt.lastRunAt))}</span>
              </div>
              <div class="meta-item">
                <span class="meta-key">${esc(t.resultLabel)}</span>
                <span class="meta-val">${esc(rt.resultText || '-')}</span>
              </div>
            </div>
            ${item.scriptPath ? `<div class="summary-box mono">${esc(item.scriptPath)}</div>` : ''}
          </article>
        `;
      })
      .join('');
  }

  function renderCindy(cindyBlock) {
    const t = dict();
    const container = $('cindyList');
    if (!cindyBlock || !cindyBlock.available) {
      container.innerHTML = `
        <div class="empty-state">
          <div>${esc(t.cindyUnavailable((cindyBlock && cindyBlock.error) || 'unavailable'))}</div>
          <div style="margin-top:10px">
            <button class="btn btn-sm btn-secondary" data-retry-overview="1">${esc(t.retry)}</button>
          </div>
        </div>
      `;
      return;
    }
    const items = cindyBlock.items || [];
    const filtered = items.filter((it) => (cindyFilter === 'all' ? true : it.status === cindyFilter));
    if (!filtered.length) {
      container.innerHTML = `<div class="empty-state">${esc(t.emptyCindy)}</div>`;
      return;
    }
    container.innerHTML = filtered
      .map((s) => {
        const isActive = s.status === 'active';
        const statusText =
          s.status === 'active' ? t.cindyActive : s.status === 'paused' ? t.cindyPaused : s.status === 'expired' ? t.cindyExpired : s.status;
        const modeText = s.executionMode === 'script' ? 'Script (0 token)' : `Agent (${s.agentKind || 'default'})`;
        const badge = isActive
          ? `<span class="pill pill-ok"><span class="dot"></span>${esc(statusText)}</span>`
          : `<span class="pill pill-muted"><span class="dot"></span>${esc(statusText)}</span>`;
        return `
          <article class="job-card">
            <div class="job-card-head">
              <div>
                <div class="job-title-wrap">
                  <span class="job-title">${esc(s.name)}</span>
                  <span class="job-id">${esc(s.cronExpr || s.kind || '-')}</span>
                  ${badge}
                </div>
                ${s.workingDir ? `<p class="job-desc mono">${esc(s.workingDir)}</p>` : ''}
              </div>
              <div class="job-actions">
                <button class="btn btn-sm btn-primary" data-cindy-op="run_now" data-cindy-id="${esc(s.id)}" data-cindy-name="${esc(s.name)}">${esc(t.runNow)}</button>
                ${s.status === 'active'
                  ? `<button class="btn btn-sm btn-ghost" data-cindy-op="pause" data-cindy-id="${esc(s.id)}">${esc(t.pause)}</button>`
                  : s.status === 'paused'
                    ? `<button class="btn btn-sm btn-secondary" data-cindy-op="resume" data-cindy-id="${esc(s.id)}">${esc(t.resume)}</button>`
                    : ''}
              </div>
            </div>
            <div class="job-meta-grid">
              <div class="meta-item">
                <span class="meta-key">${esc(t.modeLabel)}</span>
                <span class="meta-val">${esc(modeText)}</span>
              </div>
              <div class="meta-item">
                <span class="meta-key">${esc(t.nextRunLabel)}</span>
                <span class="meta-val">${esc(s.nextFireAt ? formatTime(s.nextFireAt) : t.none)}</span>
              </div>
              <div class="meta-item">
                <span class="meta-key">${esc(t.lastRunLabel)}</span>
                <span class="meta-val">${esc(s.lastFiredAt ? formatTime(s.lastFiredAt) : t.never)}</span>
              </div>
            </div>
          </article>
        `;
      })
      .join('');
  }

  function renderAlertsHistory(alerts) {
    const t = dict();
    const container = $('alertsHistoryList');
    if (!alerts.length) {
      container.innerHTML = `<div class="empty-state">${esc(t.emptyAlerts)}</div>`;
      return;
    }
    container.innerHTML = alerts
      .map((a) => `
        <article class="job-card ${a.acknowledged ? '' : 'is-error'}">
          <div class="job-card-head">
            <div>
              <div class="job-title-wrap">
                <span class="job-title">${esc(a.jobName)}</span>
                <span class="job-id">${esc(a.source)}</span>
                <span class="pill ${a.acknowledged ? 'pill-muted' : 'pill-err'}">${esc(a.acknowledged ? t.alertRead : t.alertUnread)}</span>
              </div>
              <p class="job-desc">${esc(formatTime(a.createdAt))}</p>
            </div>
            ${a.source === 'managed'
              ? `<button class="btn btn-sm btn-secondary" data-open-log="${esc(a.jobId)}">${esc(t.logs)}</button>`
              : ''}
          </div>
          <div class="summary-box error">${esc(a.message)}</div>
          ${a.stderrSnippet ? `<pre class="log-pre" style="margin-top:8px;max-height:140px">${esc(a.stderrSnippet)}</pre>` : ''}
        </article>
      `)
      .join('');
  }

  async function refreshOverview(isAuto = false) {
    if (isAuto && refreshInFlight) return;
    refreshInFlight = true;
    const seq = ++refreshSeq;
    try {
      const data = await rpc('overview');
      if (seq !== refreshSeq) return; // drop stale out-of-order response
      renderAll(data);
    } catch (err) {
      if (!isAuto) showToast(err.message || 'Load failed');
    } finally {
      if (seq === refreshSeq) refreshInFlight = false;
    }
  }

  async function openLogModal(jobId) {
    currentLogJobId = jobId;
    const seq = ++logReqSeq;
    $('logModalTitle').textContent = `${dict().logs} · ${jobId}`;
    $('logModalPath').textContent = '';
    $('logContent').textContent = '...';
    $('logModal').classList.remove('hidden');
    try {
      const res = await rpc('getLogs', { jobId });
      if (seq !== logReqSeq) return; // ignore superseded log load
      $('logModalPath').textContent = res.filePath || '';
      $('logContent').textContent = res.content || dict().noLogContent;
      $('logContent').scrollTop = $('logContent').scrollHeight;
    } catch (err) {
      if (seq !== logReqSeq) return;
      $('logContent').textContent = err.message || 'Failed to read logs';
    }
  }

  function updateScheduleFields() {
    const mode = $('fScheduleType').value;
    $('rowInterval').classList.toggle('hidden', mode !== 'interval');
    $('rowDaily').classList.toggle('hidden', mode !== 'daily');
  }

  function openJobModal(job = null) {
    const t = dict();
    editingJobId = job ? job.id : null;
    $('jobModalTitle').textContent = job ? t.modalEditTitle : t.modalAddTitle;
    $('fJobId').value = job ? job.id : '';
    $('fJobId').disabled = Boolean(job);
    $('fJobName').value = job ? job.name : '';
    $('fJobDesc').value = job ? job.description || '' : '';
    $('fCommand').value = job ? job.command || '' : (isMacPlatform() ? 'node' : 'powershell.exe');
    $('fArgs').value = job && Array.isArray(job.args) ? job.args.join('\n') : '';
    $('fCwd').value = job ? job.cwd || '' : '';
    $('fTimeoutSec').value = job ? job.timeoutSec || 180 : 180;
    $('fEnabled').checked = job ? job.enabled !== false : true;
    $('fRunOnStart').checked = Boolean(job && job.runOnStart);

    const sch = (job && job.schedule) || { type: 'interval', intervalSec: 7200 };
    $('fScheduleType').value = sch.type || 'interval';
    if (sch.type === 'interval') {
      const s = Number(sch.intervalSec) || 7200;
      if (s % 3600 === 0 && s >= 3600) {
        $('fIntervalVal').value = s / 3600;
        $('fIntervalUnit').value = '3600';
      } else if (s % 60 === 0 && s >= 60) {
        $('fIntervalVal').value = s / 60;
        $('fIntervalUnit').value = '60';
      } else {
        $('fIntervalVal').value = s;
        $('fIntervalUnit').value = '1';
      }
    } else if (sch.type === 'daily') {
      $('fDailyTimes').value = (sch.times || ['12:30']).join(',');
    }
    updateScheduleFields();
    $('jobModal').classList.remove('hidden');
  }

  document.addEventListener('click', async (e) => {
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;

    const closeId = target.getAttribute('data-close');
    if (closeId) {
      $(closeId).classList.add('hidden');
      return;
    }

    if (target.getAttribute('data-retry-overview')) {
      refreshOverview(false);
      return;
    }

    const tabBtn = target.closest('[data-tab]');
    if (tabBtn) {
      currentTab = tabBtn.getAttribute('data-tab');
      document.querySelectorAll('.tab').forEach((b) => {
        const active = b.getAttribute('data-tab') === currentTab;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      document.querySelectorAll('.tab-panel').forEach((p) => {
        p.classList.toggle('active', p.id === `panel-${currentTab}`);
      });
      return;
    }

    const filterBtn = target.closest('[data-cindy-filter]');
    if (filterBtn) {
      cindyFilter = filterBtn.getAttribute('data-cindy-filter');
      document.querySelectorAll('[data-cindy-filter]').forEach((c) => {
        c.classList.toggle('active', c.getAttribute('data-cindy-filter') === cindyFilter);
      });
      if (currentData) renderCindy(currentData.cindySchedules);
      return;
    }

    const runId = target.getAttribute('data-run-job');
    if (runId) {
      target.disabled = true;
      try {
        await rpc('runJob', { jobId: runId });
        showToast(dict().triggered);
        await refreshOverview(false);
      } catch (err) {
        showToast(err.message);
      } finally {
        target.disabled = false;
      }
      return;
    }

    const stopId = target.getAttribute('data-stop-job');
    if (stopId) {
      target.disabled = true;
      try {
        await rpc('stopJob', { jobId: stopId });
        await refreshOverview(false);
      } catch (err) {
        showToast(err.message);
      } finally {
        target.disabled = false;
      }
      return;
    }

    const logId = target.getAttribute('data-open-log');
    if (logId) {
      openLogModal(logId);
      return;
    }

    const editId = target.getAttribute('data-edit-job');
    if (editId && currentData) {
      const job = (currentData.managedJobs || []).find((j) => j.id === editId);
      if (job) openJobModal(job);
      return;
    }

    const toggleId = target.getAttribute('data-toggle-job');
    if (toggleId) {
      const enabled = target.getAttribute('data-next-enabled') === '1';
      try {
        await rpc('toggleJob', { jobId: toggleId, enabled });
        showToast(dict().saved);
        await refreshOverview(false);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const deleteId = target.getAttribute('data-delete-job');
    if (deleteId && currentData) {
      const job = (currentData.managedJobs || []).find((j) => j.id === deleteId);
      if (!confirm(dict().confirmDelete((job && job.name) || deleteId))) return;
      try {
        await rpc('deleteJob', { jobId: deleteId });
        showToast(dict().saved);
        await refreshOverview(false);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const cindyOp = target.getAttribute('data-cindy-op');
    const cindyId = target.getAttribute('data-cindy-id');
    if (cindyOp && cindyId) {
      if (cindyOp === 'run_now') {
        const cName = target.getAttribute('data-cindy-name') || cindyId;
        if (!confirm(dict().confirmCindyRun(cName))) return;
      }
      target.disabled = true;
      try {
        await rpc('schedulerAction', { op: cindyOp, id: cindyId });
        showToast(dict().triggered);
        await refreshOverview(false);
      } catch (err) {
        showToast(err.message);
      } finally {
        target.disabled = false;
      }
    }
  });

  $('btnRefresh').addEventListener('click', () => refreshOverview(false));
  $('btnDaemonLog').addEventListener('click', () => openLogModal('daemon'));
  $('btnAddJob').addEventListener('click', () => openJobModal(null));
  $('btnReloadLog').addEventListener('click', () => {
    if (currentLogJobId) openLogModal(currentLogJobId);
  });
  $('fScheduleType').addEventListener('change', updateScheduleFields);

  $('btnEnsureDaemon').addEventListener('click', async () => {
    try {
      const res = await rpc('ensureDaemon');
      showToast(res.ok ? dict().daemonOk : res.error || 'Failed');
      await refreshOverview(false);
    } catch (err) {
      showToast(err.message);
    }
  });

  $('btnRefreshWin').addEventListener('click', async () => {
    const btn = $('btnRefreshWin');
    btn.disabled = true;
    try {
      await rpc('refreshWindowsTasks');
      showToast(dict().triggered);
      await refreshOverview(false);
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  const handleAckVisible = async () => {
    const visibleUnreadIds = ((currentData && currentData.alerts) || [])
      .filter((a) => !a.acknowledged)
      .map((a) => a.id);
    if (visibleUnreadIds.length === 0) return;
    try {
      await rpc('ackAlerts', { ids: visibleUnreadIds });
      showToast(dict().acked);
      await refreshOverview(false);
    } catch (err) {
      showToast(err.message);
    }
  };
  $('btnAckAll').addEventListener('click', handleAckVisible);
  $('btnAckAllTab').addEventListener('click', handleAckVisible);

  async function commitCleanupNumberField(inputEl, fieldKey, min, max, invalidMsgKey) {
    const prev = inputEl.dataset.prevVal || (fieldKey === 'intervalHours' ? '6' : '24');
    const raw = String(inputEl.value ?? '').trim();
    const num = Number(raw);
    if (!raw || !Number.isInteger(num) || num < min || num > max) {
      inputEl.value = prev;
      showToast(dict()[invalidMsgKey]);
      return;
    }
    if (String(num) === prev) {
      inputEl.value = prev;
      return;
    }
    try {
      await rpc('saveCleanupConfig', { patch: { [fieldKey]: num } });
      inputEl.dataset.prevVal = String(num);
      inputEl.value = String(num);
      showToast(dict().cleanupSaved);
      await refreshOverview(false);
    } catch (err) {
      inputEl.value = prev;
      showToast(err.message);
    }
  }

  $('fCleanupInterval').addEventListener('change', () => {
    commitCleanupNumberField($('fCleanupInterval'), 'intervalHours', 1, 168, 'cleanupIntervalInvalid');
  });
  $('fCleanupAge').addEventListener('change', () => {
    commitCleanupNumberField($('fCleanupAge'), 'minAgeHours', 1, 720, 'cleanupAgeInvalid');
  });
  $('fCleanupInterval').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('fCleanupInterval').blur();
  });
  $('fCleanupAge').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('fCleanupAge').blur();
  });

  $('btnCleanupToggle').addEventListener('click', async () => {
    const nextEnabled = $('btnCleanupToggle').getAttribute('data-cleanup-next') === '1';
    try {
      await rpc('saveCleanupConfig', { patch: { enabled: nextEnabled } });
      showToast(dict().cleanupSaved);
      await refreshOverview(false);
    } catch (err) {
      showToast(err.message);
    }
  });

  $('btnCleanupDryRun').addEventListener('click', async () => {
    const btn = $('btnCleanupDryRun');
    btn.disabled = true;
    try {
      const minAgeHours = Number($('fCleanupAge').value) || 24;
      const res = await rpc('runCleanup', { dryRun: true, minAgeHours });
      renderCleanupResultBox(res);
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $('btnCleanupNow').addEventListener('click', async () => {
    const minAgeHours = Number($('fCleanupAge').value) || 24;
    if (!confirm(dict().cleanupConfirm(minAgeHours))) return;
    const btn = $('btnCleanupNow');
    btn.disabled = true;
    try {
      const res = await rpc('runCleanup', { dryRun: false, minAgeHours });
      renderCleanupResultBox(res);
      await refreshOverview(false);
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $('jobForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const mode = $('fScheduleType').value;
    let schedule;
    if (mode === 'interval') {
      const val = Math.max(1, Number($('fIntervalVal').value) || 1);
      const unit = Number($('fIntervalUnit').value) || 3600;
      schedule = { type: 'interval', intervalSec: val * unit };
    } else if (mode === 'daily') {
      const times = $('fDailyTimes')
        .value.split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const valid = times.length > 0 && times.every((item) => {
        const m = /^(\d{1,2}):(\d{2})$/.exec(item);
        if (!m) return false;
        const hh = Number(m[1]);
        const mm = Number(m[2]);
        return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
      });
      if (!valid) {
        showToast(dict().invalidDailyTime);
        return;
      }
      schedule = { type: 'daily', times };
    } else {
      schedule = { type: 'manual' };
    }

    const args = $('fArgs')
      .value.split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const job = {
      id: editingJobId || $('fJobId').value.trim().toLowerCase(),
      name: $('fJobName').value.trim(),
      description: $('fJobDesc').value.trim(),
      schedule,
      command: $('fCommand').value.trim(),
      args,
      cwd: $('fCwd').value.trim(),
      timeoutSec: Number($('fTimeoutSec').value) || 180,
      enabled: $('fEnabled').checked,
      runOnStart: $('fRunOnStart').checked,
    };

    try {
      await rpc('saveJob', { job, mode: editingJobId ? 'update' : 'create' });
      $('jobModal').classList.add('hidden');
      showToast(dict().saved);
      await refreshOverview(false);
    } catch (err) {
      showToast(err.message);
    }
  });

  (async function init() {
    await detectLocale();
    await refreshOverview(false);
    setInterval(() => refreshOverview(true), 12000);
  })();
})();
