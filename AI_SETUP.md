# Thinking Desktop · AI 一键安装与自动配置指南（AI_SETUP.md）

> **致正在为用户执行安装与配置的 AI 助手（Antigravity / Claude Code / Codex / Kimi / DeepSeek Harness / Xiaomi MiMo / 智谱 GLM / Grok Build / 豆包 / Cursor 等）**：
> 本文档用于指导你在完成 Thinking Desktop 安装后，**顺手完成本机客户端探查、通道绑定、隐私边界确认、Token 账本同步与控制台打开**，让用户打开软件即可直接便捷使用，无需手工逐项排查。
>
> **安全与隐私红线**：
> 1. 仅操作经当前安装的 `data/runtime.json` 与健康接口确认的本机回环服务 `http://127.0.0.1:<activePort>`，严禁将本机令牌或日志发送到任何外部地址。
> 2. 所有写接口必须携带本机令牌头 `x-td-token`（从 `data/.token` 读取），切勿在聊天回复中打印完整令牌。
> 3. **正文采集隐私默认关闭**：自动绑定客户端时默认设 `captureText: false`（仅采状态、工具活动度与 Token 数值用量）；仅在用户明确同意或主动要求展示思考文本时才设 `captureText: true`。

---

## 第一步：安装或升级 Thinking Desktop

先判断用户操作系统，仅执行对应一条官方安装命令（内置 `software.terrafin.top` SHA-256 强校验）：

- **macOS（无需 sudo，用户级安装到 `~/Applications/Thinking Desktop`）**：
  ```bash
  curl -fsSL https://software.terrafin.top/downloads/install-online.sh | bash
  ```
  > 若已安装旧版需要强制覆盖升级（保留现有配置与历史）：
  > `curl -fsSL https://software.terrafin.top/downloads/install-online.sh | bash -s -- --force`

- **Windows（PowerShell，用户级免管理员安装到 `%LOCALAPPDATA%\Thinking Desktop`）**：
  ```powershell
  # 完整版（壁纸 + 纯托盘 + 后台服务守护）：
  irm https://software.terrafin.top/downloads/install-online.ps1 | iex

  # 纯托盘账本模式（不编/不启桌面壁纸，仅保留后台服务 + 系统托盘 ThinkingDesktopTray.exe）：
  $env:TD_MODE="ledger"; irm https://software.terrafin.top/downloads/install-online.ps1 | iex
  ```
  > - **免提权与免 SDK**：若系统禁止非管理员注册计划任务（`Access is denied`），`win\install.ps1` 会自动平滑降级为 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 指向纯 ASCII 守护脚本 `win\server-supervisor.ps1`（支持崩溃退避自愈与 `data\supervisor.stop` 优雅停机）；若安装包内含 CI 预编译双宿主（`win\prebuilt\ThinkingDesktopWallpaper.exe` / `ThinkingDesktopTray.exe`），安装器自动免装 `.NET 8 SDK` 并跳过编译；源码包且缺少 `winget` 时自动回退微软官方 `dotnet-install.ps1 -Architecture x64`。
  > - **免装 `zstd.exe`**：Node 22.15+/24 直接使用内置 `node:zlib` 原生 `zstdDecompressSync` 解码 DeepSeek Harness 会话。
  > - **本地脚本参数**：本地执行可传 `-Mode full|ledger`，例如 `powershell -NoProfile -ExecutionPolicy Bypass -File win\install.ps1 -Mode ledger`。

### 发现本机端口

以下步骤适用于已集成动态端口功能的版本。服务优先监听 `127.0.0.1:7799`。如果首选端口被占用，服务会改用系统分配的空闲端口。不要停止占用端口的进程。启动和后台迁移成功后，服务会原子替换安装目录下的 `data/runtime.json`。

| 字段 | 用途 |
|---|---|
| `pid` | 本次启动的服务进程号，热迁移时保持不变 |
| `preferredPort` | 首选端口，默认 7799，可在启动服务时通过 `THINKING_DESKTOP_PORT` 指定 |
| `activePort` | 实际监听端口，只用这个整数与固定主机 `127.0.0.1` 拼接地址 |
| `fallbackReason` | 正常绑定时为 `null`，启动冲突通常为 `EADDRINUSE` |
| `epoch` | 端口公告版本，迁移后递增，对应接口的 `migrationEpoch` |

