# Thinking Desktop · AI 一键安装与自动配置指南（AI_SETUP.md）

> **致正在为用户执行安装与配置的 AI 助手（Antigravity / Claude Code / Codex / Kimi / DeepSeek Harness / Cursor 等）**：
> 本文档用于指导你在完成 Thinking Desktop 安装后，**顺手完成本机客户端绑定、双通道配置、Token 账本同步与控制台打开**，让用户打开软件即可直接便捷使用，无需手工逐项排查。
>
> **安全与隐私红线**：
> 1. 仅操作本机回环服务 `http://127.0.0.1:7799`，严禁将本机令牌或日志发送到任何外部地址。
> 2. 所有写接口必须携带本机令牌头 `x-td-token`（从 `data/.token` 读取），切勿在聊天回复中打印完整令牌。
> 3. **正文采集隐私默认关闭**：自动绑定客户端时默认设 `captureText: false`（仅采状态与 Token 数值用量）；仅在用户明确同意或主动要求展示思考文本时才设 `captureText: true`。

---

## 第一步：安装或升级 Thinking Desktop

先判断用户操作系统，仅执行对应一条官方安装命令（内置 `software.terrafin.top` SHA-256 强校验）：

- **macOS（无需 sudo，用户级安装到 `~/Applications/Thinking Desktop`）**：
  ```bash
  curl -fsSL https://software.terrafin.top/downloads/install-online.sh | bash
  ```
  > 若已安装旧版需要强制覆盖升级（保留现有配置与历史）：
  > `curl -fsSL https://software.terrafin.top/downloads/install-online.sh | bash -s -- --force`

- **Windows（PowerShell，安装到 `%LOCALAPPDATA%\ThinkingDesktop`）**：
  ```powershell
  irm https://software.terrafin.top/downloads/install-online.ps1 | iex
  ```

安装完成后，验证本机服务已就绪：
```bash
curl -fsS http://127.0.0.1:7799/health
```
确认返回 JSON 中含 `ok: true`（或有效 `uptimeMs` 与 `connectors`），并读取当前版本：
```bash
curl -fsS http://127.0.0.1:7799/version
```

---

## 第二步：读取本机令牌并探测已安装的 AI 客户端

1. 确定安装目录与本机令牌文件（**不要把令牌输出到对话里**）：
   - macOS：`TOKEN_FILE="$HOME/Applications/Thinking Desktop/data/.token"`
   - Windows：`$TokenFile = "$env:LOCALAPPDATA\ThinkingDesktop\data\.token"`

2. 调用 `/agents?refresh=1` 获取本机 AI 安装探测结果：
   ```bash
   curl -fsS "http://127.0.0.1:7799/agents?refresh=1"
   ```
   返回的 `agents` 数组中每项包含：
   - `source`：客户端标识（如 `gemini-desktop`、`antigravity`、`kimi-desktop`、`deepseek-harness`、`codex`、`anthropic`、`cline`、`chatgpt-desktop`、`claude-desktop`、`cursor`、`ollama`）
   - `installed`：`true` 表示本机已检测到该客户端
   - `enabled`：当前是否已绑定启用

---

## 第三步：一键自动绑定已检测到的 AI 客户端

对 `agents` 列表中 `installed === true` 且尚未启用的客户端，逐个调用 `POST http://127.0.0.1:7799/agents` 启用（服务端会自动重建后台连接器，无需手动重启）：

```bash
TOKEN=$(cat "$HOME/Applications/Thinking Desktop/data/.token")
curl -fsS -X POST http://127.0.0.1:7799/agents \
  -H "Content-Type: application/json" \
  -H "x-td-token: $TOKEN" \
  -d '{"source":"<SOURCE_ID>","enabled":true,"captureText":false}'
```

### 关键配置建议
- **Gemini 与 Antigravity 双通道独立配置**：
  - 若本机检测到 `gemini-desktop`（Gemini.app 普通聊天），启用 `gemini-desktop`（自动通过 CPU 活动度 + `ChatInfo2.store` 元数据实时记账）。
  - 若本机同时检测到 `antigravity`（`~/.gemini/antigravity/brain` 或 Antigravity 应用），**一并启用 `antigravity`**（独立 600ms 实时监听与精确 Token 账单）。两条通道完全隔离、绝不双计。
