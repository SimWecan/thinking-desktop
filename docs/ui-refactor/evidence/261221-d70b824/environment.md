# 走查证据环境记录 · 261221-d70b824

本文件对应 `docs/ui-refactor/evidence/261221-d70b824/` 目录内的走查 JSON 与 PNG 证据，按 [`acceptance.md` 第 1 节](../../acceptance.md#1-每次验收必须记录) 记录环境事实。

## 1. 代码与版本

- 产品版本：`261221`（来自 `package.json`）。
- 代码基线提交：`d70b8249617ca2f9a8d6f8796e6d01f4d2f53b81`（短哈希 `d70b824`，`merge: td/td_ui_08_break_ui_stress_test-r2 into main`）。
- 证据采集分支：`td/td_ui_09_ship_readiness_and_learn_taste-r1`。
- 证据对应的工作区状态：基线提交 `d70b824` 的产品运行代码 + 本任务在允许范围内的测试脚本与文档新增/修改。
  - 本目录的 `results.json` 与 `break-ui.json` 中记录的 `baselineCommit` / `webRoot` 均指向本隔离工作区。
  - 浏览器走查时 `productCodeUnchangedByThisTask === true`；`git diff --name-only d70b824 -- web server macos win scripts package.json` 输出为空。
  - 最终合并提交哈希以分支 HEAD 为准（提交动作发生在本证据文件写入之后，故不在此处预填伪哈希）。
- 初版审计历史基线：`f8f2a8d59e8713dbea4e2b474a399253c542f1d0`（仅作历史对照，本目录证据不混用该旧版本截图）。

## 2. 宿主硬件与系统

- 操作系统：macOS `27.2`（Build `26B123`），Darwin 平台（`process.platform === "darwin"`，`arch` 见 `results.json.os`）。
- 硬件芯片：Apple M6（`system_profiler SPDisplaysDataType` 报告 GPU 12 核，Metal 4）。
- Node.js：`v24.22.2`（与 `package.json` `engines.node >=22.5.0` 相符）。
- 浏览器：`Google Chrome` `Chrome/159.0.8154.113`，可执行文件 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`。
- 浏览器启动参数与模式：
  - `--headless=new --no-sandbox --disable-gpu --no-first-run --no-default-browser-check --disable-background-networking --disable-component-update --disable-sync --disable-features=Translate,MediaRouter --remote-debugging-port=0`。
  - 独立临时 `user-data-dir`（`test/.td-ship-chrome-*`、`test/.td-break-chrome-*`），测试结束在 `finally` 中终止进程组并删除临时目录；证据采集完成后经检查无残留测试 Chrome 进程和临时目录。
  - 注意：本轮在 **headless Chrome + `--disable-gpu`** 下测量 DOM/CSS 计算样式、AX 树、键盘事件与布局，**不等于**真实 GPU 加速下的壁纸 Canvas/WebGL 渲染性能。

## 3. 显示器与缩放环境

- 物理显示器数量：**1**（主显示器，Mirror Off，Online，Rotation Supported）。
- 物理分辨率与缩放：`1920 x 1080`（UI looks like `1920 x 1080 @ 60.00Hz`）。
- 浏览器模拟视口与设备像素比（通过 CDP `Emulation.setDeviceMetricsOverride` 设置，非真实多显示器切换）：
  - Ship-UI 走查：Console `1000×660 @ DPR 1`、窄宽切换 `900×660`（测 `aria-orientation`）、最小窗口 `720×460 @ DPR 2`；Config `1024×768 @ DPR 1`；Tray `96×900 @ DPR 1.25` 与 `96×1000 @ DPR 2`。
  - Break-UI 压测（见 `break-ui.json.surfaces`）：`1280×800 @ 125%`、`320×720 @ 200%`、`390×844 @ 125%`、`720×540 @ 200%`（对应 1440p 屏 200% 缩放）、`960×540 @ 200%`、Tray `64px 宽 @ 200%`、Config `1024×768 @ 125%` 与 `320×700 @ 200%` 等。
- 原生壳体窗口遮挡事实：`release:check` 调用的 `scripts/e2e-test.mjs` 在真实桌面会话运行。当壁纸宿主窗口处于被其他窗口遮挡状态时，WKWebView 会节流光环 `<iframe>` 内的 `requestAnimationFrame`；`e2e-test.mjs` 将依赖 rAF 的断言记为**跳过（遮挡）**单独计数，而非计入通过或失败。本轮提交前最后一次实跑 `npm test && npm run release:check` 退出码 0：`npm test` 204/204 通过，`release:check` 内单测 204/204 通过，真实 E2E 输出为 `通过 26/26 · 跳过 10（遮挡）`；完整日志保存在本目录 `release-check.log`，汇总说明亦见 `docs/ui-refactor/acceptance.md` 第 11 节。

## 4. 语言、主题、系统偏好仿真配置

- **语言**：中文（`zh-CN`，默认）与英文（`en`，通过页面语言切换及词典加载验证）；Config 为中文单语。
- **主题**：`dark`、`light`、`system` 三种偏好均测试；通过 `web/ui/theme.js`（`localStorage["td.ui.theme"]` 与 `<html data-theme>`）或页面内切换验证；损坏值 `broken-value` 测试回退。
- **`prefers-color-scheme`**：默认未强制覆盖时遵循 headless 系统设置；对比度抽样与深色 reduced-motion 测试显式使用 `Emulation.setEmulatedMedia` 或 `<html data-theme>` 固定主题，避免环境默认值漂移。
- **`prefers-reduced-motion`**：通过 CDP `Emulation.setEmulatedMedia` 设置 `reduce` 与默认 `no-preference` 对照。
- **`forced-colors`**：通过 CDP `Emulation.setEmulatedMedia` 设置 `forced-colors: active` **媒体仿真**（仅 1 组 Chrome 仿真检查）。**未**开启 Windows 系统高对比度或 macOS 系统「增加对比度」。
- **平台 UA 仿真**：通过 `Emulation.setUserAgentOverride` 设置 Windows UA（`Windows NT 10.0; Win64; x64`）并将 `navigator.platform` 覆盖为 `Win32`（在 `openPage` 中通过 UA override 的 `platform` 参数传入）。这不是 Windows 操作系统或 WebView2。
- **文本缩放**：未改根 `font-size`；使用浏览器 DPR/视口缩放模拟 200% 缩放布局（见第 3 节）。根 `font-size` 文本缩放未验证。

## 5. 数据性质与隐私声明

- **Ship-UI 与 Break-UI 全部截图/JSON**：
  - 数据来源：纯合成夹具 `createBreakFixture` 与 `test/break-ui-browser.mjs` 内的合成路由响应（合成 Token 曲线、合成单价、合成日志 `[stress] line N`、合成文本历史与 `/Users/example/...` 假路径）。
  - 网络边界：浏览器只访问测试进程在 `127.0.0.1` 上监听随机临时端口的 mock 服务；截图中出现的 `127.0.0.1:<port>` 为该临时 mock 端口（每次运行随机变化，非固定真实端口）。唯一外网相关项是页面中原本就存在的「联系开发者/官网」静态链接，走查未点击访问外网。
  - 图标来源：厂商图标由 mock 在运行时**只读**读取本机 `data/icons/` 已缓存的官方 `.app` 图标 PNG（Kimi、DeepSeek、Gemini、ChatGPT）返回给 `<img>`，未把这些文件复制进 Git 或 `docs/`；未缓存来源显示前端自身的字母占位回退。截图中不含任何桌面截图（mock `/snapshot` 返回品牌图标 PNG 而非真实屏幕画面）。
  - 敏感信息检查：截图与 JSON 不含真实思考正文、API Key、访问令牌、配对令牌或真实会话文件路径。
- **真实数据隔离（`release:check` 内 E2E）**：由 `scripts/e2e-test.mjs` 通过 `launchctl setenv THINKING_DESKTOP_CONNECTORS=off` 停用真实连接器执行场景测试，结束后恢复真实连接器并重启壁纸（见其输出「还原真实数据与服务」）。详细记录见 `acceptance.md` §11。
