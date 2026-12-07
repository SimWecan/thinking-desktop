#!/usr/bin/env node
/**
 * Thinking Desktop Tools — 超轻量生命周期 Hook CLI（<30ms，超时 300ms 自动静默退出）
 *
 * 模式 1（Claude Code / Gemini CLI / Codex Hooks）：从 stdin 读取标准 Hook JSON 自动映射上报：
 *   echo '{"hook_event_name":"UserPromptSubmit","session_id":"s1","cwd":"/repo/app"}' | node hook.mjs
 *
 * 模式 2（CLI 参数，任意脚本/Agent 调用）：
 *   node hook.mjs --source my-agent --event turn_start --phase "Running tests"
 *   node hook.mjs --source my-agent --event progress --percent 60 --summary "Build green"
 *   node hook.mjs --source my-agent --event turn_end
 *
 * 原则：优先使用只写作用域令牌 data/.ingest-token；若本机 Thinking Desktop 未启动或超时，静默退出 0，绝不拖慢宿主 AI。
 */

import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createTdClient } from "./client.mjs";
import { cleanSource, cleanSession } from "./protocol.mjs";

export function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      opts[key] = next;
      i++;
    } else {
      opts[key] = true;
    }
  }
  return opts;
}

/** 将 Claude Code / Gemini CLI / 通用 Hook JSON 载荷转换为 v1 事件对象 */
export function mapHookPayload(payload, cliOpts = {}) {
  const p = payload && typeof payload === "object" ? payload : {};
  const source = cleanSource(
    cliOpts.source || p.source || (p.transcript_path?.includes(".claude") ? "anthropic" : "") || "anthropic",
  );
  const sessionId = cleanSession(cliOpts.session || p.session_id || p.sessionId || "default");
  const cwd = cliOpts.workspace || p.cwd || "";
  const workspace = cwd ? basename(String(cwd).replace(/[/\\]+$/, "")) : "";

  if (cliOpts.event) {
    return {
      source,
      sessionId,
      workspace,
      type: String(cliOpts.event),
      tool: cliOpts.tool,
      phase: cliOpts.phase,
      percent: cliOpts.percent !== undefined ? Number(cliOpts.percent) : undefined,
      summary: cliOpts.summary,
      text: cliOpts.text,
      title: cliOpts.title,
      message: cliOpts.message,
      ok: cliOpts.ok !== "false",
    };
  }

  const evName = String(p.hook_event_name || p.event || "").trim();
  switch (evName) {
    case "UserPromptSubmit":
    case "SessionStart":
      return { source, sessionId, workspace, type: "turn_start", phase: "Working" };
    case "PreToolUse":
      return { source, sessionId, workspace, type: "tool_start", tool: String(p.tool_name || p.tool || "tool") };
    case "PostToolUse":
      return {
        source,
        sessionId,
        workspace,
        type: "tool_end",
        tool: String(p.tool_name || p.tool || "tool"),
        ok: p.is_error !== true && p.ok !== false,
      };
    case "Notification":
      return {
        source,
        sessionId,
        workspace,
        type: p.notification_type === "permission_prompt" ? "waiting_input" : "notify",
        title: String(p.title || "AI Client"),
        message: String(p.message || "Notification"),
      };
    case "Stop":
    case "SubagentStop":
    case "SessionEnd":
      return { source, sessionId, workspace, type: "turn_end" };
    default:
      return null;
  }
}

async function readStdinQuick(maxWaitMs = 60) {
  if (process.stdin.isTTY) return "";
  return await new Promise((resolve) => {
    let data = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(data);
    };
    const timer = setTimeout(finish, maxWaitMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { data += c; });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

async function main() {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  let stdinObj = null;
  if (!cliOpts.event) {
    const raw = (await readStdinQuick()).trim();
    if (raw) {
      try { stdinObj = JSON.parse(raw); } catch { /* ignore invalid stdin */ }
    }
  }
  const ev = mapHookPayload(stdinObj, cliOpts);
  if (!ev) return;

  const client = createTdClient({ preferIngest: true, timeoutMs: 300 });
  await client.pushEvent(ev, { timeout: 300 });
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}
if (isDirectRun() && !process.env.TD_HOOK_NO_AUTORUN) {
  main().catch(() => {}).finally(() => process.exit(0));
}