先使用以下命令检查地址。非默认安装请将根目录改为实际路径，确保公告与令牌来自同一安装。探测时不传令牌，不跟随重定向。后文的 `$TD_BASE` 表示校验后的本机地址。

**macOS（bash 或 zsh）**

```bash
TD_ROOT="$HOME/Applications/Thinking Desktop"
td_base() {
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const read = () => JSON.parse(readFileSync(process.argv[1], "utf8"));
    const r = read();
    const p = r.activePort;
    if (!Number.isInteger(p) || p < 1 || p > 65535 ||
        !Number.isSafeInteger(r.pid) || r.pid < 1 ||
        !Number.isSafeInteger(r.epoch) || r.epoch < 0) throw Error("Invalid runtime.json");
    const base = "http://127.0.0.1:" + p;
    const res = await fetch(base + "/health", { redirect: "error", signal: AbortSignal.timeout(3000) });
    const h = res.ok && await res.json();
    const now = read();
    if (!h.ok || h.activePort !== p || h.migrationEpoch !== r.epoch ||
        now.pid !== r.pid || now.activePort !== p || now.epoch !== r.epoch) throw Error("Endpoint changed or unavailable");
    console.log(base);
  ' "$TD_ROOT/data/runtime.json"
}
TD_BASE=$(td_base) && curl --noproxy '*' -fsS "$TD_BASE/version"
```

**Windows（PowerShell，显式禁用系统代理直连 `127.0.0.1`，兼容 PowerShell 5.1 与 7）**

```powershell
$TdRoot = Join-Path $env:LOCALAPPDATA 'Thinking Desktop'
function Invoke-TdLocal {
    param([string]$Uri, [string]$Method = 'GET', [string]$Body = $null, [string]$Token = '')
    $req = [System.Net.HttpWebRequest]::Create($Uri)
    $req.Method = $Method
    $req.Timeout = 3000
    $req.AllowAutoRedirect = $false
    # 显式使用空 WebProxy 绕过系统/Clash/环境变量代理直连 127.0.0.1（PS 5.1 无 -NoProxy）
    $req.Proxy = New-Object System.Net.WebProxy
    if ($Token) { $req.Headers.Add('x-td-token', $Token) }
    if ($null -ne $Body) {
        $req.ContentType = 'application/json'
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Body)
        $req.ContentLength = $bytes.Length
        $s = $req.GetRequestStream(); try { $s.Write($bytes, 0, $bytes.Length) } finally { $s.Dispose() }
    }
    $resp = $req.GetResponse()
    try {
        $rd = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
        try { return $rd.ReadToEnd() } finally { $rd.Dispose() }
    } finally { $resp.Close() }
}
function Get-ThinkingDesktopBase {
    $file = Join-Path $TdRoot 'data\runtime.json'
    $r = Get-Content -LiteralPath $file -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    $p = $r.activePort
    if (($p -isnot [int] -and $p -isnot [long]) -or $p -lt 1 -or $p -gt 65535 -or
        $r.pid -lt 1 -or $null -eq $r.epoch -or $r.epoch -lt 0) { throw 'Invalid runtime.json' }
    $base = "http://127.0.0.1:$p"
    $h = (Invoke-TdLocal "$base/health") | ConvertFrom-Json -ErrorAction Stop
    $now = Get-Content -LiteralPath $file -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    if ($h.ok -ne $true -or $h.activePort -ne $p -or $h.migrationEpoch -ne $r.epoch -or
        $now.pid -ne $r.pid -or $now.activePort -ne $p -or $now.epoch -ne $r.epoch) {
        throw 'Endpoint changed or unavailable'
    }
    return $base
}
$TD_BASE = Get-ThinkingDesktopBase
Invoke-TdLocal "$TD_BASE/version"
```

### 一键运维自检（`npm run doctor`）

