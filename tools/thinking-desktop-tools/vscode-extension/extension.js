/**
 * Thinking Desktop Tools — VS Code / Cursor / Windsurf 扩展（零外部依赖）
 *
 * - 监听任务（Build/Test）、终端 Shell 执行与调试会话，向本机 /api/v1/events 推送状态信号；
 * - 状态栏快捷切换上报开关、切换壁纸视图、打开控制台；
 * - 优先使用只写作用域令牌 data/.ingest-token，本机离线时静默降级，绝不阻塞编辑器。
 */
"use strict";

const vscode = require("vscode");
const { tokenFor, withEndpoint } = require("./runtime.cjs");

function detectSource(configured) {
  if (configured && configured !== "auto") return configured;
  const app = String(vscode.env.appName || "").toLowerCase();
  if (app.includes("cursor")) return "cursor";
  if (app.includes("windsurf")) return "custom-windsurf";
  if (app.includes("antigravity")) return "gemini-desktop";
  return "custom-vscode";
}

function activeWorkspace() {
  const f = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  return f ? f.name : "";
}

function activate(context) {
  let paused = false;
  const sessionId = `ide-${process.pid}`;

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
  statusBar.command = "thinkingDesktopTools.switchView";
  statusBar.tooltip = "Thinking Desktop Tools：点击切换壁纸视图";

  function cfg() {
    return vscode.workspace.getConfiguration("thinkingDesktopTools");
  }

  function updateBar(state = "idle") {
    const on = cfg().get("enabled", true) && !paused;
    if (!on) {
      statusBar.text = "$(circle-slash) TD Tools";
      statusBar.show();
      return;
    }
    statusBar.text = state === "busy" ? "$(sync~spin) TD Tools" : "$(pulse) TD Tools";
    statusBar.show();
  }

  async function postJson(apiPath, body, { useAdmin = false } = {}) {
    const result = await withEndpoint(cfg().get("endpoint"), 1200, async (target, signal) => {
      const token = useAdmin ? tokenFor(target, false)
        : (String(cfg().get("ingestToken") || "").trim() || tokenFor(target, true));
      if (!token) return { ok: false, status: 403 };
      return fetch(target.origin + apiPath, {
        method: "POST", redirect: "error", signal,
        headers: { "Content-Type": "application/json", "X-TD-Token": token },
        body: JSON.stringify(body),
      });
    });
    return result.ok;
  }

  function push(type, extra = {}) {
    if (!cfg().get("enabled", true) || paused) return;
    const source = detectSource(cfg().get("source", "auto"));
    updateBar(type === "turn_end" || type === "tool_end" ? "idle" : "busy");
    void postJson("/api/v1/events", {
      source,
      sessionId,
      workspace: activeWorkspace(),
      type,
      ttlMs: 180_000,
      ...extra,
    });
  }

  context.subscriptions.push(
    statusBar,
    vscode.tasks.onDidStartTask((e) => {
      push("tool_start", { tool: String(e.execution?.task?.name || "task").slice(0, 40) });
    }),
    vscode.tasks.onDidEndTask((e) => {
      push("tool_end", { tool: String(e.execution?.task?.name || "task").slice(0, 40), ok: true });
    }),
    vscode.debug.onDidStartDebugSession((s) => {
      push("turn_start", { phase: `Debug: ${s.name}` });
    }),
    vscode.debug.onDidTerminateDebugSession(() => {
      push("turn_end");
    }),
    vscode.commands.registerCommand("thinkingDesktopTools.toggle", () => {
      paused = !paused;
      updateBar("idle");
      vscode.window.showInformationMessage(`Thinking Desktop Tools 已${paused ? "暂停上报" : "恢复上报"}`);
    }),
    vscode.commands.registerCommand("thinkingDesktopTools.openConsole", async () => {
      const result = await withEndpoint(cfg().get("endpoint"), 1200, async target => ({
        ok: true, url: target.origin + "/console",
      }));
      if (!result.ok) return vscode.window.showWarningMessage("无法连接 Thinking Desktop，请检查服务和端口公告。");
      vscode.env.openExternal(vscode.Uri.parse(result.url));
    }),
    vscode.commands.registerCommand("thinkingDesktopTools.switchView", async () => {
      const pick = await vscode.window.showQuickPick(
        [
          { label: "综合形态（全部 AI）", agent: "all" },
          { label: "仅当前编辑器", agent: detectSource(cfg().get("source", "auto")) },
          { label: "仅 Gemini / Antigravity", agent: "gemini-desktop" },
          { label: "仅 Claude Code", agent: "anthropic" },
          { label: "仅 Codex", agent: "codex" },
          { label: "打开控制台…", action: "console" },
          { label: paused ? "恢复上报" : "暂停上报", action: "toggle" },
        ],
        { placeHolder: "Thinking Desktop Tools — 选择壁纸视图或操作" },
      );
      if (!pick) return;
      if (pick.action === "console") return vscode.commands.executeCommand("thinkingDesktopTools.openConsole");
      if (pick.action === "toggle") return vscode.commands.executeCommand("thinkingDesktopTools.toggle");
      const ok = await postJson("/view", { agent: pick.agent }, { useAdmin: true });
      if (!ok) vscode.window.showWarningMessage("切换壁纸视图失败：请确认 Thinking Desktop 正在本机运行。");
    }),
  );

  // VS Code 1.93+ 终端 Shell Integration（可选增强）
  if (typeof vscode.window.onDidStartTerminalShellExecution === "function") {
    context.subscriptions.push(
      vscode.window.onDidStartTerminalShellExecution(() => push("tool_start", { tool: "Terminal" })),
      vscode.window.onDidEndTerminalShellExecution((e) => push("tool_end", { tool: "Terminal", ok: e.exitCode === 0 })),
    );
  }

  updateBar("idle");
}

function deactivate() {}

module.exports = { activate, deactivate };
