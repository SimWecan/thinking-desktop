# Thinking Desktop · TD-UI9 发布前全量 UI 与无障碍走查报告

> 任务：TD-UI9（`td_ui_09_ship_readiness_and_learn_taste`），执行日期 2026-12-28。
> 产品版本：`261221`；代码基线提交：`d70b8249617ca2f9a8d6f8796e6d01f4d2f53b81`（含 TD-UI1～TD-UI8 合并结果）。
> 本轮分支：`td/td_ui_09_ship_readiness_and_learn_taste-r1`；允许改动范围：`.impeccable.md`、`docs/ui-refactor/**`、`test/**`。
>
> **范围声明**：本轮未修改任何产品运行代码（`web/**`、`server/**`、`macos/**`、`win/**`、`scripts/**`、`package.json` 均与基线逐字节一致，可用 `git diff d70b824 -- web server macos win scripts package.json` 复核）。走查发现的产品缺口全部以运行时实测证据记入 findings 与延期记录，未通过改源码或放宽断言掩盖。

## 1. 总体结论（发布门禁判断）

**结论：脚本与浏览器硬门禁全部通过；不得声明「跨平台全量 UI 与无障碍验收已完成」。**

- `npm test` 与 `npm run release:check` 的实跑命令、通过项数与 E2E 遮挡跳过记录见 [acceptance.md 第 11 节](acceptance.md#11-td-ui9-发布前全量-ui-与无障碍走查执行记录2026-12-28)。
- Ship-UI 全量走查：**39 / 39 硬门禁通过**，退出码 0，无未捕获致命错误；同时确认 **12 项开放产品缺口**（**P1 = 4、P2 = 7、P3 = 1**）。
- Break-UI 隔离浏览器压测（在 mock 增加本任务故障开关与真实图标回退后复跑）：**223 / 223 通过**，失败 0，退出码 0。
- 阻断「跨平台全量 UI 无障碍完成」声明的原因：
  1. 存在 **4 项确认的 P1 延期项**：`SHIP-A11Y-001`（筛选控件误用 `tablist` 且子项无选中语义）、`SHIP-A11Y-002`（指南/账本自绘模态无焦点管理）、`SHIP-A11Y-003`（Console HSV 调色盘无名滑块/不可聚焦色块/Escape 作用域残缺）、`SHIP-A11Y-007`（Console 浅色主题 40 个文本节点低于 WCAG AA，其中日志区 1.00:1 白字白底不可见）。
  2. **Windows 真机（E 组全部）、VoiceOver、Narrator、macOS「增加对比度」与 Windows 系统级高对比度均未验证**；macOS 原生壳体 `M-01～M-09` 本轮未做原生自动化回归。

## 2. 走查工具与隔离边界

| 工具 | 角色 | 产物 |
|---|---|---|
| `test/ship-ui-audit.mjs` | 本轮新增全量走查脚本；默认复用隔离 mock，不触碰真实服务 | `evidence/261221-d70b824/results.json` + 9 张 PNG |
| `test/break-ui-browser.mjs` | 既有 Break-UI 压测；本轮仅在 mock 增加默认关闭的故障开关与真实图标回退路由 | `evidence/261221-d70b824/break-ui.json` |
| `test/ship-readiness.test.mjs` | 本轮新增纯 Node 离线单测（7 项），由 `npm test` 自动收集；不启动 Chrome、不连真实端口 | Token 对比度数学、`theme.js` 状态机、i18n 完整性、静态契约、证据/文档诚实性 |

### 隔离与安全保证

- **浏览器走查**：全部页面访问脚本内 `startMockServer` 在 `127.0.0.1` 随机临时端口（如 `65231`）启动的 mock 服务；截图里的 `127.0.0.1:<port>` 是该进程内临时端口，不是本机真实服务端口。
- **合成数据**：夹具来自 `createBreakFixture`，包含多语超长姓名、emoji、阿拉伯 RTL、XSS 字符串载荷（仅作纯文本显示验证）、合成路径 `/Users/example/...`、合成日志 `[stress] line N` 与合成 Token/费用。**不包含任何真实思考正文、API Key、访问令牌、配对令牌或真实私有路径，也未向真实账本/思考流写入数据。**
- **浏览器隔离**：独立启动 `Google Chrome`（`--headless=new --no-sandbox --disable-gpu --remote-debugging-port=0`）与独立 `user-data-dir`（`test/.td-ship-chrome-*`），在 `finally` 中终止整个进程组并递归删除临时目录；执行后已用 `pgrep` 与目录检查确认无残留进程或目录。
- **`release:check` 的真实 E2E 例外说明**：`npm run release:check` 按仓库既有固定流程调用 `scripts/e2e-test.mjs` 对真实服务做端到端场景测试。该脚本通过 `launchctl setenv THINKING_DESKTOP_CONNECTORS=off` 停用真实连接器（隔离真实数据），并在结束时恢复真实连接器、重启壁纸。这是任务指定验收命令的内置行为，与上述 mock 浏览器走查分开记录。

### 本任务对 `test/break-ui-browser.mjs` mock 的改动（测试基础设施，非产品代码）

1. 新增默认关闭、仅由 `POST /__config` 在隔离测试中显式开启的故障开关：
   - `failViewPost`：`POST /view` 返回 500（测 Tray 视图切换回滚）；
   - `failWallpaperPost`：`POST /wallpaper` 返回 500（测省电/壁纸开关失败不锁死按钮）；
   - `offline`：`GET /health` 返回 503（测离线层、恢复与未保存草稿保留）。
2. 新增 `GET /fs` mock 路由，返回合成目录结构供目录弹窗走查。
3. 调整 mock `/icon/` 路由使其贴近真实 `server/routes/icons.mjs`，避免截图失真：
   - 官方 `.png` 商标优先**只读**读取本机 `data/icons/` 已提取缓存（worktree 或主工程目录下，绝不写回），其次 `web/icon/` 自有品牌图；
   - 未命中缓存返回 `404`，让前端走真实 `.no-icon` 字母占位回退（而不是给所有厂商塞 TD 占位图）；自定义上传图标地址（如 `.gif`）返回可解码位图以覆盖自定义商标分支。
   - 厂商版权 PNG 未被复制或提交进 Git。

## 3. 测量方法与误差控制

为保证对比度与截图数据可信，本轮在脚本迭代中修正了三类常见测量陷阱，所有保留数据均为修正后的最终结果：

1. **前台激活防过渡冻结**：Headless Chrome 新开标签页后旧页进入后台，后台页的 CSS `transition` 会被浏览器冻结在中间帧（例如开关从深色切浅色途中截到灰底）。脚本在打开页面、采样与截图前显式执行 CDP `Page.bringToFront`，主题切换后等待 **≥300ms**（大于 `.15s` 背景 / `.18s` 轨道过渡）再读取计算样式与截图。
2. **CSS `opacity` 组级合成模型**：对 `opacity < 1` 的元素（如 `.prev-drag-hint` `opacity:.72`），文字与其自身胶囊背景先在组内合成，再整体按 `opacity` 叠加到下方 backdrop；不能只对文字乘 `opacity` 而不处理背景。修正后该胶囊在深色预览底上的实际对比度高于阈值，不再误报。
3. **浮于 `<iframe>` 上的徽标背景**：DOM 祖先链只能读到 `.prev-stage` 的 CSS 底色而看不到下方 `<iframe>` 画面。脚本对 `.prev-stage` 内徽标改为读取同源 iframe 文档实际背景色作为底层再叠加徽标自身半透明底，消除「透明 iframe 底」假阳性。
4. **对比度判定规则**：使用 WCAG 2.x 相对亮度公式；排除不可见元素（`checkVisibility()`、`display:none`、`visibility:hidden`、`opacity:0`）以及 `disabled`/`aria-disabled`/`[hidden]`/`[aria-hidden]` 内的文本（禁用文字由 Token 层单独校验角色区分）。普通文本阈值 4.5:1，大文本（≥24px 或 ≥18.66px 且粗体）3:1。

### 门禁与 findings 分离原则

- `report.checks` 是必须通过的功能/无障碍/视觉硬门禁；`--strict` 下任何一项失败或发生 `fatalError` 都以非零码退出。
- `report.findings` 是**有运行时实测证据（`confirmed: true` 且附 `measured` 数据）确认的开放产品缺口**。它们不被改写为「通过」，也不通过临时补丁 `web/` 在文档任务里强行修复。
- `test/ship-readiness.test.mjs` 强制要求所有 findings 保留在 `ship-readiness.md`，所有 P1 findings 保留在 `acceptance.md`，且 Windows、VoiceOver、Narrator 在验收文档中明确标注「未验证」——防止后续只改文档把缺口悄悄抹掉。

## 4. 硬门禁通过清单摘要（39 / 39）

单个门禁可同时归属多个验收组（多标签合计：A=11、B=21、C=14、G=2，总门禁数 39）。完整逐项名称与 `detail` 实测值见 `evidence/261221-d70b824/results.json`。

- **Console 语义与键盘（B 组）**：
  - 初始中文视图 AX 树交互控件名称完整；Tabs 的 `tab`/`tablist`/`tabpanel`/`aria-controls`/`aria-labelledby`/roving `tabIndex` 完整；`ArrowDown`/`End`/`Home` 移动焦点与选中并切换面板 `hidden`；`aria-orientation` 在 900px 宽为 `horizontal`、1000px 宽为 `vertical`。
  - Skip link 聚焦可见且 `Enter` 后焦点进入 `#tabBody`。
  - 命令面板 `⌘K` 打开聚焦 `#commandInput`、`ArrowDown` 选中项、`Escape` 关闭回焦 `#commandTrigger` 且 `aria-expanded="false"`；Windows UA 下标签显示 `Ctrl K` 且 `Ctrl+K` 可打开。
  - 账本热力图键盘 `Enter` 选中日期后 `selectedLedgerDate`、`aria-pressed` 与焦点均保持在同一日期格；账本弹窗 `Escape` 可关闭。
- **Console 状态、容错与隐私（A / G 组）**：
  - 省电模式：关闭壁纸后预览 iframe `src` 卸载为 `about:blank`、离线提示卡显示、Token 总指标 `uTotal` 仍保留；模拟 `POST /wallpaper` 500 时按钮不永久禁用、`wallpaperBusy` 复位、状态条更新错误文案；恢复请求后预览恢复 `/haloflux/` 加载。
  - 服务离线/恢复：`/health` 503 后离线全屏层显示（`display: grid`）、服务徽标 `.down`、连接卡 `data-state="down"`；`histQuery` 未保存草稿在离线及恢复后均为原值；恢复后层隐藏、状态回 `ok`。
  - Live 语义：实时日志不设 `aria-live`（不连续播报），`#svc` 为 `polite`、`#usageState` 为 `role="status"`。
- **视觉、主题、对比度与 reduced-motion（C 组）**：
  - Token 级深/浅对比度全部 ≥4.5:1；Console 深色渲染文本 858/858 通过。
  - 英文 + 原生最小窗口 720×460（DPR 2）：`lang=en`、无关键漏译、无横向溢出、控件不推出视口、AX 名称完整。
  - `forced-colors: active` 媒体仿真：匹配成功、20 个抽样按钮文字/底色可区分、Tabs 有 `1px solid` 边界。
  - `prefers-reduced-motion: reduce`：Console `scroll-behavior=auto`、按钮过渡 `0s`、0 无限动画；Tray 展开与单一思考态 0 无限动画、`#composite .r` 静止、展开态思考厂商按钮均带「思考中」名称；Config 0 无限动画、思考呼吸伪元素动画 `none`、`.td-status` 保留「思考中」文字。
  - 主题持久化：Config 选 `light` 写入 `td.ui.theme` 并同步到新打开的 Console（`data-theme="light"`、`--td-surface-default` 浅色值一致）；`system` 移除属性；损坏存储值 `broken-value` 回退 `system` 且 `data-theme` 为空。
  - Config 浅色主题过渡稳定后开关背景 `rgb(255,255,255)`、选中轨道 `rgb(17,17,20)`（证明早期灰图是后台过渡冻结帧而非真实配色）；Config 1024×768 无横向溢出或控件出视口。
- **Tray 交互与合并（A / B 组）**：
  - 原生 `button`、`aria-label`/`aria-expanded` 完整，`Enter` 展开，`Tab` 进入厂商按钮；AX 树按钮有名称与 `pressed`。
  - 键盘单选 Agent：`view` 等于所选来源、列表收回、`solo-mode` 生效、焦点回到 `#composite`、综合标 `aria-pressed="false"`（非综合形态）且所选厂商按钮 `aria-pressed="true"` 且名称含「当前形态」。
  - 回到综合：重新展开并点综合标后 `view="all"`、收回列表、清除 `solo-mode`。
  - 视图切换失败回滚：`POST /view` 500 时 `view` 保持 `"all"`、`aria-busy` 清除。
  - 商标合并与拆分：ChatGPT/Codex 共用商标合并为一个标，自定义上传图标来源单独成标（实测按钮来源恰为 `chatgpt-desktop`、`custom-solo`）。
- **Config 交互与隐私（A / G / B 组）**：
  - AX 树 66 个可见交互控件全部有非空名称。
  - 隐私默认：未绑定客户端正文勾选框禁用且未勾选；已绑定未开启正文客户端保持未勾选（夹具实测 17 个未勾选正文框）。
  - 壁纸开关：`role="switch"` 的 `aria-checked` 与状态文本同步切换。
  - 解绑保存：`POST /agents` 仅含 `{ source, enabled: false }`，不携带 `captureText`；成功后开关与 `role=status` 成功反馈同步。
  - 保存失败回滚：`POST /agents` 500 时 `#notice` 为 `data-state="error"` 可读文案，重新同步后绑定状态保持原值、按钮恢复可用。
  - 调色盘：初始焦点 `#customHex`；无效 HEX（`zzzz`）在 `role=alert` 显示提示、不发送写请求、弹窗保持打开；合法小写 HEX 规范化为 `#1A2B3C` 保存并关闭弹窗。
- **稳定性**：Console、Tray、Config 各走查页面均无未捕获 JS 异常。

## 5. 开放 Findings 全表（12 项：P1=4，P2=7，P3=1）

以下每项均已在 `results.json` 中保存完整 `measured` 数据、`expected` 预期、`recommendation` 修复建议与 `ownerFiles`。

| ID | 严重级 | 表面 | 关联 | 问题摘要 | 主要归属文件 |
|---|---|---|---|---|---|
| `SHIP-A11Y-001` | P1 | Console | `UI-004` 残留 | 周期/来源筛选声明 `role=tablist` 但子按钮无 tab 语义或 `aria-pressed` | `web/console.html`、`web/console/main.js` |
| `SHIP-A11Y-002` | P1 | Console | `UI-003` 残留 | `guidePop`/`ledgerPop` 自绘模态无初始焦点、Tab 圈定、背景 inert 与关闭回焦 | `web/console.html`、`web/console/main.js` |
| `SHIP-A11Y-003` | P1 | Console | `UI-003` 残留 | Console HSV 调色盘滑块无名、色块 `<i>` 不可聚焦、非 `aria-modal`、Escape 仅限 HEX 框 | `web/console.html`、`web/console/clients.js` |
| `SHIP-A11Y-004` | P2 | Console | `UI-003` 残留 | 目录弹窗无 dialog 语义/Escape，目录项不可聚焦，打开调 `window.prompt` | `web/console/clients.js`、`web/console.html` |
| `SHIP-A11Y-005` | P2 | Console | 离线路由 | 全屏离线层非模态，离线期间背景按钮仍可被聚焦 | `web/console/main.js`、`web/console.html` |
| `SHIP-A11Y-006` | P2 | Console | `UI-009` 残留 | `#restartMsg` 承接操作/失败文案但缺 `role="status"` | `web/console.html` |
| `SHIP-A11Y-007` | P1 | Console | 浅色主题 / `UI-001`、`UI-007` 关联 | 浅色主题 `#log` 白字白底（1.00:1）与多处硬编码青色/pastel 文字低于 WCAG AA | `web/console.html`、`web/ui/terafin.css` |
| `SHIP-PLAT-001` | P2 | Console / 平台 | `UI-012` 残留 | Windows UA 下仍显示 macOS AX 去授权按钮并可点击跳转 Apple 设置深链 | `web/console/main.js`、`web/console.html` |
| `SHIP-A11Y-008` | P2 | Tray | `UI-002` 细节 | Tray 未实现方向键漫游与 Escape 收起（Tab/Enter/Space 可用） | `web/tray/main.js`、`web/tray/icons.js` |
| `SHIP-A11Y-009` | P3 | Tray | 单一形态状态文案 | 单一思考态下综合入口 `title`/`aria-label` 未包含「思考中」 | `web/tray/icons.js` |
| `SHIP-A11Y-010` | P2 | Config | `A-05` / `UI-003` 部分残留 | 调色盘保存成功后焦点落 `BODY` 且行内按钮残留 disabled；取消路径回焦正常 | `web/config.html` |
| `SHIP-LAYOUT-001` | P2 | Config | 布局与命中尺寸 | 行内「绑定」开关 76px 宽导致标签折两行、按钮高度由 40px 撑至 50px | `web/config.html`、`web/ui/terafin.css` |

### 5.1 P1 详证

#### `SHIP-A11Y-001` · 非 Tabs 筛选误用 `tablist`（P1）

- **运行时实测**：打开账本弹窗后读取三个容器的子按钮：
  - `#usagePeriods`：`role="tablist"`，4 个子按钮，子项 `role` 属性均为 `null`（原生 button）、`aria-pressed` 全部为 `null`；
  - `#ledgerPeriods`：`role="tablist"`，4 个子按钮，`aria-pressed` 全部为 `null`；
  - `#ledgerSourceTabs`：`role="tablist"`，弹窗打开后动态渲染 **13 个** `<button class="port-pill...">` 按钮，`role` 与 `aria-pressed` 全部为 `null`（只有 `.on` class 区分选中）。
- **影响**：屏幕阅读器把容器当选项卡列表，却找不到 `tab` 角色或选中状态，读出的控件语义与视觉选中态不一致。
- **建议修复**：移除这三处容器的 `role="tablist"`（`#ledgerSourceTabs` 可加 `role="group"` 或保留容器无语义），在渲染与切换 `.on` 时同步 `aria-pressed="true|false"`；或完整实现 `tab` 模式。

#### `SHIP-A11Y-002` · `guidePop` / `ledgerPop` 自绘模态焦点失控（P1）

- **运行时实测**：
  - 点击 `#openGuideBtn` 打开指南后：`guideOpen.focusInside === false`，焦点仍停在背景的 `openGuideBtn`；`bgInert === false`（`main.inert` 未设置）。
  - 聚焦弹窗内最后一个可聚焦按钮（`guideClose`，弹窗共 7 个可聚焦项）后按 `Tab`：`guideTabEscapes === true`，焦点逸出弹窗到背景。
  - 按 `Escape`：面板关闭（`closed: true`），但焦点落到 `BODY`（`guideAfterEsc.activeId === "BODY"`），未回到 `openGuideBtn`。
  - 账本弹窗 `openLedgerModal()`：打开后 `ledgerFocusOpen.inside === false`（焦点停在 `usageOpenModal`）；`Escape` 关闭后 `ledgerAfterEsc` 为 `{ closed: true, activeId: "BODY", activeIsTrigger: false }`。
  - 对照达标项：热力图键盘 `Enter` 选择日期与焦点保持通过硬门禁。
- **建议修复**：将两个面板迁移为原生 `<dialog>` + `showModal()`/`close()`（与 `cropDialog`、命令面板、Config 调色盘一致），通过 `cancel`/`close` 事件统一清理 `.show` 状态并依赖原生或显式触发器回焦；迁移前需确认父容器没有 transform/overflow 裁剪破坏 fixed 定位。

#### `SHIP-A11Y-003` · Console HSV 调色盘无障碍缺口（P1）

- **运行时实测**：
  - `#hueSlider` 的 `aria-label` 为 `null`；CDP `Accessibility.getFullAXTree` 中该 `slider` 节点 `name: ""`（本轮调色盘打开时 `axPalette.ok === false`，58 个交互节点中 1 个无名即该滑块）。
  - `#palSwatches` 色块为 `<i>`，`tabIndex: -1`（抽样 3 个均不可键盘聚焦）。
  - `#palettePop` 为 `role="dialog"` 但 `aria-modal` 为 `null`；内部可聚焦项仅 4 个（末项 `palOk`），无 Tab 圈定。
  - 焦点置于 `#hueSlider` 按 `Escape`：`closedFromHue === false`（弹窗未关）；焦点置于 `#palHex` 按 `Escape`：关闭成功且焦点回到 `data-act="color"` 按钮（`closedFromHex: true, activeAct: "color"`）。
- **建议修复**：给 `#hueSlider` 添加 `<label for="hueSlider">色相</label>` 或 `aria-label`；`#palSwatches` 内改 `<button type="button" aria-label="..." aria-pressed="...">`；统一在整个弹窗作用域监听 Escape 关闭并回焦触发按钮，补 `aria-modal` 与背景隔离或改用原生 `<dialog>`。

#### `SHIP-A11Y-007` · 浅色主题渲染文本低对比度（P1）

- **Token 层正常但组件硬编码违规**：`tokens.css` 浅色 `muted` 达 5.52～6.52:1，但 `console.html` 内联样式与部分规则写死了深色主题前景色。
- **实测汇总**：深色 858 个文本节点 0 失败；浅色 858 个节点 **40 个失败**（分布于四个标签页常驻的 `#log`、概览/账本的 `.u-tag` 与热力图入口、账本 `.p-share`、指南与账本的 kicker/编号/链接）。预览徽标在正确按 iframe 实际底色合成后达标，不计入失败。

| 元素/规则 | 实测前景色 | 合成后背景 RGB | 实测对比度 | 失败节点数 | 示例文本 |
|---|---|---|---:|---:|---|
| `#log`（四个主标签页各 1 个日志节点） | `rgba(255, 255, 255, 0.72)` | `[255, 255, 255]`（`--td-surface-default`） | **1.00:1** | 4 | `[stress] line ...` |
| 账本 `.port-pill` 内 `.p-share` | `rgb(186, 230, 253)`（`#bae6fd`） | `[227, 246, 254]` | **1.19:1** | 1 | `(12)` |
| `.u-tag.estimated`（概览与账本各 4） | `rgb(252, 211, 77)`（`#fcd34d`） | `[254, 247, 235]` | **1.36:1** | 8 | `逆向估算` |
| `.u-tag.exact`（概览与账本各 8） | `rgb(110, 231, 183)`（`#6ee7b7`） | `[236, 249, 245]` | **1.41:1** | 16 | `日志计量` |
| 指南 `.g-num` | `rgb(125, 211, 252)`（`#7dd3fc`） | `[239, 250, 254]` | **1.57:1** | 4 | `01` |
| `#usageOpenModal`（热力图账本按钮） | `rgb(125, 211, 252)`（`#7dd3fc`） | `[241, 250, 255]` | **1.58:1** | 1 | `热力图账本` |
| 账本 kicker 与指南 kicker（两处各 1） | `rgb(125, 211, 252)`（`#7dd3fc`） | `[255, 255, 255]` | **1.67:1** | 2 | `TOKEN LEDGER · …` / `QUICK START · …` |
| 指南 `.mini` 链接按钮 | `rgb(125, 211, 252)`（`#7dd3fc`） | `[255, 255, 255]` | **1.67:1** | 4 | `前往「通道 · 客户端」配置 →` |
| **合计** | — | — | — | **40** | — |

按 scope 的原始计数对账（与 `results.json` `metrics.renderedTextContrast.light.scopes` 逐项一致）：`overview` 14（共抽样 167）、`clients` 1（174）、`history` 1（208）、`system` 1（85）、`ledger` 14（200）、`guide` 9（24）；合计失败 **40 / 858**。深色对应 scopes 合计 **0 / 858**。

### 5.2 P2 / P3 详证摘要

- **`SHIP-A11Y-004`（目录弹窗，P2）**：`#fsPop` 打开后 `role: null`、`ariaModal: null`、`window.prompt` 被调用 1 次（`promptCalled: 1`）、焦点不在弹窗内（`focusInside: false`）；目录列表首项为 `DIV`、`tabIndex: -1`；按 `Escape` 后弹窗未关闭（`escClosed: false`）。**缓解**：原生 `window.prompt` 可键盘输入路径，且列表底部「上一级 / 取消 / 选择此文件夹」为原生按钮可 Tab 到达，主路径仍可键盘完成。
- **`SHIP-A11Y-005`（离线层非模态，P2）**：离线时背景 `#tab-overview` 仍可通过 `.focus()` 获得焦点（`bgFocusIdWhileOffline: "tab-overview"`，`bgInertWhileOffline: false`）；但离线层提供「服务未运行 · 等待恢复后自动重连」文本且恢复实测正常，未阻断自动恢复。
- **`SHIP-A11Y-006`（`#restartMsg` 无 live 语义，P2）**：`restartRole === null`。壁纸开关失败与重启结果虽可见，但屏幕阅读器不会主动播报；`#svc` 与 `#notice` 等已有 `role=status` 可部分感知服务状态。
- **`SHIP-PLAT-001`（非 Mac UA 暴露 AX 深链，P2）**：模拟 `navigator.platform = "Win32"` 与 Windows UA 时，快捷键正确显示 `Ctrl K` 且 `Ctrl+K` 可用（达标），但 `#axGrant` 与 `#axCheck` 均可见（`axGrantVisible: true`、`axCheckVisible: true`），点击去授权直接赋 `location.href = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"`（`grantTargetsAppleScheme: true`）。Windows 原生壳体若透传 `axGrant` 深链应做宿主白名单拦截。
- **`SHIP-A11Y-008`（Tray 方向键与 Escape，P2）**：`ArrowDown` 前后焦点均为同一来源（`focusBeforeArrow === focusAfterArrow`），`Escape` 后 `#composite` 的 `aria-expanded` 仍为 `"true"`。`Tab` 进入厂商按钮、`Enter` 选择、`Enter` 在综合标展开均已验证可用。
- **`SHIP-A11Y-009`（单一形态综合入口状态文案，P3）**：切到单一思考态后 `#composite` 的 `classList` 含 `think` 与 `solo-mode`，但 `title` 与 `aria-label` 仅含「当前形态」，不含「思考中」；在 reduced-motion 下其思考提示只剩亮度/光晕差异（展开态厂商按钮 `aria-label` 均含「思考中」已验证通过）。
- **`SHIP-A11Y-010`（Config 调色盘保存后焦点丢失，P2）**：
  - 保存 HEX 成功关闭后：`afterSaveColorFocus` 为 `{ activeTag: "BODY", isTargetSwatch: false, rowSwatchDisabledNow: true, rowBindDisabledNow: true }` —— 触发色板与同行绑定按钮在弹窗关闭后仍处于 disabled，焦点落在 `BODY`。
  - 对照取消（Escape）路径：`afterCancelFocus` 为 `{ activeTag: "BUTTON", isTargetSwatch: true, rowSwatchDisabledNow: false }` —— 焦点精确回到原 `.swatch` 按钮。
  - 根因链：`save()`（`web/config.html:354-375`）先禁用行内所有按钮/输入框，`finally` 中 `await load()` 因 `config.html:294` 的 `if (!palette.open) renderAgents(...)` 在弹窗仍开时跳过重绘，随后 `closePalette()` 对仍为 disabled 的旧 `paletteOpener` 调 `focus()` 无效；该残留 disabled 状态要等到下一次轮询 `load()` 才解除。
  - **缓解**：用户下一次 Tab 会从页面顶部重新开始（主流程未完全卡死），下一轮 5s 同步后按钮恢复可用。
- **`SHIP-LAYOUT-001`（Config 开关折行撑高，P2）**：实测行内 `.td-switch` `btnW: 76, btnH: 50`；标签 `<span>` 实测 `labelW: 16, labelH: 34`、`lineHeight: 17.05px`（34 ≈ 2 行），`wrapped: true`。同一截图在深色与浅色下均出现，非主题问题；不影响点击或读屏名称（`aria-label="绑定 …"` 完整），但破坏开关单行节奏与视觉对齐。

## 6. 截图证据索引

全部截图采集自隔离 mock 服务与合成夹具，文件位于 `docs/ui-refactor/evidence/261221-d70b824/`，并已在 `results.json.screenshots` 中登记，由 `test/ship-readiness.test.mjs` 校验文件存在、非空且具备 PNG 文件头。

| 截图文件 | 场景说明 | 人工复核要点 |
|---|---|---|
| [console-overview-dark-zh-1000x660.png](evidence/261221-d70b824/console-overview-dark-zh-1000x660.png) | Console 中文深色默认尺寸 1000×660，概览 Tab 键盘焦点环可见 | 黑白灰单色、聚焦环清晰、右侧合成日志文字清晰可读 |
| [console-overview-light-zh-1000x660.png](evidence/261221-d70b824/console-overview-light-zh-1000x660.png) | Console 浅色主题概览（过渡稳定后） | 浅色界面整体单色成立；**右侧日志面板白底看不见字**（直观印证 `SHIP-A11Y-007`） |
| [console-usage-light-zh-1000x660.png](evidence/261221-d70b824/console-usage-light-zh-1000x660.png) | Console 浅色主题滚动至用量趋势与来源明细 | `.u-tag`「日志计量 / 逆向估算」颜色极淡（1.41 / 1.36:1）；右侧日志仍空白；KPI 数字等宽对齐、长模型名省略正常 |
| [console-overview-en-720x460-dpr2.png](evidence/261221-d70b824/console-overview-en-720x460-dpr2.png) | Console 英文 + 原生最小窗口 720×460（DPR 2） | 顶部工具栏重排不溢出、导航横向 `aria-orientation` 布局、长标题换行不遮挡按钮、底部日志与状态栏可读 |
| [console-offline-overlay.png](evidence/261221-d70b824/console-offline-overlay.png) | 模拟 `/health` 503 服务离线覆盖层（背景为思考流 Tab） | 「服务未运行 · 等待 Thinking Desktop 服务恢复后自动重连…」文字清晰居中；左侧状态变「服务离线」；草稿保留 |
| [tray-expanded-thinking.png](evidence/261221-d70b824/tray-expanded-thinking.png) | Tray 展开多 Agent 思考（1.25 DPR，透明悬浮按钮） | 综合入口聚焦环；本机已缓存官方商标（ChatGPT、Kimi、DeepSeek、Gemini）原样显示，未缓存来源显示字母占位回退，商标不被染色或裁切 |
| [config-dark-zh-1024x768.png](evidence/261221-d70b824/config-dark-zh-1024x768.png) | Config 深色 1024×768（reduced-motion，展开行为区后回到首屏） | 下拉框明确显示「深色」，开关深色轨道白钮稳定，官方商标原色显示；可见「绑定」两字折行（`SHIP-LAYOUT-001`） |
| [config-light-1024x768.png](evidence/261221-d70b824/config-light-1024x768.png) | Config 浅色 1024×768（由 `#uiTheme` 切换） | 下拉框显示「浅色」，开关白底黑轨道稳定（非灰过渡帧），`role=status` 保存成功提示可读；色板按钮焦点环可见 |
| [console-theme-synced-light.png](evidence/261221-d70b824/console-theme-synced-light.png) | 新开 Console 验证 `td.ui.theme` 跨窗口同步为浅色 | Console 自动应用浅色主题（`data-theme="light"`），壁纸粒子色与深色预览画面不随窗口主题改变 |

## 7. 本轮未验证范围（禁止合并成「已通过」）

1. **Windows 原生壳体与系统交互（`W-01`～`W-09` 全部未验证）**：没有 Windows 机器或 WebView2 宿主运行环境；本轮 Windows UA 测试仅覆盖共享 Web 前端。源码层面 `TrayForm TopMost=true`（`UI-010`）与环带悬停链路缺失（`UI-011`）仍未解决。
2. **macOS 原生壳体真机回归（`M-01`～`M-09` 本轮未验证）**：本轮任务范围限文档与测试，未编译或改动 `macos/` App（避免在工作区产生越界构建产物）。仅核对源码具备融合标题栏、Vibrancy、`NSOpenPanel` 与 720×460 最小尺寸，并由任务指定 `release:check` 触发现有 E2E 脚本（其覆盖场景与跳过项见 `acceptance.md` §11）。
3. **屏幕阅读器真机朗读**：未运行 VoiceOver（WKWebView/Safari）或 Narrator（WebView2）。本轮 AX 树名称与 ARIA 属性来自 Chrome DevTools Protocol `Accessibility.getFullAXTree` 与 DOM 检查。
4. **系统级高对比度**：未在 Windows 系统设置开启高对比度、未在 macOS 系统设置开启「增加对比度」。Chrome `forced-colors` 媒体仿真不能替代系统色覆盖下的色板与选中态检查。
5. **Wallpaper 壁纸动画的 reduced-motion 与原生联动**：壁纸光环/粒子 Canvas 与 WebGL 动画的减少动态行为、动态静默曲线原生表现未在本轮原生桌面真机做帧采样（壁纸运行逻辑有既有单测 `ui-logic.test.mjs` 覆盖）。
6. **60 秒长时性能 profile 与能耗**：未采集 60s idle/active/多屏的 CPU、GPU、内存与帧率 profile。已有 F 组证据限于 DOM 稳定性、节点复用、轮询单飞、SSE 高频更新 CLS 与无冗余属性写入。
7. **根 `font-size` 文本缩放与多显示器热插拔**：本轮验证的是浏览器 200% 缩放等效 CSS 视口（DPR 模拟）与多种窄窗尺寸；未做多显示器插拔、排列旋转或负坐标真机测试。

## 8. 复现命令

在工程根目录（或本任务隔离 worktree 根目录）执行：

```bash
# 1. 常规单元回归（含本轮 7 项离线发布前契约测试）
npm test

# 2. 仓库固定发布检查（含 npm test + 真实服务隔离 E2E；结束自动恢复真实连接器与壁纸）
npm run release:check

# 3. Ship-UI 全量走查（隔离 mock + 独立 Chrome；硬门禁失败非零退出）
node test/ship-ui-audit.mjs --strict \
  --out=docs/ui-refactor/evidence/261221-d70b824/results.json \
  --screenshots=docs/ui-refactor/evidence/261221-d70b824

# 4. Break-UI 223 项浏览器压测（隔离 mock + 独立 Chrome）
node test/break-ui-browser.mjs --strict \
  --out=docs/ui-refactor/evidence/261221-d70b824/break-ui.json
```

两条浏览器脚本均不依赖外部网络，也不要求真实服务在固定端口运行；若本机未安装 Chrome，可通过环境变量 `CHROME_PATH` 指定 Chromium/Chrome 可执行文件路径。
