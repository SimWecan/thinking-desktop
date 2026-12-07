/**
 * Thinking Desktop Tools 单元测试：
 * - protocol.mjs：v1 事件归一化与敏感凭证脱敏
 * - security.mjs：只写作用域令牌 data/.ingest-token 隔离校验
 * - routes/events.mjs：POST /api/v1/events（单条/批量/租约）与 GET /tools/config
 * - mcp-server.mjs：8 个 Tools + 3 个 Resources + 真实 stdio JSON-RPC 2.0 握手
 * - hook.mjs：Claude Code / CLI 生命周期 Hook 映射
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { scrubSecrets, normalizeV1Event } from "../tools/thinking-desktop-tools/protocol.mjs";
import { createMcpHandler, SERVER_INFO, TOOLS, RESOURCES } from "../tools/thinking-desktop-tools/mcp-server.mjs";
import { parseCliArgs, mapHookPayload } from "../tools/thinking-desktop-tools/hook.mjs";
import { createSecurity } from "../server/core/security.mjs";
import { createRouter } from "../server/core/http.mjs";
import { createStore } from "../server/core/store.mjs";
import { AgentRegistry } from "../server/agents.mjs";
import * as routeEvents from "../server/routes/events.mjs";
import * as routeState from "../server/routes/state.mjs";
import * as routeTexts from "../server/routes/texts.mjs";
import * as routeStats from "../server/routes/stats.mjs";
import * as routeAgents from "../server/routes/agents.mjs";
import * as routeUi from "../server/routes/ui.mjs";

function makeReq(method, url, body = null) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: "127.0.0.1:7799" };
  queueMicrotask(() => {
    if (body !== null) req.emit("data", Buffer.from(typeof body === "string" ? body : JSON.stringify(body)));
    req.emit("end");
  });
  return req;
}

function makeRes() {
  const out = { status: 0, headers: {}, body: "" };
  return {
    out,
    writeHead(code, headers = {}) { out.status = code; out.headers = headers; return this; },
    end(body = "") { out.body = String(body || ""); return this; },
  };
}

test("scrubSecrets & normalizeV1Event：覆盖全部事件类型并自动脱敏密钥", () => {
  const scrubbed = scrubSecrets("key=sk-proj-abcdef12345678901234 Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 AIzaSyD123456789012345678901");
  assert.equal(scrubbed.includes("sk-proj-"), false);
  assert.equal(scrubbed.includes("eyJhbGci"), false);
  assert.equal(scrubbed.includes("AIzaSyD"), false);
  assert.ok(scrubbed.includes("[REDACTED]"));

  const tStart = normalizeV1Event({ source: "Cursor", type: "turn_start", sessionId: "s1", workspace: "app", phase: "Indexing" });
  assert.equal(tStart.ok, true);
  assert.equal(tStart.source, "cursor");
  assert.equal(tStart.events[0].type, "status");
  assert.equal(tStart.events[0].payload.running, 1);

  const prog = normalizeV1Event({ source: "codex", type: "progress", percent: 75, phase: "Testing", summary: "Running suites" });
  assert.equal(prog.ok, true);
  assert.equal(prog.events.length, 2);
  assert.equal(prog.events[1].payload.text, "[75%] Running suites");

  const wait = normalizeV1Event({ source: "anthropic", type: "waiting_input", message: "Approve rm command?" });
  assert.equal(wait.ok, true);
  assert.ok(wait.events.some((e) => e.type === "notify" && e.payload.level === "warn"));

  const bad = normalizeV1Event({ type: "nonexistent" });
  assert.equal(bad.ok, false);
});

test("security.mjs：只写作用域令牌 .ingest-token 仅放行 /api/v1/events 与 /ingest，拦截管理接口", () => {
  const root = mkdtempSync(join(tmpdir(), "td-scope-"));
  try {
    const sec = createSecurity({ root });
    const ingestToken = readFileSync(join(root, "data", ".ingest-token"), "utf8").trim();
    assert.ok(ingestToken.length >= 16);

    for (const allowed of ["/api/v1/events", "/ingest"]) {
      const res = makeRes();
      const blocked = sec.guard(
        { headers: { host: "127.0.0.1:7799", "x-td-token": ingestToken } },
        res,
        { method: "POST", pathname: allowed, searchParams: new URLSearchParams() },
      );
      assert.equal(blocked, null, `ingest token 应放行 ${allowed}`);
    }

    for (const forbidden of ["/ui", "/restart", "/agents", "/open-url", "/update/download"]) {
      const res = makeRes();
      const blocked = sec.guard(
        { headers: { host: "127.0.0.1:7799", "x-td-token": ingestToken } },
        res,
        { method: "POST", pathname: forbidden, searchParams: new URLSearchParams() },
      );
      assert.ok(blocked, `ingest token 必须拦截管理接口 ${forbidden}`);
      blocked();
      assert.equal(res.out.status, 403);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("routes/events.mjs + MCP Handler：8 个 Tools 与 3 个 Resources 全流程端到端验证", async () => {
  const root = mkdtempSync(join(tmpdir(), "td-tools-"));
  try {
    const store = createStore({ root, fs });
    const agents = new AgentRegistry(root);
    const router = createRouter();
    let uiState = { visualPreset: "halo", ringText: "headline" };
    const ctx = {
      root,
      fs,
      version: "261207",
      store,
      agents,
      connectors: [],
      hub: { broadcast() {} },
      ui: { get: () => uiState, set(n) { uiState = { ...uiState, ...n }; } },
    };
    for (const r of [routeEvents, routeState, routeTexts, routeStats, routeAgents, routeUi]) {
      r.register(router, ctx);
    }

    // 用内存路由器构造 MCP 客户端，避免测试依赖端口监听
    const dispatchClient = {
      baseUrl: "http://127.0.0.1:7799",
      async request(method, path, body) {
        const res = makeRes();
        await router.dispatch(makeReq(method, path, body ?? null), res);
        let data = null;
        try { data = res.out.body ? JSON.parse(res.out.body) : null; } catch { data = res.out.body; }
        return { ok: res.out.status >= 200 && res.out.status < 300, status: res.out.status, data };
      },
      get(path) { return this.request("GET", path); },
      post(path, body) { return this.request("POST", path, body); },
      pushEvent(ev) { return this.request("POST", "/api/v1/events", ev); },
    };

    const mcp = createMcpHandler(dispatchClient);

    // 1. initialize / tools/list / resources/list
    const init = await mcp.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    assert.equal(init.result.serverInfo.name, "thinking-desktop-tools");
    const tList = await mcp.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(tList.result.tools.length, TOOLS.length);
    const rList = await mcp.handleMessage({ jsonrpc: "2.0", id: 3, method: "resources/list" });
    assert.equal(rList.result.resources.length, RESOURCES.length);

    // 2. 依次调用写入/控制/查询 Tools
    const c1 = await mcp.handleMessage({
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "td_report_status", arguments: { state: "turn_start", source: "gemini-desktop", workspace: "ThinkingDesktop", phase: "Designing tools" } },
    });
    assert.equal(c1.result.isError, undefined);

    const c2 = await mcp.handleMessage({
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "td_push_thought", arguments: { source: "gemini-desktop", text: "验证 token sk-proj-1234567890abcdefghij 自动脱敏", workspace: "ThinkingDesktop" } },
    });
    assert.equal(c2.result.isError, undefined);

    const c3 = await mcp.handleMessage({
      jsonrpc: "2.0", id: 6, method: "tools/call",
      params: { name: "td_report_tool", arguments: { action: "start", tool: "run_command", source: "gemini-desktop" } },
    });
    assert.equal(c3.result.isError, undefined);

    const c4 = await mcp.handleMessage({
      jsonrpc: "2.0", id: 7, method: "tools/call",
      params: { name: "td_set_wall", arguments: { view: "gemini-desktop", visualPreset: "matrix", ringText: "full" } },
    });
    assert.equal(c4.result.isError, undefined);
    assert.equal(agents.view, "gemini-desktop");
    assert.equal(uiState.visualPreset, "matrix");

    const c5 = await mcp.handleMessage({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "td_get_state", arguments: {} } });
    const stObj = JSON.parse(c5.result.content[0].text);
    assert.equal(stObj.view, "gemini-desktop");

    // 确认历史落盘且密钥已脱敏
    store.flushOnExit();
    const c6 = await mcp.handleMessage({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "td_query_history", arguments: { q: "脱敏" } } });
    const histObj = JSON.parse(c6.result.content[0].text);
    assert.ok(histObj.items.length >= 1);
    assert.equal(histObj.items[0].text.includes("sk-proj-"), false);
    assert.ok(histObj.items[0].text.includes("[REDACTED]"));

    const c7 = await mcp.handleMessage({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "td_get_usage", arguments: { days: 7 } } });
    assert.equal(c7.result.isError, undefined);

    // 3. Resources 读取与 /tools/config 检查
    const rRead = await mcp.handleMessage({ jsonrpc: "2.0", id: 11, method: "resources/read", params: { uri: "thinking://state" } });
    assert.equal(rRead.result.contents[0].mimeType, "application/json");

    // 3b. td_report_usage 工具上报 Token 用量
    const cUsage = await mcp.handleMessage({
      jsonrpc: "2.0", id: 110, method: "tools/call",
      params: { name: "td_report_usage", arguments: { source: "gemini-desktop", model: "gemini-2.5-pro", input: 2000, cacheRead: 1000, output: 500, used: 3000, window: 1000000 } },
    });
    assert.equal(cUsage.result.isError, undefined);

    const cfgRes = await dispatchClient.get("/tools/config");
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.data.name, "thinking-desktop-tools");
    assert.ok(cfgRes.data.mcpConfig.mcpServers["thinking-desktop-tools"]);
    assert.ok(cfgRes.data.activePlugins.some((p) => p.source === "gemini-desktop"));

    // 3c. 未绑定插件源发现 + POST /api/v1/waiting/dismiss 手动忽略提醒
    await dispatchClient.pushEvent({ source: "custom-newbot", type: "waiting_input", sessionId: "wb-1", title: "待确认", message: "是否继续" });
    const cfgUnreg = await dispatchClient.get("/tools/config");
    assert.ok(cfgUnreg.data.unregisteredPlugins.some((p) => p.source === "custom-newbot"));
    const regId = agents.registerPluginSource("custom-newbot");
    assert.equal(regId, "custom-newbot");
    assert.equal(agents.bindings["custom-newbot"].enabled, true);

    const dismissRes = await dispatchClient.post("/api/v1/waiting/dismiss", { source: "custom-newbot", sessionId: "wb-1" });
    assert.equal(dismissRes.status, 200);
    assert.equal(dismissRes.data.dismissed, 1);
    assert.equal(store.state({ agents, ui: uiState, presence: null }).waitingInputs.length, 0);

    // 4. 结束回合前（即使越过 20s 事件窗口）仍保持 busy；结束工具与回合后解除 busy
    assert.equal(store.isBusy("gemini-desktop", Date.now() + 60_000), true);
    await mcp.handleMessage({
      jsonrpc: "2.0", id: 12, method: "tools/call",
      params: { name: "td_report_tool", arguments: { action: "end", tool: "run_command", source: "gemini-desktop", ok: true } },
    });
    await mcp.handleMessage({
      jsonrpc: "2.0", id: 13, method: "tools/call",
      params: { name: "td_report_status", arguments: { state: "turn_end", source: "gemini-desktop" } },
    });
    assert.equal(store.isBusy("gemini-desktop", Date.now() + 60_000), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mcp-server.mjs：真实 stdio 子进程 JSON-RPC 2.0 握手与 tools/list", async () => {
  const script = join(process.cwd(), "tools", "thinking-desktop-tools", "mcp-server.mjs");
  const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const replies = [];
    let buf = "";
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("mcp stdio timeout")), 4000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          replies.push(JSON.parse(line));
          if (replies.length >= 2) {
            clearTimeout(timer);
            resolve();
          }
        }
      });
    });

    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    await done;

    assert.equal(replies[0].result.serverInfo.name, SERVER_INFO.name);
    assert.equal(replies[1].result.tools.length, TOOLS.length);
  } finally {
    child.kill();
  }
});

test("hook.mjs：Claude Code Hook JSON 与 CLI 参数映射正确", () => {
  const e1 = mapHookPayload({ hook_event_name: "UserPromptSubmit", session_id: "cc-1", cwd: "/Users/sim/repo/app" });
  assert.equal(e1.type, "turn_start");
  assert.equal(e1.workspace, "app");

  const e2 = mapHookPayload({ hook_event_name: "PreToolUse", session_id: "cc-1", tool_name: "Bash" });
  assert.equal(e2.type, "tool_start");
  assert.equal(e2.tool, "Bash");

  const e3 = mapHookPayload({ hook_event_name: "Notification", notification_type: "permission_prompt", message: "Run build?" });
  assert.equal(e3.type, "waiting_input");

  const e4 = mapHookPayload({ hook_event_name: "Stop", session_id: "cc-1" });
  assert.equal(e4.type, "turn_end");

  const cli = parseCliArgs(["--source", "my-bot", "--event", "progress", "--percent", "80", "--phase", "Deploy"]);
  const e5 = mapHookPayload(null, cli);
  assert.equal(e5.source, "my-bot");
  assert.equal(e5.type, "progress");
  assert.equal(e5.percent, 80);
});

test("Phase D：多 Agent 协同树（parentSessionId/role）、waiting_input 自动清除与结构化通道去重标记", async () => {
  const root = mkdtempSync(join(tmpdir(), "td-phased-"));
  try {
    const store = createStore({ root, fs });
    const agents = new AgentRegistry(root);
    const router = createRouter();
    const ctx = {
      root, fs, version: "261207", store, agents, connectors: [],
      hub: { broadcast() {} }, ui: { get: () => ({}), set() {} },
    };
    routeEvents.register(router, ctx);

    const postEv = async (body) => {
      const res = makeRes();
      await router.dispatch(makeReq("POST", "/api/v1/events", body), res);
      assert.equal(res.out.status, 200);
    };

    // 1. 主 Agent + 两个 Subagent 并行协同
    await postEv({ source: "gemini-desktop", type: "turn_start", sessionId: "main-1", role: "coordinator", phase: "Planning" });
    await postEv({ source: "gemini-desktop", type: "turn_start", sessionId: "sub-a", parentSessionId: "main-1", role: "researcher", phase: "Reading repo" });
    await postEv({ source: "gemini-desktop", type: "progress", sessionId: "sub-a", parentSessionId: "main-1", role: "researcher", phase: "Auditing", percent: 65 });
    await postEv({ source: "gemini-desktop", type: "waiting_input", sessionId: "sub-b", parentSessionId: "main-1", role: "coder", title: "审批命令", message: "是否执行迁移脚本？" });

    const s1 = store.state({ agents, ui: {}, presence: null });
    assert.equal(s1.waitingInputs.length, 1);
    assert.equal(s1.waitingInputs[0].role, "coder");
    assert.equal(s1.waitingInputs[0].message, "是否执行迁移脚本？");

    assert.equal(s1.activeSessions.length, 3);
    assert.equal(s1.activeSessions[0].sessionId, "main-1", "父会话应排在子会话之前");
    const subA = s1.activeSessions.find((x) => x.sessionId === "sub-a");
    assert.equal(subA.parentSessionId, "main-1");
    assert.equal(subA.percent, 65);

    // 2. 结构化主动推送通道标记生效（供被动 CPU 探测去重）
    assert.equal(store.hasRecentStructuredChannel("gemini-desktop", 90_000), true);
    assert.equal(store.hasRecentStructuredChannel("chatgpt-desktop", 90_000), false);

    // 3. sub-b 恢复工作或结束回合后自动解除 waitingInputs
    await postEv({ source: "gemini-desktop", type: "turn_start", sessionId: "sub-b", parentSessionId: "main-1", role: "coder", phase: "Migrating" });
    const s2 = store.state({ agents, ui: {}, presence: null });
    assert.equal(s2.waitingInputs.length, 0);

    await postEv({ source: "gemini-desktop", type: "turn_end", sessionId: "sub-b" });
    const s3 = store.state({ agents, ui: {}, presence: null });
    assert.equal(s3.activeSessions.some((x) => x.sessionId === "sub-b"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