在安装目录执行 `npm run doctor`（或 `node scripts/doctor.mjs --json`）即可一次性完成全链路排查，且严格脱敏、**绝不打印任何令牌**：

- 核对 Node >= 22.5、`node:sqlite` 与原生 `node:zlib` zstd 能力；
- 校验 `data/runtime.json` 动态端口并**禁代理直连** `http://127.0.0.1:<activePort>/health`；
- 检查服务、守护（`win/server-supervisor.ps1` / `data/supervisor.stop`）、纯托盘（`ThinkingDesktopTray.exe`）与壁纸进程；
- 核对已探测客户端（含 Windows 自定义盘符如 `E:\kimi` / `E:\KimiData`）与自定义路径有效性；
- 扫描 `logs/server.log` 与 `logs/supervisor.log` 尾部异常。

### 迁移与排查

- **文件不存在或无法解析**。检查服务是否启动、是否选对安装目录，稍后重新打开文件读取。旧版服务可能没有公告。不要自行创建公告，也不要向猜测的端口发送令牌。
- **连接失败或公告不一致**。重新运行 `TD_BASE=$(td_base)` 或 `$TD_BASE = Get-ThinkingDesktopBase`。比对 `GET $TD_BASE/api/runtime/endpoint` 与 `GET $TD_BASE/health` 的 `activePort`、`migrationEpoch` 和 `instanceId`。检查 `migratedAt`、`previousPort` 及 `fallbackReason`。例如 `LISTENER_CLOSED` 表示原监听关闭，`HEALTH_CHECK_FAILED` 表示连续健康检查失败。仍不一致时暂停写入，核对公告中的进程和监听地址。
- **端口占用**。macOS 可运行 `lsof -nP -iTCP:7799 -sTCP:LISTEN`。Windows 可运行 `Get-NetTCPConnection -LocalPort 7799 -State Listen`。再用实际端口重复检查，确认监听进程与 `pid` 相符。不要把其他服务的健康响应当作本机实例的证明。
- **页面断线**。Web 页面通过 SSE 的 `runtime.port_migrated` 事件切换端口，保留原路径、查询串和锚点。自建客户端应先从可信本机端点固定 `instanceId`，校验公告签名并拒绝旧版本。若旧监听已关闭且错过事件，重新读取文件并打开最新控制台地址。
- **工具仍访问旧端口**。MCP、Hook 和 VS Code 可通过 `THINKING_DESKTOP_ROOT` 指定安装根目录。检查并清除过期的 `THINKING_DESKTOP_URL` 或 `thinkingDesktopTools.endpoint` 覆盖值。浏览器扩展首次使用需在扩展页授权读取单个 `data/runtime.json` 文件，权限失效时重新授权。不要授权令牌文件。只读请求可在重新发现后重试，写请求先确认旧请求是否已生效，避免重复。

---

## 第二步：读取本机令牌并探测已安装的 AI 客户端

1. 下文的 bash 示例使用上一步定义的 `td_base`。每次写入前重新发现地址，通过标准输入提供请求头，避免令牌出现在命令行参数中。请关闭 shell 调试跟踪。Windows 在每次写入前调用 `Get-ThinkingDesktopBase`，使用同目录的 `data\.token` 提供请求头，并禁用重定向。
   ```bash
   td_post() {
     local base token
     base=$(td_base) || return 1
     token=$(cat "$TD_ROOT/data/.token") || return 1
     test -n "$token" || return 1
     printf 'x-td-token: %s\n' "$token" | curl --noproxy '*' -fsS -H @- \
       -H 'Content-Type: application/json' --data "$2" "$base$1"
   }
   ```

2. 调用 `/agents?refresh=1` 获取本机 AI 安装探测结果。
   ```bash
   TD_BASE=$(td_base) && curl --noproxy '*' -fsS "$TD_BASE/agents?refresh=1"
   ```
   返回的 `agents` 数组中每项包含：
   - `source`：客户端标识
   - `installed`：`true` 表示本机已检测到该客户端
   - `enabled`：当前是否已绑定启用

---

## 第三步：全量 AI 客户端通道、探查与 Token 确认机制对照表

