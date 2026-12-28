# TD-UI8 · Break-UI 极限压测与修复验收报告

适用分支：`td/td_ui_08_break_ui_stress_test-r2`（基线 `d87ea77`，含 TD-UI7 合并结果）。
压测目标：`Console`、`Tray`、`Config` 在多客户端并发思考、高频 SSE 刷新、超长名称/路径/模型、0/1/1,000 集合、接口故障、窄窗与高缩放/DPI 下的溢出、闪烁、破图与焦点丢失。

## 0. 方法与隔离保证

- **只从数据边界注入，不手改组件 DOM/CSS 制造破版**：所有极端值通过独立 `http` mock 服务的 `/agents`、`/health`、`/state`、`/stats/history`、`/stats/pricing`、`/texts/history`、`/logs` 与 SSE `/stream`、`/agents/changes` 下发。浏览器里的点击/聚焦/Escape 全部是真实用户交互入口。
- **与本机真实实例隔离**：压测使用随机空闲本地端口与独立 Chrome `user-data-dir`（跑完自动删除并结束进程组），不连接本机真实 Thinking Desktop 服务、真实 Agent 目录或真实账本，也不触碰正在运行的桌面壁纸。
- **Before / After 同规则对比**：用 `git archive d87ea77 web` 导出原始 `web/` 到系统临时目录，以 `TD_BREAK_WEB_ROOT` 指向它，跑**最终版同一套 223 项浏览器检查**，保证对比不是「改了尺子再量」。
- **双轨验收**：
  - `npm test`：`node --test test/*.test.mjs`（无头单测，**197 项通过，0 失败**；基线 188 项 + 新增 `test/break-ui.test.mjs` 9 项，全部不依赖 Chrome）。
  - `node test/break-ui-browser.mjs --strict`：真实 Chrome（`/Applications/Google Chrome.app`，headless）CDP 驱动 + 独立 mock HTTP/SSE 服务（**223 项通过，0 失败**；基线代码同规则为 **176 通过 / 47 失败**）。证据见 `docs/ui-refactor/evidence/break-ui/before.json` 与 `after.json`。

---

## Part 1 — What broke（发现的问题、根因与已实施修复）

> 派工目标明确要求「压测 Console/Tray/Config，**修复**溢出、闪烁与焦点丢失」，属于技能规则中用户已授权 `fix` 的调用。下列问题均已在允许目录内修复，并重新通过全部 223 项浏览器检查与 197 项单测。
> 严重级：**Broken** = 内容不可读/操作不可达/数据展示错误；**Ugly** = 可读但视觉明显错误（破图、溢出弹窗）；**Fragile** = 当前暂未爆但一个真实步骤就会出问题（无上限、无回退、请求相互作废）。

