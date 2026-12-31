/**
 * 多厂商客户端适配单元测试（MiMo / 智谱 GLM / Grok Build / Claude Code 升级 / 豆包）：
 * - 厂商预设与跨平台探测覆盖
 * - 连接器装配与隐私默认（captureText: false 下仍发射工具/精确 Token/非正文思考信号）
 * - Grok Build JSONL 连接器与账本解析
 * - Claude Code requestId 去重与子代理日志
 * - MiMo / GLM / Grok / 豆包 2026 参考单价表与 Browser Companion 网页端适配
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import vm from "node:vm";
import { createRouter } from "../server/core/http.mjs";
import { createStore } from "../server/core/store.mjs";
import { register as registerAgents } from "../server/routes/agents.mjs";
import { register as registerStats } from "../server/routes/stats.mjs";

import { VENDOR_PRESETS, detectInstalled, AgentRegistry } from "../server/agents.mjs";
import { assembleConnectors, resolveKimiPaths } from "../server/connectors.mjs";
import { rateFor } from "../server/pricing.mjs";
import { mapGrokBuildLine, GrokBuildConnector } from "../connectors/grok-build.mjs";
import { mapClaudeCodeLine } from "../connectors/claude-code.mjs";
import { mapClineMessage } from "../connectors/cline.mjs";
import { parseClaudeCodeFile, parseGrokSessionFile, createUsageAnalyzer, localDayKey, dayRange, monthDateKeys } from "../server/usage-analyzer.mjs";

test("新增客户端（MiMo / GLM / Grok / 豆包）已在 VENDOR_PRESETS 与 detectInstalled 中完整注册", () => {
  const installed = detectInstalled();
  for (const id of ["mimo-desktop", "glm-desktop", "grok-desktop", "doubao-desktop", "claude-desktop", "anthropic"]) {
    assert.ok(VENDOR_PRESETS[id], `缺少厂商预设: ${id}`);
    assert.equal(typeof installed[id], "boolean", `detectInstalled 缺少: ${id}`);
  }
});

test("assembleConnectors：新增客户端及 Claude Code / Cline 在 captureText=false 时均正确装配", () => {
  const root = mkdtempSync(join(tmpdir(), "td-asm-multi-"));
  try {
    const bindings = {
      "mimo-desktop": { enabled: true, captureText: false },
      "glm-desktop": { enabled: true, captureText: false },
      "grok-desktop": { enabled: true, captureText: false },
      "doubao-desktop": { enabled: true, captureText: false },
      anthropic: { enabled: true, captureText: false },
      cline: { enabled: true, captureText: false },
    };
    const list = assembleConnectors({ root, zstdAvailable: true, connectorsOff: false, bindings });
    const bySrc = new Map();
    for (const c of list) {
      if (!bySrc.has(c.source)) bySrc.set(c.source, []);
      bySrc.get(c.source).push(c);
    }
    assert.ok(bySrc.get("mimo-desktop")?.length >= 2, "mimo-desktop 应挂载进程与活动连接器");
    assert.ok(bySrc.get("glm-desktop")?.length >= 2, "glm-desktop 应挂载进程与活动连接器");
    assert.ok(bySrc.get("grok-desktop")?.some((c) => c.kind === "session"), "grok-desktop 应挂载 GrokBuildConnector");
    assert.ok(bySrc.get("doubao-desktop")?.length >= 2, "doubao-desktop 应挂载进程与活动连接器");
    assert.ok(bySrc.get("anthropic")?.some((c) => c.kind === "session"), "anthropic 在 captureText=false 下也应挂载 ClaudeCodeConnector");
    assert.ok(bySrc.get("cline")?.some((c) => c.kind === "ide"), "cline 在 captureText=false 下也应挂载 ClineConnector");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mapClaudeCodeLine & mapClineMessage：captureText=false 绝不泄露正文，仅发工具/精确 token/非正文信号", () => {
  const ccEvents = mapClaudeCodeLine(JSON.stringify({
    type: "assistant",
    requestId: "req_1",
    message: {
      model: "claude-sonnet-4-5",
      content: [
        { type: "thinking", thinking: "机密推理正文" },
        { type: "text", text: "机密回复正文" },
        { type: "tool_use", name: "Read" },
      ],
      usage: { input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 200 },
    },
  }), { captureText: false });
  assert.equal(ccEvents.some((e) => e.type === "text"), false, "privacy 模式不应发射 text");
  assert.equal(ccEvents.some((e) => e.type === "tool_call" && e.payload.name === "Read"), true);
  assert.equal(ccEvents.some((e) => e.type === "token" && e.payload.output === 200), true);

  const clineEvents = mapClineMessage({ type: "say", say: "reasoning", text: "机密思考内容" }, { captureText: false });
  assert.deepEqual(clineEvents, [{ type: "thought", payload: { note: "cline reasoning" } }]);
});

test("GrokBuildConnector & mapGrokBuildLine：增量尾随 chat_history.jsonl / events.jsonl 并严守隐私开关", () => {
  const root = mkdtempSync(join(tmpdir(), "td-grok-"));
  try {
    const sessDir = join(root, "%2Ftmp%2Fdemo", "019f75d0-ebe1-7db0-a59a-60af9ffa9e71");
    mkdirSync(sessDir, { recursive: true });
    const hist = join(sessDir, "chat_history.jsonl");
    const evf = join(sessDir, "events.jsonl");
    writeFileSync(hist, JSON.stringify({ type: "user", content: [{ type: "text", text: "old prompt" }] }) + "\n");
    writeFileSync(evf, "");

    const got = [];
    const c = new GrokBuildConnector({ dir: root, captureText: false });
    c.onEvent = (e) => got.push(e);
    c.start();
    c._drain();
    assert.equal(got.length, 0, "启动前历史不应回放");

    appendFileSync(evf, JSON.stringify({ type: "turn_started" }) + "\n");
    appendFileSync(hist, JSON.stringify({ type: "reasoning", content: "不能泄露的推理正文" }) + "\n");
    appendFileSync(hist, JSON.stringify({
      type: "assistant",
      model: "grok-4.3",
      content: "最终回答正文",
      tool_calls: [{ function: { name: "bash" } }],
      usage: { prompt_tokens: 2000, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens: 300 },
    }) + "\n");
    appendFileSync(hist, JSON.stringify({ type: "tool_result", output: "ok" }) + "\n");
    appendFileSync(evf, JSON.stringify({ type: "turn_ended", outcome: "ok" }) + "\n");
    c._drain();
    c.stop();

    assert.equal(got.some((e) => e.type === "text"), false, "captureText=false 不得泄露正文");
    assert.ok(got.some((e) => e.type === "status" && e.payload.running === 1));
    assert.ok(got.some((e) => e.type === "thought"));
    assert.ok(got.some((e) => e.type === "tool_call" && e.payload.name === "bash"));
    assert.ok(got.some((e) => e.type === "tool_result"));
    const tok = got.find((e) => e.type === "token");
    assert.ok(tok, "应发射精确 token 事件");
    assert.equal(tok.payload.input, 1200);
    assert.equal(tok.payload.cacheRead, 800);
    assert.equal(tok.payload.output, 300);
    assert.ok(got.some((e) => e.type === "status" && e.payload.running === 0));

    // captureText=true 时输出推理正文
    const withText = mapGrokBuildLine(JSON.stringify({ type: "reasoning", content: "展示推理" }), { captureText: true });
    assert.deepEqual(withText, [{ type: "text", payload: { text: "展示推理", kind: "think" } }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseClaudeCodeFile：按 requestId 去重流式分片 usage，避免重复记账", () => {
  const root = mkdtempSync(join(tmpdir(), "td-cc-dedup-"));
  try {
    const today = localDayKey();
    const range = dayRange(today);
    const ts = new Date(range.startMs + 3600_000).toISOString();
    const f = join(root, "sess.jsonl");
    writeFileSync(f, [
      JSON.stringify({ type: "assistant", requestId: "req_abc", timestamp: ts, message: { model: "claude-sonnet-4", usage: { input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 10 } } }),
      JSON.stringify({ type: "assistant", requestId: "req_abc", timestamp: ts, message: { model: "claude-sonnet-4", usage: { input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 150 } } }),
      JSON.stringify({ type: "assistant", requestId: "req_def", timestamp: ts, message: { model: "claude-sonnet-4", usage: { input_tokens: 500, cache_read_input_tokens: 0, output_tokens: 80 } } }),
    ].join("\n") + "\n");

    const b = parseClaudeCodeFile(f, range);
    assert.equal(b.turns, 2, "同 requestId 仅应计为 1 轮");
    assert.equal(b.input, 1500);
    assert.equal(b.cacheRead, 2000);
    assert.equal(b.output, 230);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseGrokSessionFile & createUsageAnalyzer：支持 Grok Build 估算与 MiMo 数据目录账本扫描", () => {
  const root = mkdtempSync(join(tmpdir(), "td-grok-mimo-usage-"));
  try {
    const today = localDayKey();
    const range = dayRange(today);
    const ts = new Date(range.startMs + 3600_000).toISOString();

    // 1. Grok Build 无 usage 字段时自动结合 summary.json 逆向估算
    const grokSess = join(root, "grok-sessions", "%2Fproj", "u1");
    mkdirSync(grokSess, { recursive: true });
    writeFileSync(join(grokSess, "summary.json"), JSON.stringify({ current_model_id: "grok-4.3", updated_at: ts }));
    const grokHist = join(grokSess, "chat_history.jsonl");
    writeFileSync(grokHist, [
      JSON.stringify({ type: "user", content: [{ type: "text", text: "帮我分析一下架构" }] }),
      JSON.stringify({ type: "reasoning", content: "先检查所有连接器模块与定价规则" }),
      JSON.stringify({ type: "assistant", content: "已经完成架构分析与代码实现。" }),
    ].join("\n") + "\n");

    const gb = parseGrokSessionFile(grokHist, range);
    assert.equal(gb.model, "grok-4.3");
    assert.equal(gb.estimatedTurns, 1);
    assert.ok(gb.output > 0 && gb.input > 0);

    // 2. MiMo Code JSONL 显式 OpenAI usage 提取
    const mimoDir = join(root, "mimocode");
    mkdirSync(mimoDir, { recursive: true });
    writeFileSync(join(mimoDir, "session.jsonl"), JSON.stringify({
      timestamp: ts,
      model: "mimo-v2.6-pro",
      usage: { prompt_tokens: 10_000, prompt_tokens_details: { cached_tokens: 4_000 }, completion_tokens: 1_500 },
    }) + "\n");

    const agents = new AgentRegistry(root);
    agents.update("grok-desktop", { enabled: true });
    agents.update("mimo-desktop", { enabled: true });
    const analyzer = createUsageAnalyzer({
      root,
      agents,
      paths: {
        "grok-desktop": join(root, "grok-sessions"),
        "mimo-desktop": [mimoDir],
      },
    });
    const res = analyzer.analyze({ date: today, scope: "bound", refresh: true });
    assert.ok(res.bySource["grok-desktop"]?.total > 0);
    assert.equal(res.bySource["mimo-desktop"]?.input, 6000);
    assert.equal(res.bySource["mimo-desktop"]?.cacheRead, 4000);
    assert.equal(res.bySource["mimo-desktop"]?.output, 1500);
    assert.equal(res.bySource["mimo-desktop"]?.method, "exact");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pricing.mjs：MiMo / GLM / Grok / 豆包 2026 内置单价表命中准确", () => {
  assert.equal(rateFor("mimo-v2.6-pro", "mimo-desktop").input, 1.0);
  assert.equal(rateFor("mimo-v2.6-flash", "mimo-desktop").input, 0.4);
  assert.equal(rateFor("glm-4.5-air", "glm-desktop").input, 0.11);
  assert.equal(rateFor("glm-5", "glm-desktop").input, 0.6);
  assert.equal(rateFor("grok-4.1-fast", "grok-desktop").input, 0.2);
  assert.equal(rateFor("grok-4.3", "grok-desktop").input, 1.25);
  assert.equal(rateFor("grok-4", "grok-desktop").input, 3.0);
  assert.equal(rateFor("doubao-seed-code", "doubao-desktop").input, 0.17);
  assert.equal(rateFor("doubao-seed-2.1-turbo", "doubao-desktop").input, 0.41);
  assert.equal(rateFor("doubao-seed-2.1-pro", "doubao-desktop").input, 0.83);
});

test("Browser Companion sites.js：识别新增 MiMo / 智谱 GLM / Grok / 豆包 网页端站点", () => {
  const sb = {};
  vm.runInNewContext(
    readFileSync(join(process.cwd(), "tools", "thinking-desktop-tools", "browser-extension", "sites.js"), "utf8"),
    sb,
  );
  assert.equal(sb.TDSites.detectSite("aistudio.xiaomimimo.com")?.source, "mimo-desktop");
  assert.equal(sb.TDSites.detectSite("mimo.xiaomimimo.com")?.source, "mimo-desktop");
  assert.equal(sb.TDSites.detectSite("chatglm.cn")?.source, "glm-desktop");
  assert.equal(sb.TDSites.detectSite("chat.z.ai")?.source, "glm-desktop");
  assert.equal(sb.TDSites.detectSite("grok.com")?.source, "grok-desktop");
  assert.equal(sb.TDSites.detectSite("www.doubao.com")?.source, "doubao-desktop");
});

test("软件内联动：在通道·客户端新增预设/自定义客户端后，系统·集成价目表与概览·预览 Token 账本同步更新", async () => {
  const root = mkdtempSync(join(tmpdir(), "td-linkage-"));
  const today = localDayKey();
  const ts = new Date(dayRange(today).startMs + 3600_000).toISOString();

  try {
    const grokSess = join(root, "grok-sessions", "%2Fdemo", "s1");
    mkdirSync(grokSess, { recursive: true });
    writeFileSync(join(grokSess, "summary.json"), JSON.stringify({ current_model_id: "grok-4.3", updated_at: ts }));
    writeFileSync(join(grokSess, "chat_history.jsonl"), JSON.stringify({
      type: "assistant",
      timestamp: ts,
      model: "grok-4.3",
      content: "done",
      usage: { prompt_tokens: 20_000, prompt_tokens_details: { cached_tokens: 5_000 }, completion_tokens: 2_000 },
    }) + "\n");

    const customDir = join(root, "custom-mimo");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, "log.jsonl"), JSON.stringify({
      timestamp: ts,
      model: "mimo-v2.6-pro",
      usage: { prompt_tokens: 10_000, prompt_tokens_details: { cached_tokens: 2_000 }, completion_tokens: 1_000 },
    }) + "\n");

    const agents = new AgentRegistry(root);
    agents.setConnectedSources([]);
    const store = createStore({ root, fs });
    const usageAnalyzer = createUsageAnalyzer({ root, agents });
    const router = createRouter({ maxBody: 1024 * 1024 });
    const ctx = {
      root, fs, store, agents, usageAnalyzer, connectors: [],
      hub: { broadcast() {} },
      refreshConnectors() { usageAnalyzer.clearCache(); },
    };
    registerAgents(router, ctx);
    registerStats(router, ctx);

    const call = async (method, urlStr, bodyObj = null) => {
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

    // 初始空状态：未绑定任何客户端
    const p0 = await call("GET", "/stats/pricing");
    assert.equal(p0.data.clients.length, 0);
    const h0 = await call("GET", "/stats/history?days=7&scope=bound");
    assert.equal(h0.data.today.totalTokens, 0);

    // 1) 在通道·客户端启用预设 Grok 并指定路径
    const a1 = await call("POST", "/agents", { source: "grok-desktop", enabled: true, captureText: false, path: join(root, "grok-sessions") });
    assert.equal(a1.status, 200);

    // 系统·集成价目表立即出现 grok-desktop
    const p1 = await call("GET", "/stats/pricing");
    const grokPrice = p1.data.clients.find((c) => c.source === "grok-desktop");
    assert.ok(grokPrice, "价目表应立即同步新增的 grok-desktop");
    assert.equal(grokPrice.defaultRate.input, 3.0);

    // 概览·预览 Token 账本立即同步（无需手动 refresh=1，缓存已自动失效）
    const h1 = await call("GET", "/stats/history?days=7&scope=bound");
    assert.equal(h1.data.today.bySource["grok-desktop"]?.input, 15_000);
    assert.equal(h1.data.today.bySource["grok-desktop"]?.cacheRead, 5_000);
    assert.equal(h1.data.today.bySource["grok-desktop"]?.output, 2_000);

    // 2) 在通道·客户端新增自定义客户端（如 MiMo Custom）并绑定目录
    const a2 = await call("POST", "/agents", { action: "create", name: "MiMo Custom", path: customDir });
    assert.equal(a2.status, 200);
    const customId = a2.data.source;
    assert.ok(customId.startsWith("custom-"));

    // 价目表立即同步该自定义客户端并按名称匹配 MiMo 默认费率
    const p2 = await call("GET", "/stats/pricing");
    const customPrice = p2.data.clients.find((c) => c.source === customId);
    assert.ok(customPrice, "价目表应立即同步新增的自定义客户端");
    assert.equal(customPrice.defaultRate.input, 1.0);

    // 概览·预览 Token 账本立即同步该自定义客户端的用量
    const h2 = await call("GET", "/stats/history?days=7&scope=bound");
    assert.equal(h2.data.today.bySource[customId]?.input, 8_000);
    assert.equal(h2.data.today.bySource[customId]?.cacheRead, 2_000);
    assert.equal(h2.data.today.bySource[customId]?.output, 1_000);

    // 3) 移除自定义客户端后，价目表与 Token 账本同步移除
    const a3 = await call("POST", "/agents", { action: "remove", source: customId });
    assert.equal(a3.status, 200);
    const p3 = await call("GET", "/stats/pricing");
    assert.equal(p3.data.clients.some((c) => c.source === customId), false, "移除后价目表应同步清除");
    const h3 = await call("GET", "/stats/history?days=7&scope=bound");
    assert.equal(h3.data.today.bySource[customId], undefined, "移除后 Token 账本应同步清除");

    // 4) 校验前端联动钩子与预设列表存在
    const clientsJs = readFileSync(join(process.cwd(), "web", "console", "clients.js"), "utf8");
    const mainJs = readFileSync(join(process.cwd(), "web", "console", "main.js"), "utf8");
    for (const id of ["antigravity", "mimo-desktop", "glm-desktop", "grok-desktop", "doubao-desktop"]) {
      assert.ok(clientsJs.includes(`"${id}"`), `clients.js 预设下拉应包含 ${id}`);
    }
    assert.ok(clientsJs.includes("notifyClientsChanged"), "clients.js 应在变更后触发联动回调");
    assert.ok(mainJs.includes("window.onClientsChanged") && mainJs.includes("loadPricingConfig") && mainJs.includes("pollUsage(true)"), "main.js 应联动刷新价目表与概览账本");

    store.flushOnExit();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Token 账本四维度（当日/本周/近7日/本月）与热力图弹窗数据结构及前端交互接线", async () => {
  // 1) monthDateKeys 覆盖闰年 2 月与普通月份
  const febLeap = monthDateKeys("2024-02");
  assert.equal(febLeap.monthKey, "2024-02");
  assert.equal(febLeap.dates.length, 29);
  assert.equal(febLeap.dates[0], "2024-02-01");
  assert.equal(febLeap.dates[28], "2024-02-29");

  const dec = monthDateKeys("2026-12");
  assert.equal(dec.dates.length, 31);
  assert.equal(dec.dates[30], "2026-12-31");

  // 2) analyzeWindow + /stats/history?includeMonth=1 保留 7 天预览同时返回月度热力图明细与各端口用量费用
  const root = mkdtempSync(join(tmpdir(), "td-heatmap-"));
  try {
    const fixedNow = new Date(2026, 11, 10, 14, 0, 0).getTime(); // 2026-12-10
    const agents = new AgentRegistry(root);
    agents.setConnectedSources([]);
    const analyzer = createUsageAnalyzer({ root, agents, connectorsOff: true });
    const win = analyzer.analyzeWindow({
      days: 7,
      scope: "bound",
      now: fixedNow,
      includeMonth: true,
      month: "2026-12",
      liveUsageByDate: {
        "2026-12-01": {
          "deepseek-harness": { input: 100_000, cacheRead: 200_000, output: 20_000, turns: 5, model: "deepseek-chat" },
        },
        "2026-12-10": {
          "deepseek-harness": { input: 50_000, cacheRead: 100_000, output: 10_000, turns: 2, model: "deepseek-chat" },
          "kimi-desktop": { input: 40_000, cacheRead: 60_000, output: 15_000, turns: 3, model: "kimi-k2" },
        },
      },
    });

    // 原有预览框维持 7 天窗口
    assert.equal(win.days.length, 7);
    assert.equal(win.monthKey, "2026-12");
    assert.equal(win.monthDays.length, 31);
    assert.equal(win.monthDays[0].date, "2026-12-01");
    assert.equal(win.monthDays[0].totalTokens, 320_000);
    assert.equal(win.monthDays[9].date, "2026-12-10");
    assert.equal(win.monthDays[9].totalTokens, 275_000);
    assert.ok(win.monthDays[9].bySource["deepseek-harness"].estCost > 0);
    assert.ok(win.monthDays[9].bySource["kimi-desktop"].estCost > 0);
    assert.equal(win.monthDays[10].future, true, "未来日期应标记 future=true");
    // 本月汇总包含 12-01（早于近 7 日）与 12-10 两日总和
    assert.equal(win.month.totalTokens, 595_000);
    assert.equal(win.summary7d.totalTokens, 275_000);
    assert.ok(win.month.estCost > win.summary7d.estCost);

    // 3) 路由层 /stats/history?days=7&includeMonth=1&month=2026-12 正确透传 month 与 monthDays
    const store = createStore({ root, fs });
    const router = createRouter({ maxBody: 1024 * 1024 });
    registerStats(router, { root, fs, store, agents, usageAnalyzer: analyzer });
    let status = 200, out = "";
    const req = Readable.from([]);
    req.method = "GET";
    req.url = "/stats/history?days=7&scope=bound&includeMonth=1&month=2026-12";
    req.headers = {};
    const res = { writeHead(s) { status = s; return res; }, end(c) { if (c) out += String(c); } };
    await router.dispatch(req, res);
    assert.equal(status, 200);
    const routeData = JSON.parse(out);
    assert.equal(routeData.days.length, 7);
    assert.equal(routeData.monthKey, "2026-12");
    assert.equal(routeData.monthDays.length, 31);
    assert.ok(routeData.month && typeof routeData.month.totalTokens === "number");
    store.flushOnExit();

    // 4) 前端结构与交互接线校验
    const html = readFileSync(join(process.cwd(), "web", "console.html"), "utf8");
    const mainJs = readFileSync(join(process.cwd(), "web", "console", "main.js"), "utf8");
    const i18nJs = readFileSync(join(process.cwd(), "web", "console", "i18n.js"), "utf8");
    assert.ok(html.includes('data-period="month"'), "概览卡片与弹窗应支持本月周期");
    assert.ok(html.includes('id="usageBars"'), "概览预览框应保留 7 日柱状图");
    assert.ok(html.includes('id="usageOpenModal"'), "概览卡片应提供热力图账本触发按钮");
    assert.ok(html.includes('id="ledgerPop"') && html.includes('id="ledgerHeatmap"') && html.includes('id="ledgerSourceTabs"'), "热力图账本弹窗应包含热力图与端口筛选栏");
    assert.ok(mainJs.includes("openLedgerModal") && mainJs.includes("renderLedgerModal") && mainJs.includes("selectedLedgerSource"), "main.js 应实现热力图弹窗渲染与单端口筛选");
    assert.ok(i18nJs.includes("uPeriodMonth") && i18nJs.includes("renderLedgerModal"), "i18n.js 应包含本月与热力图弹窗词条并随语言切换重绘");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveKimiPaths & assembleConnectors：打通 Windows 自定义盘符（E:\\KimiData）与自定义 path 的 Kimi 状态与会话路径", (t) => {
  // 1) Windows 自定义盘符自动发现（E:\KimiData）
  const winExisting = new Set([
    "E:\\",
    "E:\\KimiData\\kimi-agent",
    "E:\\KimiData\\kimi-agent\\conversation-statuses.json",
    "E:\\KimiData\\daimon-share\\daimon\\runtime\\kimi-code\\home\\sessions",
  ]);
  const winAuto = resolveKimiPaths({
    plat: "win32",
    home: "C:\\Users\\Alice",
    appSupport: "C:\\Users\\Alice\\AppData\\Roaming",
    drives: ["C:\\", "E:\\"],
    existsSyncFn: (p) => winExisting.has(p),
  });
  assert.equal(winAuto.agentDir, "E:\\KimiData\\kimi-agent");
  assert.equal(winAuto.wireDir, "E:\\KimiData\\daimon-share\\daimon\\runtime\\kimi-code\\home\\sessions");

  // 2) bindings["kimi-desktop"].path 指向自定义数据根目录时，同时打通状态 JSON 与 wire sessions
  const root = mkdtempSync(join(tmpdir(), "td-kimi-custom-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const kimiData = join(root, "E_KimiData");
  const agentDir = join(kimiData, "kimi-agent");
  const wireDir = join(kimiData, "daimon-share", "daimon", "runtime", "kimi-code", "home", "sessions");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(wireDir, { recursive: true });
  writeFileSync(join(agentDir, "conversation-statuses.json"), "{}");
  writeFileSync(join(agentDir, "conversation-context-usage.json"), "{}");
  writeFileSync(join(agentDir, "file-edit-journal.json"), "{}");

  const resolved = resolveKimiPaths({ custom: kimiData });
  assert.equal(resolved.agentDir, agentDir);
  assert.equal(resolved.wireDir, wireDir);

  const listNoText = assembleConnectors({
    root,
    zstdAvailable: true,
    connectorsOff: false,
    bindings: { "kimi-desktop": { enabled: true, captureText: false, path: kimiData } },
  });
  const kimiNoText = listNoText.filter((c) => c.source === "kimi-desktop");
  assert.ok(kimiNoText.some((c) => c.path === join(agentDir, "conversation-statuses.json")), "应挂载自定义目录下的 conversation-statuses.json");
  assert.ok(kimiNoText.some((c) => c.path === join(agentDir, "conversation-context-usage.json")), "应挂载自定义目录下的 conversation-context-usage.json");
  assert.ok(kimiNoText.some((c) => c.path === join(agentDir, "file-edit-journal.json")), "应挂载自定义目录下的 file-edit-journal.json");
  assert.ok(kimiNoText.some((c) => c.kind === "process"), "应挂载 Kimi 进程运行态守护");
  assert.ok(kimiNoText.some((c) => c.kind === "activity"), "应挂载 Kimi CPU 活动兜底");
  assert.equal(kimiNoText.some((c) => c.dir === wireDir), false, "captureText=false 不得挂载 KimiWireConnector 读取正文");

  const listWithText = assembleConnectors({
    root,
    zstdAvailable: true,
    connectorsOff: false,
    bindings: { "kimi-desktop": { enabled: true, captureText: true, path: kimiData } },
  });
  const kimiWithText = listWithText.filter((c) => c.source === "kimi-desktop");
  assert.ok(kimiWithText.some((c) => c.dir === wireDir), "captureText=true 应挂载 KimiWireConnector 指向自定义 sessions 目录");
});
