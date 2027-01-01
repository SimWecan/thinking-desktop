# v270101 · 2027-01-01（跨月账本热修复 + Windows 安装运维全量收口）

- **跨月账本热修复（跨年切回 2026-12 无法加载）**：
  - 根因：进入新月份后加载上一自然月（如 `2026-12`）会按 32 个日期逐日串行同步扫描本地会话文件；缓存键按「日期 + 文件路径」隔离使同一文件被重复读取并 `JSON.parse` 最多 32 遍，且缓存条目超过 2,000 条直接整表清空引发反复重解析。实测单次跨月冷扫描同步阻塞主线程约 26.3 秒，超过 15 秒扫描缓存 TTL 导致前端轮询持续 miss 堆积，服务 `/health` 与健康状态接口超时无响应。
  - 修复：解析器拆分为「文件级跨天分桶函数 + 原签名单日包装」，缓存改为按文件路径缓存全时间分桶结果（`mtimeMs/size` 变化精确失效），采用 LRU 逐条淘汰替代整表清空；新增 `analyzeWindowAsync`（每 20ms 时间片让出事件循环、扫描串行队列与相同窗口单飞去重），`GET /stats/history` 与 `POST /stats/analyze` 切换为异步窗口接口；前端账本跨月加载增加请求超时与可重试错误提示，不再无限转圈。
  - 实测与口径验证：单进程 `2026-12` 冷扫描由 26,296 ms 降至约 2,503 ms，热切换约 1 ms、强制重扫约 14 ms；本机线上冷加载约 1.4 s、热切换约 3.5 ms、强制重扫约 15.6 ms，并发多月切换期间 `/health` 保持正常响应，空闲瞬时 CPU 由持续约 115% 降至 1% 以下。跨月窗口结果与 31 天逐日独立冷扫描逐项一致（12-27 本地 Codex `118,986,351` 与账号热力图对照 `80,316,000` 均正常显示）。新增 `test/ledger-month-window.test.mjs` 回归测试。
- **Windows 工业级安装接入与运维增强正式随包发布**：
  - 原未发布的 TD-WIN1 ～ TD-WIN11 共 14 项 Windows 运维痛点闭环一并纳入正式发版：安装脚本编码与 `RunLevel` 修正、非提权 `HKCU\Run` 降级与守护自愈、`--tray` 纯托盘模式与壁纸自启联动、预编译双宿主免 `.NET SDK` 入包、原生 `node:zlib` zstd 解压免装 `zstd.exe`、Kimi 跨平台路径探测、当日账本写盘竞态修复与分段单价 UI、`scripts/doctor.mjs` 一键自检与禁代理本机健康检查。
- **Windows 双宿主源码编译冲突修复（CS0579）**：
  - 修复 `ThinkingDesktopTray.csproj` 在 `csproj` 内过晚设置 `BaseIntermediateOutputPath`（MSB3539）导致外层 `obj` 未被排除、把 Wallpaper 宿主的 `AssemblyInfo.cs` 重复编译进纯托盘宿主的问题；新增 `Directory.Build.props` 在 MSBuild 导入早期隔离 `obj/tray` 与 `MSBuildProjectExtensionsPath`，并在两个 `.csproj` 中显式排除 `obj\**` / `bin\**` 通配编译，保证任意编译顺序与源码回退安装均不冲突。

- **Windows 一句话安装脚本纯 ASCII 编码收口**：
  - 修复 `scripts/install-online.ps1` 为「UTF-8 无 BOM + 中文文案」导致 Windows PowerShell 5.1 的 `ParseFile` / `powershell -File` 按 ANSI（GBK）误读中文吞引号产生语法错误的问题；全部文案改为纯 ASCII（保留无 BOM 与 CRLF），同时兼容远端 `irm ... | iex` 无 BOM 首行要求与本地 `-File` 执行解析，并新增纯 ASCII 单测断言防回归。

- **验证日志与签名状态（如实声明）**：
  - 日期：2027-01-01；版本号：`v270101`。
  - 单元测试：全量 `npm test` 全量通过（262 项，含 Windows 契约与跨月回归）（含新增跨月账本回归测试 `test/ledger-month-window.test.mjs` 4 项）。
  - 发布门禁：`npm run release:check -- --skip-e2e` 通过（`--skip-e2e` 为避免对本机正在运行的正式 LaunchAgent 执行停连/重启注入；打包布局隔离冒烟、Windows 确定性打包校验与 `doctor` 自检均已实跑通过）。
  - 打包版回归：macOS `.pkg` 解包核对版本与热修复代码并做隔离端口启动冒烟；Windows 正式 `.zip` 使用 GitHub Actions `windows-ci.yml` 在真实 `windows-latest` 机器完成 .NET 8 双宿主编译、PowerShell 5.1/7 语法解析、全量 `npm test`、预编译双宿主入包及解压启动冒烟，仅使用 CI 全绿产出物发版（macOS 安装包在本机 Apple Silicon 使用官方 `scripts/build-pkg.sh` / `build-macos-portable.sh` / `build-tools.sh` 构建；GitHub `release.yml` 的 `macos-14` 任务近期历次打标签均在排队阶段被平台取消）。
  - 签名状态：macOS `.pkg` / `.tar.gz` 未签名、未公证（未配置 Apple Developer ID 证书）；Windows `.zip` 内 `.exe` 未做 Authenticode 代码签名。

---

## Windows 工业级安装接入与运维增强（TD-WIN1 ～ TD-WIN11，随 v270101 正式发布）

