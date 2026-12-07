/**
 * Thinking Desktop Tools — VS Code / Cursor / Windsurf 扩展（零外部依赖）
 *
 * - 监听任务（Build/Test）、终端 Shell 执行与调试会话，向本机 http://127.0.0.1:7799/api/v1/events 推送状态信号；
 * - 状态栏快捷切换上报开关、切换壁纸视图、打开控制台；
 * - 优先使用只写作用域令牌 data/.ingest-token，本机离线时静默降级，绝不阻塞编辑器。
 */
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const vscode = require("vscode");

function readLocalToken(filename) {
  const candidates = [
    path.join(os.homedir(), "Applications", "Thinking Desktop", "data", filename),
    path.join("/Applications", "Thinking Desktop", "data", filename),
  ];
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, "Thinking Desktop", "data", filename));
  }
  for (const p of candidates) {
    try {
      const v = fs.readFileSync(p, "utf8").trim();
      if (v) return v;
    } catch { /* ignore */ }
  }
  return "";
}

function safeBaseUrl(raw) {
  try {
    const u = new URL(String(raw || "http://127.0.0.1:7799").trim());
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]") {
      return u.origin;
    }
  } catch { /* ignore */ }
  return "http://127.0.0.1:7799";
}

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
    const base = safeBaseUrl(cfg().get("endpoint"));
    const token = useAdmin
      ? readLocalToken(".token")
      : (String(cfg().get("ingestToken") || "").trim() || readLocalToken(".ingest-token") || readLocalToken(".token"));
    if (!token) return false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1200);
    try {
      const res = await fetch(`${base}${apiPath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-TD-Token": token },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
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
    vscode.commands.registerCommand("thinkingDesktopTools.openConsole", () => {
      const base = safeBaseUrl(cfg().get("endpoint"));
      vscode.env.openExternal(vscode.Uri.parse(`${base}/console`));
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
