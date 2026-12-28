# TD-UI3 · 双平台语义 Token 与主题契约

> 本文记录 `web/ui/` 的实现约定。源码检查不等于真机视觉验收；macOS、Windows、屏幕阅读器和高对比度结果仍需按验收矩阵分别记录。

## 1. 角色与边界

- `tokens.css` 是 macOS WKWebView、Windows WebView2 和 Config 浏览器视图共用的唯一语义 Token 来源。
- `terafin.css` 提供共享基底、控件状态、数字排版与 Console 旧内联样式的定向兼容层；页面只保留布局差异。
- 窗口表面、边框和文字只使用黑白灰。成功、警告、错误与信息色只表达状态，不作为 Agent 品牌色或窗口装饰色。
- `--td-text-muted` 用于需要阅读的辅助文字；`--td-text-disabled` 只用于不可用控件。旧 `--faint` 映射到可读的 muted，不再承担 disabled 语义。
- `--ink`、`--paper`、`--panel`、`--raise`、`--line`、`--line-2`、`--dim`、`--faint` 暂时保留为兼容别名；新代码使用 `--td-*` 角色名。

## 2. Token 分组

| 分组 | 代表 Token | 用途 |
|---|---|---|
| 表面 | `--td-surface-canvas/default/raised/overlay/inset/header/scrim` | 页面、卡片、抬升面、弹窗、输入、顶栏和遮罩 |
| 文字 | `--td-text-primary/secondary/muted/disabled/inverse` | 正文、辅助、禁用与反白选中态 |
| 边框 | `--td-border-subtle/strong/focus` | 分隔、强调与键盘焦点 |
| 状态 | `--td-status-active/idle/offline/waiting/success/warning/danger/info` | 运行状态及操作结果；必须同时保留文字或形状线索 |
| 形状与阴影 | `--td-radius-*`、`--td-shadow-*` | 圆角、弹窗层级和焦点 |
| 字体阶梯 | `--td-font-ui/data`、`--td-text-2xs` 至 `--td-text-2xl` | 系统 UI 与数据排版回退、统一字号阶梯 |

macOS 与 Windows 使用同一语义角色，字体回退由系统解析。平台原生 Vibrancy/Mica 由壳体负责，Web 层不伪造另一种平台材质。

## 3. 主题持久化

- localStorage key：`td.ui.theme`。
- 合法值：`system`、`light`、`dark`；缺省、损坏值和存储不可用时回退到 `system`。
- 显式浅/深色写入 `<html data-theme="light|dark">`；`system` 删除该属性，由 `prefers-color-scheme` 决定。
- Config 在共享 CSS 前加载 `theme.js`，避免首帧使用错误主题。Console 在 `main.js` 启动时读取同一 key，并通过 `storage` 事件同步其他同源窗口的修改。
- 主题只改变控制窗口，不修改壁纸、Agent 代表色或厂商商标资产。

## 4. 数字排版

`.td-num`、`.td-cost`、`.td-duration`、`.td-token` 是通用工具类；同时为现有 Console/Config 指标容器提供继承覆盖：

- 概览 KPI、Token 账本、费用汇总、热力图、端口费用与单价表；
- 扫描耗时、更新时间、事件数、最后活动、日志尺寸与版本号；
- Config 数值设置项及含倒计时/秒数的操作反馈。

统一声明 `font-variant-numeric: tabular-nums` 和 `font-feature-settings: "tnum" 1`。动态插入的行继承容器设置，不需要逐次改写 DOM。多币种、未知值与估算值的业务格式不变。

## 5. 迁移与验证边界

Console 当前 HTML 不在 TD-UI3 改动范围内，因此共享表只对输入、顶栏、日志面、选中态和少量内联状态色使用定向 `!important`。后续页面迁移完成后应删除该兼容层，不再扩大其选择器范围。

本任务要求的最小验证为 `npm test`。下列项目不能由单元测试推断通过：

- macOS/Windows 真机的浅色、深色与系统主题切换；
- 200% 文本缩放、WCAG 对比度、VoiceOver/Narrator；
- Windows 强制颜色与各 WebView 实际字体渲染；
- 大额费用、多币种、长耗时和快速刷新时的视觉稳定性。