- **安装脚本编码、RunLevel 与免提权/免 SDK 交付**：
  - 修复 `win/install.ps1` 的 `-RunLevel LeastPrivilege` → `Limited` 与 PowerShell 5.1 中文吞引号风险；`scripts/install-online.ps1` 去 BOM 消除 `irm | iex` 首行告警，无 `winget` 时自动回退微软官方 `dotnet-install.ps1 -Architecture x64` 用户级安装并补齐 `ProgramData`/`ALLUSERSPROFILE`/`ProgramFiles`；健康检查改读 `data/runtime.json` `activePort` 并禁用代理直连 `127.0.0.1`。
  - 新增纯 ASCII 崩溃自愈守护脚本 `win/server-supervisor.ps1`（`Local\ThinkingDesktopServerSupervisor` 互斥体、`.NET ProcessStartInfo` 直持真实子进程 PID、彻底摒弃 `cmd /c` 与 `.vbs`、支持 `data/supervisor.stop` 优雅停机）与 `win/server-main.mjs`（10MB 日志轮转与未捕获异常落盘）。
  - 计划任务注册返回 `Access is denied` 时自动平滑降级为 `HKCU\Run` 指向守护脚本；无计划任务时 `restartTarget()` 支持优雅自退出交由守护拉起；覆盖升级前可靠清理守护/壁纸/纯托盘与旧服务进程锁。
  - Windows CI（`.github/workflows/windows-ci.yml` + `scripts/build-win.sh`）预编译 `ThinkingDesktopWallpaper.exe` 与 `ThinkingDesktopTray.exe` 随包入库 `win/prebuilt/`（保留完整 C# 源码审计），安装器命中有效预编译双宿主时免 `.NET 8 SDK` 跳过编译。
- **纯托盘模式、壁纸自启联动与跨平台探测**：
  - 合入 `--tray` 纯托盘模式与独立编译 `ThinkingDesktopTray.exe`（`win/start-tray-hidden.ps1`），避免被 `/wallpaper` 误判或 `taskkill` 误杀；`setWallpaperRunning(false)` 同步清理壁纸自启而保留 `ThinkingDesktopTray` 自启；安装脚本新增 `-Mode ledger|full`（`$env:TD_MODE=ledger`）一步装成纯托盘账本模式。
  - 修复 `server/agents.mjs` 的 `APP_SUPPORT` 跨平台路径，支持 Windows 自定义盘符（如 `E:\kimi`、`E:\KimiData`）、进程路径辅助发现与有效 `bindings.path`，同步打通 Kimi 状态与会话目录。
- **原生 zstd、账本竞态修复、分段单价 UI、一键自检与发布准入收口**：
  - DeepSeek Harness 与 Codex 优先使用 Node 22.15+/24 标准库 `node:zlib` 原生 `zstdDecompressSync`（Windows 免装 `zstd.exe`，旧版 Node 回退 CLI）。
  - 修复 `POST /stats/analyze(sync:true)` 与 `store.saveStats()` 的当日账本写盘竞态，并在控制台「系统 · 集成 → Token 单价」补齐 `rateSchedule` 分段单价查看、载入编辑、新增与删除 UI。
  - 新增 `scripts/doctor.mjs`（`npm run doctor`）一键运维自检工具并更新 `AI_SETUP.md` / `README.md` 运维指引；升级 `scripts/release-check.mjs` 纳入跨平台 Windows 打包确定性校验、隔离服务冒烟（`scripts/smoke-server.mjs`）与 `doctor` 运行时检查，并新增 `test/win-release-gate.test.mjs` 闭环复核全部 14 项运维报告痛点。

### 14 项 Windows 运维报告痛点闭环对照

| # | 原运维报告痛点 | 对应任务与代码落点 | 自动化回归覆盖 |
|---|---|---|---|
| 1 | `irm \| iex` 首行报 UTF-8 BOM 告警 | TD-WIN1 · `scripts/install-online.ps1` 去 BOM + CRLF | `test/windows-adaptation.test.mjs`、`test/win-release-gate.test.mjs` |
| 2 | 缺 .NET 8 SDK 且无 `winget` 安装中止 | TD-WIN1 / TD-WIN9 · 无 `winget` 回退 `dotnet-install.ps1`，预编译包免 SDK | `test/windows-adaptation.test.mjs`、`test/win-ci-prebuilt-hosts.test.mjs` |
| 3 | `dotnet-install.ps1` 推断架构为空失败 | TD-WIN1 · 显式传 `-Architecture x64` | `test/windows-adaptation.test.mjs`、`test/win-release-gate.test.mjs` |
| 4 | `win/install.ps1` 在 PS 5.1 中文吞引号 | TD-WIN1 · UTF-8 带 BOM + CRLF + 规避中文紧贴双引号 | `test/windows-adaptation.test.mjs`、`windows-ci.yml`（PS 5.1/7） |
| 5 | `New-ScheduledTaskPrincipal` 传非法 `LeastPrivilege` | TD-WIN1 · 修正为 `-RunLevel Limited` | `test/windows-adaptation.test.mjs`、`test/win-release-gate.test.mjs` |
| 6 | 非提权 `Register-ScheduledTask` 报 `Access is denied` | TD-WIN3 · 平滑降级 `HKCU\Run` + `restartTarget()` 自退出由守护重拉 | `test/win-autostart-and-restart.test.mjs` |
| 7 | 无 VBScript 引擎导致 `.vbs` 隐藏启动失败 | TD-WIN2 / TD-WIN4 · 纯 ASCII `.ps1` + `.NET ProcessStartInfo` 无窗启动 | `test/win-supervisor-logging.test.mjs`、`test/win-tray-mode.test.mjs` |
| 8 | 缺 `ProgramData`/`ALLUSERSPROFILE`/`ProgramFiles` 致 `dotnet` 崩溃 | TD-WIN1 · 安装脚本自动补齐系统目录环境变量 | `test/windows-adaptation.test.mjs`、`test/win-release-gate.test.mjs` |
| 9 | `Program.cs` 编译报 `CS0136` 局部变量同名冲突 | TD-WIN4 · 重命名内层 `consoleApp` 并由 CI 双宿主编校验 | `test/win-release-gate.test.mjs`、`windows-ci.yml` |
| 10 | Kimi 探测失效（macOS 硬编码路径、自定义盘符） | TD-WIN6 · `resolveAppSupportDir`（`APPDATA`）+ 自定义盘符/进程路径/`bindings.path` | `test/agents.test.mjs`、`test/multi-client-adapters.test.mjs` |
| 11 | 当日账本写盘竞态被冲空、缺 `rateSchedule` UI | TD-WIN7 · `store.mergeUsage()` 非破坏性回填 + 控制台分段单价管理 UI | `test/pricing.test.mjs`、`test/usage-analyzer.test.mjs` |
| 12 | 关壁纸仍自启 / 缺纯托盘模式与进程名隔离 | TD-WIN4 / TD-WIN5 · `--tray` + `ThinkingDesktopTray.exe` + 自启联动 + `-Mode ledger` | `test/win-tray-mode.test.mjs`、`test/win-wallpaper-toggle-and-ledger.test.mjs` |
| 13 | 本机 `127.0.0.1` 健康检查受系统代理干扰超时 | TD-WIN1 / TD-WIN10 · 读 `runtime.json` 并禁代理直连（`WebProxy` / `agent: false`） | `test/windows-adaptation.test.mjs`、`test/doctor.test.mjs` |
| 14 | 服务静默退出无日志/无守护自愈/缺 `zstd.exe` | TD-WIN2 / TD-WIN8 / TD-WIN10 · 互斥守护 + 10MB 轮转落盘 + 原生 `zstdDecompressSync` + `npm run doctor` | `test/win-supervisor-logging.test.mjs`、`test/zstd-connector.test.mjs`、`test/doctor.test.mjs` |

