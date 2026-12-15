/**
 * console/i18n.js — 控制台基础工具、转义函数与中英双语词典
 * 加载顺序：lib/* → console/i18n.js → console/preview.js → console/clients.js → console/main.js
 */
"use strict";

const $ = (id) => document.getElementById(id);
const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const safeColor = (c) => (/^(#[0-9a-f]{3,8}|rgba?\([\d.,\s%]+\))$/i.test(String(c || "").trim()) ? String(c).trim() : "#ffffff");
const TD_ORIGIN = (location.origin && location.origin !== "null") ? location.origin : "*";

const I18N = {
  zh: {
    consoleSuffix: "· 控制台",
    connecting: "连接中…", svcOk: "服务正常", svcDown: "服务离线",
    tabOverview: "概览 · 预览", tabClients: "通道 · 客户端", tabHistory: "思考流回溯", tabSystem: "系统 · 集成",
    previewTitle: "桌面预览 · 拖拽圆环移动，滚轮缩放，双击定位",
    previewAria: "桌面预览：拖拽或双击移动圆环，滚轮缩放，方向键微调，0 重置",
    previewBadge: "实时预览 · 25fps",
    ring: "圆环", resetPos: "重置位置", ringText: "环带文本", optHeadline: "首句", optFull: "全文",
    visualPreset: "视觉预设", vpHalo: "经典光环", vpPulse: "极简脉冲", vpMatrix: "数据流", vpAmbient: "低功耗微光",
    displayMode: "多屏策略", dmAll: "全部屏幕", dmPrimary: "仅主屏省电", dmFollow: "跟随活跃屏",
    runtime: "运行状态", uptime: "运行时长", memMb: "内存 MB", channels: "数据通道",
    load1m: "负载（1 分钟）", cores: "CPU 核心",
    usageTitle: "TOKEN 用量账本 · 客户端输出文件逆向分析",
    usageScopeBound: "已绑定客户端", usageScopeAll: "本机全部客户端",
    usageRescan: "同步重扫", usageRescanning: "同步中…",
    uPeriodToday: "今日", uPeriodWeek: "本周", uPeriod7d: "近 7 日", uPeriodMonth: "本月",
    uOpenLedger: "热力图账本",
    uKpiTotal: "今日总消耗", uKpiTotalWeek: "本周总消耗", uKpiTotal7d: "近 7 日总消耗", uKpiTotalMonth: "本月总消耗", uKpiTotalDay: "当日总消耗",
    uKpiInCache: "输入 / 缓存命中", uKpiOut: "输出 Token", uKpiCost: "估算费用 ({cur})",
    ledgerKicker: "TOKEN LEDGER · 热力图账本",
    ledgerTitle: "Token 用量热力图与端口明细",
    ledgerThisMonth: "回到本月",
    hmLess: "少", hmMore: "多",
    hmWeekdays: "一,二,三,四,五,六,日",
    ledgerAllPorts: "全部端口",
    ledgerPortTotal: "{name} 消耗",
    ledgerHint: "点击热力图日期查看单日各端口明细；点击端口标签可筛选对应端口用量与费用",
    ledgerCloseBtn: "关闭",
    ledgerLoadingMonth: "正在分析 {m} 月度热力图…",
    ledgerDayTip: "{date} · {tok} tokens · 约 {cost}（点击查看各端口明细）",
    ledgerNoActivity: "{date} · 暂无用量记录",
    pricingTitle: "TOKEN 单价与结算币种（每百万 Tokens）",
    pricingCurrencyLbl: "结算与展示币种",
    pricingCurCny: "¥ 人民币",
    pricingSave: "保存并重算", pricingSaving: "保存中…", pricingReset: "恢复默认",
    pColAi: "已接入 AI", pColCur: "币种", pColIn: "输入 / 1M", pColCache: "缓存 / 1M", pColOut: "输出 / 1M",
    pTagCustom: "自定义", pTagDefault: "默认",
    pEmptyClients: "暂未绑定 AI 客户端，请先前往「通道 · 客户端」启用对应 AI 后再设置单价（全局币种仍可立即生效）。",
    pricingNote: "单价单位为每百万（1M）Tokens；可为不同 AI 分别设置 $ 或 ¥ 单价，软件在逆向解析 Tokens 消耗后按所选结算币种统一换算汇总。",
    pricingSaved: "已保存单价与币种（{sym}），Token 费用已重新计算 ✓",
    pricingCurSynced: "结算币种已切换为 {sym} {cur}，概览页数额已实时同步 ✓",
    pricingResetDone: "已恢复全部 AI 为内置默认单价并重新计算 ✓",
    pricingFailed: "保存失败：{e}",
    uRateTip: "当前单价（/1M）：输入 {sym}{in} · 缓存 {sym}{cache} · 输出 {sym}{out}（{tag}）",
    uChatGPTUnmetered: "ChatGPT Desktop 仅记录进程活动，未取得 Token 用量。该通道未计入合计。",
    uCodexMultiple: "Codex 多模型",
    uMethodExact: "日志计量", uMethodEstimated: "逆向估算", uMethodHybrid: "混合分析", uMethodLive: "实时采集",
    uEmptyBound: "已绑定客户端该周期暂无输出文件或用量记录",
    uEmptyAll: "本机该周期暂无可分析的 AI 客户端输出文件",
    uTryScanAll: "扫描本机全部客户端",
    uFootMeta: "已分析 {files} 个输出文件（耗时 {ms}ms）· 更新于 {time} · 点击柱条可查看单日明细，缺失字段按输出/上下文逆向估算",
    uRowDetail: "输入 {in} · 缓存 {cache}（{hit}%）· 输出 {out}",
    uRowTurns: "{turns} 轮 · {files} 文件",
    aiChannels: "AI 桌面端通道", thSource: "来源", thChannel: "通道", thStatus: "状态",
    thEvents: "事件", thActivity: "最近活动", loading: "加载中…", noChannels: "暂无通道",
    restartServer: "重启服务", restartWallpaper: "重启壁纸",
    restartBoth: "全部重启", openConfig: "完整配置", openDownload: "下载页 ↗", contactDev: "联系开发者 ↗",
    wpBtnOn: "壁纸：开", wpBtnOff: "壁纸：关（省电）",
    wpDisableBtn: "关闭壁纸省电", wpEnableBtn: "开启壁纸", wpSwitching: "切换中…",
    wpOffTitle: "壁纸展示已关闭 · 省电模式",
    wpOffDesc: "已停止桌面壁纸宿主与预览画布渲染，释放 GPU 与常驻内存；思考流文本回溯、实时日志与 Token 用量账本持续运行。",
    wpTurnedOff: "已关闭壁纸（省电模式），释放 GPU 与渲染内存；文本展示与 Token 账本继续运行",
    wpTurnedOn: "已开启桌面壁纸，正在恢复壁纸宿主与预览",
    wpSwitchFailed: "切换壁纸失败：{e}",
    axWallDisabled: "AX 读屏：壁纸已关闭（省电模式，仅采集本地日志与 Token 账本）",
    restartNote: "重启服务让服务端改动生效；重启壁纸会清空渲染内存",
    updTitle: "版本与更新", updChecking: "正在连接 software.terrafin.top 检查版本…",
    updCheckBtn: "检查更新", updDownloadBtn: "下载并校验更新", updOpenPage: "官网下载页 ↗",
    updUpToDate: "当前 v{cur} 已是最新（线上 v{lat}）",
    updAhead: "当前 v{cur} 领先于线上发布版 v{lat}（开发态）",
    updAvailable: "发现新版本 v{lat}（当前 v{cur}）",
    updFailed: "检查更新失败：{e}",
    updBadge: "发现 v{lat} ↑",
    updDownloading: "正在从 software.terrafin.top 下载并校验 SHA-256…",
    updDownloaded: "SHA-256 校验通过，已保存到 {file} 并尝试打开安装器",
    updDownloadFailed: "更新下载/校验失败：{e}",
    updMetaLine: "来源：{src} · 产物：{name} · SHA-256：{sha}",
    aboutTitle: "支持与反馈",
    toolsTitle: "Thinking Desktop Tools · AI 插件与 MCP",
    toolsLoading: "正在读取 MCP / Hook 接入配置…",
    toolsReady: "thinking-desktop-tools v{ver} 就绪 · 已活跃推送源：{n}",
    copyMcpCfg: "复制 MCP 配置", copyHooksCfg: "复制 Claude Hooks", copySkillPath: "复制 Skill 路径", copyPairToken: "复制扩展配对令牌",
    toolsCopied: "已复制 {label} ✓",
    dismissWaiting: "忽略提醒",
    unregFound: "发现未绑定插件来源：",
    quickBind: "一键接入",
    targetInstalled: "已写入",
    targetNotInstalled: "未写入",
    targetInstallBtn: "一键写入",
    targetUninstallBtn: "移除",
    targetSaved: "已写入 {name}（原配置已备份 .td.bak）",
    targetRemoved: "已从 {name} 移除",
    targetFailed: "操作失败：{e}",
    toolsNote: "将 Thinking Desktop 作为标准 MCP Server（thinking-desktop-tools）或生命周期 Hook 接入 Antigravity / Claude Code / Cursor / Codex / Cline，支持主动上报进度、跨客户端回溯与桌面提醒。",
    sysIntegration: "系统集成", axChecking: "AX 读屏：检测中…",
    axAvailableFalse: "AX 读屏：未编译 bin/axread（运行 macos/build-axread.sh）",
    axError: "AX 读屏：检测失败（{e}）",
    axTrusted: "AX 读屏：已授权 · 可读取闭源端文本",
    axUntrusted: "AX 读屏：未授权（辅助功能里添加「Thinking Desktop Wallpaper」）",
    axHostUntrusted: "AX 读屏：壁纸 App 未授权（辅助功能里移除「Thinking Desktop Wallpaper」后重新添加）",
    axWaiting: "AX 读屏：等待壁纸上报授权状态…",
    axUnreachable: "AX 读屏：服务不可达",
    grant: "去授权", recheck: "重新检测",
    axNote: "授权后 Gemini / ChatGPT 等不落盘日志的桌面端也能读到真实文本；未授权时只显示工作强度。<br>托盘只在 Finder 为前台时显示（避免遮挡其它应用窗口），切到别的应用会自动收起。",
    liveLog: "实时日志", autoScroll: "自动滚动", noLogs: "（暂无日志）",
    bindTitle: "绑定客户端 · 粒子颜色", bindClient: "客户端", bindIcon: "商标 / 动效",
    bindFolder: "文件夹", bindColor: "粒子颜色", bindText: "正文", bindTextTip: "开启后才读取本地会话正文或 AX 文本（默认关闭）",
    bindNote: "第一列选择客户端（默认仅采集状态，勾选「正文」才读取日志/会话正文）；第二列导入动图；第三列设置客户端文件夹；第四列设置粒子颜色。",
    particleColor: "粒子颜色", cancel: "取消", apply: "应用",
    hexError: "请输入 3 位或 6 位十六进制色号，例如 #ABC 或 #8B5CF6。",
    cropTitle: "自由裁切", cropPreview: "图标预览", cropZoom: "缩放", cropReset: "重置",
    cropHint: "拖动图片定位，拖动四角裁切，滚轮缩放。", cropApply: "导入并应用",
    cropInvalid: "无法读取图片，请重新选择 PNG、GIF、WebP 或 JPEG 文件。",
    fsTitle: "选择 AI 客户端文件夹", fsShowHidden: "显示隐藏目录（如 .dsh / .claude）", up: "上一级", pickFolder: "选择此文件夹",
    svcDownTitle: "服务未运行", svcDownBody: "等待 Thinking Desktop 服务恢复后自动重连…",
    justNow: "刚刚", secAgo: "{n}s 前", minAgo: "{n}m 前", hourAgo: "{n}h 前",
    stTurn: "回合进行中", stTool: "工具执行中", stWork: "工作中", stIdle: "空闲",
    restartingWallpaper: "正在重启壁纸…", restartingServer: "正在重启服务…", restartingAll: "正在全部重启…",
    restartSent: "重启指令已发出，等待服务恢复…", restartFailed: "重启失败：{e}", restarted: "服务已重启完成",
    saved: "已保存", saveFailed: "保存失败", textSwitched: "环带文本已切换",
    cutWarn: "圆环被屏幕{edges}边缘裁切（与桌面一致）", edgeL: "左", edgeR: "右", edgeU: "上", edgeD: "下",
    deskMeta: "{w}×{h} · 预览 {p}%",
    notInstalled: "未安装", importGif: "导入动图", defaultPath: "默认探测路径（点击浏览）",
    browse: "浏览", remove: "删除", disable: "停用",
    gifTooBig: "动图过大（上限 8MB）", gifUpdated: "动图已更新", gifFailed: "动图上传失败",
    pathMissing: "路径不存在，已保存但不会生效", folderSaved: "文件夹已保存，重启服务后生效",
    pathReset: "已恢复默认探测路径，重启服务后生效", loadFailed: "读取失败：{e}",
    confirmDelete: "删除自定义客户端「{name}」？",
    chooseClient: "＋ 选择客户端…", customEllipsis: "＋ 自定义…",
    customName: "自定义客户端名称（例如 Workbody / Qwen / 豆包）",
    pickClientFirst: "选择客户端后可浏览文件夹",
    cannotRead: "无法读取：{p}", emptyFolder: "（空文件夹）", browseFrom: "从哪个路径开始浏览？",
    histTitle: "思考流回溯", histAllSrc: "全部来源", histAllDates: "全部日期",
    histSearchPh: "搜索文本或工作区…", histQueryBtn: "查询", histExportBtn: "导出", histEmpty: "暂无思考流记录",
    guideSecTitle: "使用指南 · 快速配置",
    guideOpenBtn: "查看使用指南",
    guideStatusAuto: "打开软件时自动弹出；浏览后可勾选「下次更新前不再弹出」",
    guideStatusMuted: "已设为 v{v} 下次更新前不再自动弹出（可随时点击左侧按钮重新查看）",
    guideKicker: "QUICK START · 使用指南",
    guideTitle: "欢迎使用 Thinking Desktop — 4 步完成配置",
    guideLead: "遵循本地优先与隐私优先原则：所有服务仅运行在 127.0.0.1，首次使用按下方步骤勾选需要接入的 AI 即可立即生效。后续可随时在「系统 · 集成」中重新打开本指南。",
    guideS1Title: "接入本机 AI 客户端（通道 · 客户端）",
    guideS1Desc: "前往「通道 · 客户端」勾选启用已安装的 AI（支持 DeepSeek Harness、Kimi Desktop、Gemini 普通聊天、Antigravity Agent、Codex、Claude Code、Cline、Ollama 及自定义客户端）。",
    guideS1Tip: "隐私提示：默认仅采集工作状态与 Token 用量，勾选「正文」后才会读取思考文本；Gemini 普通聊天与 Antigravity 已拆分为双通道独立统计。",
    guideGoClients: "前往「通道 · 客户端」配置 →",
    guideS2Title: "调整壁纸布局或切换省电模式（概览 · 预览）",
    guideS2Desc: "在「概览 · 预览」中可直接拖拽圆环定位、滚轮缩放、切换视觉预设与多屏策略；点击顶栏「壁纸：开 / 关」可随时关闭壁纸释放 GPU 与内存，仅保留文本回溯与 Token 账本。",
    guideGoOverview: "查看「概览 · 预览」→",
    guideS3Title: "同步 Token 用量账本与设置单价币种",
    guideS3Desc: "「概览 · 预览」底部的 Token 账本自动从客户端本地输出文件逆向分析今日 / 本周 / 近 7 日消耗；在「系统 · 集成」可切换 $ USD / ¥ 人民币并自定义各 AI 每百万 Token 单价。",
    guideGoPricing: "设置单价与币种 →",
    guideS4Title: "可选进阶：MCP 插件、Claude Hooks 与 AX 读屏",
    guideS4Desc: "在「系统 · 集成」可一键复制或写入 Thinking Desktop Tools（MCP / Hooks）实现多 Agent 协作树与待确认提醒；如需读取闭源桌面端正文，可按提示开启 macOS 辅助功能（AX）授权。",
    guideGoSystem: "打开「系统 · 集成」→",
    guideDontShow: "下次更新前不再弹出",
    guideStartBtn: "完成并关闭",
  },
  en: {
    consoleSuffix: "· CONSOLE",
    connecting: "Connecting…", svcOk: "Service online", svcDown: "Service offline",
    tabOverview: "Overview", tabClients: "Channels · Clients", tabHistory: "Thought History", tabSystem: "System",
    previewTitle: "DESKTOP PREVIEW · Drag to move · Scroll to zoom · Double-click to place",
    previewAria: "Desktop preview: drag or double-click to move the ring, scroll to zoom, arrow keys to nudge, 0 to reset",
    previewBadge: "LIVE PREVIEW · 25fps",
    ring: "Ring", resetPos: "Reset position", ringText: "Ring text", optHeadline: "Headline", optFull: "Full text",
    visualPreset: "Visual", vpHalo: "Classic Halo", vpPulse: "Minimal Pulse", vpMatrix: "Data Matrix", vpAmbient: "Low-Power Ambient",
    displayMode: "Displays", dmAll: "All displays", dmPrimary: "Primary only (eco)", dmFollow: "Follow active",
    runtime: "RUNTIME", uptime: "Uptime", memMb: "Memory MB", channels: "Channels",
    load1m: "Load (1 min)", cores: "CPU cores",
    usageTitle: "TOKEN USAGE LEDGER · CLIENT OUTPUT REVERSE ANALYSIS",
    usageScopeBound: "Bound clients", usageScopeAll: "All local clients",
    usageRescan: "Sync & scan", usageRescanning: "Syncing…",
    uPeriodToday: "Today", uPeriodWeek: "This Week", uPeriod7d: "7 Days", uPeriodMonth: "This Month",
    uOpenLedger: "Heatmap Ledger",
    uKpiTotal: "Today total", uKpiTotalWeek: "This week total", uKpiTotal7d: "7-day total", uKpiTotalMonth: "This month total", uKpiTotalDay: "Day total",
    uKpiInCache: "Input / Cache hit", uKpiOut: "Output tokens", uKpiCost: "Est. cost ({cur})",
    ledgerKicker: "TOKEN LEDGER · HEATMAP",
    ledgerTitle: "Token Usage Heatmap & Port Breakdown",
    ledgerThisMonth: "Current Month",
    hmLess: "Less", hmMore: "More",
    hmWeekdays: "Mon,Tue,Wed,Thu,Fri,Sat,Sun",
    ledgerAllPorts: "All ports",
    ledgerPortTotal: "{name} total",
    ledgerHint: "Click any heatmap day to inspect per-port breakdown; select a port pill to filter usage & cost",
    ledgerCloseBtn: "Close",
    ledgerLoadingMonth: "Analyzing heatmap for {m}…",
    ledgerDayTip: "{date} · {tok} tokens · ~{cost} (click to inspect ports)",
    ledgerNoActivity: "{date} · No recorded usage",
    pricingTitle: "TOKEN PRICING & CURRENCY (PER 1M TOKENS)",
    pricingCurrencyLbl: "Display currency",
    pricingCurCny: "¥ CNY",
    pricingSave: "Save & recalculate", pricingSaving: "Saving…", pricingReset: "Reset defaults",
    pColAi: "Connected AI", pColCur: "Cur", pColIn: "Input / 1M", pColCache: "Cache / 1M", pColOut: "Output / 1M",
    pTagCustom: "Custom", pTagDefault: "Default",
    pEmptyClients: "No AI clients enabled yet. Bind clients in “Channels · Clients” to set per-AI prices (global currency still applies).",
    pricingNote: "Prices are per 1M tokens. Each AI can be priced in $ or ¥; reverse-analyzed token usage is automatically converted and summed in your chosen display currency.",
    pricingSaved: "Pricing & currency ({sym}) saved — costs recalculated ✓",
    pricingCurSynced: "Currency switched to {sym} {cur} — Overview amounts updated ✓",
    pricingResetDone: "Reset all AI prices to built-in defaults and recalculated ✓",
    pricingFailed: "Save failed: {e}",
    uRateTip: "Rate (/1M): In {sym}{in} · Cache {sym}{cache} · Out {sym}{out} ({tag})",
    uChatGPTUnmetered: "ChatGPT Desktop activity is monitored, but token counts are unavailable and excluded from totals.",
    uCodexMultiple: "Multiple Codex models",
    uMethodExact: "Logged usage", uMethodEstimated: "Reverse est.", uMethodHybrid: "Hybrid", uMethodLive: "Live",
    uEmptyBound: "No output files or usage recorded for bound clients in this period",
    uEmptyAll: "No local AI client output files found in this period",
    uTryScanAll: "Scan all local clients",
    uFootMeta: "Analyzed {files} output file(s) ({ms}ms) · updated {time} · click any day bar to inspect · missing fields reverse-estimated",
    uRowDetail: "In {in} · Cache {cache} ({hit}%) · Out {out}",
    uRowTurns: "{turns} turns · {files} files",
    aiChannels: "AI DESKTOP CHANNELS", thSource: "Source", thChannel: "Channel", thStatus: "Status",
    thEvents: "Events", thActivity: "Last activity", loading: "Loading…", noChannels: "No channels",
    restartServer: "Restart service", restartWallpaper: "Restart wallpaper",
    restartBoth: "Restart all", openConfig: "Settings", openDownload: "Downloads ↗", contactDev: "Contact Dev ↗",
    wpBtnOn: "Wallpaper: ON", wpBtnOff: "Wallpaper: OFF (Eco)",
    wpDisableBtn: "Turn off (Eco)", wpEnableBtn: "Enable wallpaper", wpSwitching: "Switching…",
    wpOffTitle: "Wallpaper disabled · Eco mode",
    wpOffDesc: "Desktop wallpaper host and preview canvas are stopped to save GPU, RAM, and battery. Thought history, live logs, and the Token ledger keep running.",
    wpTurnedOff: "Wallpaper disabled (Eco mode) — GPU/RAM released; thought history & Token ledger stay active",
    wpTurnedOn: "Wallpaper enabled — restoring desktop wallpaper host & preview",
    wpSwitchFailed: "Failed to switch wallpaper: {e}",
    axWallDisabled: "AX reader: wallpaper is OFF (Eco mode; local logs & Token ledger remain active)",
    restartNote: "Restart the service to apply server changes; restarting the wallpaper clears its render memory",
    updTitle: "VERSION & UPDATES", updChecking: "Checking software.terrafin.top for updates…",
    updCheckBtn: "Check updates", updDownloadBtn: "Download & verify", updOpenPage: "Download page ↗",
    updUpToDate: "Up to date: v{cur} (online v{lat})",
    updAhead: "Local v{cur} is ahead of online release v{lat}",
    updAvailable: "Update available: v{lat} (current v{cur})",
    updFailed: "Update check failed: {e}",
    updBadge: "v{lat} available ↑",
    updDownloading: "Downloading from software.terrafin.top & verifying SHA-256…",
    updDownloaded: "SHA-256 verified! Saved to {file} and launched installer",
    updDownloadFailed: "Update download/verify failed: {e}",
    updMetaLine: "Source: {src} · Package: {name} · SHA-256: {sha}",
    aboutTitle: "SUPPORT & FEEDBACK",
    toolsTitle: "THINKING DESKTOP TOOLS · MCP & HOOKS",
    toolsLoading: "Loading MCP / Hook config…",
    toolsReady: "thinking-desktop-tools v{ver} ready · active push sources: {n}",
    copyMcpCfg: "Copy MCP JSON", copyHooksCfg: "Copy Claude Hooks", copySkillPath: "Copy Skill path", copyPairToken: "Copy Extension Token",
    toolsCopied: "Copied {label} ✓",
    dismissWaiting: "Dismiss",
    unregFound: "Unbound plugin source detected:",
    quickBind: "Bind",
    targetInstalled: "Configured",
    targetNotInstalled: "Not configured",
    targetInstallBtn: "One-click install",
    targetUninstallBtn: "Remove",
    targetSaved: "Merged into {name} (.td.bak backup created)",
    targetRemoved: "Removed from {name}",
    targetFailed: "Failed: {e}",
    toolsNote: "Connect Thinking Desktop as a standard MCP server (thinking-desktop-tools) or lifecycle hook in Antigravity, Claude Code, Cursor, Codex, or Cline for proactive status streaming, cross-client recall, and desktop alerts.",
    sysIntegration: "SYSTEM INTEGRATION", axChecking: "AX reader: checking…",
    axAvailableFalse: "AX reader: bin/axread not built (run macos/build-axread.sh)",
    axError: "AX reader: check failed ({e})",
    axTrusted: "AX reader: authorized · closed-source text available",
    axUntrusted: "AX reader: not authorized (add “Thinking Desktop Wallpaper” in Accessibility)",
    axHostUntrusted: "AX reader: wallpaper app not authorized (remove and re-add “Thinking Desktop Wallpaper” in Accessibility)",
    axWaiting: "AX reader: waiting for the wallpaper to report authorization…",
    axUnreachable: "AX reader: service unreachable",
    grant: "Grant access", recheck: "Re-check",
    axNote: "When authorized, Gemini / ChatGPT (which keep no local logs) also contribute real text; otherwise only activity intensity is shown.<br>The tray only appears while Finder is frontmost so it never covers other apps.",
    liveLog: "LIVE LOG", autoScroll: "Auto-scroll", noLogs: "(no logs yet)",
    bindTitle: "BOUND CLIENTS · PARTICLE COLOR", bindClient: "Client", bindIcon: "Logo / motion",
    bindFolder: "Folder", bindColor: "Particle color", bindText: "Text", bindTextTip: "Opt-in to read local session text or AX text (off by default)",
    bindNote: "Column 1 picks a client (status-only by default; check Text to read logs/session text); column 2 imports an animated logo; column 3 sets the client folder; column 4 sets the particle color.",
    particleColor: "Particle color", cancel: "Cancel", apply: "Apply",
    hexError: "Enter 3 or 6 hex digits, e.g. #ABC or #8B5CF6.",
    cropTitle: "Free crop", cropPreview: "Icon preview", cropZoom: "Zoom", cropReset: "Reset",
    cropHint: "Drag the image to move it. Drag corners to crop. Scroll to zoom.", cropApply: "Import & apply",
    cropInvalid: "Cannot read this image. Choose a PNG, GIF, WebP or JPEG file.",
    fsTitle: "Choose AI client folder", fsShowHidden: "Show hidden folders (e.g. .dsh / .claude)", up: "Up", pickFolder: "Use this folder",
    svcDownTitle: "Service not running", svcDownBody: "Reconnecting automatically when the Thinking Desktop service is back…",
    justNow: "just now", secAgo: "{n}s ago", minAgo: "{n}m ago", hourAgo: "{n}h ago",
    stTurn: "Turn running", stTool: "Tool running", stWork: "Working", stIdle: "Idle",
    restartingWallpaper: "Restarting wallpaper…", restartingServer: "Restarting service…", restartingAll: "Restarting everything…",
    restartSent: "Restart requested; waiting for the service…", restartFailed: "Restart failed: {e}", restarted: "Service restarted",
    saved: "Saved", saveFailed: "Save failed", textSwitched: "Ring text updated",
    cutWarn: "Ring is clipped by the {edges} screen edge (same on desktop)", edgeL: "left", edgeR: "right", edgeU: "top", edgeD: "bottom",
    deskMeta: "{w}×{h} · preview {p}%",
    notInstalled: "not installed", importGif: "Import image", defaultPath: "Default path (click to browse)",
    browse: "Browse", remove: "Remove", disable: "Disable",
    gifTooBig: "Image too large (max 8 MB)", gifUpdated: "Image updated", gifFailed: "Image upload failed",
    pathMissing: "Path does not exist; saved but inactive", folderSaved: "Folder saved; restart the service to apply",
    pathReset: "Default path restored; restart the service to apply", loadFailed: "Load failed: {e}",
    confirmDelete: "Delete custom client “{name}”?",
    chooseClient: "＋ Select client…", customEllipsis: "＋ Custom…",
    customName: "Custom client name (e.g. Workbody / Qwen / Doubao)",
    pickClientFirst: "Select a client to browse folders",
    cannotRead: "Cannot read: {p}", emptyFolder: "(empty folder)", browseFrom: "Browse from which path?",
    histTitle: "THOUGHT HISTORY", histAllSrc: "All sources", histAllDates: "All dates",
    histSearchPh: "Search text or workspace…", histQueryBtn: "Search", histExportBtn: "Export", histEmpty: "No thought records yet",
    guideSecTitle: "USER GUIDE · QUICK SETUP",
    guideOpenBtn: "Open User Guide",
    guideStatusAuto: "Shown automatically on launch; check “Don’t show until next update” before closing",
    guideStatusMuted: "Muted until the next update after v{v} (click the button to open anytime)",
    guideKicker: "QUICK START · USER GUIDE",
    guideTitle: "Welcome to Thinking Desktop — 4-Step Setup",
    guideLead: "Local-first & privacy-first: everything runs on 127.0.0.1. Enable the AI clients you use below to get started immediately. You can reopen this guide anytime under System.",
    guideS1Title: "Connect Your Local AI Clients (Channels · Clients)",
    guideS1Desc: "Open Channels · Clients to enable installed AI apps (DeepSeek Harness, Kimi Desktop, Gemini Chat, Antigravity Agent, Codex, Claude Code, Cline, Ollama, or custom folders).",
    guideS1Tip: "Privacy tip: status & token usage only by default; check Text to read thought logs. Gemini Chat and Antigravity run as two independent channels.",
    guideGoClients: "Open Channels · Clients →",
    guideS2Title: "Customize Wallpaper Layout or Eco Mode (Overview)",
    guideS2Desc: "Drag the ring to reposition, scroll to zoom, or pick visual presets in Overview. Use Wallpaper: ON/OFF in the top bar anytime to free GPU/RAM while keeping thought history & token ledger active.",
    guideGoOverview: "Go to Overview →",
    guideS3Title: "Sync Token Ledger & Configure Pricing",
    guideS3Desc: "The Token Ledger analyzes local client output files for Today / This Week / Last 7 Days. Switch between $ USD and ¥ CNY and set custom per-1M rates under System.",
    guideGoPricing: "Configure Pricing & Currency →",
    guideS4Title: "Optional: MCP Tools, Claude Hooks & AX Reader",
    guideS4Desc: "Under System, copy or install Thinking Desktop Tools (MCP / Hooks) for multi-agent trees and waiting-input alerts, or grant macOS Accessibility (AX) for closed-source desktop text.",
    guideGoSystem: "Open System Tab →",
    guideDontShow: "Don’t show again until next update",
    guideStartBtn: "Done & Close",
  },
};

const LANG_KEY = "td.console.lang";
let LANG = (() => {
  const q = new URLSearchParams(location.search).get("lang");
  let v = q || "";
  if (!v) { try { v = localStorage.getItem(LANG_KEY) || ""; } catch (e) {} }
  return v === "en" ? "en" : "zh";
})();

function t(key, vars) {
  let str = (I18N[LANG] && I18N[LANG][key]) ?? I18N.zh[key] ?? key;
  if (vars) for (const k in vars) str = str.replace(new RegExp("\\{" + k + "\\}", "g"), String(vars[k]));
  return str;
}

let logEmpty = false;
let svcState = "connecting";

function fmtUptime(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
}

function fmtAgo(ms) {
  if (!Number.isFinite(ms)) return "—";
  if (ms < 1000) return t("justNow");
  if (ms < 60_000) return t("secAgo", { n: Math.round(ms / 1000) });
  if (ms < 3_600_000) return t("minAgo", { n: Math.round(ms / 60_000) });
  return t("hourAgo", { n: Math.round(ms / 3_600_000) });
}

function applyLang() {
  document.documentElement.lang = LANG === "en" ? "en" : "zh-CN";
  document.title = LANG === "en" ? "Thinking Desktop — Console" : "Thinking Desktop — 控制台";
  document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll("[data-i18n-html]").forEach((el) => { el.innerHTML = t(el.dataset.i18nHtml); });
  document.querySelectorAll("[data-i18n-aria]").forEach((el) => { el.setAttribute("aria-label", t(el.dataset.i18nAria)); });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => { el.setAttribute("placeholder", t(el.dataset.i18nPlaceholder)); });
  document.querySelectorAll("#lang button").forEach((b) => b.classList.toggle("on", b.dataset.lang === LANG));
  const msg = $("restartMsg");
  if (msg && msg.dataset.i18n) msg.textContent = t(msg.dataset.i18n);
  if ($("svcTxt")) $("svcTxt").textContent = t(svcState === "down" ? "svcDown" : svcState === "ok" ? "svcOk" : "connecting");
  if (logEmpty && $("log")) $("log").textContent = t("noLogs");
  if (typeof pollAx === "function") pollAx();
  if (typeof renderUpdateState === "function") renderUpdateState();
  if (typeof renderToolsState === "function") renderToolsState();
  if (typeof renderUsagePanel === "function") renderUsagePanel();
  if (typeof renderLedgerModal === "function") renderLedgerModal();
  if (typeof renderPricingPanel === "function") renderPricingPanel();
  if (typeof renderWallpaperToggle === "function") renderWallpaperToggle();
  if (typeof renderGuideStatus === "function") renderGuideStatus();
  if (typeof renderBinds === "function") renderBinds();
  if (typeof ringLayout === "function") ringLayout();
  if (typeof fitPreview === "function") fitPreview();
}

document.querySelectorAll("#lang button").forEach((b) => {
  b.onclick = () => {
    LANG = b.dataset.lang === "en" ? "en" : "zh";
    try { localStorage.setItem(LANG_KEY, LANG); } catch (e) {}
    applyLang();
  };
});
