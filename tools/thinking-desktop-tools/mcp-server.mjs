#!/usr/bin/env node
/**
 * Thinking Desktop Tools — 零依赖本地 MCP Server（stdio JSON-RPC 2.0）
 *
 * 把本机 Thinking Desktop 暴露为标准 MCP Tool 与 Resource，
 * 支持 Antigravity / Claude Code / Claude Desktop / Cursor / Codex / Cline 等任意 MCP 客户端。
 *
 * 启动：node tools/thinking-desktop-tools/mcp-server.mjs
 * 每次调用自动读取 data/runtime.json。可用 THINKING_DESKTOP_ROOT 指定安装目录，
 * THINKING_DESKTOP_URL 指定回环地址，TD_TOKEN 覆盖 data/.token。
 */

import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createTdClient } from "./client.mjs";
import { cleanSource, cleanSession } from "./protocol.mjs";

const TOOL_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(dirname(TOOL_DIR));

function loadVersion() {
  try {
    return JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version || "261228";
  } catch {
    return "261228";
  }
}

export const SERVER_INFO = {
  name: "thinking-desktop-tools",
  version: loadVersion(),
};

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"];

export const TOOLS = [
  {
    name: "td_report_status",
    description:
      "Report the current AI task lifecycle status to Thinking Desktop wallpaper (turn_start, progress, waiting_input, turn_end, or error). Wakes up the desktop ring during work, alerts on waiting_input, and lets the ring ease smoothly into standby on turn_end.",
    inputSchema: {
      type: "object",
      properties: {
        state: {
          type: "string",
          enum: ["turn_start", "progress", "waiting_input", "turn_end", "error"],
          description: "Lifecycle event type.",
        },
        source: {
          type: "string",
          description: "AI client identifier (e.g. gemini-desktop, anthropic, codex, cursor, thinking-desktop-tools).",
        },
        sessionId: {
          type: "string",
          description: "Optional conversation or task ID to isolate concurrent sessions.",
        },
        parentSessionId: {
          type: "string",
          description: "Optional parent session ID when running as a subagent in a multi-agent swarm.",
        },
        role: {
          type: "string",
          description: "Optional agent role label (e.g. coordinator, researcher, coder, verifier).",
        },
        workspace: {
          type: "string",
          description: "Optional short workspace or project name displayed on the thought board.",
        },
        phase: {
          type: "string",
          description: "Short phase label (e.g. 'Analyzing codebase', 'Running tests').",
        },
        percent: {
          type: "number",
          minimum: 0,
          maximum: 100,
          description: "Optional progress percentage (0-100) for state='progress'.",
        },
        summary: {
          type: "string",
          description: "Optional concise summary shown on the ring/board (secrets are auto-redacted).",
        },
        ttlMs: {
          type: "number",
          description: "Optional lease timeout in ms (5000-600000) so the wallpaper auto-releases if the client exits unexpectedly.",
        },
      },
      required: ["state"],
    },
  },
  {
    name: "td_push_thought",
    description:
      "Push a concise reasoning note or milestone output onto the Thinking Desktop wallpaper ring and thought board. API keys and bearer tokens are automatically redacted.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Thought summary or milestone text (2-6000 chars)." },
        kind: { type: "string", enum: ["think", "output"], default: "think" },
        source: { type: "string", description: "AI client identifier." },
        sessionId: { type: "string" },
        workspace: { type: "string" },
      },
      required: ["text"],
    },
  },
  {
    name: "td_report_tool",
    description:
      "Report a tool execution start or completion to Thinking Desktop so tool statistics and busy state stay accurate.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "end"] },
        tool: { type: "string", description: "Tool name (e.g. Bash, Edit, Search)." },
        ok: { type: "boolean", description: "Whether the tool succeeded (for action='end')." },
        source: { type: "string" },
        sessionId: { type: "string" },
      },
      required: ["action", "tool"],
    },
  },
  {
    name: "td_notify",
    description:
      "Send a desktop/wallpaper notification through Thinking Desktop (e.g. long task completed, user approval required, or build error).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short notification title." },
        message: { type: "string", description: "Notification body." },
        level: { type: "string", enum: ["info", "done", "warn", "error"], default: "info" },
        source: { type: "string" },
      },
      required: ["title", "message"],
    },
  },
  {
    name: "td_get_state",
    description:
      "Read live Thinking Desktop state: which local AI clients are currently thinking/busy, active view mode, idle duration, and recent event counts.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "td_query_history",
    description:
      "Search local thought stream history across AI clients stored in Thinking Desktop.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Date in YYYY-MM-DD or 'all' (defaults to today)." },
        source: { type: "string", description: "Optional filter by AI source id." },
        q: { type: "string", description: "Optional keyword to match text or workspace." },
        limit: { type: "number", minimum: 1, maximum: 200, default: 30 },
      },
    },
  },
  {
    name: "td_get_usage",
    description:
      "Read today's and recent multi-day token usage, cache hit rate, and estimated USD cost tracked by Thinking Desktop.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "number", minimum: 1, maximum: 30, default: 7 },
      },
    },
  },
  {
    name: "td_report_usage",
    description:
      "Report token usage and context window metrics for the current AI turn (useful for clients whose local logs do not include token counts, such as Gemini Antigravity).",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "AI client identifier (e.g. gemini-desktop)." },
        model: { type: "string", description: "Model name (e.g. gemini-2.5-pro, claude-3-7-sonnet)." },
        input: { type: "number", minimum: 0 },
        cacheRead: { type: "number", minimum: 0 },
        output: { type: "number", minimum: 0 },
        used: { type: "number", minimum: 0, description: "Current context tokens used." },
        window: { type: "number", minimum: 1, description: "Model context window size." },
      },
      required: ["model"],
    },
  },
  {
    name: "td_set_wall",
    description:
      "Control Thinking Desktop wallpaper presentation: switch active agent view, visual preset, or ring text mode.",
    inputSchema: {
      type: "object",
      properties: {
        view: {
          type: "string",
          description: "'all' for combined multi-AI mode, or a specific agent source id (e.g. 'gemini-desktop').",
        },
        visualPreset: {
          type: "string",
          enum: ["halo", "pulse", "matrix", "ambient"],
        },
        ringText: {
          type: "string",
          enum: ["headline", "full"],
        },
      },
    },
  },
];