### 跨平台验证边界说明

- **本机 macOS 发布门禁实跑验证**：全量 `npm test`（含 14 项痛点闭环与契约回归）、`scripts/build-win.mjs` 确定性跨平台 Windows 打包与 SHA-256 自洽校验、`scripts/build-win.sh --prebuilt-dir` 双宿主打包契约、`scripts/smoke-server.mjs` 隔离服务冒烟、`scripts/doctor.mjs` 运维自检，以及 macOS LaunchAgent 端到端场景测试（`scripts/e2e-test.mjs`）。
- **真实 Windows 环境验证边界**：本机无 Windows 物理机，`.NET 8` 真实原生双宿主编译（`ThinkingDesktopWallpaper.exe` + `ThinkingDesktopTray.exe`）、Windows PowerShell 5.1 / PowerShell 7 真引擎语法解析及真机 `win.zip` 冒烟由 `.github/workflows/windows-ci.yml` 在 `windows-latest` Runner 上执行；正式打 `v*` 标签发版前须确认对应提交的 `windows-ci` 工作流全绿。

# v261228 · 2026-12-28（双平台 UI 全面重构收口、分段调价与账单同步）

- **双平台界面与原生壳体重构（TD-UI1 ～ TD-UI9）**：
  - 建立 `.impeccable.md` 设计上下文与界面审计基线；macOS 控制台融合标题栏、Vibrancy 材质与原生文件/确认对话框升级，Windows 壳体对齐 Mica/Acrylic 材质与 WebView 生存基线。
  - 在 `web/ui/` 沉淀双平台语义 Token（表面、边框、状态色、圆角、阴影、字号阶梯），支持浅深色主题，Token 费用与耗时指标全量启用 `tabular-nums`。
  - 控制台接入侧边栏导航、唯一主按钮顶栏与 `⌘K` / `Ctrl+K` 快捷键命令面板，清晰展示服务连接与端口健康状态；AI 客户端卡片、拖拽工作区与 Token 费用账本支持渐进披露，补齐空态、加载态与错误恢复引导。
  - Tray 托盘浮窗与 Config 配置页统一接入语义 Token 与组件规范；控制台三列网格在窄窗与部署环境下稳定布局。
- **动效、无障碍与极限压测收口**：
  - 消除实时状态轮询与账本更新引发的布局抖动，统一 150–240ms ease-out 过渡、按压缩放与拖拽磁吸反馈，完整适配 `prefers-reduced-motion` 与键盘焦点环。
  - 完成 Break-UI 极限压测（多客户端并发思考、高频 SSE 刷新、超长会话/模型名、窄窗与 125%–200% DPI 缩放），修复溢出、闪烁与焦点丢失；发布前全量走查证据与离线契约测试沉淀于 `docs/ui-refactor/`。
- **分段生效日期调价与账单同步**：
  - Token 单价支持「重算起始日期」（`effectiveFrom`）：切换主力模型调价时仅重算该日期及之后的用量，更早日期保留原单价快照；支持多段未来价格计划、同日替换与全量重置。
  - 周/近 7 日/月度跨日费用改为逐自然日费用精确求和，避免跨调价生效日整段套用同一单价；仅切换结算币种/汇率时保留分段计划。
  - 控制台单价面板接入起始日期选择与开关（默认本地今天、防轮询覆盖编辑草稿、非法日期拦截），保存后即时重算并提示生效日期。
- **品牌与发版基线**：
  - 四产品统一 TerraFin 品牌图标全端实装（macOS AppIcon、控制台/配置页/托盘、Browser Companion 扩展图标与项目结构页同步更新）。
  - 版本号统一升级至 `v261228`（前端静态资源缓存参数同步刷新）；全量单元测试与 `npm run release:check` 发布前验收通过。

# v261225 · 2026-12-25（四产品统一品牌图标与界面视觉升级）

- **统一品牌图标全端实装**：同步更新 macOS 应用图标（`AppIcon.icns`）、控制台与配置页顶栏/Favicon（`thinking-desktop-64/256/512/1024.png`）、桌面托盘品牌标识以及 Browser Companion 浏览器扩展图标，与 TerraFin 全系列视觉保持一致。
- **前端资源缓存刷新**：同步更新控制台、配置页与托盘页静态资源版本号至 `v261225`，确保覆盖升级后即刻生效。
- **延续 `v261221` 核心能力**：保留端口自适应与热迁移全链路、全客户端动态寻址以及 Codex 自然日对账与账号热力图对照。

# v261221 · 2026-12-21（端口自适应与热迁移全链路 + Codex 对账）

- **端口探测、避让与热迁移**：
  - 新增 `server/core/port-guard.mjs`：启动时优先绑定 `127.0.0.1:7799`，被占用时由内核分配空闲端口；实际端口、首选端口、迁移代数与进程号原子写入 `data/runtime.json`。
  - 后台每 5 秒巡检当前监听并校验 `/health`，连续异常或监听关闭时在新端口启动候选监听，自检通过后原子切换公告并广播 `port_migrated`，旧监听排空后关闭；迁移不重启连接器、不重复初始化业务状态。
  - `/health` 与 `GET /api/runtime/endpoint` 提供带实例签名（Ed25519）的运行时端点公告；SSE 增加 `runtime.port_migrated` 命名事件。