| # | Severity | 字段 / 场景 | Worst-case 输入 | 修复前发生了什么（同规则实测） | 修复方案与位置 |
| --- | --- | --- | --- | --- | --- |
| 1 | **Broken** | `main` 窄屏网格轨道 + `.usage-ops` / `.sec-row` / `.logbar` | 视口宽 320 / 390 / 720 / 960 CSS px（对应 640p/780p 屏或 1440p@200% 缩放） | `main` 在 ≤960px 写成裸 `1fr`（即 `minmax(auto, 1fr)`），被 `nowrap` 工具条最小内容宽度撑到 **1155px**；`.sec-row` 不换行、`.usage-ops` `flex:none` 不折行，概览按钮、下拉框、7 天柱状按钮被推出视口（`u-day` 右缘达 970+，`toggleWallpaperInline` 右缘 1119） | 窄屏轨道改 `minmax(0, 1fr)`、日志栏改有界 `minmax(240px, 340px)`，给 `.workspace/.right/.tab-body` 补 `min-width:0`，`.sec-row/.usage-ops/.usage-periods/.logbar` 允许 `flex-wrap: wrap` —— `web/console/shell.css:36-39,125-133,392-420` |
| 2 | **Broken** | `fmtMoney(n, sym)`（账本金额） | `12345678.9`（千万级累计费用）、`-42.5`（退款/抵扣负费用） | 负数 `v < 0.01` 分支命中，`-42.5` 显示为 **`<$0.01`**（数据展示错误）；大额输出 **`$12345678.90`** 无千分位分隔，在 11 字符长数字下难以核对且挤占右侧 | `abs` 分支处理正负号，负极小值 `-¥0.01`、正极小值 `<$0.01`；使用 `toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })` 输出 `$12,345,678.90`、`-$42.50` —— `web/console/main.js:523-533` |
| 3 | **Broken** | 账本局部刷新焦点保持（`.u-day`、`.port-pill`） | 数据真实变化后 `setMarkupIfChanged` 重写 `innerHTML`（`.u-day` 柱按钮、`.port-pill` 端口胶囊） | `innerHTML` 替换后原按钮移除，焦点掉到 `BODY`：键盘用户在刷新后失去当前操作位置（before：`after:"", tag:"BODY"`；端口胶囊 `pillOk:false`） | 新增 `innerFocusToken` / `restoreInnerFocus`：替换前记录标签名 + `data-date/data-source/...` + 序号，替换后仅在焦点确已掉落（`body`/容器）时恢复，不覆盖 `onUpdate` 主动聚焦 —— `web/console/main.js:568-606` |
| 4 | **Broken** | 账本热力图弹窗尺寸与布局（`#ledgerPop .ledger-box`、`.hm-grid`、`.port-pill`） | 28 个来源端口胶囊（含长名称与费用份额）+ 860px `.ledger-box` | 320px 视口下 `.ledger-box` 实测矩形为 **`[88, 948]`（宽 860px）**，`.hm-grid` 用裸 `1fr`（格宽 94px 溢出网格），关闭按钮 `ledgerX` 右缘 929（完全不可达） | `.guide-box` 加 `min-width:0; max-width:100%`，弹窗容器 `padding:12px`，`.hm-grid/.hm-wdays` 改 `repeat(7, minmax(0,1fr))`，窄屏（≤520px）收起装饰小圆点/图例并压缩内边距，`.port-pill` 名称省略、份额保留 —— `web/console/shell.css:425-450,462-477`（修后 320px 下矩形 `[12, 308]`） |
| 5 | **Broken** | 价格表输入框草稿与焦点（`.p-in`、`.p-cache`、`.p-out`、`#pricingFx`） | 用户正在编辑某行单价（`99.25`）或汇率（`8.88`），其他客户端变更触发 `window.onClientsChanged` → `loadPricingConfig({ preserveDrafts: true })` | `renderPricingPanel` 每次 `wrap.innerHTML = ""` 重建所有行，`pricingFx` 无条件赋值：before 实测 `fxKeptWhileFocused:false`、`liveFocused:false`（用户正在输入的框被抢焦点、被重建） | 重建前记录 `source` + 输入框类别 + 选区，重建后恢复到存活的新输入节点；`#pricingFx` 仅在未聚焦时回填服务端值；三个单价输入补 `aria-label` / `title` —— `web/console/main.js:1533-1609` |
| 6 | **Broken** | Tray SSE `/agents/changes` 外观事件合并与轮询单飞 | 导入外观后 120 条连续 `appearance` SSE（外加 1.5s 轮询兜底） | 每条 `appearance` 立即 `poll(true)`，120 条事件产生 **120 次 `/agents` 请求**；且每次调用 `++pollId` 并丢弃非最新响应，连续风暴下早到的响应全被作废（饥饿） | 新增 `createWindowCoalescer`（leading 立即执行 + 120ms 窗口合并 + trailing 兜底），并将 `poll` 改为单飞 + 有限次数尾随补跑：修后 120 条突发仅 **2 次 `/agents` 请求**，任意时刻在途请求为 1，CLS 为 **0** —— `web/tray/main.js:117-151,190-238` |
| 7 | **Broken** | Console `poll` / `pollLogs` 并发重入 | 健康检查慢响应（140ms）期间并发触发 3 次 `poll()` | 无防重入锁，发出 **3 组并行 `/health` + `/version` + `/state` 请求**（before `/health` 计数 = 3） | `pollInFlight` / `logsInFlight` 单飞守卫，`finally` 释放（单测覆盖失败路径后锁释放恢复）—— `web/console/main.js:271-352` |
| 8 | **Broken** | 思考回溯页窄窗布局（`#histSource`、`.hist-meta`） | 40 字符来源 ID + 314 字符工作区路径的 `badge`（`source · workspace`） | 320px 下 `scrollWidth` 达 **1177px**：`#histSource` 下拉框宽 348px 不换行收缩，`.hist-meta` `nowrap` 导致 `b` 文本宽达 1000+px，查询/导出按钮被推出屏幕（右缘 1141） | `.hist-bar` 控件 `min-width:0; max-width:100%`，搜索框 `flex:1 1 160px`，`.hist-meta` 允许换行、`.hist-meta b` 加 `overflow-wrap:anywhere`，`.hist-txt` 改标准 `overflow-wrap:anywhere` —— `web/console/shell.css:433-438` |
| 9 | **Broken** | 系统集成页窄窗布局（价格矩阵与工具按钮组） | 320 / 390 CSS px + 30 条长模型/长来源价格行 | 320px 下 `scrollWidth` 达 **546px**，`.pricing-table` 自身右缘 **497px**（超出 320px 视口），`pricingSave`（右缘 497）、`copyMcpCfg`（右缘 473）等按钮不可达 | `.pricing-table` 设为显式横向滚动数据矩阵（`overflow-x:auto; max-width:100%`，`.p-head/.p-row` `min-width:440px`），滚动容器自身边界严格在视口内；其余 `.ops`/工具条允许换行收缩（未改 `console.html`，纯 `shell.css` 覆盖）—— `web/console/shell.css:431-432` 及既有 flex-wrap 规则 |
| 10 | **Ugly** | 客户端列表商标 404 回退 | `iconUrl` 指向失效地址 `/icon/missing-break-ui.png`（返回 404） | Console `bindRow` 的 `<img>` 没有 `onerror` 回退：视口内出现 **4 个可见破图图标**（Clients 详情页 4 个视口 + SSE 后共 5 组检查失败） | `iconImg.onerror`/`onload` 切换 `.client-icon.no-icon` 并写入 `data-fallback` 缩写，CSS 隐藏破图显示等大小占位文字；上传新图标成功后 `onload` 自动恢复图片 —— `web/console/clients.js:259-276,301-314`，`web/console/shell.css:453-459` |
| 11 | **Ugly / Fragile** | 图标缩写 `iconInitials` 字素边界 | `🦊`、`🧑🏽‍💻 Priya`（ZWJ + 肤色修饰符）、`Christopher Alexander Montgomery III`、`🦊 王秀英` | 旧逻辑（若直接取 `raw[0]` 或 `slice(0,2)`）对 emoji 首名会截出半个 UTF-16 代理对显示为 **`"�"`**，或把 ZWJ 序列切碎 —— 技能 CATALOG 明确点名项 | 拉丁词取前两个字母词首字母（跳过末尾罗马数字 `III` 等尾缀）；非拉丁用 `Intl.Segmenter("zh", { granularity:"grapheme" })`（带回退到 `Array.from`）取字素簇，优先首个含 `\p{L}\p{N}` 的簇 —— `web/console/clients.js:259-274` |
| 12 | **Ugly** | 运行时长 `fmtUptime` 与相对时间 `fmtAgo` | 1284 小时持续运行；12 天前最后活动 | 显示 **`1284h 0m`**、**`288h 前`**，小时数永不进位到天，难以一眼读时长 | `fmtUptime` 满 24h 进位为 `53 天 12 小时` / `53d 12h`（并对负值/NaN 兜底为 0）；`fmtAgo` 满 86400s 走新增双语词条 `dayAgo`（`12 天前` / `12d ago`）—— `web/console/i18n.js:155,339,400-417` |
| 13 | **Fragile** | `model` 字段无长度上限（字段审计发现） | 企业蒸馏检查点标识 `qwen3-next-80b-a3b-thinking-enterprise-distilled-long-context-2026-12-01-checkpoint-v2-fp16`（88 字符） | `server/core/store.mjs:396,525` 与 `server/routes/stats.mjs:65` 直接透传 `model`，**未找到长度上限（no limit found）**；配合 `.u-row-top { flex-wrap: nowrap }` 时极易横向挤压 | `.u-name` 改 `flex:0 1 auto`、`.u-model` 改 `flex:0 1 220px` 并允许 `.u-row-top` 换行；`.u-name` / `.u-model` 均补 `title` 悬停查看完整原文（金额/Token 数值不截断、完整换行展示）—— `web/console/main.js:648-655`，`web/console/shell.css:413-422` |
| 14 | **Fragile** | 阿拉伯语等 RTL 客户端名称 | `نور الهدى عبد الرحمن · Arabic RTL Name`（UI 语言为 LTR 中文/英文） | 在 LTR 段落内混排 RTL 名称与 `·` 分隔符时，标点和行内位置易随双向算法漂移 | `.client-name-line b, .u-name` 加 `unicode-bidi: plaintext`，按名称首强方向字符隔离双向上下文，不改变整体 LTR 壳体布局 —— `web/console/shell.css:459` |