export const RESOURCES = [
  {
    uri: "thinking://state",
    name: "Thinking Desktop Live State",
    description: "Real-time status of all local AI clients, active view, and busy/idle telemetry.",
    mimeType: "application/json",
  },
  {
    uri: "thinking://history/today",
    name: "Today's Thought Stream",
    description: "Recent local thought stream entries recorded today across bound AI clients.",
    mimeType: "application/json",
  },
  {
    uri: "thinking://usage/7d",
    name: "7-Day AI Token Usage",
    description: "Daily token usage, cache hit rate, and estimated cost over the last 7 days.",
    mimeType: "application/json",
  },
];

function okText(obj) {
  return {
    content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }],
  };
}

function errText(message) {
  return {
    isError: true,
    content: [{ type: "text", text: String(message) }],
  };
}

function offlineHint(client, r) {
  return `Thinking Desktop local service (${client.baseUrl || "invalid runtime.json"}) is unreachable (${r.error || `HTTP ${r.status}`}). Check data/runtime.json in the Thinking Desktop installation.`;
}

export function createMcpHandler(client = createTdClient()) {
  async function callTool(name, args = {}) {
    const a = args && typeof args === "object" ? args : {};
    const defaultSource = cleanSource(a.source || process.env.TD_TOOL_SOURCE || "thinking-desktop-tools");
    const sessionId = cleanSession(a.sessionId);

    switch (name) {
      case "td_report_status": {
        const type = String(a.state || "").trim().toLowerCase();
        const r = await client.pushEvent({
          source: defaultSource,
          type,
          sessionId,
          parentSessionId: a.parentSessionId,
          role: a.role,
          workspace: a.workspace,
          phase: a.phase,
          percent: a.percent,
          summary: a.summary,
          message: a.summary || a.phase,
          ttlMs: a.ttlMs,
        });
        if (!r.ok) return errText(r.offline ? offlineHint(client, r) : `Failed (${r.status}): ${JSON.stringify(r.data)}`);
        return okText({ ok: true, source: defaultSource, state: type, ...r.data });
      }

      case "td_push_thought": {
        const type = a.kind === "output" ? "output" : "thinking";
        const r = await client.pushEvent({
          source: defaultSource,
          type,
          sessionId,
          workspace: a.workspace,
          text: String(a.text || ""),
        });
        if (!r.ok) return errText(r.offline ? offlineHint(client, r) : `Failed (${r.status}): ${JSON.stringify(r.data)}`);
        return okText({ ok: true, source: defaultSource, kind: a.kind === "output" ? "output" : "think", ...r.data });
      }

      case "td_report_tool": {
        const type = a.action === "end" ? "tool_end" : "tool_start";
        const r = await client.pushEvent({
          source: defaultSource,
          type,
          sessionId,
          tool: String(a.tool || "tool"),
          ok: a.ok !== false,
        });
        if (!r.ok) return errText(r.offline ? offlineHint(client, r) : `Failed (${r.status}): ${JSON.stringify(r.data)}`);
        return okText({ ok: true, source: defaultSource, action: a.action, tool: a.tool, ...r.data });
      }

      case "td_notify": {
        const r = await client.pushEvent({
          source: defaultSource,
          type: "notify",
          level: a.level || "info",
          title: String(a.title || "Thinking Desktop Tools"),
          message: String(a.message || ""),
        });
        if (!r.ok) return errText(r.offline ? offlineHint(client, r) : `Failed (${r.status}): ${JSON.stringify(r.data)}`);
        return okText({ ok: true, notified: true, source: defaultSource });
      }

      case "td_get_state": {
        const r = await client.get("/state");
        if (!r.ok) return errText(r.offline ? offlineHint(client, r) : `Failed (${r.status})`);
        const s = r.data || {};
        return okText({
          view: s.view || "all",
          idleMs: s.idleMs ?? null,
          ratePerMin: s.ratePerMin ?? 0,
          bySource: s.bySource || {},
          waitingInputs: s.waitingInputs || [],
          activeSessions: s.activeSessions || [],
          agents: (s.agents || []).map((x) => ({
            source: x.source,
            name: x.name,
            enabled: x.enabled,
            running: x.running,
            thinking: x.thinking,
            busy: x.busy,
            events: x.events,
            agoMs: x.agoMs,
          })),
        });
      }

      case "td_query_history": {
        const params = new URLSearchParams();
        if (a.date) params.set("date", String(a.date));
        if (a.source) params.set("source", String(a.source));
        if (a.q) params.set("q", String(a.q));
        params.set("limit", String(Math.min(200, Math.max(1, Number(a.limit) || 30))));
        const r = await client.get(`/texts/history?${params.toString()}`);
        if (!r.ok) return errText(r.offline ? offlineHint(client, r) : `Failed (${r.status})`);
        return okText(r.data);
      }

      case "td_get_usage": {
        const days = Math.min(30, Math.max(1, Number(a.days) || 7));
        const r = await client.get(`/stats/history?days=${days}`);
        if (!r.ok) return errText(r.offline ? offlineHint(client, r) : `Failed (${r.status})`);
        return okText(r.data);
      }

      case "td_report_usage": {
        const r = await client.pushEvent({
          source: defaultSource,
          type: "token",
          sessionId,
          model: String(a.model || "unknown"),
          input: a.input,
          cacheRead: a.cacheRead,
          output: a.output,
          used: a.used,
          window: a.window,
        });
        if (!r.ok) return errText(r.offline ? offlineHint(client, r) : `Failed (${r.status}): ${JSON.stringify(r.data)}`);
        return okText({ ok: true, source: defaultSource, model: a.model, ...r.data });
      }

      case "td_set_wall": {
        const applied = {};
        if (a.view !== undefined) {
          const r = await client.post("/view", { agent: String(a.view || "all") });
          if (!r.ok) return errText(r.offline ? offlineHint(client, r) : `Failed to set view (${r.status})`);
          applied.view = r.data?.view ?? a.view;
        }
        const uiPatch = {};
        if (a.visualPreset) uiPatch.visualPreset = a.visualPreset;
        if (a.ringText) uiPatch.ringText = a.ringText;
        if (Object.keys(uiPatch).length > 0) {
          const r = await client.post("/ui", uiPatch);
          if (!r.ok) return errText(r.offline ? offlineHint(client, r) : `Failed to update UI (${r.status})`);
          Object.assign(applied, uiPatch);
        }
        if (Object.keys(applied).length === 0) {
          return errText("Specify at least one of: view, visualPreset, ringText.");
        }
        return okText({ ok: true, applied });
      }

      default:
        return errText(`Unknown tool: ${name}`);
    }
  }

  async function readResource(uri) {
    if (uri === "thinking://state") {
      const r = await client.get("/state");
      if (!r.ok) throw new Error(r.offline ? offlineHint(client, r) : `HTTP ${r.status}`);
      return [{ uri, mimeType: "application/json", text: JSON.stringify(r.data, null, 2) }];
    }
    if (uri === "thinking://history/today") {
      const r = await client.get("/texts/history?limit=50");
      if (!r.ok) throw new Error(r.offline ? offlineHint(client, r) : `HTTP ${r.status}`);
      return [{ uri, mimeType: "application/json", text: JSON.stringify(r.data, null, 2) }];
    }
    if (uri === "thinking://usage/7d") {
      const r = await client.get("/stats/history?days=7");
      if (!r.ok) throw new Error(r.offline ? offlineHint(client, r) : `HTTP ${r.status}`);
      return [{ uri, mimeType: "application/json", text: JSON.stringify(r.data, null, 2) }];
    }
    throw new Error(`Unknown resource URI: ${uri}`);
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return null;
    const { id, method, params } = msg;
    const hasId = id !== undefined && id !== null;

    const reply = (result) => (hasId ? { jsonrpc: "2.0", id, result } : null);
    const fail = (code, message) => (hasId ? { jsonrpc: "2.0", id, error: { code, message } } : null);

    try {
      switch (method) {
        case "initialize": {
          const requested = String(params?.protocolVersion || "");
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0];
          return reply({
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: SERVER_INFO,
            instructions:
              "Use Thinking Desktop Tools to report task lifecycle stages (turn_start / progress / waiting_input / turn_end), push concise reasoning notes, query cross-client thought history and token usage, or switch wallpaper modes.",
          });
        }
        case "notifications/initialized":
        case "notifications/cancelled":
          return null;
        case "ping":
          return reply({});
        case "tools/list":
          return reply({ tools: TOOLS });
        case "tools/call": {
          const name = String(params?.name || "");
          const result = await callTool(name, params?.arguments || {});
          return reply(result);
        }
        case "resources/list":
          return reply({ resources: RESOURCES });
        case "resources/read": {
          const uri = String(params?.uri || "");
          const contents = await readResource(uri);
          return reply({ contents });
        }
        default:
          return fail(-32601, `Method not found: ${method}`);
      }
    } catch (err) {
      return fail(-32603, String(err?.message || err));
    }
  }

  return { handleMessage };
}

function startStdioServer() {
  const handler = createMcpHandler();
  let buf = "";

  const write = (obj) => {
    if (!obj) return;
    process.stdout.write(JSON.stringify(obj) + "\n");
  };

  const processLine = async (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const resp = await handler.handleMessage(msg);
    if (resp) write(resp);
  };

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    // 同时兼容标准换行分隔 JSON 与 LSP Content-Length 帧头
    while (buf.length > 0) {
      if (buf.startsWith("Content-Length:")) {
        const sep = buf.indexOf("\r\n\r\n");
        if (sep < 0) break;
        const header = buf.slice(0, sep);
        const m = header.match(/Content-Length:\s*(\d+)/i);
        const len = m ? Number(m[1]) : 0;
        const bodyStart = sep + 4;
        if (Buffer.byteLength(buf.slice(bodyStart), "utf8") < len) break;
        const body = Buffer.from(buf.slice(bodyStart), "utf8").subarray(0, len).toString("utf8");
        buf = Buffer.from(buf.slice(bodyStart), "utf8").subarray(len).toString("utf8");
        void processLine(body);
        continue;
      }
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      void processLine(line);
    }
  });
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}
if (isDirectRun()) {
  startStdioServer();
}
