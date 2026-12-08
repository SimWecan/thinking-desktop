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

import {
  estimateTokensFromText,
  extractExplicitUsage,
  dayRange,
  localDayKey,
  parseAntigravityFile,
  parseDshFile,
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