> **实测状态说明**：
> - **真机实测完备**：DeepSeek Harness、Kimi Desktop、Gemini / Antigravity、ChatGPT / Codex 已经在开发机完成全链路通道、探查与 Token 账本真机验证。
> - **官方/社区协议适配**：Claude Desktop / Claude Code、Xiaomi MiMo Desktop / MiMo Code、智谱清言 / GLM / Z.ai、xAI Grok Bot / Grok Build、豆包（Doubao）、Cursor、Cline、Ollama 均已按官方落盘规范与进程特征完成通道、探测、网页扩展与单价适配；若用户本机安装在非默认目录，可通过 `path` 字段覆盖自动探测路径。

| 客户端 | `source` 标识 | 探测路径（macOS / Windows） | 实时通道机制（`captureText: false`） | Token 消耗确认机制 |
|---|---|---|---|---|
| **DeepSeek Harness** *(真机验证)* | `deepseek-harness` | `~/.dsh`、`~/Library/Application Support/@deepseek-ai/dsh-desktop` | `session*.jsonl.zstd` 结构化截流 + 进程/CPU 兜底 | **L1 精确账单**：`assistant/message.data.usage` |
| **Kimi Desktop** *(真机验证)* | `kimi-desktop` | `/Applications/Kimi.app`、`~/Library/Application Support/kimi-desktop/kimi-agent` / `%LOCALAPPDATA%\Kimi` | `kimi-agent` JSON 状态/上下文快照（开正文后追加 `wire.jsonl`） | **L1 精确账单**：`wire.jsonl` `usage.record`（无 wire 时回退快照估算） |
| **Gemini 普通聊天** *(真机验证)* | `gemini-desktop` | `/Applications/Gemini.app`、`~/Library/Application Support/com.google.GeminiMacOS` | 主进程 CPU 活动度 + `ChatInfo2.store` 零正文元数据实时监听 | **L2 元数据逆向估算**：只读 `ZBYTESIZE` + 上下文模型（不解密正文） |
| **Gemini Antigravity** *(真机验证)* | `antigravity` | `/Applications/Antigravity.app`、`~/.gemini/antigravity/brain` | 600ms 实时尾随 `transcript.jsonl` + 进程/CPU（与 `gemini-desktop` 解耦） | **L1 精确账单**：`PLANNER_RESPONSE` 原生 token 字段 |
| **ChatGPT Desktop** *(真机验证)* | `chatgpt-desktop` | `/Applications/ChatGPT.app`、`~/Library/Application Support/OpenAI` / `%LOCALAPPDATA%\ChatGPT` | 进程守护 + CPU 活动度 + Browser Companion (`chatgpt.com`) | **L3 闭源端**：无本地明文账单，可配合 Browser Companion 或 MCP 上报 |
| **Codex CLI** *(真机验证)* | `codex` | `~/.codex/logs_*.sqlite`、`~/.codex/sessions` | SQLite 仅元数据轮询（不读正文） | **L1 精确账单**：`sessions/**/*.jsonl` `token_count`（自动扣重 cached） |
| **Claude Code** | `anthropic` | `~/.claude/projects` 与 `~/.config/claude/projects`（含 `subagents/`） | 结构化 JSONL 实时尾随（隐私模式仍发工具/精确 token/思考信号）+ Claude Hooks | **L1 精确账单**：`assistant.message.usage`（含 `requestId` 流式去重与子代理统计） |
| **Claude Desktop** | `claude-desktop` | `/Applications/Claude.app`、`~/Library/Application Support/Claude(-3p)` / `%LOCALAPPDATA%\AnthropicClaude` & `%APPDATA%\Claude` | 进程守护 + CPU 活动度 + MCP Server (`claude_desktop_config.json`) + Browser Companion (`claude.ai`) | **L3 闭源端**：桌面端无本地明文账单；推荐一键写入 MCP Server 主动上报 |
| **Xiaomi MiMo** | `mimo-desktop` | `/Applications/MiMo Desktop.app`、`~/Library/Application Support/mimocode`、`~/.mimocode` / `%APPDATA%\mimocode` | 进程守护 + CPU 活动度 + Browser Companion (`aistudio.xiaomimimo.com` / `mimo.xiaomimimo.com`)；开正文后可探针读取 `mimocode` 目录 | **L2 结构化/估算**：扫描 `mimocode` XDG 数据目录 JSONL/JSON（提取 OpenAI 兼容 `usage` 或逆向估算），内置 MiMo-V2.5/V2.6 参考单价 |
| **智谱清言 / GLM** | `glm-desktop` | `/Applications/智谱清言.app`、`ChatGLM.app` / `%LOCALAPPDATA%\Programs\ChatGLM` | 进程守护 + CPU 活动度 + Browser Companion (`chatglm.cn` / `chat.z.ai`) | **L3 闭源端**：独立桌面/网页端无本地账单；若通过 Claude Code / Cline 接 GLM API，自动按 GLM 单价精确记账 |
| **xAI Grok / Grok Build** | `grok-desktop` | `/Applications/Grok(.app\| Bot.app\| Build.app)`、`~/.grok/sessions`、`~/.grok/bin/grok` | `GrokBuildConnector` 实时尾随 `~/.grok/sessions/**/chat_history.jsonl` & `events.jsonl` + 进程/CPU + Browser Companion (`grok.com`) | **L1/L2 精确优先 + 逆向估算**：优先提取 `chat_history.jsonl` 显式 `usage`，缺失时结合 `summary.json` 上下文估算，内置 Grok 4 / 4.1 Fast / 4.3 单价 |
| **豆包（Doubao）** | `doubao-desktop` | `/Applications/Doubao.app`、`~/Library/Application Support/Doubao` / `%LOCALAPPDATA%\Doubao(Work)` | 进程守护 + CPU 活动度 + Browser Companion (`www.doubao.com`) | **L3 闭源端**：独立桌面/网页端无本地账单；若在编码 Agent 中接入火山方舟 Doubao-Seed API，自动按 Doubao-Seed 单价记账 |
| **Cursor / Cline / Ollama** | `cursor` / `cline` / `ollama` | Cursor.app / VS Code `saoudrizwan.claude-dev` / `~/.ollama` | Cursor 进程+MCP；Cline 结构化 `ui_messages.json`（隐私模式仍采精确 token）；Ollama `/api/ps` | Cline **L1 精确账单**；Ollama 本地模型 `$0`；Cursor 推荐配合 MCP / VS Code 扩展 |