---

## Part 2 — Decisions for you（有多种合理答案的取舍，当前采用方案与理由）

1. **1000+ 客户端列表：保持键控原位调和，不引入虚拟滚动或分页**。
   当前实测：1,000 张卡片未变化刷新 **0 节点增删、11ms**；50 改名 + 300 状态翻转搅动仅 **50 对 `<article>` 增删、12ms**、未改名卡片节点实例 100% 保留且焦点不动。引入虚拟滚动反而会破坏 `<details>` 展开状态、键盘 Tab 顺序与浏览器页内查找。建议保持现状；若未来稳定超过 5,000 张卡片再评估窗口化。
2. **窄屏 7 天柱状图：7 柱全部并排收缩，而非横向滚动条**。
   `320px` 下每柱约 33px 宽，柱顶数值使用 `tabular-nums` 并省略（完整数值在 `title` 提示与下方 KPI/明细行中完整给出），日期标签 `MM-DD` 完整可见。让 7 天趋势一眼看全优于多一步横滑。
3. **价格矩阵在 320px 下：采用局部横向滚动数据表（明确豁免）而非卡片堆叠**。
   三档单价（输入/缓存/输出）横向对齐才便于跨行比价，因此保持 5 列结构并给 `.pricing-table` 设 `overflow-x:auto`，测试断言同时强制「滚动容器自身完全落在视口内」，避免容器本身溢出页面。这是本报告唯一允许横向局部滚动的数据区（导航标签条 `.tabs` 在窄屏本就有意横滑）。
