# Thinking Desktop Tools

**Thinking Desktop Tools** 是 Thinking Desktop 的官方 AI 客户端插件与工具套件（零第三方依赖），包含：

- **`mcp-server.mjs`**：标准 MCP Server（`stdio` JSON-RPC 2.0），提供 8 个 Tool 与 3 个 Resource。
- **`hook.mjs`**：超轻量生命周期 Hook CLI（单次 <30ms、超时 300ms 静默退出），适配 Claude Code / Gemini CLI / 任意脚本。
- **`skill/SKILL.md`**：标准 Agent Skill，教 AI 在长任务阶段切换、等待审批、跨客户端回溯时自动使用本工具。
- **`browser-extension/`**：Chrome / Edge / Arc Manifest V3 浏览器扩展（监听网页版 ChatGPT / Gemini / Claude / DeepSeek / Kimi / Perplexity，默认仅信号、按站勾选、令牌配对）。
- **`vscode-extension/`**：VS Code / Cursor / Windsurf 扩展（同步构建/测试任务、终端命令与调试会话，状态栏快捷切换壁纸视图）。
- **`POST /api/v1/events`**：标准化事件推送 API（支持单条/批量、自动脱敏敏感凭证、会话租约防卡死、只写作用域令牌 `data/.ingest-token`）。

---

## 1. MCP Server 接入（Antigravity / Claude Desktop / Cursor / Cline / Codex）

打开 Thinking Desktop 控制台 → **「系统 · 集成」→「Thinking Desktop Tools」** 点击一键复制，或手动加入客户端的 `mcpServers` 配置：

```json
{
  "mcpServers": {
    "thinking-desktop-tools": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/Users/<你的用户名>/Applications/Thinking Desktop/tools/thinking-desktop-tools/mcp-server.mjs"]
    }
  }
}
```

### 暴露的 MCP Tools（8 个）
| Tool | 说明 |
| :--- | :--- |
| `td_report_status` | 上报任务生命周期（`turn_start` / `progress` / `waiting_input` / `turn_end` / `error`） |
| `td_push_thought` | 推送结构化思考摘要或阶段结论上墙（自动脱敏 API Key / Bearer Token） |
| `td_report_tool` | 上报工具调用开始/结束，补全工具分布统计 |
| `td_notify` | 触发桌面/壁纸提醒（任务完成、待确认、异常告警） |
| `td_get_state` | 读取本机所有 AI 客户端的实时工作/忙碌/空闲状态 |
| `td_query_history` | 跨客户端检索当日或历史思考流 |
| `td_get_usage` | 查询今日与近 7 日 Token 用量、缓存命中率与估算费用 |
| `td_set_wall` | 切换壁纸视图形态、视觉预设或环带文本模式 |

### 暴露的 MCP Resources（3 个）
- `thinking://state` — 本机 AI 实时状态快照
- `thinking://history/today` — 今日跨客户端思考流
- `thinking://usage/7d` — 近 7 日 Token 与费用统计

---

## 2. Claude Code 生命周期 Hooks（零模型消耗，100% 精准触发）

将控制台生成的 `hooks` 片段合并到 `~/.claude/settings.json`，即可在每次提问、工具调用前后与回答结束时自动驱动壁纸。

---

## 3. 安全与隐私边界
- 仅监听回环地址 `127.0.0.1:7799`，拒绝非回环主机与跨站 Origin。
- `hook.mjs` 默认使用只写作用域令牌 `data/.ingest-token`（仅能向 `/api/v1/events` 上报，无权调用重启、改配置、读历史等管理接口）。
- 所有通过 Tools 推送的思考与通知正文都会自动擦除 `sk-*`、`AIza*`、`ghp_*`、`Bearer *` 等常见密钥模式。