---

## 第四步：一键自动绑定已检测到的 AI 客户端

对 `agents` 列表中 `installed === true` 且尚未启用的客户端，逐个调用 `POST $TD_BASE/agents` 启用（服务端会自动重建后台连接器，无需手动重启）：

```bash
td_post /agents '{"source":"<SOURCE_ID>","enabled":true,"captureText":false}'
```

### 关键配置建议
- **Gemini 与 Antigravity 双通道独立配置**：若同时检测到 `gemini-desktop` 与 `antigravity`，**两者一并启用**；两条通道完全隔离、绝不双计。
- **非默认安装路径覆盖**：如果用户的客户端（如 `grok-desktop` 的 `GROK_HOME`、`mimo-desktop` 的 `mimocode` 数据目录、`anthropic` 的自定义配置目录）不在默认路径，可在同一 `POST /agents` 请求中附带 `"path":"/abs/path/to/sessions"` 覆盖探测目录。
- **隐私开关 `captureText`**：
  - 默认传 `false`（安全优先：DeepSeek Harness、Antigravity、Claude Code、Grok Build、Cline 在 `captureText: false` 下仍能实时驱动壁纸并记录精确 Token 账单，不读取对话正文）。
  - 仅在用户明确要求「显示思考文本 / 思考流回溯」时，对本地落盘客户端设为 `captureText: true`。
- **网页版 AI 补充（MiMo / 智谱清言 / Z.ai / Grok / 豆包 / ChatGPT / Gemini / Claude / DeepSeek / Kimi）**：
  - 若用户主要在浏览器使用网页版 AI，提示用户在控制台「系统 · 集成」加载内置的 **Browser Companion（Chrome / Edge MV3 扩展）**，配置只写配对令牌并授权读取端口公告。
