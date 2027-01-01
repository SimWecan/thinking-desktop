# Thinking Desktop

把本机所有大模型桌面端软件的「思考过程」具像化为一张实时桌面壁纸。

> **隐私优先（`v270101` 安全架构）**：安装探测只用于展示，首次启动不创建任何 AI 连接器、不读取日志或会话正文。必须在控制台逐项启用；正文采集（含 AX 读屏与浏览器扩展正文摘要）默认关闭，需显式设置 `captureText: true` 才会读取（DeepSeek Harness / Antigravity 未开正文时仅读取结构化状态与数值用量，绝不透出文本）。所有写接口强制本机令牌（`data/.token`），外部插件与 Hook 默认使用只写作用域令牌（`data/.ingest-token`，无权调用任何管理接口），且自动擦除文本中误入的 API Key / Bearer Token。建议先以 `THINKING_DESKTOP_CONNECTORS=off node server/index.mjs` 隔离预览效果。

> 官网下载页：<https://software.terrafin.top/thinkingwallpaperdownload.html> · AI 一键安装配置指南：[AI_SETUP.md](./AI_SETUP.md) · 联系开发者：<https://space.bilibili.com/3747576937451015?spm_id_from=333.1007.0.0>

当任何一个 AI 助手正在推理、调用工具、输出内容时，壁纸随之流动、发光、加速；
全部空闲时，画面进入慢速待命的呼吸状态。灵感与架构参考 [dsh-hud-haloflux](https://github.com/ACyCar1o/dsh-hud-haloflux)（DSH × HALOFLUX），但本仓库为独立原创实现。

## 特性

- **双形态壁纸**：
  - **待机** — HALOFLUX **环带停止转动**：环内网纹与环带本体保留原地定格（环上留着最后一次截流文本），环内外的粒子特效（流光、彗星、光斑、远景粒子）全部消失。采用按需渲染：退出 rAF 循环，由文本/尺寸变化事件直接触发重绘（WKWebView 被窗口遮挡时 rAF 会被系统完全节流）；重建画布后自动补帧，不会再黑屏
  - **思考** — 检测到 agent 开始工作：环带恢复转动、粒子特效重新出现（rAF 循环重启），**环带数据块实时换成最新截流文本**（0.3s 刷新，版式稳定不重排），AI 活动越剧烈只是轻微加快；全部空闲后进入 30s「动态静默」过渡：环带转速逐渐减缓、粒子/光束强度渐弱，到点完全定格（窗口时长可在配置页调；`status` 不算工作；回合结束立即解除宽限）
- **固定机位**：关闭 HALOFLUX 的自动运镜（原先会在几个机位间推近/拉远做「特写」），画面永远保持 z=1 的固定构图；节奏/转速/辉光也压在小幅区间，长时间运行不刺眼、不发疯
- **悬停出窗（原生弹窗）**：鼠标停在**环带上**时由原生宿主弹出一个独立的无边框浮窗（`NSPanel`，浮于普通窗口之上、透明、不抢焦点、不拦截点击），内嵌只渲染看板的 `/wall?panel=1`；移开后开始 **2 秒倒计时**（弹窗底部有实时倒计时条），到点淡出；倒计时中回到环带立即取消。窗口层级在桌面之上、普通应用窗口之下（不会浮在所有应用最前面），位置默认贴右，和环带重叠时自动换到左侧。壁纸页本身不再画侧栏，浏览器预览仍走页内面板（白框透明底白字、从光环向右滑入，每行标注来源），移开即收起；不做任何悬停放大/特写。点击穿透仍由原生宿主全局转发，点桌面任意位置都会激起冲击波。浏览器预览 `http://127.0.0.1:7799` 原生生效；预览可用 `?force=idle` / `?force=active` 强制指定形态
- **真实数据优先**：`npm run backfill` 从今天的真实会话里按来源配额 + 等距取样回填（DSH 的 reasoning、Kimi 的 think/output），通过 `POST /texts` 原子替换服务端缓冲，避免模拟数据残留；工具/上下文统计只来自真实事件
- **思考日志上墙（启动即回填）**：`/texts` 会保留最近的思考文本，壁纸一启动就把环带和视窗填满（不用等下一次事件）。环带用角度把最近的文本切成互不相同的片段铺进各个数据块（不会整圈重复同一段），6.4px 字号可读。内容直接来自开源模型落盘的**真实思考日志**（DeepSeek Harness 会话里的 `reasoning`、Kimi wire 里的 `think` 片段），整段不截句——环带数据块实时铺最新内容，右侧视窗按原文（保留换行）完整展示，每行标注来源；只保留最近 60 段、单段上限 6000 字，避免无限膨胀。闭源 AI 无本地日志时环带退回预设动画
- **右侧实时看板**：悬停环带查看全部已绑定客户端或当前单一客户端的近 10 秒平均事件速率、60 秒曲线、今日事件与工具调用次数。共用商标的客户端各自计量。旧版无法归属来源的工具记录不计入，显示「≥」或「—」。上下文标注最近采样时间，估算占用率显示「≈」，未知显示「—」。今日 Token 账本标注计量覆盖范围、含估算的用量和预估费用。会话片段仅显示已开启正文采集的客户端当天记录。
- **停环判定**：任一来源 **20s** 内没有真实工作事件（`status` 不计）→ 环带停转；`turn/end` 会立刻解除忙碌宽限。**回合/工具未结束不算空闲**：长构建、长思考期间会话文件不追加新行，只要 `turn/start` 没等到 `turn/end`、或 `tool_call` 没等到 `tool_result`，环带就保持转动（完全静默 20 分钟视为崩溃残留，自动失效；服务重启时会从会话尾部恢复未闭合的回合）；`/health` 的每个通道带 `busy/turn/openTools`，控制台「AI 桌面端通道」直接显示「回合进行中 / 工具执行中 / 工作中 / 空闲」。闭源端（Gemini/ChatGPT）的 CPU 活动检测带**空闲基线 + 滞后**（进入 ≥ max(14%, 基线+8) 且连续 2 次，退出跌破 max(7%, 基线+4) 连续 3 次），避免它们自身的轻微 CPU 抖动反复把壁纸唤醒
- **切换平滑**：多厂商并行时，新来源 0.6s 淡入、退出时约 2-4s 渐隐；环带分道位置随在场数量平滑滑动（1 个居中 → 2 个 1/3、2/3 → …），整帧主色按帧插值过渡，不会硬切；进入待机时清掉光效层，避免半透明光斑冻在冻结帧上
- **多厂商光效**：每个厂商一个专属色——DeepSeek 深蓝 `#1E3A8A`、Kimi 白 `#FFFFFF`、Gemini 蓝紫 `#7C6BF2`、ChatGPT / Codex 紫 `#8B5CF6`。谁在跑（12s 内有真实工作事件，只有「开着」不算）就把**整个画面**按它的颜色染色（canvas `color` 混合，只改色相/饱和度、保留亮度）：环内外粒子、彗星、网纹、光束、环带一起变色。多厂商并行时按强度加权混色，同时各占一条环带通道做分道辉光 + 彩色粒子
- **多源接入（按明确授权）**：统一抽象 Connector；只有用户逐项启用后才接入。DSH / Kimi 默认只采集状态/计量，正文采集需额外显式授权；Gemini / ChatGPT 走「进程守护 + CPU 活动度」工作信号（不读取对话文本）
- **事件驱动**：token/工具/状态事件 → 强度提升 + 涟漪；报错 → 泛红
- **同一商标合并**：ChatGPT 与 Codex 共用同一个 ChatGPT 商标——托盘只显示一个图标、看板只占一行（事件数相加），点它同时切换两个来源的形态
- **托盘图标 = 软件自己的商标图**：直接从本机已安装的 `.app` 里取官方图标（ICNS → PNG，缓存在 `data/icons/`，不入库、不随仓库分发），不再手绘近似图形。**商标图完全静止**（不旋转、不缩放、不位移、不改色）。动的是「商标里显示的内容」：内部呼吸光晕、自上而下的扫描线、斜掠而过的高光（都用 overlay/soft-light 混合，只提亮不改色）；外围再配呼吸光晕、虚线环、轨道点、扩散圈，各厂商节奏不同。没有 `.app` 可取的厂商（例如只有 CLI 的 Codex）显示中性字母牌，可在 `config/icons.json` 里手动指定图标路径
- **托盘自适应**：浮窗高度随内容上报给宿主（`messageHandlers.tray`），收起时只有约 62px 高，不会再留一块透明区域挡住桌面点击
- **桌面软件化（agent 绑定 + 调色盘 + 托盘）**：
  - **绑定管理**：`http://127.0.0.1:7799/config.html` 配置页自动探测本机已装的 AI 桌面端（macOS 路径探测），逐个绑定/解绑；绑定后打通通道检测运行状态、拉取日志
  - **调色盘**：配置页选中任一已绑定 agent，弹出 12 色色板 + 自定义取色器，设定该 agent 运行时粒子特效/光效的专属颜色（持久化到 `config/agents.json`）
  - **右上角托盘**：壁纸运行时桌面右上角出现可展开图标条（透明悬浮，仅图标、无底色）；默认为**综合形态**（多 agent 并行时多粒子特效同时展示，任一 agent 思考时综合环加速旋转），点击展开为已绑定 agent 的图标——图标直接从本机安装的 .app 提取**官方商标图**（提取不到的显示字母牌，不伪造 logo）：空闲时静止微淡，思考时按厂商专属内容动效（**商标本身绝不重绘**）：DeepSeek 鲸鱼从静止变为大幅上下腾跃、Kimi 黑色商标背景里闪过白色流星、Gemini 四芒星整体闪烁、ChatGPT 线条间光持续流动、Claude 周围光晕呼吸、Codex 终端光标闪烁
  - **单一/综合切换**：单击综合图标展开侧栏；点任意厂商图标即切换为该 agent 的单一粒子形态并**收回侧栏**；收回后综合按钮直接显示**当前选中的厂商图标**（全部形态时显示三环标记）；再点综合图标回到综合形态并收回（右键可只展开/收起）
- **Windows 原生双宿主与免提权守护**：`win/` 提供独立编译的 `ThinkingDesktopWallpaper.exe`（置底、点击穿透、托盘浮窗）与纯托盘宿主 `ThinkingDesktopTray.exe`（`--tray` 模式，关闭壁纸时独立驻留不误杀），搭配纯 ASCII 崩溃自愈守护脚本 `win/server-supervisor.ps1` 与 10MB 轮转日志入口 `win/server-main.mjs`。`win/install.ps1` 与 `scripts/install-online.ps1` 支持非管理员自动降级 `HKCU\Run` 自启、`-Mode ledger|full` 一键纯托盘账本安装、CI 预编译双宿主免 `.NET 8 SDK` 跳过编译、禁代理直连 `127.0.0.1` 与多盘符客户端发现。
- **端口自适应与热迁移**：服务优先绑定 `127.0.0.1:7799`，被占用时自动改用空闲端口，并把实际地址与代数原子写入 `data/runtime.json`。后台持续巡检原监听，发现端口失效时先启动并自检新监听、再原子切换公告，已打开的壁纸、托盘、控制台和扩展会按迁移事件无感重连。MCP / Hook / IDE 扩展与浏览器扩展从同一份公告自动发现端口；原生 macOS / Windows 宿主同样按公告寻址并校验健康响应，端口变化后自动重载页面。详见 [AI_SETUP.md](./AI_SETUP.md) 的「发现本机端口」。
- **零第三方依赖**：服务端仅使用 Node.js 标准库（Node 22.15+/24 直接通过内置 `node:zlib` 原生 `zstdDecompressSync` 解码 DSH 会话，Windows 免装 `zstd.exe`；旧版 Node 自动回退外部 `zstd` CLI）
- **可自检**：`npm run doctor`（一键诊断端口公告、禁代理 `/health`、守护/托盘进程、已装客户端、原生 `zstd`/`node:sqlite` 与脱敏日志尾部）与 `npm run links` / `/health` 给出每个 AI 桌面端的连接通道、事件数、最后事件时间、是否仍在工作（`busy/turn/openTools`）与闭源端实时 CPU
- **壁纸化**：macOS 原生桌面级 WebView 宿主（见下）；Windows 可用 Lively Wallpaper 加载 `/wall`
- **跨平台**：macOS / Windows / Linux 均可运行

## 闭源端真实文本（可选，需要辅助功能授权）

Gemini / ChatGPT 不落盘任何对话文本，默认只能取到「工作强度」（CPU）。想拿到真实文本：

1. 系统设置 → 隐私与安全性 → **辅助功能** → `+` → 选择 **Thinking Desktop Wallpaper**（壁纸 App 自己读 AX）
2. 验证：`curl http://127.0.0.1:7799/ax` 的 `hostTrusted` 应为 `true`；壁纸日志 `logs/hover.log` 会打印 `ax trusted=true`
3. 授权按二进制指纹记：App 重新编译会失效，需要移除后重新添加（构建脚本在源码未变时会跳过重编译，
   正常的打包/重启不会让授权失效）

授权后每 2 秒读取一次前台窗口里新增的文本（最多 1200 字/条），与其它来源一样进环带/看板。

## 本机令牌

写状态的接口（`/ingest`、`/texts`、`/view`、`/ui`、`/stats`、`/snapshot`、`/debug`、`/selftest`）要求本机令牌：

- 页面访问时服务端会下发 `td_token` Cookie，浏览器/WebView 自动携带
- 脚本调用读 `data/.token`，放在 `x-td-token` 头里，例如：

```bash
TOKEN=$(cat data/.token)
curl -X POST -H "x-td-token: $TOKEN" http://127.0.0.1:7799/ingest -d '{"source":"kimi-desktop","type":"text","payload":{"text":"hello"}}'
```

## Thinking Desktop Tools（AI 客户端插件与工具套件）

除被动监听本地客户端日志外，本项目内置零依赖的 **Thinking Desktop Tools**（`tools/thinking-desktop-tools/`），支持 AI 主动上报任务阶段、触发待确认提醒、跨客户端回溯思考流与控制壁纸：

- **本地 MCP Server（`thinking-desktop-tools`）**：`npm run mcp` 或在控制台「系统 · 集成」一键写入 Antigravity / Claude Desktop / Cursor 配置（自动 `.td.bak` 备份），提供 **9 个 Tools**（`td_report_status`、`td_push_thought`、`td_report_tool`、`td_report_usage`、`td_notify`、`td_get_state`、`td_query_history`、`td_get_usage`、`td_set_wall`）与 **3 个 Resources**（`thinking://state`、`thinking://history/today`、`thinking://usage/7d`）。
- **生命周期 Hooks 与 Agent Skill**：`hook.mjs`（<50ms、300ms 超时静默退出）可一键合并写入 Claude Code `~/.claude/settings.json`；`skill/SKILL.md` 可直接导入任意支持 Skill 的 AI 客户端。
- **Browser Companion（Chrome / Edge MV3 扩展）**：监听网页版 ChatGPT / Gemini / Claude / DeepSeek / Kimi / Xiaomi MiMo / 智谱清言 (Z.ai) / Grok / 豆包 / Perplexity（默认仅状态信号 + 文本增长防改版兜底），通过控制台复制只写配对令牌即可安全接入。
- **VS Code / Cursor / Windsurf 扩展**：同步构建/测试任务、终端命令与调试会话，并在状态栏一键切换壁纸视图。
- **多 Agent 协同与 `waiting_input` 琥珀提醒**：支持 `parentSessionId` / `role` 协同树展示；AI 等待审批或输入时壁纸进入琥珀呼吸态，可在控制台一键「忽略提醒」。

## 控制台

双击 `Thinking Desktop.app` 打开控制台（`/console`，四标签页布局）：

- **概览 · 预览**：中 / 英双语切换，按真实屏幕分辨率缩放的桌面预览（拖拽定位、滚轮缩放、视觉预设、多屏策略），60 秒 CPU/内存/负载监控，以及 **Token 用量账本**（直读本机各客户端输出文件，支持 Antigravity / DeepSeek Harness / Kimi / Codex / Claude Code（含 `requestId` 去重与子代理）/ Cline 精确账单提取，以及 Gemini 普通聊天 `ChatInfo2.store` / Grok Build `chat_history.jsonl` / MiMo Code 本地会话逆向估算，提供「今日 / 本周 / 近 7 日」切换、7 日交互柱状图下钻、按客户端明细与一键同步重扫）。
- **通道 · 客户端**：**Gemini 普通聊天（`gemini-desktop`）与 Antigravity Agent（`antigravity`）双通道完全解耦**（普通聊天走灵敏主进程活动度 + `ChatInfo2.store` 实时元信息监听防 `Caches` 清理丢账；Antigravity 走 600ms 实时 `transcript.jsonl` 精确解析），实时通道状态（主动插件在线时自动标注被动 CPU 探测「自动去重」）、未绑定插件来源一键接入、客户端绑定四列表格（含正文采集开关、8MB 商标动图导入、隐藏目录浏览、HSV 专业调色盘）。
- **思考流回溯**：按日期、来源与关键词搜索/导出本地历史思考流（JSONL）。
- **系统 · 集成**：内置**使用指南**入口（首次打开软件自动弹出 4 步配置引导，勾选「下次更新前不再弹出」后可随时在此重新查看）、直连 `software.terrafin.top` 检查并 SHA-256 校验更新、Thinking Desktop Tools 一键写入主流 AI 配置与扩展令牌配对、**Token 单价与结算币种配置**（支持 `$` USD / `¥` 人民币即时切换、参考汇率及按已接入 AI 分别自定义输入/缓存/输出单价，内置 DeepSeek / Kimi / Gemini / GPT / Claude / MiMo / GLM / Grok / 豆包 参考单价）、AX 读屏授权自检与「联系开发者」直达入口；顶栏与概览页另支持一键**开启 / 关闭壁纸展示（省电模式）**，关闭后释放桌面壁纸宿主与预览画布的 GPU/内存资源，仅保留思考流文本回溯与 Token 账本持续运行。

**Codex 对账**　热力图账本中选择 Codex 可查看本地自然日的用量，包含归档和自动审查。缓存读取只计一次。勾选「Codex 账号热力图（手动）」后，选择日期并输入客户端显示的账号日用量（以 Token 为单位）。对照值单独保存在本机 `data/codex-heatmap.json`，未录入的日期留空，不参与本地用量和费用汇总。应用不读取 Codex 登录凭证。

## 一句话交给 AI 安装与配置

如果你使用 Antigravity / Claude Code / Codex / Kimi / DeepSeek / Xiaomi MiMo / 智谱 GLM / Grok Build / 豆包 等 AI 桌面端或终端 Agent，可以直接前往 [官网下载页](https://software.terrafin.top/thinkingwallpaperdownload.html) 复制「一句话安装与配置指令」发给你的 AI，或让 AI 直接阅读本仓库的 [**AI 一键配置指南（AI_SETUP.md）**](./AI_SETUP.md)：AI 会自动完成下载、SHA-256 校验、探测并安全启用本机 AI 客户端、同步近 7 日 Token 账本并打开控制台，做到开箱即用。

## 配置（可选）

`config/ui.json` 覆盖界面行为，缺省即默认：

```json
{
  "ringText": "headline",   // headline=环带只铺每段首句；full=整段原文
  "panel": "hover",         // hover=鼠标停在环带上才展开看板；always=常驻
  "winddownSec": 30,        // 静默过渡窗口：无事件后环带在窗口内逐渐减速到停止
  "lightsWindowSec": 12,    // 光源/粒子淡出窗口
  "ringChars": 90           // headline 模式每段最多多少字
}
```

改完刷新页面即生效（`/state.ui` 每秒下发）；也可以直接在 <http://127.0.0.1:7799/config> 的「界面行为」里改（写入同一个文件）。示例见 `config/ui.example.json`。

## 架构

```
各 AI 桌面端 (Claude Code / Codex / Kimi / ChatGPT …)
   │  日志文件 / 会话 jsonl / UI Automation
   ▼
connectors/            ← 每个 AI 软件一个适配器，产出统一事件
   │  { source, type: thought|tool_call|tool_result|error|token, ts, payload }
   ▼
server/index.mjs       ← 事件汇聚、速率统计、SSE 推送 (127.0.0.1:7799)
   │  GET /stream (SSE) · GET /state (JSON) · /agents /view（绑定与形态）
   ▼
server/agents.mjs      ← 厂商预设（名称/专属色/动态效果）+ 安装探测 + 注册表持久化
   ▼
web/index.html         ← Canvas 可视化（思考粒子海），壁纸引擎加载
web/config.html      ← 配置页：绑定管理 + 调色盘
web/tray.html        ← 右上角托盘：综合/单一形态切换 + 厂商动态图标
   ▼
Lively Wallpaper / Wallpaper Engine / 原生宿主（macOS .app、Windows win/）
```

## 一句话安装（下载用户 · 最新 `v270101`）

把下面这段直接交给任意 AI 桌面端或终端 Agent（DeepSeek / Kimi / ChatGPT / Claude / Gemini Antigravity / Xiaomi MiMo / 智谱 GLM / Grok Build / 豆包…）：

> 帮我安装或升级 Thinking Desktop（最新版本 v270101）：把本机 AI 桌面端的思考过程变成实时桌面壁纸与 Token 账本。
> 先判断我的操作系统，然后只执行对应的一条命令：
> **macOS**：`curl -fsSL https://software.terrafin.top/downloads/install-online.sh | bash`（覆盖升级加 `-s -- --force`）
> **Windows**：`irm https://software.terrafin.top/downloads/install-online.ps1 | iex`
> 安装完成后，请按本机目录中的 `AI_SETUP.md` 顺手通过 `http://127.0.0.1:7799/agents?refresh=1` 探测并安全绑定已安装的 AI 客户端（默认 `captureText: false` 保护隐私），同步近 7 日 Token 账本，并把检测结果与控制台地址 `http://127.0.0.1:7799/console` 告诉我。

- 安装脚本：**macOS 用户级安装，无需 sudo**（装到 `~/Applications/Thinking Desktop`）；Windows 装到 `%LOCALAPPDATA%\Thinking Desktop`
- 官网下载页：<https://software.terrafin.top/thinkingwallpaperdownload.html>（提供 macOS `.pkg`、macOS 便携 `.tar.gz`、Windows `.zip` 与 Browser Companion 扩展 `.zip`，均附 `SHA256SUMS.txt` 与 `thinking-version.json`）

## 快速开始

```bash
# 需要 Node.js 22.5+
node server/index.mjs          # 启动数据服务，优先监听 127.0.0.1:7799
# 若 7799 已被占用，会改用空闲端口并把实际地址写入 data/runtime.json；
# 下文 curl 示例假设 7799 空闲，端口被占用时请使用该文件里的 activePort。

# 浏览器打开 http://127.0.0.1:7799 预览效果（?debug=1 打开状态面板）

# 自检 / 测试
npm run release:check                   # 发版验收：单测 + 端到端场景 + 工作区检查（见 RELEASE.md）
npm run simulate                        # 多 agent 并行模拟：注入多厂商事件 → 逐阶段截图 + 校验点亮来源
npm run simulate:transition             # 切换平滑度：两个厂商并行 → 停一个 → 校验渐隐与通道滑动
npm run backfill                        # 用「今天」的真实会话（DSH 会话 + Kimi wire）回填思考流，清掉演示/模拟数据
# 看板自检（无录屏权限也能看到真实渲染）：
curl -s 'http://127.0.0.1:7799/snapshot?request=1' >/dev/null; sleep 2
curl -s 'http://127.0.0.1:7799/snapshot?panel=1' -o /tmp/panel.png
npm run doctor                          # 一键运维自检（runtime.json / 禁代理 /health / 进程 / 客户端 / 原生 zstd / 脱敏日志尾部）
npm run links                           # 每个 AI 桌面端：数据通道 / 事件数 / 最后事件 / 实时 CPU
curl -s http://127.0.0.1:7799/health    # 同上，原始 JSON（含 zstd 状态）
npm test                                # connector + 事件映射 + 活动度解析的单元测试
npm run test:e2e                        # 端到端场景测试：单 agent / 多 agent / 形态切换 / 动态静默 / 活动回归
                                        # （重启服务时停用真实连接器 + 备份还原统计与文本墙，与真实数据完全隔离）
```

演示/测试隔离：服务认 `THINKING_DESKTOP_CONNECTORS=off` 环境变量——置位后真实连接器全部停用、今日统计不载入，只消费 `/ingest` 注入的事件（`test:e2e` 与 `demo` 都依赖它）。

### 安装包（dist/）

```bash
npm run build:pkg       # macOS → dist/Thinking-Desktop-<版本>-macos.pkg（未签名，本机/开发分发）
npm run build:portable  # macOS → dist/Thinking-Desktop-macos.tar.gz（便携版）
npm run build:win       # Windows → dist/Thinking-Desktop-win.zip（源码包 + Inno Setup 脚本）
npm run build:tools     # 浏览器扩展 → dist/Thinking-Desktop-Tools-Browser.zip（Chrome/Edge MV3）
```

产物不进 git，发版时传 GitHub Release。详见 [docs/PACKAGING.md](docs/PACKAGING.md)。

### macOS 一键安装（自启 + 桌面壁纸）

```bash
macos/install.sh
```

- 安装 launchd 服务 `com.simwecan.thinking-desktop`：登录自动启动数据服务，崩溃 10 秒后自动拉起
- 安装壁纸自启 `com.simwecan.thinking-desktop-wallpaper`：直接守护壁纸 App 进程本体，登录自动启动、崩溃 10 秒自愈（App 内有单实例守卫，手动 `open` 不会叠出第二层壁纸）
- 编译 `Thinking Desktop Wallpaper.app`：原生 WKWebView 桌面级壁纸宿主（桌面图标之下、全屏铺满、多屏自适应、插拔屏自动重建）
- 管理：`launchctl kickstart -k gui/$UID/com.simwecan.thinking-desktop`（重启服务）／`launchctl bootout gui/$UID/com.simwecan.thinking-desktop`（卸载自启）

### Windows

数据服务跨平台可用（Node 22.15+/24 原生支持 `node:sqlite` 与 `node:zlib` zstd，无需安装 `zstd.exe`）。支持以下安装与运维方式：

- **在线一键安装（推荐，免管理员）**：
  - 完整模式（壁纸 + 托盘 + 后台守护）：`irm https://software.terrafin.top/downloads/install-online.ps1 | iex`
  - 纯托盘账本模式（不启壁纸，仅运行后台服务与 `ThinkingDesktopTray.exe --tray`）：`$env:TD_MODE="ledger"; irm https://software.terrafin.top/downloads/install-online.ps1 | iex`
- **本地安装脚本**：`powershell -NoProfile -ExecutionPolicy Bypass -File win\install.ps1`（支持 `-Mode ledger|full`；遇计划任务 `Access is denied` 自动降级 `HKCU\Run` 指向 `win\server-supervisor.ps1`；命中包内 `win\prebuilt` 双宿主时自动跳过 `.NET 8 SDK` 与 `dotnet build`）。
- **运维自检与禁代理直连**：安装目录运行 `npm run doctor` 检查动态端口、禁代理直连 `127.0.0.1/health`、进程、客户端与脱敏日志；详见 [AI_SETUP.md](./AI_SETUP.md)。
- **Lively Wallpaper（可选）**：添加壁纸 → URL → `http://127.0.0.1:<activePort>/wall`。

## 目录

| 路径 | 说明 |
|---|---|
| `server/index.mjs` | 数据服务：事件汇聚、速率统计、SSE / JSON API；按本机软件自动注册 connector |
| `connectors/base.mjs` | Connector 基类与统一事件格式 |
| `connectors/file-tail.mjs` | 通用文件尾随连接器（监听任意日志/会话文件） |
| `connectors/sqlite-poll.mjs` | SQLite 只增日志表轮询（Codex 等） |
| `connectors/json-store-poll.mjs` | JSON 状态文件轮询（Kimi 桌面端 kimi-agent stores） |
| `connectors/zstd-jsonl-poll.mjs` | Zstd 压缩 JSONL 会话轮询（DeepSeek Harness `~/.dsh/sessions`）：递归发现多层目录、同时跟踪多个活跃会话、按 size/mtime 增量解码、启动不回放历史 |
| `connectors/dsh-session.mjs` | DSH v4 会话行 → 统一事件：只上报真实的推理文本/工具调用/报错，忽略 title、request、job 等元数据行 |
| `connectors/process-watch.mjs` | 桌面端进程守护（Gemini / ChatGPT / DSH 状态变化） |
| `connectors/process-activity.mjs` | 闭源端真实活动度：`ps` 采样该 App 全部进程的 CPU，超过阈值即上报「正在工作」（Gemini / ChatGPT 没有本地文本，只能取强度） |
| `web/index.html` | 壁纸页（光环 iframe + 右侧发散文本视窗 + 状态 HUD + 综合/单一形态切换） |
| `server/agents.mjs` | 厂商预设注册表：7 个厂商的名称/简称/专属色/动态效果，macOS 安装路径探测，持久化到 `config/agents.json` |
| `web/config.html` | 配置页：agent 绑定开关 + 调色盘（12 色 + 自定义取色器） |
| `web/tray.html` | 右上角托盘页：综合形态环、厂商动态图标（透明悬浮）、单一形态切换 |
| `win/` | Windows 原生双宿主（`ThinkingDesktopWallpaper.exe` + 纯托盘 `ThinkingDesktopTray.exe`）、纯 ASCII 守护 `server-supervisor.ps1`、10MB 轮转日志入口 `server-main.mjs` 与免提权 `install.ps1` |
| `scripts/doctor.mjs` | 一键运维自检 CLI（`npm run doctor`）：动态端口、禁代理 `/health`、进程、客户端、原生 `zstd`/`node:sqlite` 与脱敏日志尾部 |
| `scripts/links.mjs` | 连接自检 CLI（`npm run links`）：每个来源的通道 / 事件数 / 最后事件 / 实时 CPU |
| `scripts/simulate.mjs` | 多 agent 并行模拟（`npm run simulate`）：往 `/ingest` 注入多厂商思考事件，逐阶段请求画布快照并校验实际点亮的来源 |
| `docs/ARCHITECTURE.md` | 架构与事件协议详细说明 |
| `test/` | `node --test` 单元测试（connector 增量消费、事件映射） |

## 本机已接入与扩展生态

| 来源 | 数据通道 | 事件与 Token 确认 |
|---|---|---|
| Gemini / Antigravity *(真机实测)* | `antigravity` 尾随 `transcript.jsonl` + `gemini-desktop` 监听 `ChatInfo2.store` 元数据与主进程 CPU（双通道解耦） | 回合 / 推理 / 工具 / 精确 Token（Antigravity）与零正文元数据估算（Gemini 普通聊天） |
| DeepSeek Harness *(真机实测)* | `~/.dsh/sessions/<workspace>/session-*/session.v4.jsonl.zstd` 解码 + 进程守护 | 推理 / 工具 / 精确 Token / 状态 |
| Kimi 桌面端 *(真机实测)* | 并行尾随**所有活跃** `wire.jsonl`（15 分钟窗口）+ `kimi-agent` JSON stores | 真实输出 / 截流摘要 / 工具 / 精确 Token 与状态 |
| ChatGPT / Codex *(真机实测)* | ChatGPT 进程+CPU，Codex 轮询日志元数据，按本地日汇总 `sessions` 和 `archived_sessions` | 工具 / 报错 / 工作强度 / 本机会话 Token（含自动审查） |
| Claude Code / Claude Desktop | `~/.claude/projects` + `~/.config/claude/projects`（含 `subagents/` 隐私结构化尾随）· Claude Hooks · Desktop 进程+CPU+MCP | 工具 / 思考信号 / 精确 Token（含 `requestId` 去重） |
| Grok / Grok Build (xAI) | `~/.grok/sessions/**/chat_history.jsonl` & `events.jsonl` 实时尾随 + 进程/CPU + `grok.com` 扩展 | 回合 / 工具 / 推理信号 / 精确优先+上下文估算 Token |
| Xiaomi MiMo / MiMo Code | `MiMo Desktop.app` 进程+CPU + `mimocode` 数据目录探针/账本 + `aistudio.xiaomimimo.com` 扩展 | 工作强度 / 可选正文 / 结构化或逆向估算 Token |
| 智谱清言 (GLM / Z.ai) / 豆包 | 桌面端进程守护 + CPU 活动度 + Browser Companion（`chatglm.cn` / `chat.z.ai` / `doubao.com`） | 启动 / 退出 / 工作强度 / 网页生成态（API 编码场景自动按内置单价计费） |
| Cline / Cursor / Ollama | VS Code Cline `ui_messages.json`（隐私模式仍采精确 Token）· Cursor 进程+MCP · Ollama `/api/ps` | 工具 / 精确 Token / 本地模型状态 |
| 任意 MCP / Hook / 网页 AI | `tools/thinking-desktop-tools`（MCP Server / Hook CLI / Browser Companion / VS Code 扩展） | 主动阶段、进度、Swarm 协同树、`waiting_input` 与用量 |

## 路线图

- [x] Claude Code / Gemini Antigravity / Cline / Ollama 连接器
- [x] 闭源端真实文本：GUI 端 Accessibility（AX）读屏方案（需显式开启正文采集与辅助功能授权）
- [x] 闭源端真实活动度（CPU 采样 + 结构化通道活跃自动去重 + 待机动态退避）
- [x] 面板 HUD：当前任务、今日/7日 Token 费用账本、事件速率、工具分布、Swarm 协同树与待确认提醒
- [x] Thinking Desktop Tools：零依赖 MCP Server、Claude Hooks、Agent Skill、Browser Companion 扩展、VS Code 扩展与一键配置写入
- [x] 开机自启与崩溃自愈（launchd，`macos/install.sh`）
- [x] DSH 会话截流（多层目录 + 多会话并行 + 元数据行过滤 + Homebrew `zstd` 路径兜底）
- [x] 桌面软件化：agent 绑定注册表 + 模块化控制台 + 调色盘 + 右上角托盘 + 官网校验更新
- [ ] Windows 原生宿主真机验证（`win/` 已编写）
- [ ] Apple Developer ID 签名与公证、独立 npm / VSIX / Chrome 商店渠道发布

## 健康与自检

- 控制台 → 「系统集成」可直接看 AX 读屏授权状态，一键跳到系统设置；未授权时闭源端只有工作强度
- `npm run test:e2e` 现在会先 `POST /test/pause` 暂停真实连接器的注入（双保险，即使「停用连接器」没生效也不会被真实 agent 打断），结束时自动 `POST /test/resume`
- 壁纸/控制台都是单实例：重复启动只会激活已有窗口，不会出现两个壁纸抢层级

## 性能

实测（1920×1080、120Hz 屏、5 家 agent 并行 + 看板常开）：

| 指标 | 优化前 | 优化后 |
|---|---|---|
| 光环帧率 | 120 fps（跑满） | **58–60 fps**（有上限） |
| 每帧渲染耗时 | 1.13 ms | **1.0 ms** |
| 看板渲染耗时 | ~1.0 ms | **0.6–0.9 ms** |
| 服务堆内存 | 与 V8 高水位绑定 | **稳定 14–16 MB**（external 4 MB，RSS 50–120 MB） |
| 自检截图 | 3.5 MB/张 | **1.05 MB/张** |
| 进程采样 spawn | ~1.7 次/秒 | **~0.6–0.7 次/秒** |

`/health` 里的 `perf` 与 `ps` 字段就是这些指标，可随时观察：
`curl -s localhost:7799/health | jq .perf`。

## 维护说明

- 只有显式设置 `THINKING_DESKTOP_TAIL=<日志文件>` 时才会启用 `connectors/file-tail.mjs`（开发用通用尾随器）
- `win/` 只在 Windows 上使用，macOS 宿主不会加载
- 看板绘制工具（curve/柱状/时间格式化）在 `web/lib/panel.js`，壁纸页与弹窗页共用同一份，避免两套逻辑漂移
- 已注释保留的历史代码（不参与运行、留着备查）：`web/index.html` 的 `agentActivity` 与旧 `.ag .bar` 样式、`web/tray.html` 的 `SRC_NAME`/`iconUrl`

## 许可

本仓库的自有代码采用 [MIT + NO CLAUDE License（MITNC-1.0）](./LICENSE)，标识为 `LicenseRef-MITNC-1.0`。这是源码可用许可。第 2 条列出的排除方（包括 Anthropic 及其关联方）不获得授权。其他用户可按协议使用、修改、分发和商用，复制或分发时须保留版权、许可声明和排除条款。

第三方组件单独授权。分发含下列组件的版本时，请同时查看其许可。

- `web/haloflux/`：思考形态使用的 **HALOFLUX by Ryder191 (RYDER CODE / Ms MAIKEBAIs CAT)**，[PolyForm Noncommercial License 1.0.0](https://github.com/Ryder191/haloflux)（仅限个人非商业用途，严禁商业使用）。仅追加 `td-bridge` 桥接脚本（事件驱动/去面板/静音/待机暂停），其余原样；画面右下角保留署名。分享本项目视频/截图时须注明 `HALOFLUX by Ryder191 - https://github.com/Ryder191/haloflux`。详见 [HALOFLUX 声明](./web/haloflux/NOTICE.md)与[组件许可](./web/haloflux/LICENSE)。