- **全链路客户端动态寻址**：
  - 控制台、配置页、托盘、壁纸页接入 `web/runtime.js`，按签名公告校验后整体切换同源地址，保留路径、查询串与锚点；页面同步订阅迁移事件。
  - MCP Server、Hook、VS Code / Cursor / Windsurf 扩展与 Browser Companion 扩展改为从安装目录 `data/runtime.json` 发现端口并校验健康响应，不再写死 7799；浏览器扩展需在扩展页授权读取单个端口公告文件。
  - macOS 控制台 / 壁纸宿主与 Windows WebView2 宿主（新增 `EndpointMonitor`）按公告发现端口、校验 `/health` 并自动重载页面。
  - `AI_SETUP.md` 补充端口发现、迁移排查与兼容旧版的说明；新增端口守卫、热迁移、运行时端点与客户端寻址测试。
- **Codex 对账与账号热力图对照**：
  - 热力图账本选择 Codex 后按本地自然日汇总本机会话与独立归档目录，归档移动 / 压缩期间按 rollout UUID 去重，缓存读取只计一次，并标记自动审查用量。
  - 长会话改为分块顺序读取，超过 48 MiB 也能保留首尾用量，不再整份解码或被上限静默跳过。
  - 支持手动录入 Codex 账号日用量作为对照（`data/codex-heatmap.json`），与本地用量及费用完全分离。
- **测试**：全量单元测试 182/182 通过。

# v261221 · 2026-12-15（悬停看板、Token 对账与客户端外观）

- 悬停看板按当前视图展示已绑定客户端的真实活动、最近 60 秒速率、今日事件和工具调用。无法归属的旧工具记录单独提示，断线、测试和未计量状态均有标识。
- 看板和控制台使用同一份今日 Token 账本，显示计量覆盖、估算标记、缓存命中率和当前币种费用。修正 Codex 归档重复、Kimi 跨日重放和 ChatGPT 活动信号误计问题。
- 客户端图标支持自由裁切、拖动和 25% 到 400% 缩放。确认导入后立即应用，保留 GIF 动画。粒子颜色支持直接输入十六进制色号。

# v261210 · 2026-12-10（多厂商客户端扩展适配 + Gemini 普通聊天三级无侵入探测 + 内置使用指南与 AI_SETUP.md）

- **多厂商客户端扩展适配与月度账本（MiMo / 智谱 GLM / Grok Build / 豆包 / Claude Code 升级）**：
  - 新增 **Xiaomi MiMo（`mimo-desktop`）**、**智谱 GLM（`glm-desktop`）**、**Grok Build（`grok-desktop` + `connectors/grok-build.mjs` JSONL 连接器与精确账本解析）**、**豆包（`doubao-desktop`）** 跨平台预设探测、图标提取、2026 参考单价表与 Browser Companion 网页端适配。
  - 升级 Claude Code / Cline 适配（`requestId` 去重、子代理日志支持、无正文隐私默认下仍保留工具与精确 Token 计量）与月度（本月）Token 账本汇总。
- **Gemini 普通聊天三级无侵入探测与防丢账重构（零解密、不触碰逆向边界）**：
  - **Tier 1a（`ChatInfo2.store` 仅读未加密结构列增强）**：`connectors/gemini-chat-store.mjs` 新增按 `ZMESSAGEUUID` 追踪 `ZBYTESIZE` 流式增长并补发 `deltaOnly: true` 输出 Token 增量（`server/core/store.mjs` 累加 `output` 且不重复增加 `turns`），彻底解决流式占位小字节漏算 95%+ 输出的问题；修复跨天续聊因 `ZLASTUPDATEDTIME` 滞后误丢新轮次的 bug；轮询提速至 `1.5s`，服务启动时立即固化 `Caches` 内已有今日账单防被清理丢账。
  - **Tier 1b（`~/.gemini/tasks/c_*` 目录 `mtime` 实时监听与离线兜底）**：仅使用 `fs.statSync` 读取任务目录时间戳（不读内容、与 Antigravity `brain/` 完全隔离），在 `ChatInfo2.store` 未落盘或被清理时实时捕捉任务轮次并在 7 日重扫中提供保守底线估算（`gemini-chat-task`，自动让位于更高精度的 `gemini-chat`）。
  - **Tier 2 & Tier 3（`connectors/gemini-fallback-estimator.mjs`）**：已授权 AX / 浏览器扩展文本走文本估算（`gemini-chat-text`）；Antigravity 活跃期间自动抑制 `Gemini.app` 主壳被动 CPU 噪声，空闲 `>=20s` 且独立高活跃回合结算后按时长保守估算（`gemini-chat-activity`），与 Tier 1 互斥防双计。
- **内置 4 步使用指南弹窗与「系统 · 集成」入口**：
  - 打开控制台自动弹出 4 步快速配置指引（接入客户端 / 壁纸与省电模式 / Token 账本与币种单价 / MCP·Hooks 联动），支持勾选「下次更新前不再弹出」（按当前版本号持久化至 `config/ui.json → guideDismissedVersion`，升级新版后自动再次弹出），并在「系统 · 集成」随时重开。
- **AI 一键安装与自动配置指南（`AI_SETUP.md`）**：
  - 在仓库根目录与安装包内随附标准 `AI_SETUP.md`，并与官网下载页「一句话安装」指令联动，支持 AI 安装后自动探测绑定本机客户端、同步近 7 日 Token 账本并打开控制台，实现开箱即用。
- **测试**：全量单元测试 **139/139 通过**。

# v261209 · 2026-12-09（多币种分 AI Token 单价配置 + 壁纸展示开关省电模式）

- **多币种（`$` / `¥`）与分 AI Token 自定义单价**：
  - `server/pricing.mjs` 升级 `config/pricing.json` 为结构化多币种配置（向后兼容历史扁平格式），支持全局结算与展示币种（`$ USD` / `¥ 人民币`）、参考汇率（`usdToCny`，默认 `7.25`）以及按已接入 AI 分别配置输入 / 缓存命中 / 输出单价（每百万 Tokens）与原生计价币种，支持美元与人民币定价模型混用并自动折算汇总。
  - 新增 `GET /stats/pricing` 与 `POST /stats/pricing`（支持实时保存、恢复默认，保存后自动刷新内存定价与缓存，无需重启服务）。
  - 控制台「系统 · 集成」新增「**TOKEN 单价与结算币种**」面板，自动列出本机全部已接入 AI；点击 `$ USD` / `¥ 人民币` 或调整汇率即刻生效并联动刷新「概览 · 预览」页全部金额、币种标志与悬停单价提示。
