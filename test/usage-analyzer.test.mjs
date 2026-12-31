/**
 * 今日 Token 用量逆向分析引擎单元测试
 * 覆盖：
 *   - estimateTokensFromText 中英代码混合估算
 *   - Antigravity / DSH / Kimi / Codex / Claude Code / Cline / 自定义目录的精确解析与逆向估算回退
 *   - 日期边界过滤（昨日会话不混入今日）
 *   - 文件级 (mtimeMs, size) 缓存与融合去重（避免与实时 store 重复累加）
 *   - store.mjs 1s status 限流不再误杀真实 usage token 事件
 *   - AntigravityConnector 与 KimiWireConnector 实时 token 事件提取
 *   - HTTP 路由 GET /stats/usage、POST /stats/analyze、GET /stats/history
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import zlib from "node:zlib";

import {
  estimateTokensFromText,
  extractExplicitUsage,
  dayRange,
  localDayKey,
  parseAntigravityFile,
  parseGeminiChatStore,
  parseGeminiTasksDir,
  parseDshFile,
  decompressZstdFile,
  parseKimiWireFile,
  parseKimiContextUsageFallback,
  parseCodexSessionFile,
  parseClaudeCodeFile,
  parseClineTaskFile,
  parseGenericOutputFile,
  createUsageAnalyzer,
} from "../server/usage-analyzer.mjs";
import { mapAntigravityLine } from "../connectors/antigravity.mjs";
import { KimiWireConnector } from "../connectors/kimi-wire.mjs";
import { createStore } from "../server/core/store.mjs";
import { createRouter } from "../server/core/http.mjs";
import { register as registerStats } from "../server/routes/stats.mjs";

test("estimateTokensFromText：正确区分中文、英文与代码符号并保持单调", () => {
  assert.equal(estimateTokensFromText(""), 0);
  const en = estimateTokensFromText("Hello world from Thinking Desktop token analyzer");
  const zh = estimateTokensFromText("控制台中今日令牌用量消耗功能逻辑重构");
  const code = estimateTokensFromText('{"input":1000,"output":250,"tools":["read","edit"]}');
  assert.ok(en >= 10 && en <= 30, `en=${en}`);
  assert.ok(zh >= 15 && zh <= 30, `zh=${zh}`);
  assert.ok(code >= 18 && code <= 45, `code=${code}`);
  assert.ok(estimateTokensFromText("长文本".repeat(200)) > estimateTokensFromText("长文本".repeat(20)));
});

test("extractExplicitUsage：兼容所有主流格式并扣除 Codex/OpenAI cached_input 重复计数", () => {
  const kimi = extractExplicitUsage({
    model: "k3d1-agent",
    usage: { inputOther: 10000, inputCacheRead: 12000, inputCacheCreation: 500, output: 600 },
  });
  assert.deepEqual(kimi, { input: 10500, cacheRead: 12000, output: 600, model: "k3d1-agent" });

  const codex = extractExplicitUsage({
    input_tokens: 24371,
    cached_input_tokens: 18176,
    cache_write_input_tokens: 0,
    output_tokens: 178,
  });
  // 24371 - 18176 = 6195 未命中输入，+ 18176 缓存 + 178 输出 = 24549（不重复计 cached）
  assert.equal(codex.input, 6195);
  assert.equal(codex.cacheRead, 18176);
  assert.equal(codex.output, 178);

  const dsh = extractExplicitUsage({
    data: { model: "deepseek-chat", usage: { inputTokens: 281, cacheReadTokens: 9984, cacheWriteTokens: 0, outputTokens: 254 } },
  });
  assert.deepEqual(dsh, { input: 281, cacheRead: 9984, output: 254, model: "deepseek-chat" });

  const openai = extractExplicitUsage({
    model: "gpt-4o",
    usage: { prompt_tokens: 5000, completion_tokens: 300, prompt_tokens_details: { cached_tokens: 3500 } },
  });
  assert.deepEqual(openai, { input: 1500, cacheRead: 3500, output: 300, model: "gpt-4o" });
});

test("多客户端文件解析：精确解析 + 缺失 usage 时的输出逆向估算 + 昨日过滤", () => {
  const dir = mkdtempSync(join(tmpdir(), "td-ua-"));
  const today = localDayKey();
  const range = dayRange(today);
  const tsToday = range.startMs + 3600_000;
  const tsYesterday = range.startMs - 3600_000;

  try {
    // 1. Antigravity：1 条昨日精确 + 1 条今日精确 + 1 条今日无 usage（逆向估算）→ hybrid
    const agFile = join(dir, "transcript.jsonl");
    writeFileSync(agFile, [
      JSON.stringify({ type: "USER_INPUT", created_at: new Date(tsYesterday).toISOString(), content: "昨天的提问" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: new Date(tsYesterday).toISOString(), input_tokens: 9999, cache_read_tokens: 0, output_tokens: 500 }),
      JSON.stringify({ type: "USER_INPUT", created_at: new Date(tsToday).toISOString(), content: "重构今日 Token 用量分析引擎并支持逆向估算" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: new Date(tsToday + 1000).toISOString(), input_tokens: 2000, cache_read_tokens: 10000, output_tokens: 400, thinking: "分析中" }),
      JSON.stringify({ type: "GENERIC", created_at: new Date(tsToday + 2000).toISOString(), content: "读取文件输出 ".repeat(60) }),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: new Date(tsToday + 3000).toISOString(), thinking: "根据客户端文件格式设计解析器".repeat(15), content: "已完成分析".repeat(10) }),
    ].join("\n") + "\n");
    const ag = parseAntigravityFile(agFile, range);
    assert.equal(ag.exactTurns, 1);
    assert.equal(ag.estimatedTurns, 1);
    assert.equal(ag.turns, 2);
    assert.ok(ag.input > 2000, "应包含第二轮逆向推算输入");
    assert.ok(ag.cacheRead > 10000, "应包含第二轮逆向推算缓存");
    assert.ok(ag.output > 400, "应包含第二轮逆向推算输出");
    assert.equal(ag.filesScanned, 1);

    // 2. DSH：无 usage 的 assistant/message 逆向估算
    const dshFile = join(dir, "dsh.jsonl");
    writeFileSync(dshFile, [
      JSON.stringify({ type: "request/context", time: tsToday, data: { model: "deepseek-reasoner" } }),
      JSON.stringify({ type: "user/message", time: tsToday + 100, data: { message: { content: [{ type: "text", text: "帮我查一下日志" }] } } }),
      JSON.stringify({ type: "assistant/message", time: tsToday + 200, data: { message: { content: [{ type: "reasoning", text: "先分析日志路径与字段".repeat(20) }, { type: "text", text: "日志分析完成".repeat(10) }] } } }),
    ].join("\n") + "\n");
    const dsh = parseDshFile(dshFile, range);
    assert.equal(dsh.exactTurns, 0);
    assert.equal(dsh.estimatedTurns, 1);
    assert.equal(dsh.model, "deepseek-reasoner");
    assert.ok(dsh.output > 100 && dsh.input > 1000);

    // 3a. Kimi wire.jsonl（有 usage.record 时走精确）
    const kimiExactFile = join(dir, "wire-exact.jsonl");
    writeFileSync(kimiExactFile, [
      JSON.stringify({ type: "usage.record", model: "k3d1-agent", time: tsToday, usage: { inputOther: 11000, inputCacheRead: 12000, inputCacheCreation: 0, output: 550 } }),
      JSON.stringify({ type: "agent.message.appended", time: tsToday + 50, message: { message: { role: "assistant", content: "正文回复" } } }),
    ].join("\n") + "\n");
    const ke = parseKimiWireFile(kimiExactFile, range);
    assert.equal(ke.exactTurns, 1);
    assert.equal(ke.estimatedTurns, 0);
    assert.equal(ke.input, 11000);
    assert.equal(ke.cacheRead, 12000);
    assert.equal(ke.output, 550);

    // 3b. Kimi wire.jsonl（无 usage.record 时逆向估算）
    const kimiEstFile = join(dir, "wire-est.jsonl");
    writeFileSync(kimiEstFile, [
      JSON.stringify({ type: "context.append_message", time: tsToday, message: { role: "user", content: "写一个测试" } }),
      JSON.stringify({ type: "context.append_loop_event", time: tsToday + 50, event: { type: "content.part", part: { type: "think", think: "构思测试边界条件".repeat(25) } } }),
      JSON.stringify({ type: "context.append_loop_event", time: tsToday + 60, event: { type: "content.part", part: { type: "text", text: "测试代码已完成".repeat(15) } } }),
      JSON.stringify({ type: "turn.ended", time: tsToday + 100 }),
    ].join("\n") + "\n");
    const kEst = parseKimiWireFile(kimiEstFile, range);
    assert.equal(kEst.exactTurns, 0);
    assert.equal(kEst.estimatedTurns, 1);
    assert.ok(kEst.output > 150);

    // 3c. Kimi conversation-context-usage.json 兜底
    const kimiCtxFile = join(dir, "conversation-context-usage.json");
    writeFileSync(kimiCtxFile, JSON.stringify({
      "conv-today": { contextTokens: 100000, maxContextTokens: 262144, model: "k3d1-agent", updatedAt: new Date(tsToday).toISOString() },
      "conv-old": { contextTokens: 200000, maxContextTokens: 262144, model: "k3d1-agent", updatedAt: new Date(tsYesterday).toISOString() },
    }));
    const kCtx = parseKimiContextUsageFallback(kimiCtxFile, range);
    assert.equal(kCtx.estimatedTurns, 1);
    assert.equal(kCtx.input + kCtx.cacheRead + kCtx.output, 100000);

    // 4. Codex session JSONL：去重重复快照 + 扣除 cached_input_tokens
    const codexFile = join(dir, "rollout.jsonl");
    const tokEv = {
      timestamp: new Date(tsToday).toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 24371, cached_input_tokens: 18176, output_tokens: 178, total_tokens: 24549 },
          last_token_usage: { input_tokens: 24371, cached_input_tokens: 18176, cache_write_input_tokens: 0, output_tokens: 178 },
        },
      },
    };
    writeFileSync(codexFile, [
      JSON.stringify({ timestamp: new Date(tsToday).toISOString(), type: "turn_context", payload: { model: "gpt-5-codex" } }),
      JSON.stringify(tokEv),
      JSON.stringify(tokEv), // 重复快照应被去重
    ].join("\n") + "\n");
    const cx = parseCodexSessionFile(codexFile, range);
    assert.equal(cx.exactTurns, 1);
    assert.equal(cx.input, 6195);
    assert.equal(cx.cacheRead, 18176);
    assert.equal(cx.output, 178);
    assert.equal(cx.model, "gpt-5-codex");

    // 5. Claude Code + Cline + 通用 Markdown 输出逆向估算
    const ccFile = join(dir, "cc.jsonl");
    writeFileSync(ccFile, JSON.stringify({
      type: "assistant",
      timestamp: new Date(tsToday).toISOString(),
      message: { model: "claude-sonnet-4", content: [{ type: "text", text: "done" }], usage: { input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 200 } },
    }) + "\n");
    const cc = parseClaudeCodeFile(ccFile, range);
    assert.equal(cc.exactTurns, 1);
    assert.equal(cc.input + cc.cacheRead + cc.output, 5200);

    const clineFile = join(dir, "ui_messages.json");
    writeFileSync(clineFile, JSON.stringify([
      { ts: tsToday, type: "say", say: "reasoning", text: "分析任务步骤与依赖关系".repeat(20) },
      { ts: tsToday + 50, type: "say", say: "text", text: "实现完成，所有用例已验证。".repeat(15) },
    ]));
    const cl = parseClineTaskFile(clineFile, range);
    assert.equal(cl.estimatedTurns, 2);
    assert.ok(cl.output > 150);

    const mdFile = join(dir, "output.md");
    writeFileSync(mdFile, "# 客户端输出报告\n\n" + "这是一段用于逆向估算大致 Token 消耗的输出内容。".repeat(40));
    const gen = parseGenericOutputFile(mdFile, range, "workbody");
    assert.equal(gen.estimatedTurns, 1);
    assert.ok(gen.output > 200 && gen.input > 200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createUsageAnalyzer：scope 过滤、与实时 liveUsage 融合去重、connectorsOff 隔离及路由", async () => {
  const root = mkdtempSync(join(tmpdir(), "td-ua-app-"));
  const today = localDayKey();
  const tsToday = dayRange(today).startMs + 1800_000;

  try {
    const agDir = join(root, "mock-ag", "conv-1", ".system_generated", "logs");
    const kimiDir = join(root, "mock-kimi", "ws", "conv-1", "agents", "main");
    const customDir = join(root, "mock-custom");
    mkdirSync(agDir, { recursive: true });
    mkdirSync(kimiDir, { recursive: true });
    mkdirSync(customDir, { recursive: true });

    writeFileSync(join(agDir, "transcript.jsonl"), JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: new Date(tsToday).toISOString(),
      input_tokens: 3000,
      cache_read_tokens: 12000,
      output_tokens: 500,
    }) + "\n");

    writeFileSync(join(kimiDir, "wire.jsonl"), JSON.stringify({
      type: "usage.record",
      model: "k3d1-agent",
      time: tsToday,
      usage: { inputOther: 5000, inputCacheRead: 10000, inputCacheCreation: 0, output: 400 },
    }) + "\n");

    writeFileSync(join(customDir, "session.log"), "自定义 AI 客户端今日输出报告\n".repeat(30));

    const agents = {
      bindings: {
        "gemini-desktop": { enabled: true },
        "kimi-desktop": { enabled: false }, // 未绑定：scope=bound 不扫，scope=all 才扫
        "my-bot": { enabled: true, custom: true, name: "MyBot", path: customDir },
      },
    };
    const paths = {
      "gemini-desktop": join(root, "mock-ag"),
      "deepseek-harness": join(root, "non-existent"),
      "kimi-wire": join(root, "mock-kimi"),
      "kimi-agent": join(root, "non-existent"),
      "codex-sessions": join(root, "non-existent"),
      anthropic: join(root, "non-existent"),
      cline: [],
    };

    const analyzer = createUsageAnalyzer({ root, agents, paths, connectorsOff: false });

    // 1. scope=bound：包含已绑定的 gemini-desktop + my-bot，不包含未绑定的 kimi-desktop；
    //    同时传入较小的 liveUsage（模拟只采到半天实时流），验证不会重复累加！
    const resBound = analyzer.analyze({
      date: today,
      scope: "bound",
      liveUsage: {
        "gemini-desktop": { input: 500, cacheRead: 1000, output: 100, turns: 1, model: "gemini-antigravity" },
        "mcp-agent": { input: 800, cacheRead: 200, output: 200, turns: 1, model: "claude-sonnet-4" },
      },
    });
    assert.equal(resBound.bySource["gemini-desktop"].total, 15500, "文件完整数据覆盖实时残片，不双计");
    assert.equal(resBound.bySource["gemini-desktop"].method, "exact");
    assert.equal(resBound.bySource["kimi-desktop"], undefined, "未绑定客户端在 bound 模式下不扫描");
    assert.ok(resBound.bySource["my-bot"] && resBound.bySource["my-bot"].method === "estimated");
    assert.equal(resBound.bySource["mcp-agent"].total, 1200, "纯实时 MCP 来源保留");
    assert.equal(resBound.bySource["mcp-agent"].method, "live");

    // 2. scope=all：额外扫出未绑定的 kimi-desktop
    const resAll = analyzer.analyze({ date: today, scope: "all", refresh: true });
    assert.equal(resAll.bySource["kimi-desktop"].total, 15400);
    assert.equal(resAll.bySource["kimi-desktop"].method, "exact");

    // 3. connectorsOff=true：隔离模式绝不扫磁盘
    const offAnalyzer = createUsageAnalyzer({ root, agents, paths, connectorsOff: true });
    const resOff = offAnalyzer.analyze({ date: today, scope: "all" });
    assert.equal(resOff.totalTokens, 0);

    // 4. HTTP 路由测试：GET /stats/usage 与 POST /stats/analyze
    const store = createStore({ root, fs });
    const router = createRouter({ maxBody: 1024 * 1024 });
    registerStats(router, { store, root, usageAnalyzer: analyzer });

    const callRoute = async (method, urlStr, bodyObj = null) => {
      let status = 200, out = "";
      const req = Readable.from(bodyObj != null ? [Buffer.from(JSON.stringify(bodyObj))] : []);
      req.method = method;
      req.url = urlStr;
      req.headers = {};
      const res = {
        writeHead(s) { status = s; return res; },
        end(chunk) { if (chunk) out += String(chunk); },
      };
      await router.dispatch(req, res);
      return { status, data: JSON.parse(out) };
    };

    const g1 = await callRoute("GET", "/stats/usage?scope=bound");
    assert.equal(g1.status, 200);
    assert.equal(g1.data.bySource["gemini-desktop"].total, 15500);

    const p1 = await callRoute("POST", "/stats/analyze", { scope: "all", days: 7, sync: true });
    assert.equal(p1.status, 200);
    assert.equal(p1.data.ok, true);
    assert.equal(p1.data.bySource["kimi-desktop"].total, 15400);
    assert.ok(p1.data.week && p1.data.week.totalTokens >= 30900, "应汇总本周自然周用量");
    assert.ok(p1.data.summary7d && p1.data.summary7d.totalTokens >= 30900, "应汇总近 7 日用量");
    assert.ok(Array.isArray(p1.data.syncedDates) && p1.data.syncedDates.includes(today), "应将分析结果非破坏性同步回 stats-*.json");

    const h1 = await callRoute("GET", "/stats/history?days=7&scope=all");
    assert.equal(h1.status, 200);
    assert.equal(h1.data.days.length, 7);
    assert.ok(h1.data.days.at(-1).totalTokens >= 30900);
    assert.ok(h1.data.week.totalTokens >= 30900);
    const reference = "/stats/codex-heatmap";
    const history = "/stats/history?days=7&scope=all&includeMonth=1";
    const before = (await callRoute("GET", history)).data.month;
    await callRoute("POST", reference, { date: today, tokens: 123456 });
    const after = (await callRoute("GET", history)).data;
    assert.deepEqual(after.codexHeatmap, { [today]: 123456 });
    assert.equal(after.month.totalTokens, before.totalTokens);
    assert.equal(after.month.estCost, before.estCost);
    await callRoute("POST", reference, { date: today, tokens: null });
    assert.deepEqual((await callRoute("GET", history)).data.codexHeatmap, {});
    store.flushOnExit();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("实时连接器与 store：Antigravity/Kimi 发射 token 且不被 status 1s 限流误杀", () => {
  const root = mkdtempSync(join(tmpdir(), "td-live-tok-"));
  const store = createStore({ root, fs });
  try {
    const now = Date.now();
    // 先推一条 status（触发 lastQuietAt），紧接着 100ms 后推一条真实 token usage → 不可被丢弃！
    store.pushEvent({ source: "gemini-desktop", type: "status", ts: now, payload: { running: 1 } });
    const agEvents = mapAntigravityLine(JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "完成",
      input_tokens: 1200,
      cache_read_tokens: 4800,
      output_tokens: 300,
    }), { captureText: false, sessionId: "s1" });
    const tokEv = agEvents.find((e) => e.type === "token");
    assert.ok(tokEv, "AntigravityConnector 应提取数值 token 事件");
    store.pushEvent({ source: "gemini-desktop", ...tokEv, ts: now + 100 });

    const snap = store.statsSnapshot();
    assert.equal(snap.usage["gemini-desktop"].input, 1200);
    assert.equal(snap.usage["gemini-desktop"].cacheRead, 4800);
    assert.equal(snap.usage["gemini-desktop"].output, 300);

    // KimiWireConnector _handleLine 应把 usage.record 转为 token 事件
    const emitted = [];
    const kw = new KimiWireConnector({ dir: root });
    kw.onEvent = (e) => emitted.push(e);
    kw._handleLine(JSON.stringify({
      type: "usage.record",
      model: "k3d1-agent",
      usage: { inputOther: 2000, inputCacheRead: 8000, inputCacheCreation: 100, output: 250 },
    }), "wire.jsonl");
    const kTok = emitted.find((e) => e.type === "token");
    assert.ok(kTok, "KimiWireConnector 应发射 usage.record token 事件");
    assert.equal(kTok.payload.input, 2100);
    assert.equal(kTok.payload.cacheRead, 8000);
    assert.equal(kTok.payload.output, 250);
  } finally {
    store.flushOnExit();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Gemini 普通聊天（ChatInfo2.store）：元数据逆向估算、旧会话批量同步防误计与 Antigravity 双通道隔离", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const root = mkdtempSync(join(tmpdir(), "td-gemini-chat-"));
  const today = localDayKey();
  const todayRange = dayRange(today);
  const yesterday = localDayKey(todayRange.startMs - 43_200_000);
  const yesterdayRange = dayRange(yesterday);
  const APPLE_EPOCH = 978_307_200;
  const toApple = (ms) => (ms / 1000) - APPLE_EPOCH;

  try {
    const storeDir = join(root, "gemini-cache", "user1");
    const agDir = join(root, "ag-brain", "conv-ag", ".system_generated", "logs");
    mkdirSync(storeDir, { recursive: true });
    mkdirSync(agDir, { recursive: true });

    const dbPath = join(storeDir, "ChatInfo2.store");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE ZCHATINFOSTOREDMODEL (
        Z_PK INTEGER PRIMARY KEY,
        ZLASTUPDATEDTIME TIMESTAMP,
        ZCHATUUID VARCHAR,
        ZROBINCONVERSATIONID VARCHAR,
        ZENCRYPTEDPROTOBYTES BLOB
      );
      CREATE TABLE ZCHATMESSAGESTOREDMODEL (
        Z_PK INTEGER PRIMARY KEY,
        ZBYTESIZE INTEGER,
        ZHASTASKARTIFACTS INTEGER,
        ZISUSERTURN INTEGER,
        ZMESSAGEINDEX INTEGER,
        ZCREATEDTIME TIMESTAMP,
        ZCHATUUID VARCHAR,
        ZMESSAGEUUID VARCHAR,
        ZENCRYPTEDPROTOBYTES BLOB
      );
    `);

    const insChat = db.prepare("INSERT INTO ZCHATINFOSTOREDMODEL (ZLASTUPDATEDTIME, ZCHATUUID, ZROBINCONVERSATIONID) VALUES (?, ?, ?)");
    const insMsg = db.prepare("INSERT INTO ZCHATMESSAGESTOREDMODEL (ZBYTESIZE, ZHASTASKARTIFACTS, ZISUSERTURN, ZMESSAGEINDEX, ZCREATEDTIME, ZCHATUUID, ZMESSAGEUUID) VALUES (?, ?, ?, ?, ?, ?, ?)");

    const tToday = todayRange.startMs + 3600_000;
    const tYesterday = yesterdayRange.startMs + 3600_000;

    // 1. 今日普通聊天（2 轮对话）
    insChat.run(toApple(tToday + 60_000), "c_today", "c_robin_today");
    insMsg.run(800, 0, 1, 0, toApple(tToday), "c_today", "m1");
    insMsg.run(12840, 0, 0, 1, toApple(tToday + 5_000), "c_today", "m2");
    insMsg.run(320, 0, 1, 2, toApple(tToday + 30_000), "c_today", "m3");
    insMsg.run(8640, 1, 0, 2, toApple(tToday + 42_000), "c_today", "m4");

    // 2. 昨日旧会话：今日点开导致本地 SQLite 在 20ms 内批量写入 6 行，但服务器 ZLASTUPDATEDTIME 仍是昨日 → 应归属昨日而非今日！
    insChat.run(toApple(tYesterday), "c_old", "c_robin_old");
    for (let i = 0; i < 3; i++) {
      insMsg.run(400, 0, 1, i * 2, toApple(tToday + 100_000 + i * 5), "c_old", `old-u-${i}`);
      insMsg.run(5000, 0, 0, i * 2 + 1, toApple(tToday + 100_002 + i * 5), "c_old", `old-m-${i}`);
    }

    // 3. 今日打开旧会话后又续聊 1 轮：前 4 条在 10ms 内批量灌入（只做上下文种子），60s 后产生的新 1 轮才计入今日！
    insChat.run(toApple(tToday + 260_000), "c_resumed", "c_robin_resumed");
    insMsg.run(500, 0, 1, 0, toApple(tToday + 200_000), "c_resumed", "r0");
    insMsg.run(4440, 0, 0, 1, toApple(tToday + 200_002), "c_resumed", "r1");
    insMsg.run(500, 0, 1, 2, toApple(tToday + 200_004), "c_resumed", "r2");
    insMsg.run(4440, 0, 0, 3, toApple(tToday + 200_006), "c_resumed", "r3");
    insMsg.run(300, 0, 1, 4, toApple(tToday + 250_000), "c_resumed", "r4");
    insMsg.run(6540, 0, 0, 5, toApple(tToday + 260_000), "c_resumed", "r5");

    // 单独解析验证
    const todayRes = parseGeminiChatStore(dbPath, todayRange);
    assert.equal(todayRes.exactTurns, 0);
    assert.equal(todayRes.estimatedTurns, 3, "今日应统计 c_today 2 轮 + c_resumed 新增 1 轮 = 3 轮，排除批量灌入的旧消息");
    assert.equal(todayRes.model, "gemini-chat");
    assert.equal(todayRes.filesScanned, 1);
    assert.ok(todayRes.output > 5000 && todayRes.cacheRead > 5000);

    const yestRes = parseGeminiChatStore(dbPath, yesterdayRange);
    assert.equal(yestRes.estimatedTurns, 3, "昨日旧会话批量缓存应正确归属回昨日");

    // 双通道集成验证：Antigravity (exact) + Gemini 普通聊天 (estimated) 并存且互不干扰
    writeFileSync(join(agDir, "transcript.jsonl"), JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: new Date(tToday).toISOString(),
      input_tokens: 4000,
      cache_read_tokens: 16000,
      output_tokens: 800,
    }) + "\n");

    const analyzer = createUsageAnalyzer({
      root,
      agents: {
        bindings: {
          "gemini-desktop": { enabled: true },
          antigravity: { enabled: true },
        },
      },
      paths: {
        antigravity: join(root, "ag-brain"),
        "gemini-chat-store": join(root, "gemini-cache"),
        "deepseek-harness": join(root, "none"),
        "kimi-wire": join(root, "none"),
        "kimi-agent": join(root, "none"),
        "codex-sessions": join(root, "none"),
        anthropic: join(root, "none"),
        cline: [],
      },
    });

    const first = analyzer.analyze({ date: today, scope: "bound" });
    assert.equal(first.bySource.antigravity.total, 20800);
    assert.equal(first.bySource.antigravity.method, "exact");
    assert.equal(first.bySource["gemini-desktop"].turns, 3);
    assert.equal(first.bySource["gemini-desktop"].method, "estimated");

    // WAL 实时追加一轮新聊天，应自动击穿文件缓存并更新统计
    insMsg.run(400, 0, 1, 6, toApple(tToday + 300_000), "c_today", "m5");
    insMsg.run(10000, 0, 0, 6, toApple(tToday + 310_000), "c_today", "m6");
    const second = analyzer.analyze({ date: today, scope: "bound", refresh: true });
    assert.equal(second.bySource["gemini-desktop"].turns, 4, "WAL 写入后应立刻失效缓存并统计到第 4 轮");
    assert.ok(second.bySource["gemini-desktop"].total > first.bySource["gemini-desktop"].total);

    // 模拟 Gemini.app 中途清理 Caches 后又重建了一个仅含 1 轮的新库：已持久化的较大实时账本不得被缩水覆盖
    const persisted = analyzer.analyze({
      date: today,
      scope: "bound",
      refresh: true,
      liveUsage: {
        "gemini-desktop": {
          input: 90000,
          cacheRead: 300000,
          output: 40000,
          turns: 15,
          model: "gemini-chat",
          method: "estimated",
          estimatedTurns: 15,
        },
      },
    });
    assert.equal(persisted.bySource["gemini-desktop"].total, 430000, "Caches 重建变小时应保留当日已持久化的较大账本");
    assert.equal(persisted.bySource["gemini-desktop"].method, "estimated");

    // 实时连接器 GeminiChatStoreConnector：首次启动静默建基线，新增实时轮次发射 thought + estimated token，批量同步旧会话不误报
    const { GeminiChatStoreConnector } = await import("../connectors/gemini-chat-store.mjs");
    const conn = new GeminiChatStoreConnector({ dir: join(root, "gemini-cache"), pollMs: 60_000 });
    const liveEvents = [];
    conn.onEvent = (ev) => liveEvents.push(ev);
    conn._startedAt = Date.now() - 1000;
    conn.poll({ bootstrap: true });
    assert.equal(liveEvents.length, 0, "首次建基线不回放历史事件");

    const nowMs = Date.now();
    insChat.run(toApple(nowMs + 5000), "c_live", "c_robin_live");
    insMsg.run(600, 0, 1, 0, toApple(nowMs), "c_live", "live-u1");
    insMsg.run(16000, 0, 0, 1, toApple(nowMs + 3000), "c_live", "live-m1");
    conn.poll({ bootstrap: false });
    assert.ok(liveEvents.some((e) => e.type === "thought" && e.source === "gemini-desktop"), "实时新提问应发射 thought");
    const liveTok = liveEvents.find((e) => e.type === "token" && e.source === "gemini-desktop");
    assert.ok(liveTok && liveTok.payload.model === "gemini-chat" && liveTok.payload.method === "estimated", "实时回复应发射 estimated token 事件");
    assert.ok(liveTok.payload.output > 3000);

    // 批量同步一个历史旧会话（6 条消息在 20ms 内写入）→ 不应发射任何事件
    const beforeBurst = liveEvents.length;
    insChat.run(toApple(tYesterday), "c_burst_old", "c_robin_burst");
    for (let i = 0; i < 3; i++) {
      insMsg.run(300, 0, 1, i * 2, toApple(nowMs + 10_000 + i * 3), "c_burst_old", `bu-${i}`);
      insMsg.run(4000, 0, 0, i * 2 + 1, toApple(nowMs + 10_001 + i * 3), "c_burst_old", `bm-${i}`);
    }
    conn.poll({ bootstrap: false });
    assert.equal(liveEvents.length, beforeBurst, "点开旧会话触发的批量同步绝不发射实时事件或重复计费");

    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Gemini 普通聊天增强：流式字节增长补发、跨天续聊不误丢、tasks 目录兜底与 Antigravity 防误报", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { GeminiChatStoreConnector } = await import("../connectors/gemini-chat-store.mjs");
  const { GeminiFallbackEstimator } = await import("../connectors/gemini-fallback-estimator.mjs");

  const root = mkdtempSync(join(tmpdir(), "td-gemini-opt-"));
  const today = localDayKey();
  const todayRange = dayRange(today);
  const yesterdayRange = dayRange(localDayKey(todayRange.startMs - 43_200_000));
  const APPLE_EPOCH = 978_307_200;
  const toApple = (ms) => (ms / 1000) - APPLE_EPOCH;

  try {
    const storeDir = join(root, "cache", "user1");
    const tasksDir = join(root, "tasks");
    mkdirSync(storeDir, { recursive: true });
    mkdirSync(join(tasksDir, "c_task_today", "workspace"), { recursive: true });

    const dbPath = join(storeDir, "ChatInfo2.store");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE ZCHATINFOSTOREDMODEL (
        Z_PK INTEGER PRIMARY KEY, ZLASTUPDATEDTIME TIMESTAMP,
        ZCHATUUID VARCHAR, ZROBINCONVERSATIONID VARCHAR, ZENCRYPTEDPROTOBYTES BLOB
      );
      CREATE TABLE ZCHATMESSAGESTOREDMODEL (
        Z_PK INTEGER PRIMARY KEY, ZBYTESIZE INTEGER, ZHASTASKARTIFACTS INTEGER,
        ZISUSERTURN INTEGER, ZMESSAGEINDEX INTEGER, ZCREATEDTIME TIMESTAMP,
        ZCHATUUID VARCHAR, ZMESSAGEUUID VARCHAR, ZENCRYPTEDPROTOBYTES BLOB
      );
    `);

    const insChat = db.prepare("INSERT INTO ZCHATINFOSTOREDMODEL (ZLASTUPDATEDTIME, ZCHATUUID, ZROBINCONVERSATIONID) VALUES (?, ?, ?)");
    const insMsg = db.prepare("INSERT INTO ZCHATMESSAGESTOREDMODEL (ZBYTESIZE, ZHASTASKARTIFACTS, ZISUSERTURN, ZMESSAGEINDEX, ZCREATEDTIME, ZCHATUUID, ZMESSAGEUUID) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const updMsg = db.prepare("UPDATE ZCHATMESSAGESTOREDMODEL SET ZBYTESIZE = ? WHERE ZMESSAGEUUID = ?");

    // 1. 跨天续聊且 ZLASTUPDATEDTIME 滞后留在昨日：单条实时新消息绝不误判为旧会话
    const nowMs = Date.now();
    insChat.run(toApple(yesterdayRange.startMs + 3600_000), "c_lag", "c_robin_lag");
    const conn = new GeminiChatStoreConnector({ dir: join(root, "cache"), tasksDir, pollMs: 60_000 });
    const events = [];
    conn.onEvent = (e) => events.push(e);
    conn._startedAt = nowMs - 2000;
    conn.poll({ bootstrap: true });

    // 先写入占位小字节（299B）模拟流式刚开始
    insMsg.run(400, 0, 1, 0, toApple(nowMs), "c_lag", "u-stream");
    insMsg.run(299, 0, 0, 1, toApple(nowMs + 1000), "c_lag", "m-stream");
    conn.poll({ bootstrap: false });
    const firstTok = events.find((e) => e.type === "token");
    assert.ok(firstTok && !firstTok.payload.deltaOnly, "跨天续聊新轮次应被立即捕捉");
    assert.ok(firstTok.payload.output <= 30, "占位小字节初始输出较小");

    // 流式完成：同一 ZMESSAGEUUID 字节涨到 26,000B → 必须补发 deltaOnly 输出增量且不重复增加 turns
    updMsg.run(26_000, "m-stream");
    conn.poll({ bootstrap: false });
    const deltaTok = events.find((e) => e.type === "token" && e.payload.deltaOnly === true);
    assert.ok(deltaTok && deltaTok.payload.output > 5000, "流式增长应补发完整输出 Token 增量");

    // 推送进 store 验证 turns 仍为 1，但总 output 包含完整流式增量
    const store = createStore({ root, fs });
    store.pushEvent(firstTok);
    store.pushEvent(deltaTok);
    const snap = store.statsSnapshot();
    assert.equal(snap.usage["gemini-desktop"].turns, 1, "deltaOnly 不应重复累加 turns");
    assert.ok(snap.usage["gemini-desktop"].output > 5500, "总输出应累加流式补发增量");
    store.flushOnExit();

    // 离线解析 parseGeminiChatStore 对跨天续聊单条非突发消息也应正确归属今日
    const parsedToday = parseGeminiChatStore(dbPath, todayRange);
    assert.equal(parsedToday.estimatedTurns, 1);
    assert.ok(parsedToday.output > 5500);

    // 2. ~/.gemini/tasks/c_* 目录 mtime 兜底（当 ChatInfo2.store 不存在时）
    const tasksRes = parseGeminiTasksDir(tasksDir, todayRange);
    assert.equal(tasksRes.estimatedTurns, 1);
    assert.equal(tasksRes.model, "gemini-chat-task");
    assert.ok(tasksRes.input + tasksRes.cacheRead + tasksRes.output > 10_000);

    // 3. GeminiFallbackEstimator：Antigravity 活跃时抑制 CPU 误报，空闲时结算独立回合，已授权文本走 Tier 2
    const fbEvents = [];
    const fb = new GeminiFallbackEstimator({ onEmit: (e) => fbEvents.push(e) });
    const t0 = 1_700_000_000_000;

    // Antigravity 刚活跃 → Gemini.app CPU 渲染噪声绝不产出 token
    fb.noteAntigravityWork(t0);
    fb.onGeminiCpuThought(14, t0 + 2000);
    fb.onGeminiCpuThought(16, t0 + 3500);
    fb.onGeminiCpuThought(15, t0 + 5000);
    fb.onGeminiIdle(t0 + 7000);
    assert.equal(fbEvents.length, 0, "Antigravity 活跃期间绝不把主壳 CPU 渲染误算为普通聊天");

    // Antigravity 空闲 >= 20s 后的独立 Gemini 聊天高活跃回合 → 结算为 gemini-chat-activity
    const t1 = t0 + 30_000;
    fb.onGeminiCpuThought(11, t1);
    fb.onGeminiCpuThought(18, t1 + 1500);
    fb.onGeminiCpuThought(15, t1 + 3000);
    fb.onGeminiCpuThought(12, t1 + 4500);
    fb.onGeminiIdle(t1 + 6000);
    assert.equal(fbEvents.length, 1);
    assert.equal(fbEvents[0].payload.model, "gemini-chat-activity");
    assert.ok(fbEvents[0].payload.output >= 180);

    // Tier 2 已授权文本估算 → 结算为 gemini-chat-text
    fb.onGeminiText("这是一段通过已授权 AX 或浏览器扩展采集到的 Gemini 普通聊天回复正文。".repeat(8), t1 + 20_000);
    fb.tick(t1 + 26_000);
    assert.equal(fbEvents.length, 2);
    assert.equal(fbEvents[1].payload.model, "gemini-chat-text");

    // Tier 1 直接记账后 25s 内抑制 Tier 2 / Tier 3 防双计
    fb.noteDirectToken(t1 + 30_000);
    fb.onGeminiText("紧随其后的重复文本", t1 + 35_000);
    fb.tick(t1 + 42_000);
    assert.equal(fbEvents.length, 2, "Tier 1 已记账时应抑制兜底估算防双计");

    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex 归档与原件去重，跨天重放、缓存及推理不重复，ChatGPT 活动不折算用量", async (t) => {
  const { zstdCompressSync } = await import("node:zlib");
  if (!zstdCompressSync) return t.skip("需要支持 zstd 的 Node 生成压缩样本");
  const root = mkdtempSync(join(tmpdir(), "td-codex-meter-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const date = localDayKey();
  const { startMs } = dayRange(date);
  const event = (ms, total) => JSON.stringify({
    timestamp: new Date(ms).toISOString(), type: "event_msg",
    payload: { type: "token_count", info: {
      total_token_usage: { total_tokens: total },
      last_token_usage: { input_tokens: 100, cached_input_tokens: 73,
        output_tokens: 12, reasoning_output_tokens: 8, total_tokens: 112 },
    } },
  });
  const context = (model) => JSON.stringify({ type: "turn_context", payload: { model } });
  const body = [context("main"), event(startMs - 1, 112), event(startMs, 224),
    event(startMs + 1, 112), event(startMs + 2, 224)].join("\n");
  writeFileSync(join(root, "a.jsonl.zst"), zstdCompressSync(body));
  writeFileSync(join(root, "b.jsonl.zstd"), zstdCompressSync([context("auto-review"), event(startMs, 112)].join("\n")));
  const analyzer = createUsageAnalyzer({ root, paths: { "codex-sessions": root },
    agents: { bindings: { codex: { enabled: true }, "chatgpt-desktop": { enabled: true } } } });
  for (const addTwin of [false, true]) {
    if (addTwin) writeFileSync(join(root, "a.jsonl"), body);
    const day = analyzer.analyze({ date, refresh: true });
    assert.equal(day.chatgptUnmetered, true);
    assert.equal(day.bySource["chatgpt-desktop"], undefined);
    const u = day.bySource.codex;
    assert.deepEqual([u.input, u.cacheRead, u.output, u.total, u.exactTurns, u.model],
      [54, 146, 24, 224, 2, "codex-multiple"]);
  }
  const metered = analyzer.analyze({ date, liveUsage: { "chatgpt-desktop": { input: 10, output: 2, turns: 1 } } });
  assert.equal(metered.bySource["chatgpt-desktop"].total, 12);
  assert.ok(!metered.chatgptUnmetered);
});

test("Codex 缺本轮用量时取相邻累计差值，跨日不结转，重播和计数回退不重复", (t) => {
  const root = mkdtempSync(join(tmpdir(), "td-codex-counter-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "session.jsonl");
  const range = dayRange("2026-12-15");
  const event = (offset, n) => JSON.stringify({
    type: "event_msg", timestamp: new Date(range.startMs + offset).toISOString(),
    payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: 100*n, cached_input_tokens: 70*n,
        output_tokens: 10*n, reasoning_output_tokens: 5*n, total_tokens: 110*n },
    } },
  });
  writeFileSync(file, [event(-1, 10), event(0, 11), event(1, 11), event(2, 10),
    event(3, 12), event(4, 1), event(5, 2), event(86400000, 3)].join("\n"));
  const u = parseCodexSessionFile(file, range);
  assert.deepEqual([u.input, u.cacheRead, u.output, u.exactTurns], [90, 210, 30, 3]);
});

test("Codex 独立归档按本地日入账，同一 rollout 移动与压缩不双计，标明自动审查", (t) => {
  const root = mkdtempSync(join(tmpdir(), "td-codex-archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessions = join(root, "sessions"), archive = join(root, "archived_sessions");
  mkdirSync(sessions);
  mkdirSync(archive);
  const date = localDayKey();
  const { startMs } = dayRange(date);
  const event = (ms) => JSON.stringify({
    type: "event_msg", timestamp: new Date(ms).toISOString(),
    payload: { type: "token_count", info: { last_token_usage: {
      input_tokens: 100, cached_input_tokens: 70, output_tokens: 10,
    } } },
  });
  const id = "00000000-1111-2222-3333-444444444444.jsonl";
  writeFileSync(join(sessions, "rollout-" + id), event(startMs));
  writeFileSync(join(archive, "archived-" + id), event(startMs));
  writeFileSync(join(archive, "review.jsonl"), [
    JSON.stringify({ type: "turn_context", payload: { model: "codex-auto-review" } }),
    event(startMs - 1000), event(startMs + 1000),
  ].join("\n"));
  const analyzer = createUsageAnalyzer({ root, agents: { bindings: { codex: { enabled: true } } },
    paths: { "codex-sessions": sessions, "codex-archive": archive } });
  const d = analyzer.analyze({ date });
  assert.equal(d.bySource.codex.total, 220);
  assert.deepEqual(d.codexLocal, { reviewTokens: 110, archivedTokens: 110 });
  const prev = analyzer.analyze({ date: localDayKey(startMs - 1000) });
  assert.equal(prev.bySource.codex.total, 110);
  fs.unlinkSync(join(sessions, "rollout-" + id));
  const moved = analyzer.analyze({ date, refresh: true });
  assert.equal(moved.totalTokens, 220);
  assert.equal(moved.codexLocal.archivedTokens, 220);
});

test("Codex 超过 48 MiB 的长会话保留文件首尾用量，分块不截断记录", (t) => {
  const root = mkdtempSync(join(tmpdir(), "td-codex-large-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "long.jsonl");
  const range = dayRange("2026-12-15");
  const event = JSON.stringify({
    type: "event_msg", timestamp: new Date(range.startMs).toISOString(),
    payload: { type: "token_count", info: { last_token_usage: {
      input_tokens: 100, cached_input_tokens: 70, output_tokens: 10,
    } } },
  });
  writeFileSync(file, event + "\n");
  fs.truncateSync(file, 49 * 1024 * 1024 - 41);
  fs.appendFileSync(file, "\n" + event);
  const u = parseCodexSessionFile(file, range);
  assert.deepEqual([u.input, u.cacheRead, u.output, u.exactTurns], [60, 140, 20, 2]);
});

test("Kimi 仅完整匹配旧版首块之后的跨日重放时排除实时累计，保留真实历史与新增", () => {
  const root = mkdtempSync(join(tmpdir(), "td-kimi-replay-"));
  try {
    const today = localDayKey();
    const prev = dayRange(today).startMs - 1000;
    const row = (time) => ({ type: "usage.record", time, model: "k3", usage: { inputOther: 5, inputCacheRead: 20, output: 3 } });
    const wire = join(root, "wire.jsonl");
    writeFileSync(wire, [row(prev), { padding: "测".repeat(400000) }, { padding: "b".repeat(1200000) }, row(prev), row(prev)]
      .map((o) => JSON.stringify(o)).join("\n") + "\n");
    const analyzer = createUsageAnalyzer({ root, paths: { "kimi-wire": root },
      agents: { bindings: { "kimi-desktop": { enabled: true } } } });
    const stale = { input: 10, cacheRead: 40, output: 6, turns: 2, model: "k3" };
    const analyze = (u) => analyzer.analyze({ date: today, refresh: true, liveUsage: { "kimi-desktop": u } });
    assert.equal(analyze(stale).kimiReplayExcluded, 56);
    assert.equal(analyze(stale).totalTokens, 0);
    assert.equal(analyze({ ...stale, output: 7 }).totalTokens, 57);
    assert.equal(analyze({ ...stale, method: "exact" }).totalTokens, 56);
    assert.equal(analyzer.analyze({ date: localDayKey(prev) }).totalTokens, 84);
    fs.appendFileSync(wire, JSON.stringify(row(Date.now())) + "\n");
    assert.equal(analyze(stale).totalTokens, 28);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("当日账本写盘竞态回归：POST /stats/analyze(sync:true) 同步回填 store 内存，后续 saveStats/flushOnExit 绝不冲空当日 stats 文件", async () => {
  const root = mkdtempSync(join(tmpdir(), "td-ledger-race-"));
  const today = localDayKey();
  const tsToday = dayRange(today).startMs + 3600_000;
  try {
    const kimiWireDir = join(root, "mock-kimi", "ws1", "conv-1");
    mkdirSync(kimiWireDir, { recursive: true });
    writeFileSync(join(kimiWireDir, "wire.jsonl"), JSON.stringify({
      type: "usage.record",
      time: tsToday,
      model: "kimi-k2",
      usage: { inputOther: 8000, inputCacheRead: 12000, output: 1500 },
    }) + "\n");

    const agents = { bindings: { "kimi-desktop": { enabled: true } } };
    const store = createStore({ root, fs });
    const analyzer = createUsageAnalyzer({
      root,
      agents,
      paths: {
        "kimi-wire": join(root, "mock-kimi"),
        "kimi-agent": join(root, "none"),
        "deepseek-harness": join(root, "none"),
        "gemini-desktop": join(root, "none"),
        antigravity: join(root, "none"),
        "codex-sessions": join(root, "none"),
        anthropic: join(root, "none"),
        cline: [],
      },
      connectorsOff: false,
    });
    const router = createRouter({ maxBody: 1024 * 1024 });
    registerStats(router, { store, root, usageAnalyzer: analyzer, agents });

    const callRoute = async (method, urlStr, bodyObj = null) => {
      let status = 200, out = "";
      const req = Readable.from(bodyObj != null ? [Buffer.from(JSON.stringify(bodyObj))] : []);
      req.method = method;
      req.url = urlStr;
      req.headers = {};
      const res = {
        writeHead(s) { status = s; return res; },
        end(chunk) { if (chunk) out += String(chunk); },
      };
      await router.dispatch(req, res);
      return { status, data: JSON.parse(out) };
    };

    // 1) 初始内存 usage 为空；执行 POST /stats/analyze (sync: true)
    assert.deepEqual(store.statsSnapshot().usage, {});
    const res = await callRoute("POST", "/stats/analyze", { scope: "bound", days: 7, sync: true });
    assert.equal(res.status, 200);
    assert.ok(res.data.syncedDates.includes(today));

    // 2) 必须已同步回填进 store 内存
    const memSnap = store.statsSnapshot();
    assert.equal(memSnap.usage["kimi-desktop"]?.input, 8000, "analyze sync 必须回填 store 内存 usageBySource");
    assert.equal(memSnap.usage["kimi-desktop"]?.cacheRead, 12000);
    assert.equal(memSnap.usage["kimi-desktop"]?.output, 1500);

    // 3) 触发非 token 事件并立刻写盘（模拟 saveStats 4s 定时器或退出落盘），磁盘当日账本不得被冲空
    store.pushEvent({ source: "kimi-desktop", type: "status", ts: Date.now(), payload: { running: 0 } });
    store.flushOnExit();
    const diskAfterFlush = JSON.parse(fs.readFileSync(join(root, "data", `stats-${today}.json`), "utf8"));
    assert.equal(diskAfterFlush.usage["kimi-desktop"]?.input, 8000, "flushOnExit/writeStats 不得冲空当日已同步用量");
    assert.equal(diskAfterFlush.usage["kimi-desktop"]?.output, 1500);

    // 4) 即使另一份空内存 store 直接 flushOnExit，writeStats 非破坏性合并也必须保留磁盘上更丰富的当日 usage
    const emptyStore = createStore({ root, fs });
    assert.deepEqual(emptyStore.statsSnapshot().usage, {});
    emptyStore.flushOnExit();
    const diskAfterEmptyFlush = JSON.parse(fs.readFileSync(join(root, "data", `stats-${today}.json`), "utf8"));
    assert.equal(diskAfterEmptyFlush.usage["kimi-desktop"]?.input, 8000, "空内存 store 写盘时须非破坏性保留磁盘 usage");
    assert.equal(emptyStore.statsSnapshot().usage["kimi-desktop"]?.input, 8000, "非破坏性写盘同步补回内存");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TD-WIN8：parseDshFile 与 createUsageAnalyzer 优先用 node:zlib 原生解压 .jsonl.zstd（免外部 zstd.exe）并支持旧版 CLI 回退", { skip: typeof zlib.zstdDecompressSync !== "function" }, () => {
  const root = mkdtempSync(join(tmpdir(), "td-dsh-native-zstd-"));
  const today = localDayKey();
  const range = dayRange(today);
  const ts = range.startMs + 3600_000;
  try {
    const sessDir = join(root, "dsh-sessions", "--win-proj--", "session-1");
    mkdirSync(sessDir, { recursive: true });
    const file = join(sessDir, "session.v4.jsonl.zstd");
    // 模拟 DSH 多帧追加写入
    const frames = [
      { type: "request/context", time: ts, data: { model: "deepseek-reasoner" } },
      { type: "user/message", time: ts + 100, data: { message: { content: "分析 Windows 打包方案" } } },
      {
        type: "assistant/message",
        time: ts + 500,
        data: {
          message: { content: "已完成方案分析" },
          usage: { input_tokens: 4000, cache_read_input_tokens: 6000, output_tokens: 800 },
        },
      },
    ].map((o) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(o) + "\n", "utf8")));
    writeFileSync(file, Buffer.concat(frames));

    // 传入不存在的 zstdBin，证明直接走 node:zlib 原生 zstdDecompressSync，零依赖外部 zstd.exe
    const parsed = parseDshFile(file, range, "/nonexistent/zstd-must-not-be-called");
    assert.equal(parsed.model, "deepseek-reasoner");
    assert.equal(parsed.input, 4000);
    assert.equal(parsed.cacheRead, 6000);
    assert.equal(parsed.output, 800);
    assert.equal(parsed.exactTurns, 1);

    // 经 createUsageAnalyzer 端到端扫描 DSH 精确账本
    const analyzer = createUsageAnalyzer({
      root,
      agents: { bindings: { "deepseek-harness": { enabled: true } } },
      zstdBin: "/nonexistent/zstd-must-not-be-called",
      paths: {
        "deepseek-harness": join(root, "dsh-sessions"),
        "kimi-wire": join(root, "none"),
        "kimi-agent": join(root, "none"),
        "gemini-desktop": join(root, "none"),
        antigravity: join(root, "none"),
        "codex-sessions": join(root, "none"),
        anthropic: join(root, "none"),
        cline: [],
      },
    });
    const res = analyzer.analyze({ date: today, scope: "bound", refresh: true });
    assert.equal(res.bySource["deepseek-harness"]?.input, 4000);
    assert.equal(res.bySource["deepseek-harness"]?.cacheRead, 6000);
    assert.equal(res.bySource["deepseek-harness"]?.output, 800);
    assert.equal(res.bySource["deepseek-harness"]?.method, "exact");

    // 模拟旧版 Node（无原生 zstdDecompressSync）且 CLI 缺失时，parseDshFile 优雅返回空桶而不抛未捕获异常
    assert.throws(() => decompressZstdFile(file, "/nonexistent/zstd-cli", { zlibMod: {} }));
    const fallbackEmpty = parseDshFile(file, range, "/nonexistent/zstd-cli", { zlibMod: {} });
    assert.equal(fallbackEmpty.input + fallbackEmpty.cacheRead + fallbackEmpty.output, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
