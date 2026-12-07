/**
 * routes/events.mjs — Thinking Desktop Tools 标准化推送协议与接入配置接口
 *
 * - POST /api/v1/events ：支持单条或批量（≤50）标准化事件推送，含敏感信息脱敏与会话租约超时自清理
 * - GET  /tools/config  ：返回控制台一键复制所需的 MCP Server / Claude Code Hooks / Skill 路径配置
 */
import { join } from "node:path";
import { normalizeV1Event } from "../../tools/thinking-desktop-tools/protocol.mjs";
import { detectClientTargets, applyClientTarget } from "../../tools/thinking-desktop-tools/installer.mjs";
import { VENDOR_PRESETS } from "../agents.mjs";

const MAX_BATCH = 50;
const EXT_ORIGIN_RE = /^(?:chrome-extension|moz-extension):\/\/[a-z0-9-]+$/i;

function extCorsHeaders(req) {
  const origin = String(req?.headers?.origin || "");
  if (!EXT_ORIGIN_RE.test(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-TD-Token",
    "Vary": "Origin",
  };
}

export function register(router, ctx) {
  const { store, root } = ctx;
  const leases = new Map();        // `${source}:${sessionId}` -> timeoutHandle
  const activePlugins = new Map(); // source -> { source, events, lastAt, lastType }
  ctx.activePlugins = activePlugins;

  // 浏览器扩展预检请求（仅允许 chrome-extension / moz-extension）
  router.add("OPTIONS", "/api/v1/events", ({ req, res }) => {
    const cors = extCorsHeaders(req);
    if (!cors["Access-Control-Allow-Origin"]) {
      res.writeHead(403).end("forbidden origin");
      return;
    }
    res.writeHead(204, cors).end();
  });

  function clearLease(key) {
    const t = leases.get(key);
    if (t) { clearTimeout(t); leases.delete(key); }
  }

  function scheduleLease(source, sessionId, ms) {
    const key = `${source}:${sessionId}`;
    clearLease(key);
    if (!ms || ms <= 0) return;
    const t = setTimeout(() => {
      leases.delete(key);
      store.pushEvent({
        source,
        type: "status",
        ts: Date.now(),
        session: sessionId,
        payload: { running: 0, sessionId, reason: "lease expired" },
      });
    }, ms);
    t.unref?.();
    leases.set(key, t);
  }

  router.add("POST", "/api/v1/events", async ({ req, res, readJson, query }) => {
    const cors = extCorsHeaders(req);
    const body = await readJson();
    if (!body || typeof body !== "object") {
      res.writeHead(400, { "Content-Type": "application/json", ...cors });
      res.end(JSON.stringify({ ok: false, error: "invalid json body" }));
      return;
    }

    const items = Array.isArray(body.events) ? body.events : [body];
    if (items.length === 0 || items.length > MAX_BATCH) {
      res.writeHead(400, { "Content-Type": "application/json", ...cors });
      res.end(JSON.stringify({ ok: false, error: `events count must be 1..${MAX_BATCH}` }));
      return;
    }

    const isTest = query.has("test");
    let accepted = 0;
    let emitted = 0;
    const errors = [];

    for (let i = 0; i < items.length; i++) {
      const norm = normalizeV1Event(items[i]);
      if (!norm.ok) {
        errors.push({ index: i, error: norm.error });
        continue;
      }
      accepted++;
      for (const ev of norm.events) {
        store.pushEvent({ ...ev, __test: isTest });
        emitted++;
      }

      const leaseKey = `${norm.source}:${norm.sessionId}`;
      if (norm.type === "turn_end" || norm.type === "error") {
        clearLease(leaseKey);
      } else if (norm.leaseMs > 0) {
        scheduleLease(norm.source, norm.sessionId, norm.leaseMs);
      } else if (norm.type === "turn_start" || norm.type === "waiting_input") {
        // 默认 5 分钟防卡死租约：插件进程异常崩溃也不会让壁纸永久 busy 或卡在待确认态
        scheduleLease(norm.source, norm.sessionId, 5 * 60_000);
      }

      if (!isTest) {
        store.markStructuredChannel?.(norm.source, "tools-push", Date.now());
      }
      const stat = activePlugins.get(norm.source) || { source: norm.source, events: 0, lastAt: 0, lastType: null };
      stat.events += 1;
      stat.lastAt = Date.now();
      stat.lastType = norm.type;
      activePlugins.set(norm.source, stat);
    }

    const ok = accepted > 0 && errors.length === 0;
    res.writeHead(accepted > 0 ? 200 : 400, { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors });
    res.end(JSON.stringify({ ok, accepted, emitted, errors }));
  });

  // 控制台手动忽略 waiting_input 提醒（受主令牌保护）
  router.add("POST", "/api/v1/waiting/dismiss", async ({ res, readJson }) => {
    const m = await readJson() || {};
    const source = String(m.source || "").trim();
    const sessionId = String(m.sessionId || "").trim();
    const out = store.dismissWaiting?.({ source, sessionId }) || { dismissed: 0 };
    if (source && sessionId) clearLease(`${source}:${sessionId}`);
    else if (!source && !sessionId) {
      for (const k of [...leases.keys()]) clearLease(k);
    }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, ...out }));
  });

  // 控制台一键合并写入 / 卸载主流 AI 客户端 MCP & Hooks 配置（受主令牌保护，写前自动生成 .td.bak 备份）
  router.add("POST", "/tools/install", async ({ res, readJson }) => {
    const m = await readJson() || {};
    const toolsDir = join(root, "tools", "thinking-desktop-tools");
    const result = applyClientTarget({
      targetId: String(m.target || "").trim(),
      action: m.action === "uninstall" ? "uninstall" : "install",
      nodeBin: process.execPath,
      mcpScript: join(toolsDir, "mcp-server.mjs"),
      hookScript: join(toolsDir, "hook.mjs"),
    });
    res.writeHead(result.status || (result.ok ? 200 : 400), { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(result));
  });

  // 控制台签发只写扩展配对令牌（受主令牌 td_token 保护，严禁通过只读 GET 泄露）
  router.add("POST", "/tools/pairing-token", ({ res }) => {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({
      ok: true,
      scope: "ingest-only",
      endpoint: "http://127.0.0.1:7799/api/v1/events",
      ingestToken: ctx.ingestToken || "",
    }));
  });

  router.add("GET", "/tools/config", ({ res }) => {
    const toolsDir = join(root, "tools", "thinking-desktop-tools");
    const mcpScript = join(toolsDir, "mcp-server.mjs");
    const hookScript = join(toolsDir, "hook.mjs");
    const skillPath = join(toolsDir, "skill", "SKILL.md");
    const browserExtensionDir = join(toolsDir, "browser-extension");
    const vscodeExtensionDir = join(toolsDir, "vscode-extension");
    const nodeBin = process.execPath;

    const mcpConfig = {
      mcpServers: {
        "thinking-desktop-tools": {
          command: nodeBin,
          args: [mcpScript],
        },
      },
    };

    const hookCmd = `"${nodeBin}" "${hookScript}"`;
    const claudeHooks = {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: hookCmd }] }],
        PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCmd }] }],
        PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCmd }] }],
        Stop: [{ hooks: [{ type: "command", command: hookCmd }] }],
      },
    };

    const bindings = ctx.agents?.bindings || {};
    const unregisteredPlugins = [...activePlugins.values()].filter((p) => {
      if (p.source === "thinking-desktop-tools") return false;
      if (VENDOR_PRESETS[p.source]) return bindings[p.source]?.enabled !== true;
      return !bindings[p.source] || bindings[p.source]?.enabled !== true;
    });

    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({
      ok: true,
      name: "thinking-desktop-tools",
      version: ctx.version,
      apiEndpoint: "http://127.0.0.1:7799/api/v1/events",
      mcpScript,
      hookScript,
      skillPath,
      browserExtensionDir,
      vscodeExtensionDir,
      mcpConfig,
      claudeHooks,
      activePlugins: [...activePlugins.values()],
      unregisteredPlugins,
      targets: detectClientTargets(),
    }));
  });
}