4. **长模型名与来源名：末端省略 + `title` 悬停 + 明细展开可查看，费用与 Token 数字永不截断**。
   遵循 Break-UI 原则：标识名称起点承载区分度，次要元数据允许末端省略但必须提供全文途径；金额与 Token 属于要比较的数字，保持完整不省略（`.u-right` 放不下时整体折到下一行右对齐）。
5. **数值的千分位区域固定为 `en-US`（`1,234,567.89`）**。
   代码库既有 `renderUsageBreakdownList` 与热力图已统一使用 `.toLocaleString("en-US")`，本次 `fmtMoney` 沿用同一约定以保持中英文界面下数字分组一致，避免混用 `.` 与 `,` 造成误读。

---

## Part 3 — What held up（压测中本来就稳健、无需改动的部分）

以下维度在 before 中即通过，修复后也保持通过（说明既有 TD-UI3~TD-UI7 工作扎实，不要回退）：

- **Config 全场景抗压（未改 `web/config.html` 或任何 Config 专属文件）**：
  - 状态轮询 `load()` 重建列表后，绑定开关焦点与 `data-source` 完全保持。
  - 连续 3 次并发 `load()` 时，调色盘保持打开、未提交的 `#123` 草稿不被覆盖、`customHex` 输入焦点不丢。
  - 色板打开后按 `Escape` 正常关闭并把焦点还给触发色板按钮。
  - 1024px@125%、320px@200%、960px@200%（含 314 字符真实上限内路径标签、超长客户端名）均无页面级横向溢出、无控件推出视口。因此 Config 全部原样保留。