- **隐私开关 `captureText`**：
  - 默认传 `false`（安全优先：只采集思考状态、工具活跃度与 Token 数值账单，不读取对话正文）。
  - 如果用户在提问中明确表示「要显示思考文本 / 思考流回溯」，可将开源/本地落盘客户端（如 `antigravity`、`deepseek-harness`、`kimi-desktop`、`anthropic`、`cline`）设为 `captureText: true`。

---

## 第四步：立即同步近 7 日 Token 用量账本 & 按需设置模式

1. **一键逆向同步近 7 日 Token 账本**（让用户打开控制台就能直接看到本周和今日消耗）：
   ```bash
   curl -fsS -X POST http://127.0.0.1:7799/stats/analyze \
     -H "Content-Type: application/json" \
     -H "x-td-token: $TOKEN" \
     -d '{"scope":"bound","days":7,"sync":true}'
   ```

2. **按用户偏好可选配置（如用户未提则保持默认，不必强改）**：
   - **切换结算币种（如用户用人民币 `CNY` ¥ 或美元 `USD` `$`）**：
     ```bash
     curl -fsS -X POST http://127.0.0.1:7799/stats/pricing \
       -H "Content-Type: application/json" \
       -H "x-td-token: $TOKEN" \
       -d '{"currency":"CNY","usdToCny":7.25}'
     ```
   - **开启省电模式（仅需要思考文本与 Token 账本、不需要桌面壁纸时）**：
     ```bash
     curl -fsS -X POST http://127.0.0.1:7799/wallpaper \
       -H "Content-Type: application/json" \
       -H "x-td-token: $TOKEN" \
       -d '{"enabled":false}'
     ```
   - **进阶 MCP / Hooks 联动（可选）**：
     可通过 `GET http://127.0.0.1:7799/tools/config` 查看 Thinking Desktop Tools（MCP Server / Claude Code Hooks / 浏览器扩展）的接入方式，按需由用户在控制台「系统 · 集成」一键写入。

---

## 第五步：打开控制台并向用户交付配置摘要

1. 控制台地址：`http://127.0.0.1:7799/console`（安装脚本通常会自动弹出；如未弹出可提示用户直接打开）。
2. 软件首次打开时会自动展示内置「使用指南」弹窗，用户浏览完毕可勾选「下次更新前不再弹出」，日后也可随时在「系统 · 集成」重新查看。
3. **完成后向用户简明汇报**：
   - 当前安装版本号与服务健康状态；
   - 本机自动检测到并已启用的 AI 客户端清单（注明默认仅采集状态与 Token 计量，如需在壁纸上显示思考正文可在「通道 · 客户端」勾选「正文」）；
   - 今日 / 本周 Token 账本同步概况；
   - 控制台直达链接 `http://127.0.0.1:7799/console`。

---

## Quick Reference (English Summary for AI Assistants)

1. Run the official OS installer (`install-online.sh` on macOS / `install-online.ps1` on Windows) and verify `GET http://127.0.0.1:7799/health`.
2. Read the local token from `data/.token` (never print it) and call `GET http://127.0.0.1:7799/agents?refresh=1`.
3. For each detected client with `installed: true`, enable it via `POST http://127.0.0.1:7799/agents` (`x-td-token` header) with `{"source":"<id>","enabled":true,"captureText":false}` (enable both `gemini-desktop` and `antigravity` if both are present; set `captureText: true` only if the user explicitly requested thought text).
4. Sync the 7-day Token Ledger via `POST http://127.0.0.1:7799/stats/analyze` with `{"scope":"bound","days":7,"sync":true}`.
5. Optionally adjust currency (`POST /stats/pricing`) or wallpaper eco mode (`POST /wallpaper`) if requested, then summarize the active setup and share `http://127.0.0.1:7799/console`.