- **壁纸展示一键开启 / 关闭（省电模式）**：
  - 新增持久化配置 `config/ui.json → wallpaperEnabled`、`GET/POST /wallpaper` 与跨平台进程控制 `setWallpaperRunning()`：macOS 通过 `launchctl disable + bootout` 停止壁纸 KeepAlive 守护并退出宿主进程，Windows 终止 `ThinkingDesktopWallpaper.exe`，彻底释放 GPU 与常驻渲染内存，重启服务或开机亦保持关闭态。
  - 控制台顶栏常驻「**壁纸：开 / 关（省电）**」切换键，概览页支持快捷关闭；关闭后自动卸载内嵌 25fps `#prevHalo` 预览画布（`about:blank`）并折叠为单行省电提示卡片，让运行状态与 Token 账本置顶呈现；思考流文本回溯、实时日志与 Token 账本持续正常工作。
  - `/wall` 浏览器预览页在 `wallpaperEnabled === false` 时同步进入零 `rAF` 待机冻结态。
- **测试**：新增多币种定价联调与壁纸开关省电回归用例，全量单元测试 **125/125 通过**。

# v261208 · 2026-12-08（Token 用量输出文件逆向分析引擎 + 本周/7日柱状图账本 + DeepSeek Harness 实时响应修复）

- **控制台 Token 用量消耗逻辑重构（`server/usage-analyzer.mjs`）**：
  - 彻底替代原先「仅统计服务运行期实时 `token` 事件」的局限，新增零依赖多客户端输出文件分析引擎（纯本机只读、绝不留存或透出对话正文）：
    - **精确账单字段提取（`exact`）**：原生解析 Antigravity `transcript.jsonl`、DeepSeek Harness `session*.jsonl.zstd`、Kimi `wire.jsonl`（`usage.record`）、Codex `sessions/**/*.jsonl`（`token_count`，自动扣除 `cached_input_tokens` 重复计数并去重快照）、Claude Code `projects/**/*.jsonl`、Cline `ui_messages.json`。
    - **无账单字段逆向估算（`estimated` / `hybrid`）**：经 280 轮真实多语言样本校准的混合分词启发式 `estimateTokensFromText()` + 逐轮上下文累积模型，可从客户端输出文本/思考内容/工具调用与自定义目录日志逆向推算 `input / cacheRead / output` 大致消耗。
  - 新增 `GET /stats/usage`、`POST /stats/analyze` 与升级版 `GET /stats/history`（支持单次窗口汇总 **今日 / 本周自然周 / 近 7 日**，文件级 `(mtimeMs, size)` 缓存二次命中 <10ms，支持非破坏性回写 `data/stats-YYYY-MM-DD.json`）。
  - 控制台概览页升级为结构化 **Token 用量账本**：4 项核心 KPI、今日/本周/近 7 日周期切换、7 日交互柱状图（点击单日下钻明细）、按客户端占比条与方法标签（`精确账单`/`逆向估算`/`混合分析`/`实时采集`）、扫描范围切换与一键「同步重扫」。
- **修复 DeepSeek Harness 运行时 Thinking Desktop 未响应的 3 个根因**：
  - `server/connectors.mjs` & `connectors/dsh-session.mjs`：无论是否开启「正文」采集均挂载 `ZstdJsonlPollConnector`（`captureText=false` 时仅发非正文 `thought`/工具/回合/数值 `token`，严守隐私边界）并补充 `ProcessActivityConnector` 兜底（结构化通道活跃时自动去重）。
  - `connectors/zstd-jsonl-poll.mjs`：区分启动期与运行期，运行期新建会话或续聊超过 2 小时未活跃的旧会话时直接发射启动后的新行（不吞首轮思考，也不回放旧历史）；目录未就绪时自动等待轮询。
  - `connectors/{antigravity,kimi-wire,claude-code}.mjs` & `server/core/store.mjs`：补齐 Antigravity / Kimi 实时 `token` 事件上报；修复 `status` 1s 限流误杀真实 `token` 用量事件的 bug；新增运行期续聊旧会话时间戳下限过滤（`minTs`），彻底杜绝跨天续聊把历史轮次重复计入今日。
- **测试**：新增 `test/usage-analyzer.test.mjs` 与 DSH 隐私/续聊回归用例，全量单元测试 **123/123 通过**。

# v261207 · 2026-12-07（版本规范切换 YYMMDD + Thinking Desktop Tools 全家桶 + Gemini Antigravity 原生接入）

- **版本号规范切换为 `YYMMDD`（`v261207`）**：统一 `package.json`、macOS `Info.plist`、Windows `installer.iss` 与前端缓存参数；更新比较器同时兼容 `YYMMDD` 与历史 SemVer。
- **Thinking Desktop Tools（`tools/thinking-desktop-tools/`）全套落地**：
  - **零依赖本地 MCP Server**（`mcp-server.mjs`，stdio JSON-RPC 2.0）：提供 **9 个 Tools**（`td_report_status` / `td_push_thought` / `td_report_tool` / `td_report_usage` / `td_notify` / `td_get_state` / `td_query_history` / `td_get_usage` / `td_set_wall`）与 **3 个 Resources**（`thinking://state` / `thinking://history/today` / `thinking://usage/7d`），自动脱敏 API Key / Bearer Token。
  - **生命周期 Hook CLI**（`hook.mjs`）与 **标准 Agent Skill**（`skill/SKILL.md`）：原生适配 Claude Code 4 阶段 Hooks 与 CLI 参数推送，300ms 超时静默退出不阻塞宿主。
  - **Browser Companion 扩展（MV3）**：接入网页版 ChatGPT / Gemini / Claude / DeepSeek / Kimi / Perplexity，最小权限（仅 `storage`）、默认仅信号、支持防 DOM 改版文本增长兜底与控制台令牌配对；新增 `npm run build:tools` 打包分发。
  - **VS Code / Cursor / Windsurf 扩展**：同步构建/测试任务、终端命令与调试会话，状态栏一键切换壁纸视图。
  - **控制台一键配置写入器**（`installer.mjs` + `POST /tools/install`）：支持一键安全合并写入 / 卸载 Antigravity、Claude Desktop、Cursor、Claude Code Hooks 配置，写前自动校验 JSON 并生成 `.td.bak` 备份。
