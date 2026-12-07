---
name: thinking-desktop-tools
description: Control and stream live AI task status, progress, thought summaries, and alerts to the local Thinking Desktop wallpaper via the thinking-desktop-tools MCP server. Use when running multi-step tasks, pausing for user approval, querying cross-client thought history, or adjusting the desktop wallpaper view.
---

# Thinking Desktop Tools

Use the `thinking-desktop-tools` MCP server to keep the user's live desktop wallpaper synchronized with your work, without spamming or leaking secrets.

## When to Call Which Tool

1. **Start of a non-trivial task** → `td_report_status({ state: "turn_start", source, workspace, phase })`
   - Set `source` to your client id (e.g. `gemini-desktop`, `anthropic`, `codex`, `cursor`).
   - Pass a short `phase` (e.g. `"Analyzing architecture"`).
2. **Meaningful milestone or progress change** → `td_report_status({ state: "progress", percent, phase, summary })` or `td_push_thought({ text, kind: "think" })`
   - Keep summaries concise (1–2 sentences). Never include passwords, API keys, or private tokens (the server also auto-redacts common secret patterns).
   - Do not call on every trivial file read; report once per logical stage.
3. **Need user input or permission** → `td_report_status({ state: "waiting_input", phase, summary })`
   - Immediately highlights the desktop alert so the user notices even when working in another window.
4. **Task completed or blocked** → `td_report_status({ state: "turn_end", summary })` (or `state: "error"` on failure)
   - Always send `turn_end` when finishing so the wallpaper eases smoothly into zero-rAF standby.
5. **Cross-client awareness & recall**:
   - Call `td_get_state` to check whether other local AI clients are currently busy before launching heavy builds/tests.
   - Call `td_query_history` to look up recent reasoning notes from another AI client on this machine.
   - Call `td_get_usage` when the user asks about today's or 7-day token spend.
6. **Wallpaper control**:
   - Call `td_set_wall` only when the user asks to switch view (`all` / specific agent), visual preset (`halo` / `pulse` / `matrix` / `ambient`), or ring text mode (`headline` / `full`).