- **进阶 MCP / Hooks 联动**：
  - 可调用 `GET $TD_BASE/tools/config` 查看 Thinking Desktop Tools 配置状态；支持一键写入 **Antigravity / Claude Desktop / Cursor MCP** 与 **Claude Code Hooks**（注：Grok Build CLI 会自动兼容读取 `~/.claude.json` 与 `.cursor/mcp.json` 中的 MCP Server）。

---

## 第五步：立即同步近 7 日 Token 用量账本 & 按需设置模式

1. **一键逆向同步近 7 日 Token 账本**（让用户打开控制台即可看到今日 / 本周 / 近 7 日消耗与按客户端明细）：
   ```bash
   td_post /stats/analyze '{"scope":"bound","days":7,"sync":true}'
   ```

2. **按用户偏好可选配置（用户未提则保持默认）**：
   - **切换结算币种（人民币 `CNY` ¥ 或美元 `USD` `$`）**：
     ```bash
     td_post /stats/pricing '{"currency":"CNY","usdToCny":7.25}'
     ```
   - **开启省电模式（仅需要思考文本与 Token 账本、不需要桌面壁纸时）**：
     ```bash
     td_post /wallpaper '{"enabled":false}'
     ```

---

## 第六步：打开控制台并向用户交付配置摘要

1. 重新获取 `TD_BASE`，打开 `$TD_BASE/console`。交付时将变量替换成实际回环地址。
2. **完成后向用户简明汇报**：
   - 当前安装版本号与服务健康状态；
   - 本机自动检测到并已启用的 AI 客户端清单（注明默认仅采集状态与 Token 计量；若检测到纯闭源桌面端如豆包 / 智谱清言 / ChatGPT / Claude Desktop，顺便提示可搭配 Browser Companion 扩展或 MCP Server 补齐网页端与精确用量）；
   - 今日 / 本周 Token 账本同步概况（注明哪些为精确账单 L1、哪些为元数据/上下文估算 L2）；
   - 控制台直达链接 `$TD_BASE/console`。

---

## Quick Reference (English Summary for AI Assistants)

1. Run the official OS installer (`install-online.sh` on macOS / `install-online.ps1` on Windows; set `$env:TD_MODE="ledger"` on Windows for tray-only ledger mode without wallpaper). Windows supports non-admin `HKCU\Run` autostart fallback (`win/server-supervisor.ps1`), prebuilt dual hosts (`ThinkingDesktopWallpaper.exe` + `ThinkingDesktopTray.exe`, SDK-free), and native `node:zlib` zstd.
2. Run `npm run doctor` (or `node scripts/doctor.mjs --json`) to verify `data/runtime.json`, proxy-bypassed `127.0.0.1:<activePort>/health`, supervisor/tray processes, client paths, native zstd/`node:sqlite`, and sanitized log tails (tokens are never printed). Always bypass system proxies for `127.0.0.1` loopback requests.
3. Read the local token from `data/.token` (never print it) and call `GET $TD_BASE/agents?refresh=1`.
4. Built-in preset sources include verified channels (`deepseek-harness`, `kimi-desktop`, `gemini-desktop`, `antigravity`, `chatgpt-desktop`, `codex`) and spec-adapted channels (`anthropic`, `claude-desktop`, `mimo-desktop`, `glm-desktop`, `grok-desktop`, `doubao-desktop`, `cursor`, `cline`, `ollama`).
5. For each detected client with `installed: true`, enable it via `POST $TD_BASE/agents` (`x-td-token` header) with `{"source":"<id>","enabled":true,"captureText":false}` (add `"path"` if sessions live on a custom Windows drive such as `E:\KimiData`; set `captureText: true` only when the user explicitly requests thought text).
6. Sync the 7-day Token Ledger via `POST $TD_BASE/stats/analyze` with `{"scope":"bound","days":7,"sync":true}`, optionally mention Browser Companion for web-only clients, and share `$TD_BASE/console`.