- **Tray 商标底层零改动与 `reduced-motion`**：`200% DPI + prefers-reduced-motion: reduce` 下 `.think .fx i` / `.tilefx i` 的内容动画名全部为 `none`（动画完全停止）；`select` 单 Agent 后焦点回到 `#composite` 且 `aria-expanded="false"`；64px 宽 200% DPI 下无横向溢出。404 图标在 Tray 内已由 `showLogo` 正确回退。
- **客户端列表键控更新与隐私默认值**：20 次连续 `renderBinds()` 子节点增删为 **0**，颜色按钮焦点保持；`/agents` 返回 500 故障时保留全部已有卡片并显示错误重试横幅，恢复 200 后错误横幅自动移除；首次绑定隐私默认仍是 `captureText: false`（仅状态/活动度采集），本次未触碰该边界。
- **命令面板（`⌘K` / `Ctrl+K`）**：320px 视口下弹窗完整位于视口内（`left:16, right:304`），`Escape` 关闭后焦点准确回到 `#commandTrigger`。
- **安全转义与数字字体**：所有名称中的 `<b data-injected>`、`<img onerror=...>` 均被转义为纯文本（`injected:false`、`window.__xss` 未触发），未出现 XSS 注入元素；`tabular-nums` 在 KPI、账本、热力图和托盘指标上生效；时钟回拨（`agoMs:-5000`）已由 `ms < 1000` 分支正确显示「刚刚」，无「-5 秒前」怪话。
- **400 SSE + 8 并发轮询下 CLS 为 0**：TD-UI7 的 `setMarkupIfChanged`（不变时跳过重写）、`setTextIfChanged` 和预留状态槽高度有效避免了布局位移；本轮额外补上了「数据真的变化时也不丢焦点」的另一半闭环。

---

## 1. 字段来源与长度上限映射（Phase 1 字段审计）

| 字段 | 数据来源（接口 / 字段） | 类型 | 服务端上限（只读核实） | 可选? |
| --- | --- | --- | --- | --- |
| 客户端 `name` | `GET /agents` → `agents[].name`（`server/agents.mjs:216`） | string | `slice(0, 60)`（自定义创建 `slice(0, 40)`，`server/agents.mjs:244`） | 否（但 API 异常时空串兜底） |
| 客户端 `source` | `GET /agents` → `agents[].source` | string | 自定义 slug `.slice(0, 24)` 后拼 `custom-`；`ingest`/`texts` 处 `slice(0, 40)`；内置通道固定 ID | 否 |
| 客户端 `path` | `GET /agents` → `agents[].path`（`server/agents.mjs:232,255`） | string | `slice(0, 400)` | 是（空字符串表示自动探测） |
| 通道目标 `targets[]` | `GET /health` → `connectors[].targets[]` | string[] | **未找到统一硬长度上限（no limit found）**，来自本机扫描的真实文件路径 | 是 |
| 商标 `iconUrl` / `iconFile` | `agents[].iconUrl` / `iconFile`（`server/agents.mjs:219`） | string | `iconFile` `slice(0, 200)`；URL 失效（404）属于真实可能态 | 是 |
| 颜色 `color` | `agents[].color` | string (hex) | 前端 `safeColor()` 白名单过滤为合法 hex/rgb，非法回退 `#fff`/`#ffffff` | 是 |
| 用量 `model` | `GET /stats/history` → `bySource[source].model`（`server/core/store.mjs:396`、`server/routes/stats.mjs:65`） | string \| null | **未找到长度上限（no limit found）**，来自会话日志中的模型 ID | 是 |
| 用量 `estCost` / `currency` | `bySource[].estCost` / `today.estCost` | number / string | 数值随扫描样本累积；货币为 `USD`/`CNY` | 是 |
| 用量 `totalTokens` / `input` / `output` / `cacheRead` | `days[]` / `bySource[]` | number (int) | 无上限（真实 token 计数） | 是 |
| `cacheHitRate` | `active.cacheHitRate` | number (0~1) | 计算比例；UI 需防除零（空列表时已验证无 `NaN`） | 是 |
| 思考流文本 `text` / `workspace` | `GET /texts/history` → `items[].text` / `workspace` | string | 正文为用户思考日志，可任意长、可含换行/长英文 token 串 | 是 |
| 相对时间 `agoMs` / `uptimeMs` | `connectors[].agoMs` / `health.uptimeMs` | number (ms) | `agoMs` 可能因本机时钟偏差为负或 null；`uptimeMs` 随服务运行时间无限增长 | 是 |
| 列表长度 `agents.length` | `GET /agents` | 数组长度 | 无分页/数量上限参数；未分页全量渲染 | 否（可为 0） |