- **多 Agent 协同与 `waiting_input` 提醒态**：
  - 支持 `parentSessionId` / `role` / `phase` / `percent`，悬停看板自动展示 `ACTIVE SWARM` 协同树。
  - 新增 `waiting_input` 琥珀色呼吸提醒态（区别于高速工作与零 rAF 待机），控制台支持一键「忽略提醒」与 5 分钟防卡死租约。
  - 主动推送（`tools-push`）或结构化会话（`antigravity` / `session`）在线时，自动去重降级同来源的被动 CPU 启发式探测。
- **Gemini Antigravity 原生直连**：新增 `connectors/antigravity.mjs` 实时增量尾随 `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`，彻底解决低 CPU 占用下壁纸不触发问题；同步扩展 Claude Code、Cline、Ollama 连接器与 Token 费用账本。
- **官网更新与控制台体验升级**：
  - 控制台模块化拆分（`web/console/{i18n,preview,clients,main}.js`），接入 `https://software.terrafin.top/thinkingwallpaperdownload.html`（及 `thinking-version.json`）实时检查版本、SHA-256 校验下载更新，并新增「联系开发者」B 站跳转与嵌入式 WebView 外链兜底（`POST /open-url`）。
  - 优化工作 ↔ 减速静默 ↔ 零 rAF 真待机平滑衔接，增加待机期 `/bin/ps` 8.5s 动态退避省电与 `zstd` Homebrew 绝对路径探测。
- **安全与权限边界加固**：全写接口强制本机令牌 + 非回环拦截；新增只写作用域令牌 `data/.ingest-token`（仅限 `/api/v1/events` 与 `/ingest`，隔离管理接口与扩展 Origin）；AX 读屏严格遵循 `enabled && captureText` 显式授权并在后台队列执行。
- **测试**：全量单元测试 **116/116 通过**；隔离全栈 E2E **35/35** + 本机实装隔离注入 **15/15** 全部通过。

# 0.8.1 · 2026-11-13（控制台导入动图修复）

- **修复控制台「导入动图」点击无响应**：原生控制台 WKWebView 默认不响应 `<input type=file>`，
  必须实现 `runOpenPanelWith` 才弹系统文件选择框——此前按钮在原生控制台里点了没有任何反应
  （浏览器里打开控制台却能导入，因此容易被误判为服务端问题）。新增 `ConsoleUI`（NSOpenPanel，
  限定 PNG / GIF / WebP / JPEG，单张 ≤ 8MB，有窗口时以表单形式弹出）
- 动图导入上限一并放宽至 8MB（`MAX_ICON_BYTES` 8MB、请求体上限 16MB）——真实商标动图
  普遍在 3–8MB，旧 3MB 限制会直接拒绝
- 版本 0.8.1

# 0.8.0 · 2026-11-12（一句话安装 + 下载页）

- **下载页 `/download`**：中 / 英双语、macOS / Windows 切换；一键复制「交给 AI 的安装指令」，
  也给出可自己执行的终端命令与安装包链接（`web/download.html`，纯静态、可单独托管）
- **在线安装脚本**：`scripts/install-online.sh`（macOS，用户级、无需 sudo）与
  `scripts/install-online.ps1`（Windows）——下载 + sha256 校验 → 解压安装 → 登录自启 →
  等 `/health` 就绪 → 调 `/agents` 检索并绑定本机已安装的 AI 客户端 → 切综合形态 → 打开控制台；
  已安装时重复运行只做检索/绑定（幂等）
- **便携产物**：`scripts/build-macos-portable.sh` 生成固定名 `Thinking-Desktop-macos.tar.gz` + `.sha256`，
  供一键安装按固定 URL 拉取；Windows 侧 `build-win.sh` 同步产出固定名 zip + `.sha256`
- **安装包不再携带开发者本机配置**：pkg / win zip / 便携包都排除 `config/agents.json`、
  `config/ui.json`、`config/icons.json`，避免把个人绑定带给新用户
- 文档：README 增加「一句话安装」，PACKAGING 增加下载页与在线安装产物说明
- 版本 0.8.0

# 0.7.2 · 2026-11-12（中英双语控制台 + 宿主自愈）

- **控制台中 / 英切换**：顶栏右侧新增「中 | EN」分段开关（红框位置），选择存 `localStorage`，
  也可用 `?lang=en` 强制；约 100 条界面文案双语，窗口标题跟随页面标题一起切换
- **壁纸 / 看板 / 控制台宿主自愈**：三个 `WKWebView` 都实现 `webViewWebContentProcessDidTerminate` →
  自动重载（此前 WebContent 进程被系统回收后画面会永久停在最后一帧）；服务未就绪或加载失败时 2s 重试
- **服务重启后恢复进行中的回合**：DSH 会话首次被读到时，若尾部是未闭合的 `turn/start`
  （且文件 10 分钟内还在写），补报 `running=1`，避免重启后的长思考 / 长工具被误判成空闲
- **安装版不再依赖仓库路径**：悬停诊断日志从写死的仓库 `logs/hover.log` 改为
  `~/Library/Application Support/Thinking Desktop/hover.log`（与 wallpaper.lock 同目录）
- 单测 72 → 74（zstd 连接器 onFirstSight 恢复 + 整文件回合标记扫描）；版本 0.7.2

# 0.7.1 · 2026-11-12（环带显示修复 + 桌面预览重做）

