集中查看和管理本机（Windows / macOS）上的 Cindy 相关自动化：

- **统一脚本调度与仓库同步**：内置 Cindy 仓库每 2 小时安全快进同步（先 fetch，仅当位于 `main` 且工作区干净时快进合并），统一托管 Open Artifact 保活及自定义本机脚本。
- **登录自启 + Cindy 启动自检**：连接本机独立后台守护进程（Windows 由登录任务 `Cindy-AutomationHub` 启动，macOS 由用户级 `launchd` LaunchAgent `com.cindy.automation-hub` 守护）；Cindy 启动时自动通过本地 IPC 检查并在离线时拉起守护进程。
- **全景监控与报错提醒**：同屏展示托管脚本、受监控的系统计划任务（Windows 计划任务或 macOS LaunchAgent，每 60 秒轮询状态）与本机 Cindy 定时任务；发现失败、超时或异常时弹出轻提示与未读角标，并支持查看滚动日志（单日志上限 256 KB，界面读取最近 16 KB）。
- **零 Token 自动归档清理一次性定时任务**：默认每 6 小时自动巡检全部在线设备上已完成超过 24 小时的一次性（`recurring=false`）定时任务，先归档至 `schedule-archive/expired-schedules-YYYY-MM.jsonl` 并回读校验通过后再删除，支持界面预览与一键清理。

从左侧导航打开「自动化管家」管理脚本，或在对话里说「看看现在有哪些自动化脚本在跑」。

> **使用条件与数据说明**：支持本机 Windows 与 macOS 环境，需先部署本地后台守护目录（macOS 可运行仓库中的 `daemon/install-mac.sh` 一键安装）；本插件本身不联网上传数据，但所托管脚本会按各自逻辑访问本地或网络资源，通过对话工具查询到的任务摘要与日志片段会进入当前 Agent 上下文。修改配置与执行/停止脚本工具需逐次确认。