> 审计说明：服务端 `name`/`source`/`path` 有字符数截断，但 UI 仍可能通过配置导入、`/stats` 历史 `bySource` key、扫描文件路径与无上限 `model` 遇到超出预设的长度，因此 UI 侧弹性收缩与换行是必要的第二道防线。以上修复均不依赖服务端改动，严格遵守本任务允许改动范围（`server/**` 未改）。

## 2. 场景覆盖矩阵（浏览器实测 223 项检查）

| 维度 | 覆盖值 / 场景 |
| --- | --- |
| 多客户端并发思考 | 48 个混合客户端（其中 2/3 处于 `thinking`，部分 `busy`，多状态徽章同时出现） |
| 高频 SSE 与并发轮询 | 400 条 `/stream` `thinking_delta` + 8 路并发 `poll()`（CLS < 0.05 预算，实测 CLS=0）；120 条 `/agents/changes` `appearance` 突发（合并至 ≤3 次 `/agents` 拉取，实测 2 次，CLS=0） |
| 集合规模（0 / 1 / 1,000） | `0`：Console 空绑定态 + 空账本态、Tray 收起空态、Config 空列表态；`1`：单客户端 `name="J"`、事件 `events=1` 的列表与账本；`1,000`：1,000 张卡片全量渲染、未变化刷新、50 改名 + 300 状态翻转搅动 |
| 接口故障与恢复 | `GET /agents` 500 故障保留旧卡片 + 显示重试入口 + 恢复后清除错误横幅；`/stats/analyze`/`/logs` 慢响应防重入 |
| 文本极值 | `Aleksandra Wiśniewska-Kowalczyk`（波兰语变音符）、`Đặng Thị Ngọc Hân`（越南语叠音调符号）、`Christopher Alexander Montgomery III`、`Seán O'Brien-Ó Súilleabháin`、`Jo`、`J`、`🦊 Fox`、`🧑🏽‍💻 Priya`（ZWJ）、`نور الهدى عبد الرحمن`（阿拉伯 RTL）、`  Sam   Lee `、`王秀英`、HTML/脚本注入字符串、88 字符无上限模型 ID、314 字符路径（服务端上限 400） |
| 数字与金额 | `$12,345,678.90` 大额费用、`-42.5` 负费用、`0` 零用量与除零保护、`99 → 100` 级实时变化下的 `tabular-nums`、1,284 小时运行时长、12 天前活动时间、时钟回拨 -5s |
| 媒体与缺字段 | 404 商标图回退缩写占位、`iconUrl` 为空走默认图标、`path` 为空、`model` 有/无混合 |
| 视口与 DPI / 缩放 | Console：`1280×800`（DPR 1.25）、`320×720`（200% DPI）、`390×844`（125% DPI）、`720×540`（1440p 屏 200% 浏览器缩放等效 CSS 视口）、`960×540`（200% DPI）、`1440×900`（1,000 卡）；每档覆盖概览、客户端展开详情、账本弹窗、思考回溯、系统集成 5 个界面状态。Tray：`96×1400` 展开（125% DPI）、`64×1100`（200% DPI）、`64×400` 空态收起。Config：`1024×768`、`320×700`、`960×540` |
| 键盘与无障碍焦点 | 日期柱按钮、热力图日期格、端口胶囊、价格输入框、命令面板触发器、Tray 综合入口与厂商图标；`Escape` 关闭弹窗焦点归还；`prefers-reduced-motion` 动画停止；`:focus-visible` 焦点环规则保留 |
| 交互预览 toggle（dev-only） | 隔离 mock 服务路由 `/__preview`（不进入生产 `console.html`），底部居中分段 `Worst case / Demo / Empty / One / 1,000 rows` + `Console / Tray / Config` 切换 + `SSE burst` 按钮，选择写入 URL `?state=...` 且刷新保持 |

