# Thinking Desktop Tools — VS Code / Cursor 扩展

零第三方依赖扩展，适用于 VS Code、Cursor 与 Windsurf。

## 本地试用 / 调试
1. 在 VS Code 或 Cursor 中打开本目录 `tools/thinking-desktop-tools/vscode-extension`。
2. 按 `F5` 启动扩展开发宿主，或使用 `npx @vscode/vsce package` 打包 `.vsix` 后通过「从 VSIX 安装…」载入。
3. 默认从同一安装目录的 `data/runtime.json` 和 `data/.ingest-token` 读取端口和配对令牌。非标准安装可在启动编辑器前设置 `THINKING_DESKTOP_ROOT`。自动寻址时将 `thinkingDesktopTools.endpoint` 留空。

## 功能
- 构建/测试任务（Tasks）、终端命令执行与调试会话实时驱动桌面壁纸。
- 右下角状态栏快捷入口：一键切换综合/单一壁纸视图、暂停/恢复上报、直达控制台。