- **修复环带贴边只剩半圈**：可见扇区公式默认「环心贴左、上下居中」，环心靠近任意一边时会把圆砍掉一半——白色缘线、刻度、粒子消失，只剩环带中间的文字。改为整圈绘制，刻度按屏幕范围跳过远处路径，`RMAX` 改取最远屏角
- **控制台预览与桌面一致**：预览实例按 `screen.width×height` 渲染后整体缩放；此前 90px 的环带固定下限让预览里的环带比桌面粗约 1.5 倍、圈内网纹密度高数倍，边缘裁切也对不上。现在环心/半径/环带厚度/裁切与壁纸一致
- **预览交互**：拖拽整条环带（带抓取偏移，按下不跳）、双击定位、滚轮缩放（Shift/Alt 精调）、方向键微调（Alt 精 / Shift 粗）、`+/-` 缩放、`0`/`Home` 重置；裁切提示按真实外缘计算并指出方向；显示桌面分辨率与预览比例；拖动更新合并到 ~30fps
- **修复「agent 还在跑、壁纸却停住」**：长构建/长思考期间 DSH 会话文件不追加新行，旧的「20s 无事件即空闲」口径会把正在进行的回合误判成收工，30s 后环带停转。现在 store 跟踪回合与工具生命周期（`turn/start`↔`turn/end`、`tool_call`↔`tool_result`，进程退出/20 分钟静默兜底清理），`/state.sources[].busy` 与 `/agents[].thinking`、控制台通道表口径统一；壁纸「综合形态」据此保持转动，单一形态沿用 `thinking`
- **渲染帧链自愈**：`drawStage` 单帧异常此前会跳过 `requestAnimationFrame` 续帧，壁纸永久停在最后一帧（只等重建画布）。现在续帧统一走 `__tdArm`（pending 去重）、单帧异常不再断链，并加 1.5s 看门狗：2 秒没有帧且没有待执行 rAF 就重新起链，上报 `halo-stall`
- **停滞可复盘**：待机/唤醒翻转与帧链自愈写 `logs/wall-events.log`（256KB 轮转），以后能直接区分「正常待机」和「渲染卡死」
- 单测 64 → 72（store 运行态 6 + hasBusy 1 + ring-geom 1）
- 版本 0.7.1

# 0.7.0 · 2026-11-12（控制台绑定客户端重构）

- 绑定客户端改为**四列表格**：客户端 / 商标·动效 / 文件夹 / 粒子颜色；底部常驻一行空白入口
- 第一列下拉框：ChatGPT、Claude、Gemini、DeepSeek Harness、Kimi、Codex、Claude Code、Workbody、Qwen、豆包，
  以及「＋ 自定义…」（没有内置连接器的客户端会按自定义客户端创建，走通用文件夹探针）
- 第二列：默认厂商商标；可导入 PNG/GIF/WebP 动图替换商标动画（≤3MB），托盘里直接播放
- 第三列：文件夹选择（内置目录浏览器，`GET /fs`），自定义客户端据此启用通用 `FolderProbeConnector`
  增量抓取 `*.jsonl/*.log/*.txt`
- 第四列：**专业调色盘**（HSV 方块 + 色相条 + 十六进制 + 20 色专业色板），色彩换算抽到 `web/lib/color.js` 并有单测
- 新增单测：color（4）、folder-probe（3）；单测 61 → 64
- 版本 0.7.0

# 0.6.3 · 2026-11-11

- 悬停视图消退时间 **3s → 2s**
- **AX 读屏移入壁纸 App**（TCC 按 App 授权更稳定）；构建脚本在源码未变时跳过重编译，
  避免打包把辅助功能授权弄失效；`/ax` 增加 `hostTrusted`
- 按测试报告优化：Codex 自动选最新 `logs_*.sqlite`；控制台加「环带文本 首句/全文」开关、
  预览角标「实时预览 · 25fps」、托盘可见性说明；`/snapshot?full=1` 输出 1920×1080 全分辨率
- 版本 0.6.3

# 0.6.2 · 2026-11-11（测试与体验修复）

- 新增 `docs/TEST-REPORT.md`：隔离注入（e2e 26/26、模拟 5 阶段、边界 12/12）+ 用户实际使用 + 可优化清单
- **悬停几何即时刷新**：ring 变化时壁纸页通过 `messageHandlers.geom` 通知宿主立刻刷新命中区域（原来最多等 3s）
- 控制台预览：圆心贴边时提示「桌面只会看到一段弧」（配合重置位置）

# 0.6.1 · 2026-11-11

- **修复环带悬停**：v2 重构后壁纸页没有把 `__tdGeomGet` 代理出来，宿主拿不到几何 →
  命中判定退化成「永远在环上」，弹窗乱弹且不收回；现在壁纸页代理 halo 几何，
  宿主每 3s 刷新，命中恢复正常；几何缺失时改为「不命中」而不是「永远命中」
- 悬停轨迹写入 `logs/hover.log`（geom / enter / leave / countdown），便于排查
- **控制台缩放改为滚轮**：滚轮在预览区上下滚动即可缩放圆环（拖拽仍是移动位置）
- 控制台看板隐藏时跳过整块 DOM 渲染与布局测量（panelMs 归零）
- `/logs` 只读文件末尾 200KB（原来每次整读 ~1MB，控制台每 2s 拉一次）
- 应用图标重新注册 LaunchServices + 重启 Dock，任务栏显示新商标
- 预览拖拽/缩放的几何换算抽到 `web/lib/ring-geom.js` 并有单测

# 0.6.0 · 2026-11-11（圆环交互 + 控制台）

- **圆环可调**：`ui.ring` 控制圆心/半径缩放，halo 用 `__tdSetRing` 实时应用；默认居中整圆（0.5 / 0.5 / 0.30）
- **控制台桌面预览**：左侧实时渲染光环，拖拽移动圆环、右下角缩放，改动即时写回并作用于桌面壁纸
- **悬停 3 秒倒计时**：离开环带后弹窗底部显示倒计时条，3 秒后淡出；回到环带立即取消
- **粒子铺满整圈**：修复圆环缩小后只有半圈粒子的问题（可见扇区计算改为整圆放开，并按比例收数量保帧率）
- **控制台绑定**：每个 AI 桌面端可启用/停用、改粒子颜色、填自定义路径（Codex sqlite / Kimi、DSH sessions），
  路径当场校验（不存在会提示），重启服务生效
- **硬件占用**：CPU% / 内存 / 1 分钟负载 / 核心数 + 60 秒 CPU 曲线
- 测试：单测 57（新增 ring-geom 5 例）、e2e 26（新增 P3c 几何实时生效、P6 倒计时收起）

# 0.5.2 · 2026-11-11（性能优化）