## 3. 关键 Before / After 指标对比

| 指标 | 修复前（`d87ea77`） | 修复后 | 变化 |
| --- | --- | --- | --- |
| 浏览器检查通过率（同一套 223 项规则） | **176 / 223（47 项失败）** | **223 / 223（0 失败，`--strict` 通过）** | 失败清零；连续多次复跑均 223/223 |
| Console overview 320×720 页面 `scrollWidth` | **1155 px**（视口 320） | **320 px**（视口 320） | 消除 835px 横向溢出 |
| Console 思考回溯 320×720 `scrollWidth` | **1177 px** | **320 px** | 消除 857px 横向溢出 |
| Console 系统集成 320×720 `scrollWidth` | **546 px** | **320 px** | 消除页面级溢出，价格表在自身框内横滑 |
| 账本弹窗在 320px 下的矩形 | `[88, 948]`（860px 宽） | `[12, 308]`（296px 宽，居中） | 弹窗与关闭按钮完全可达 |
| 数据变化重建后 `.u-day` 焦点 | 丢失到 `BODY` | 恢复到同 `data-date` 的新按钮 | 键盘连续操作不断流 |
| 端口胶囊（`.port-pill`）刷新后焦点 | 丢失（`pillOk:false`） | 保持（`pillOk:true`） | 3 个视口全部通过 |
| 价格行输入草稿与焦点（外部变更刷新） | `fxKept:false`、`liveFocused:false` | `fxKept:true`、`liveFocused:true`、`draftKept:true` | 输入不被打断 |
| `poll()` 并发 3 次（140ms 慢健康接口） | 3 个 `/health` 请求 | 1 个 `/health` 请求 | 请求数减少 66% |
| Tray 120 条 `appearance` SSE | **120 次** `/agents` 拉取 | **2 次** `/agents` 拉取（首 + 尾） | 请求数减少 **98.3%**，CLS=0 |
| 金额 `-42.5` / `12345678.9` | `<$0.01` / `$12345678.90` | `-$42.50` / `$12,345,678.90` | 修正错误数值显示与可读性 |
| 1284 小时 uptime / 12 天前 ago | `1284h 0m` / `288h 前` | `53 天 12 小时` / `12 天前` | 时长可读性提升 |
| 可见破图 `<img>`（404 商标） | 4 个/组（多组失败） | **0 个**（显示缩写占位） | 消除破图图标 |
| 1,000 卡未变化刷新 | 11ms / 0 增删 | 11ms / 0 增删 | 保持键控调和优势 |
| 1,000 卡搅动（50 改名 + 300 状态翻转） | 基线同样仅替换 50 张卡、焦点保持 | 12ms、50 增 / 50 删、未改名卡实例与焦点 100% 保持 | 未回退既有键控性能 |

