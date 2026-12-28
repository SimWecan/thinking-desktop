# Thinking Desktop · 三端界面与双平台壳体审计基线

> 任务：TD-UI1。审计 Console / Tray / Config 以及 macOS / Windows 原生壳体，为后续重构建立可追踪的问题清单。
>
> 基线版本：`261221`；基线提交：`f8f2a8d59e8713dbea4e2b474a399253c542f1d0`。
> 设计约束见 [`.impeccable.md`](../../.impeccable.md)，验收场景见 [acceptance.md](acceptance.md)。
> TD-UI3 的语义 Token、主题存储与数字排版实现见 [tokens.md](tokens.md)。

---

## 0. 当前状态追踪（TD-UI9 回写，2026-12-28）

> **阅读指引**：下方第 1～8 节是 TD-UI1 在初版基线 `f8f2a8d` 上的**历史审计快照**（其中行号、代码片段和「当前实现」描述均为当时事实），保留用于追溯问题来源，**请勿直接当作当前代码现状引用**。
>
> 当前状态以本节追踪表、[`.impeccable.md`](../../.impeccable.md)、[发布前走查报告 `ship-readiness.md`](ship-readiness.md) 与 [验收矩阵 `acceptance.md` 第 11 节](acceptance.md#11-td-ui9-发布前全量-ui-与无障碍走查执行记录2026-12-28) 为准。
>
> 本轮走查代码基线：`d70b8249617ca2f9a8d6f8796e6d01f4d2f53b81`（版本 `261221`，含 TD-UI2～TD-UI8 合并结果）。浏览器实测证据目录：`evidence/261221-d70b824/`。

| ID | 初始级别 | TD-UI9 当前状态 | 当前证据（源码 + 运行时实测） | 未闭合项 / 对应新 Finding |
|---|---|---|---|---|
| `UI-001` | P1 | **原问题已解决**（Token 层）；整体文本对比度另受浅色残留约束 | `--dim`/`--faint` 已映射 `--td-text-muted`（`web/ui/tokens.css:65-66`），`#595960` 退出文字 Token；深/浅 Token 对比度全 ≥4.5:1；Console 深色 858/858、Config 浅/深各 159/159 文本节点达标（`results.json`、`ship-readiness.test.mjs`） | 浅色 Console 另有写死裸色导致的 `SHIP-A11Y-007`（P1，非 `--faint` 引起） |
| `UI-002` | P1 | **主流程已解决，细节与读屏待收口** | `#composite` 与厂商项均为原生 `<button>`（`tray.html:228`、`tray/icons.js:70`）；`aria-expanded`/`aria-pressed`/状态词 `aria-label` 齐全；Tab/Enter/Space 完成展开、单选、回综合实测通过 | `SHIP-A11Y-008`（P2 方向键漫游/Escape）、`SHIP-A11Y-009`（P3 单一综合标状态词）；VoiceOver/Narrator **未验证** |
| `UI-003` | P1 | **部分解决，仍有 P1 残留** | 命令面板与 Config 调色盘已用原生 `<dialog>`，具备初始焦点、Escape、键盘 HEX 与错误 `role=alert`；取消调色盘焦点回触发器实测通过 | `SHIP-A11Y-002`（P1 guide/ledger）、`SHIP-A11Y-003`（P1 Console HSV 调色盘）；`SHIP-A11Y-004`（P2 fsPop）、`SHIP-A11Y-010`（P2 Config 保存后焦点丢失）、`SHIP-A11Y-005`（P2 离线层非模态） |
| `UI-004` | P1 | **主导航已解决，筛选分段残留 P1** | 主导航 `.tabs` 完整 `tab/tablist/tabpanel`、roving `tabIndex`、方向键/Home/End 与响应式 `aria-orientation` 实测通过 | `SHIP-A11Y-001`（P1 `#usagePeriods`/`#ledgerPeriods`/`#ledgerSourceTabs` 误用 `tablist` 且无 `aria-pressed`） |
| `UI-005` | P1 | **Web 媒体仿真达标；原生壁纸/系统联动未验证** | Chrome `prefers-reduced-motion: reduce` 下 Console/Tray（含展开与单一思考态）/Config 均 0 无限 CSS 动画、综合环 `.r` 停止、`scroll-behavior: auto`、思考文字保留（`results.json` 实测） | Wallpaper 画布动画与 macOS 系统「减少动态」原生联动**未真机验证**；单一综合标静态文字线索见 `SHIP-A11Y-009` |
| `UI-006` | P2 | **部分改善，仍部分存在** | 三端共享 `tokens.css`/`terafin.css`/`theme.js`；`web/` 中 `launchctl` 字符串已清零（grep 仅余 `x-apple.systempreferences` 深链） | Config 仍是独立内联领域逻辑与中文单语页；`SHIP-PLAT-001`（P2 非 Mac UA 显示并可点击 AX 去授权按钮） |
| `UI-007` | P2 | **大幅改善，迁移桥与裸色仍在** | `tokens.css` 语义 Token 体系 + `terafin.css` 原语（`.btn`/`.td-switch`/`.td-status`/`.td-disclosure`/motion Token）+ `console/shell.css` 落地 | `terafin.css` 仍保留定向 `!important` 迁移桥（见 `tokens.md` §5）；`console.html` 内联硬编码色直接造成 `SHIP-A11Y-007` |
| `UI-008` | P2 | **Web 布局已验证达标；原生多屏/DPI 未验证** | Break-UI 223/223 通过（含 200% 缩放等效视口、320px 窄屏、中英、无横向溢出、无破图、无注入）；Ship-UI 英文 720×460@DPR2 无溢出且 AX 名称完整 | Windows 真机 DPI/多屏与 macOS 多屏热插拔**未验证**；普通宽度下开关折行见 `SHIP-LAYOUT-001`（P2） |
| `UI-009` | P2 | **大部分解决，P2 残留** | `#svc`（`aria-live=polite`）、`#usageState`/`#ledgerState`/Config `#notice`（`role=status`）、错误 `role=alert`、日志不连续播报均验证；保存失败回滚与离线恢复文本可读 | `SHIP-A11Y-006`（P2 `#restartMsg` 无 `role=status`）、`SHIP-A11Y-005`（P2 离线层背景可聚焦）；实际读屏播报**未验证** |
| `UI-010` | P1 | **源码未解决，Windows 真机未验证** | 只读核查 `win/ThinkingDesktopWallpaper/Program.cs`：`TrayForm` 仍 `TopMost = true`，未见 shell 前台显隐门控（壁纸 `WallForm` 的 WorkerW/`TopMost=false` 不解决 Tray 置顶） | 需 Windows 真机执行 `W-03`；本轮**未验证** |
| `UI-011` | P1 | **源码未解决，Windows 真机未验证** | 只读核查 `win/ThinkingDesktopWallpaper/*.cs`：未见环带悬停看板与鼠标坐标命中/转发链路（`ConsoleForm.cs` 的加入不覆盖壁纸悬停） | 需 Windows 真机执行 `W-05`；本轮**未验证** |
| `UI-012` | P2 | **部分解决** | Windows 已有 `ConsoleForm.cs`（单实例 Mutex `Local\ThinkingDesktopConsole`、托盘菜单「打开控制台」与双击 `ShowConsole()`，源码确认）；Web 快捷键 `Ctrl K` 在 Windows UA 实测通过 | Windows 真机入口运行**未验证**；非 Mac UA 的 AX 按钮与 Apple 深链未门控（`SHIP-PLAT-001`） |
| `UI-013` | P2 | **DOM 稳定性已验证；长时 profile 未做** | Tray `icons` Map 节点复用、`setTrayAttr`/`setTrayText` 先比较再写、Console keyed 原位调和、`poll`/`pollLogs` 单飞与序号守卫；Break-UI 20 次轮询保节点/焦点、400 SSE + 8 并发轮询 `CLS<0.05`（SSE 后实测 CLS 为 0） | 60s CPU/GPU/内存长时 profile 与原生壁纸帧率 profile **未验证** |

### 当前新增但未映射到旧 ID 的独立问题

- `SHIP-A11Y-005`（P2）：全屏离线覆盖层显示时未隔离背景键盘焦点。
- `SHIP-A11Y-009`（P3）：Tray 单一思考态下常驻综合入口的 `title`/`aria-label` 未包含「思考中」。
- `SHIP-A11Y-010`（P2）：Config 调色盘保存颜色成功后焦点丢失到 `BODY` 且触发按钮残留 disabled（取消路径正常）。
- `SHIP-LAYOUT-001`（P2）：Config 行内「绑定」开关宽度不足导致文字折行、按钮高度撑至 50px。
- `SHIP-A11Y-007`（P1）：浅色主题下 Console 局部硬编码前景色造成 40 个文本节点对比度低于 4.5:1（与 `UI-001` 的 `--faint` 根因不同，单列追踪避免旧问题关闭后掩盖新问题）。


## 1. 审计方法与证据边界

本轮是**静态源码审计与重构规划**，不是视觉或真机验收。已逐文件检查页面结构、样式、键盘事件、状态语义、轮询方式和原生窗口层级；未改动运行代码，未注入演示数据，未访问真实会话正文。

因此：

- 文件中明确可见的问题标记为“源码确认”。
- 依赖窗口尺寸、DPI、字体、显卡、WebView 或屏幕阅读器的结果标记为“待渲染验证”。
- 不给出假装完整的视觉健康分，不声称 Windows、VoiceOver、Narrator 或高对比度已经通过。
- Windows 仓库本身明确标注“未在真机验证”（`win/README.md:1,13-23`），后续不能以 macOS 结果替代。

### 审计对象与主证据

| 对象 | 当前组成 | 主要证据 |
|---|---|---|
| Console | HTML 内联样式与 DOM + i18n / preview / icon-editor / clients / main | `web/console.html`（993 行）、`web/console/*.js` |
| Tray | 透明图标条 + 厂商内容动效 + 1.5s 轮询 | `web/tray.html`、`web/tray/icons.js`、`web/tray/main.js` |
| Config | 独立双栏配置页 + 页面内联脚本 | `web/config.html` |
| 共享样式 | 黑白令牌、网格底、服务点、节标题、基础按钮 | `web/ui/terafin.css` |
| macOS 壳体 | AppKit + WKWebView 壁纸/托盘/悬停看板；独立 Console App | `macos/main.swift`、`macos/console/main.swift` |
| Windows 壳体 | .NET 8 + WebView2 壁纸与 Tray；端点监控 | `win/ThinkingDesktopWallpaper/*.cs`、`win/install.ps1` |

## 2. 当前实现概览

### Console

- 四个主标签：概览/预览、通道/客户端、思考流回溯、系统/集成。
- 概览包含可拖拽/键盘微调的圆环预览、性能指标、Token 账本；系统页包含更新、MCP/Hook、价格和 AX。
- 右侧实时日志常驻；服务离线使用全页覆盖层。
- 已有中英文词典、文本转义、可见性门控轮询、图片裁切 `<dialog>` 和键盘方向键支持。

### Tray

- 默认综合入口，展开后按绑定 Agent 显示官方图标；支持同商标来源合并和综合/单一形态切换。
- 以 opacity、外发光和独立 `tilefx/fx` 层表达状态，底层官方 Logo 不直接施加动画。
- 已有 `prefers-reduced-motion` 样式、隐藏时降频、DOM 图标复用和高度上报。

### Config

- 提供实时壁纸预览、客户端绑定/正文授权、代表色、界面行为和三类重启操作。
- 与 Console 共享 TerraFin CSS，但客户端、调色盘、预览和重启逻辑各自实现。
- 当前为中文单语，布局与 Console 不同。

### macOS 壳体

- 壁纸采用桌面层级、点击穿透、多屏重建；全局鼠标监听实现环带悬停和点击转发。
- Tray 为可交互普通层级 `NSPanel`，只在 Finder 前台时显示；悬停看板不抢焦点、不接收点击。
- Console 为常规可缩放窗口，支持端点热迁移、加载重试、WebContent 终止恢复、系统文件选择和白名单外链。

### Windows 壳体

- 每屏创建 WebView2 壁纸并尝试挂载 WorkerW；壁纸设置点击穿透。
- Tray 使用洋红色键透明和 `TopMost`；高度由页面消息驱动。
- 端点监控具备健康校验、禁重定向、失败重试和多屏重建；尚未实现与 macOS 等价的悬停看板、鼠标转发和独立 Console 壳体。

## 3. 值得保留的实现

1. **品牌基础明确**：`web/ui/terafin.css:12-26` 已集中定义黑白灰令牌，并明确彩色只作为 Agent 数据色。
2. **预览有键盘替代**：`web/console/preview.js:99-152` 同时支持指针、取消事件、方向键、缩放和重置。
3. **图片导入不是纯鼠标路径**：`web/console/icon-editor.js:69-78` 提供方向键移动，原生裁切使用 `<dialog>`。
4. **macOS 生命周期恢复较完整**：`macos/console/main.swift:102-185` 覆盖重试、进程回收、外链与文件面板。
5. **Tray 有性能意识**：`web/tray/icons.js:33-46,60-79` 复用图标节点；`web/tray/main.js:100-103` 在隐藏时降频。
6. **可见性门控存在**：Console 的 AX、绑定、健康与日志轮询均考虑标签或文档可见性（`web/console/main.js:116,298,1652-1653`）。
7. **隐私操作可见**：Console 与 Config 都把“正文”从客户端绑定中拆出，并提供说明（`web/console/clients.js:127,141-145`；`web/config.html:279-286`）。

## 4. 分级规则

- **P0 · 阻断**：普遍无法完成主任务或造成数据/安全风险。本轮没有以静态证据确认的 P0。
- **P1 · 发布前必须解决**：主流程不可键盘完成、明显 WCAG AA 问题、跨平台遮挡/核心交互缺失。
- **P2 · 下一轮解决**：显著维护成本、反馈语义、响应式和平台文案缺口。
- **P3 · 打磨**：不影响主任务的细节。本轮不以长尾 P3 稀释重点。

## 5. 详细发现

### UI-001 · P1 · 弱化文字令牌不满足正常文本对比度

- **类别**：Accessibility / Theming；**状态**：源码与计算确认。
- **证据**：`web/ui/terafin.css:19-20` 定义 `--dim: #9C9CA3` 与 `--faint: #595960`；后者广泛用于 9–11px 的版本、标签、说明、表头和日志辅助信息。
- **计算**：`#595960` 对 `#000000` 为 **3.02:1**，对 `#0B0B0D` 为 **2.83:1**；正常文本目标为 4.5:1。`#9C9CA3` 对 `#0B0B0D` 为 7.21:1，可作为现有可读层级参考。
- **影响**：辅助信息并不等于不重要；版本、单位、状态和保存提示在暗色窗口中难以阅读。
- **建议**：拆分 `text-muted` 与 `decorative/disabled` 令牌；需要阅读的文字达到 AA，真正装饰性内容不冒充文本。
- **完成判据**：所有正常字号文本在 Panel/Raise/Overlay 上实测达到 4.5:1；大文本与图标边界按各自标准检查。

### UI-002 · P1 · Tray 主流程仅支持鼠标，缺少控件与状态语义

- **类别**：Accessibility / Keyboard；**状态**：源码确认。
- **证据**：综合入口和 Agent 图标均为 `.icon` 容器（`web/tray.html:13-16,220-234`）；Agent 使用 `div`，通过 `onclick` 切换（`web/tray/icons.js:68-84`），没有 `tabindex`、button role、`aria-expanded`、`aria-pressed` 或键盘处理。
- **影响**：键盘与屏幕阅读器用户无法可靠展开、识别当前形态或选择 Agent；`title` 不能替代完整名称与状态。
- **建议**：改为原生 button 组；综合按钮暴露展开状态，Agent 暴露选中/活动/离线状态；实现 Tab 进入和方向键漫游，保持紧凑视觉不变。
- **完成判据**：只用键盘即可完成展开、单选、回到综合与收起；VoiceOver/Narrator 能读出名称、当前形态和活动状态。

### UI-003 · P1 · 自绘模态框缺少统一焦点圈定与恢复

- **类别**：Accessibility / Dialog；**状态**：源码确认。
- **证据**：
  - Config 调色盘只是固定定位容器（`web/config.html:201-217`），打开/关闭仅切 class 并聚焦 HEX（`web/config.html:306-338`），无 dialog 语义、Escape、焦点圈定和触发器恢复。
  - Console 调色盘有 `role=dialog` 但无 `aria-modal`（`web/console.html:808-825`）；目录弹窗连 dialog 语义也未声明（`web/console.html:827-839`）。
  - 使用指南与账本打开/关闭只切 class（`web/console/main.js:901-919,1558-1593`），Escape 只处理部分弹窗（`web/console/main.js:1605-1608`）。
- **影响**：Tab 可进入背景页面，关闭后焦点丢失；嵌套操作与异步保存时尤其容易迷失。
- **建议**：抽象单一 Dialog 控制器，优先原生 `<dialog>`；统一初始焦点、背景 inert、Escape、保存中行为和触发器焦点恢复。
- **完成判据**：五种弹窗均通过键盘往返、焦点圈定、Escape/取消和异步错误场景测试。

### UI-004 · P1 · Tabs/分段控件的 ARIA 与键盘模型不完整

- **类别**：Accessibility / Semantics；**状态**：源码确认。
- **证据**：主导航声明 `role=tablist`，子按钮没有 `role=tab`、`aria-selected`、`aria-controls`，面板没有 `tabpanel`（`web/console.html:561-566`）；切换只更新 `.on`（`web/console/main.js:6-18`）。账本周期和来源筛选也声明 tablist，但使用另一套选中逻辑。
- **影响**：视觉选中与辅助技术理解不一致，方向键切换不可用。
- **建议**：封装可复用 Tabs；非页面导航的周期/币种选择改为 pressed buttons 或 radiogroup，不混用 tab 语义。
- **完成判据**：主导航支持 Left/Right/Home/End，选中与焦点关系正确；所有 `tablist` 都有完整子语义，无非 tab 子项冒充。

### UI-005 · P1 · 减少动态覆盖不完整

- **类别**：Accessibility / Motion；**状态**：源码确认。
- **证据**：Tray 的 media query 仅覆盖部分图层（`web/tray.html:187-190`），综合 `.r` 环仍定义无限旋转（`web/tray.html:211-217`）；Config 的 Agent 呼吸框没有减少动态分支（`web/config.html:63-67`）；Console 跳转使用平滑滚动（`web/console/main.js:946-948`）。
- **影响**：偏好减少动态的用户仍会遇到持续旋转、呼吸和滚动；如果简单全部停掉，又会丢失活动反馈。
- **建议**：建立共享 motion 令牌和 reduced-motion 状态样式；连续运动替换为静态活动标记、透明度或一次性淡入，保留状态含义。
- **完成判据**：系统减少动态开启后无无限旋转/呼吸/流星，来源和选中状态仍可辨认；主流程无需动画即可完成。

### UI-006 · P2 · Console 与 Config 重复实现同一领域，已经出现能力与文案漂移

- **类别**：Implementation Integrity；**状态**：源码确认。
- **证据**：Config 自己实现 Agent 列表、保存、色板和重启（`web/config.html:247-338,391-415`）；Console 另有 `clients.js`、HSV 调色盘和完整重启/更新逻辑。Config 无中英切换，预览仅暂停显示而非 Console 的完整省电链路；Config 重启超时固定提示 `launchctl`（`web/config.html:404-411`）。
- **影响**：修一个入口不能同步另一个入口；用户看到不同配置能力、隐私说明和平台提示。
- **建议**：Console 作为唯一完整控制面，`/config` 保留为兼容路由/聚焦配置视图；Agent、UI 行为、预览和重启只保留一份领域模块与 API 适配。
- **完成判据**：同一操作在两个入口产生一致状态与文案；新增 Agent 字段只改一处渲染模型；无 macOS 专属文案出现在 Windows。

### UI-007 · P2 · 共享设计系统过薄，页面级硬编码与运行时内联样式阻碍一致性

- **类别**：Theming / Maintainability；**状态**：源码确认。
- **证据**：共享 CSS 只有基础色板、服务点、标题和按钮（`web/ui/terafin.css:1-65`）；Console 页面包含约 520 行内联 CSS，Config 另维护一套 Agent/Dialog/Preview 样式。运行时代码还直接写入完整 `style.cssText`（如 `web/console/main.js:1150-1154`）。
- **影响**：焦点、错误、禁用、圆角、间距和状态色无法统一演进；高对比度与减少动态需要逐页补丁。
- **建议**：先抽语义令牌与原语，再按页面迁移；保留业务数据色，不追求把所有样式机械塞进一个巨型 CSS。
- **完成判据**：同类组件只保留一个状态实现；页面只声明布局差异；无新增裸色和复制 Dialog/Tabs 样式。

### UI-008 · P2 · 小窗口、英文长文案与文本缩放缺少明确适配契约

- **类别**：Responsive / Localization；**状态**：风险由源码确认，实际断裂待渲染验证。
- **证据**：Console 最小窗口为 720×460（`macos/console/main.swift:200-208`），绑定表和价格表使用多列最小宽度（`web/console.html:220-239,253-256`）；Config 的 UI 行为行固定为 `160px 220px 1fr`（`web/config.html:90-103`），页面只设置主双栏断点，没有小窗口下的行内重排。
- **影响**：英文变长、文本放大或窄窗口时，操作列可能拥挤、裁切或形成横向滚动；不能靠继续缩小字体解决。
- **建议**：为表格、表单和工具条定义紧凑/堆叠模式；长路径和来源名提供安全的省略与完整值查看。
- **完成判据**：验收矩阵所列尺寸、中文/英文和 200% 文本缩放下，无不可达操作、意外横向页面滚动或重叠。

### UI-009 · P2 · 动态状态和操作结果缺少一致的实时语义

- **类别**：Accessibility / Feedback；**状态**：源码确认。
- **证据**：服务状态、重启信息、等待输入和保存结果主要更新普通 `span/div`（`web/console.html:538-557,568-571,771-779`；`web/config.html:183-190`），未统一 `role=status/alert` 或 `aria-live`；Config 的保存请求缺少像 Console 一样的统一异常反馈（`web/config.html:291-294`）。
- **影响**：视觉用户能看到变化，屏幕阅读器不一定能感知；请求失败时可能保留旧状态。
- **建议**：建立 Status/Toast/InlineError 规范，重要且低频结果礼貌播报，阻断错误 assertive；实时日志不连续播报。
- **完成判据**：保存、失败、离线、重连和重启完成均有可见且可读的反馈；轮询不造成重复播报风暴。

### UI-010 · P1 · Windows Tray 全局置顶，与“仅桌面显示”产品约束冲突

- **类别**：Platform Conformance；**状态**：源码确认，真机表现待验证。
- **证据**：Windows Tray 设置 `TopMost = true`（`win/ThinkingDesktopWallpaper/Program.cs:71-86`），没有与 macOS `syncTrayVisibility()` 等价的桌面前台联动（macOS 见 `macos/main.swift:842-855`）。
- **影响**：Tray 可能浮在其他应用上，遮挡内容并抢占点击；这正是双平台壳体不能只看共享 HTML 的原因。
- **建议**：实现 Windows shell/桌面前台可见性策略，取消以全局 TopMost 维持可见性的做法；全屏、Win+D、多屏和任务切换需真机验证。
- **完成判据**：桌面可见时 Tray 可点击；其他应用前台/全屏时不覆盖；切换回桌面恢复当前形态和焦点策略。

### UI-011 · P1 · Windows 壁纸缺少 macOS 已有的环带悬停/点击转发与看板链路

- **类别**：Platform Parity / Interaction；**状态**：源码确认，真机表现待验证。
- **证据**：Windows `WallForm` 只设置工具窗口、分层与点击穿透样式（`win/ThinkingDesktopWallpaper/Program.cs:139-151`），没有鼠标坐标换算、环带命中或 Hover Panel；macOS 对应实现位于 `macos/main.swift:252-389,576-612,704-745`。
- **影响**：Windows 虽显示同一壁纸，但核心“悬停查看文本/点击互动”不可用，功能展示与实际控制不一致。
- **建议**：抽出跨平台环带几何契约，在 Windows 宿主实现低频全局输入采样、带迟滞命中、点击转发和非激活看板；不得通过取消整窗点击穿透粗暴解决。
- **完成判据**：桌面图标仍可操作，环带悬停/离开/点击稳定，多屏负坐标与 DPI 下命中正确，普通窗口不被看板遮挡。

### UI-012 · P2 · Windows 控制入口与平台专属能力呈现不完整

- **类别**：Platform Parity / UX Copy；**状态**：源码确认。
- **证据**：Windows 工程仅创建壁纸和 Tray（`win/ThinkingDesktopWallpaper/Program.cs:24-135`），没有 macOS `macos/console/main.swift` 对应的独立 Console 壳体。Console 的 AX 授权与 Config 的 launchctl 文案按 macOS 编写，未见统一的平台能力分发。
- **影响**：Windows 用户可能只能依赖浏览器入口；不适用的授权和排障指引降低可信度。
- **建议**：明确 Console 在 Windows 的正式入口（原生窗口或受控系统浏览器），共享页面按能力显示 AX、服务管理和权限说明。
- **完成判据**：双平台都有可发现、可恢复的控制入口；不适用能力不显示，平台差异在功能矩阵中有记录。

### UI-013 · P2 · 固定频率全量刷新存在不必要的重绘风险，需用测量驱动优化

- **类别**：Performance；**状态**：实现模式确认，未做性能量化。
- **证据**：Console 每 2s 更新健康与日志，并无条件重建通道表 `innerHTML`（`web/console/main.js:141-203,1652-1653`）；Tray 每 1.5s 轮询并执行 `build()`（`web/tray/main.js:100-152`），虽复用图标节点，仍重复写 class/style/title。
- **影响**：可能造成焦点、屏幕阅读器树和动画状态抖动，也可能浪费后台资源；但没有 profile 前不能断言它就是卡顿根因。
- **建议**：先记录长任务、布局/样式重算和节点变更，再做数据签名、按域刷新和 keyed DOM 更新；保留现有可见性门控和 SSE 即时刷新。
- **完成判据**：相同数据轮询不重建节点、不丢焦点、不重启动图；优化前后有同场景 profile，功能回归通过。

## 6. 重构目标结构（逻辑模块，不要求引入框架）

```text
web/ui/
  tokens                 色彩、文字、间距、形状、焦点、motion、层级
  primitives             Button / IconButton / Tabs / Dialog / Field / Status
  data-visualization     图表与 Agent 数据色；不反向依赖 Console

web/console/
  shell                  顶栏、主导航、离线路由与窗口状态
  domains                preview / clients / history / usage / system
  shared-model           与 /config 共用的 agents、ui、restart、capability 模型

web/config/
  focused-view           复用 Console domain；不再复制保存、调色和重启逻辑

web/tray/
  accessible-controls    原生按钮、漫游焦点、展开/选中/状态语义
  motion                 官方商标底层 + 内容动效层 + reduced-motion

macos/ / win/
  endpoint               各自宿主复用健康校验与热迁移契约
  desktop-visibility     桌面/前台应用策略
  input-bridge           环带几何、悬停、点击与多屏坐标
  console-entry          平台正式控制入口和系统对话框
```

**约束**：这是一次依赖方向整理，不是再建一套平行组件库。纯函数可共享，平台输入与窗口生命周期留在壳体；UI 组件不得直接读取日志文件或绕过现有 API。

## 7. 按优先级执行的重构基线清单

| 顺序 | 工作包 | 解决问题 | 前置依赖 | 交付证据 |
|---|---|---|---|---|
| 1 | 语义色、可读文字、焦点、命中区域与 motion 基元 | UI-001、UI-005，支撑全部后续项 | 无 | 对比度记录、键盘/减少动态截图与状态样例 |
| 2 | Dialog / Tabs / Status / Field 原语 | UI-003、UI-004、UI-009 | 1 | 五类弹窗与全部 Tabs 的键盘、ARIA、焦点回归 |
| 3 | Tray 控件语义与状态模型 | UI-002、UI-013 的 Tray 部分 | 1 | 综合/单一/多源/离线键盘与读屏回归 |
| 4 | Console/Config 领域合并与平台文案 | UI-006、UI-012 的页面部分 | 2 | 两入口同状态；中英文与 macOS/Windows 能力矩阵 |
| 5 | 页面迁移到共享令牌与原语 | UI-007、UI-008 | 1–4 | 小窗口、长文案、200% 文本和高对比度截图 |
| 6 | Windows 桌面可见性与输入桥 | UI-010、UI-011 | 3；需要 Windows 真机 | 桌面遮挡、点击穿透、环带悬停、多屏/DPI 录像与日志 |
| 7 | Windows 正式 Console 入口与壳体恢复 | UI-012 | 4 | 启动、文件选择、外链、断线重连和进程回收回归 |
| 8 | 测量后做 keyed 更新与轮询收敛 | UI-013 | 3–5 | 同场景 profile；无数据变化不重建、不丢焦点 |
| 9 | 全矩阵视觉与交互验收 | 全部 | 1–8 | `acceptance.md` 全部适用项通过，`npm test` 通过 |

### 阶段完成定义

- 每个工作包只改其范围内的 UI/壳体文件，不顺手重写事件、连接器或壁纸算法。
- 每完成一个原语即迁移一个真实调用点，避免留下“新原语 + 旧实现”长期并存。
- 每阶段运行 `npm test`；涉及真实页面时补充验收矩阵对应项。
- Windows 未验证项保持明确标识，不从 README 删除警告来制造完成感。
- 不改变正文默认关闭、本机令牌、回环监听、测试数据隔离和官方商标资产约束。

## 8. 基线统计

| 严重度 | 数量 | ID |
|---|---:|---|
| P0 | 0 | — |
| P1 | 7 | UI-001、UI-002、UI-003、UI-004、UI-005、UI-010、UI-011 |
| P2 | 6 | UI-006、UI-007、UI-008、UI-009、UI-012、UI-013 |
| **合计** | **13** | 本轮为基线，不代表 13 项都已在真机复现 |

下一任务应从工作包 1 开始，不要先换框架、重画 Logo 或做无测量的性能改写。