- **光环 60fps 上限**：120Hz 屏上不再跑满 120fps（每帧 ~1ms，等于白烧一倍 CPU），实测渲染负载减半
- **自检截图半分辨率**：单张 3.5MB → ~1.05MB，编码耗时与内存同步下降
- **每帧渐变缓存**：环带遮挡/大气/暗角三个径向渐变不再每帧重建，frameMs 1.13 → 1.0
- **进程采样合并**：2 个活动度 + 2 个进程守护共享一次 `ps`（含缓存），进程创建从 ~1.7/s 降到 ~0.5/s
- **事件环形缓冲瘦身**：只保留统计字段，500 条事件最坏内存从 ~2MB 降到几十 KB
- **/state 去掉未使用的 `recent`**（4 个客户端每秒各拉一次）
- 静态资源缓存：厂商图标与 `/lib/*.js` 允许 1 小时缓存
- `/health` 新增 `perf`（fps / frameMs / panelMs / clients）与 `ps`（spawns / hits）指标

# 0.5.1 · 2026-11-11

- **新商标「神经光环」**：深空蓝黑底、24 格仪表刻度、蓝紫渐变主弧、虚线轨迹与轨道节点、
  环心思考波形与光核；矢量 SVG + 64/256/512/1024 PNG 全套重渲
- **图标实装**：两个 .app 都带 `AppIcon.icns`（16→1024 全尺寸），控制台/壁纸在 Dock 与 Finder 中显示新标
- 控制台、配置页头部与 favicon 同步新标

# 发版验收清单

每次发版前固定执行：

```bash
npm run release:check
```

`release:check` 会依次跑（任一失败即中止发版，退出码非 0）：

1. **单元测试** — `npm test`（`node --test`）：connector 增量消费、事件映射、
   活动度解析、DSH 原生 zstd、Kimi wire、UI 逻辑、Windows 运维闭环与打包契约。
2. **跨平台 Windows 打包与校验一致性** — 在临时目录双次构建 Windows 源码包，验证
   `Thinking-Desktop-<ver>-win.zip` / `Thinking-Desktop-win.zip` 字节级一致、`.sha256` 自洽、
   必需运维文件齐全且私有配置与 `bin/obj` 彻底排除（不污染 `dist/`）。
3. **隔离服务冒烟测试** — `scripts/smoke-server.mjs`：对当前工作区代码以随机回环端口与
   `THINKING_DESKTOP_CONNECTORS=off` 启动服务，验证 `/health`、`/console`、`/stats/pricing`。
4. **运维自检 CLI 校验** — `scripts/doctor.mjs --no-probe --json`：校验 Node ≥ 22.5、
   `node:sqlite`、原生 `zstd` 能力与报告结构。
5. **端到端场景测试** — `scripts/e2e-test.mjs`（macOS 主仓库且已注册 LaunchAgent 时执行；
   Windows/CI、隔离 worktree/临时合并验证目录或传 `--skip-e2e` 时显式跳过，可用 `--with-e2e` 强制启用）：
   单 agent / 多 agent 并行 / 综合↔单独形态切换 / 动态静默 / 活动回归，三层隔离并在结束后自动恢复服务与壁纸。
6. **工作区检查** — 列出未提交改动（提醒，不阻断）。

## 人工过一遍（自动化覆盖不到的部分）

- [ ] 配置窗口（`/config`）走查：壁纸预览、各 agent 通道路径、调色盘改色、绑定开关
- [ ] 托盘走查：综合/单独形态切换、思考中动效、图层拆分（logo 静止 + 内容层动效）
- [ ] 壁纸实机流畅度：思考时帧率（遥测 `adaptCap`/`paints`）、动态静默过渡观感
- [ ] Windows 真机 / GitHub Actions `windows-ci`：确认 `windows-latest` 双宿主编译、PS 5.1/7 双引擎解析与 `win.zip` 冒烟全绿

## 发版动作

1. 更新 `package.json` version 与 macOS plist 的 `CFBundleVersion`。
2. `npm run release:check` 全绿。
3. 提交 → `git tag v<版本>` → `git push && git push --tags`。
4. GitHub Release 写明：新增 / 修复 / 配置项变化（尤其 `ui.json` 字段）。

---

# v0.5.0 变更说明（2026-11-11）

## 新功能

- **双击控制台应用（macOS）**：`Thinking Desktop.app` 双击弹出控制台窗口——运行状态、AI 桌面端通道、实时日志、重启服务/壁纸、完整配置入口；关窗即退出（TerraFin 黑白风格）
- **DeepSeek 商标动画重做**：鲸鱼完整「跃出商标框 → 空中翻身 → 扎回隐没 → 从商标中浮现」周期（3.4s）；glyph 内容层移到 logoWrap 外，框外动作不再被裁剪；底层商标图保持静止

## 交互优化

- 环带悬停命中加入迟滞：进入需压进 6px、离开需退出 10px，缘线上不再来回抖动
- 鼠标采样 50ms → 25ms，悬停响应压到一帧以内
- 悬停环带时光标变手型（Finder 会重置光标，宿主随采样常驻维持）
- 光环缘线悬停增亮（hoverBoost 平滑过渡）
- 右侧截流视窗滑入提速：0.55s → 0.34s

## 性能优化

- 光环环槽数据块重排概率 0.02 → 0.012（每帧最贵的文字排版分配减半，视觉无感）
- 托盘动效自检遥测降频至每 3 轮一次（getComputedStyle 强制样式重算）
- 壁纸双实例治理：PID 锁文件单实例守卫（launchd 直启时 NSRunningApplication 不可靠）

## 修复

- `/version` 引用未定义常量：任何页面请求即整服务崩溃（exit 1）
- SSE 重连 / iframe 加载后光环来源残影（ghost sources 永不清除）
- 桌面层级托盘收不到任何鼠标事件：改普通层级 + Finder 前台联动显隐
- 悬停变量作用域错配导致粒子特效冻结（drawRing 每帧 ReferenceError 打断 rAF）

## 质量

- e2e 新增 P0 基础设施回归（/version、/logs、/console）与 waitWall 轮询助手，P4 静默观测起点确定性重置
- 单元 48/48，e2e 22/22，release:check 全绿

## 后续许可变更（2026-12-31）

当前源码采用 [MITNC-1.0](./LICENSE)。HALOFLUX 仍采用单独的 [PolyForm Noncommercial 1.0.0](./web/haloflux/LICENSE)。此变更不更新既有安装包。