## 4. 复现命令与 dev-only 交互预览

```bash
# 1) 无 Chrome 依赖的单元回归（包含在固定 npm test 中）
npm test

# 2) 真实 Chrome Break-UI 严格压测（隔离 mock HTTP/SSE + 独立临时 Chrome profile，跑完自清理）
node test/break-ui-browser.mjs --strict --out=docs/ui-refactor/evidence/break-ui/after.json

# 3) 对历史基线做同规则对比（可选，TD_BREAK_WEB_ROOT 指向导出的原始 web/ 目录）
TD_BREAK_WEB_ROOT=/tmp/baseline-web node test/break-ui-browser.mjs --out=before.json

# 4) 人工交互预览（dev-only，不启动本机真实服务；Ctrl+C 干净退出）
node test/break-ui-browser.mjs --serve --port=4173
# 浏览器打开：
#   http://127.0.0.1:4173/__preview?state=worst&surface=console   （Console）
#   http://127.0.0.1:4173/__preview?state=worst&surface=tray      （Tray）
#   http://127.0.0.1:4173/__preview?state=worst&surface=config    （Config）
```

- **切换控件位置**：`test/break-ui-browser.mjs` 中的 `previewHtml()` / `applyDatasetMode()`（`test/break-ui-browser.mjs:98-155,175-188`），仅由隔离 mock 服务路由 `/__preview` 与 `POST /__dataset` 提供。
- **URL 持久化与刷新保持**：分段选择写入 `?state=worst|demo|empty|one|huge`（`history.replaceState`），直接刷新或重新打开带该参数的 URL 时服务端先应用对应 fixture 再渲染页面（已有 HTTP 单测验证）。
- **不进入生产构建/运行**：生产 `web/console.html` 不包含分段控件标记，已有单测断言 `/console` 返回的 HTML 不含 `td-break-bar`。预览进程仅在手动加 `--serve` 时启动，验收测试与 CI 不会驻留后台服务。

## 5. 未验证项与环境边界（诚实声明）

以下环境在本次隔离工作区/机器上没有执行真机验证，结论不能外推：

1. **Windows 真机与 WebView2**：未在 Windows 10/11 实机或 WebView2 Runtime 上测试 125%/150%/200% 系统缩放、Mica/Acrylic 窗口材质下 WebView 重绘与原生非客户区命中；本次浏览器测试均在 macOS 上的 Chrome 执行（尽管使用桌面视口与 DPI 仿真）。
2. **原生壳体容器（macOS WKWebView）**：未在原生 macOS Console/Wallpaper WKWebView 壳体内验证标题栏融合区（红黄绿灯按钮占位、`-webkit-app-region: drag`）与窄窗工具栏换行后的实际拖拽手感；只验证了纯浏览器 `web/` 内容。
3. **真实辅助技术**：未运行 VoiceOver / Narrator 实际朗读流程验证省略文本 `title` 与屏幕阅读器光标顺序；`aria-label`、`role="status"`、`aria-live` 仅做静态与 DOM 属性检查。
4. **真触屏 / 触控板与真实指针**：`AUDIT_FN` 中的横向滚动豁免依赖滚动容器属性；窄屏触摸横滑 `.pricing-table`、触控板惯性滚动与拖拽 `icon-dropzone` 磁吸手感未用物理触屏设备验证（代码保留了原有 pointer capture 与磁吸逻辑，未改动 `preview.js`）。
5. **RTL 完整界面方向**：产品仅内置 `zh` / `en` 两种 LTR 语言，未做整页 `dir="rtl"` 镜像本地化；本轮只对阿拉伯语**数据名称**做了 `unicode-bidi: plaintext` 文本级隔离验证。
6. **超长列表物理滚动帧率**：1,000 卡片验证了 JS 调和耗时与节点增删（11–12ms）及 CLS=0，未做持续 60s 高速滚轮/fling 滚动的逐帧 FPS 采样（保持未分页全量渲染的取舍见 Part 2 第 1 条）。
