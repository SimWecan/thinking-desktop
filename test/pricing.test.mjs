/**
 * Token 用量与成本账本单元测试
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { summarizeUsage, rateFor, savePricingConfig, loadPricingConfig } from "../server/pricing.mjs";
import { createStore } from "../server/core/store.mjs";
import { createRouter } from "../server/core/http.mjs";
import { createUsageAnalyzer, localDayKey, dayRange } from "../server/usage-analyzer.mjs";
import { register as registerStats } from "../server/routes/stats.mjs";
import { AgentRegistry } from "../server/agents.mjs";

test("summarizeUsage：正确计算总 Token、缓存命中率与估算成本", () => {
  const custom = { "deepseek-flash": { input: 0.2, cacheRead: 0.05, output: 1.0 } };
  const s = summarizeUsage({
    "deepseek-harness": { input: 500_000, cacheRead: 1_500_000, output: 100_000, turns: 4, model: "deepseek-flash" },
  }, custom);

  assert.equal(s.totalInput, 500_000);
  assert.equal(s.totalCacheRead, 1_500_000);
  assert.equal(s.totalOutput, 100_000);
  assert.equal(s.totalTokens, 2_100_000);
  assert.equal(s.cacheHitRate, 0.75);
  // 0.5*0.2 + 1.5*0.05 + 0.1*1.0 = 0.1 + 0.075 + 0.1 = 0.275
  assert.ok(Math.abs(s.estCostUsd - 0.275) < 1e-6);
  assert.equal(rateFor("unknown", "kimi-desktop").input, 0.6);
  assert.equal(rateFor("qwen2.5:14b", "ollama").input, 0);
  assert.equal(rateFor("claude-3-5-haiku", "anthropic").input, 0.8);
});

test("store 累计 token 明细并忽略 snapshot 快照事件", () => {
  const root = mkdtempSync(join(tmpdir(), "td-usage-"));
  const store = createStore({ root, fs });
  const agents = new AgentRegistry(root);
  try {
    const now = Date.now();
    store.pushEvent({
      source: "deepseek-harness",
      type: "token",
      ts: now,
      payload: { model: "deepseek-chat", input: 1000, cacheRead: 3000, output: 500, used: 4000, window: 100000 },
    });
    // Kimi snapshot 不应计入累计总量
    store.pushEvent({
      source: "kimi-desktop",
      type: "token",
      ts: now + 1,
      payload: { model: "kimi-k2", maxUsage: 0.4, snapshot: true },
    });
    const st = store.state({ agents, ui: {}, presence: {} });
    assert.equal(st.usage.totalTokens, 4500);
    assert.equal(st.usage.cacheHitRate, 0.75);
    assert.equal(st.usage.bySource["kimi-desktop"], undefined);

    const snap = store.statsSnapshot();
    assert.equal(snap.usage["deepseek-harness"].input, 1000);
    store.restoreStats(snap);
    assert.equal(store.state({ agents, ui: {}, presence: {} }).usage.totalTokens, 4500);
  } finally {
    store.flushOnExit();
    rmSync(root, { recursive: true, force: true });
  }
});

test("多币种定价（$ / ¥）：支持混合币种单价、汇率折算与实时重算", async () => {
  const root = mkdtempSync(join(tmpdir(), "td-pricing-multi-"));
  const today = localDayKey();
  const tsToday = dayRange(today).startMs + 3600_000;

  try {
    // 1. 纯函数混合币种验证：DeepSeek 用人民币 ¥ 计价 + Gemini 用美元 $ 计价，全局以 CNY(¥) 展示（汇率 7.2）
    const cfg = savePricingConfig(root, {
      currency: "CNY",
      usdToCny: 7.2,
      rates: {
        "deepseek-harness": { input: 2.0, cacheRead: 0.2, output: 3.0, currency: "CNY" },
        "gemini-desktop": { input: 1.0, cacheRead: 0.25, output: 4.0, currency: "USD" },
      },
    });
    assert.equal(cfg.currency, "CNY");
    assert.equal(loadPricingConfig(root).usdToCny, 7.2);

    const sum = summarizeUsage({
      "deepseek-harness": { input: 1_000_000, cacheRead: 5_000_000, output: 500_000, turns: 3, model: "deepseek-chat" },
      "gemini-desktop": { input: 1_000_000, cacheRead: 0, output: 250_000, turns: 2, model: "gemini-antigravity" },
    }, cfg);

    // DeepSeek: 1*2 + 5*0.2 + 0.5*3 = 4.5 CNY
    // Gemini: (1*1 + 0.25*4) = 2.0 USD = 14.4 CNY
    // Total: 18.9 CNY (2.625 USD)
    assert.equal(sum.currency, "CNY");
    assert.equal(sum.currencySymbol, "¥");
    assert.ok(Math.abs(sum.bySource["deepseek-harness"].estCost - 4.5) < 1e-4);
    assert.ok(Math.abs(sum.bySource["gemini-desktop"].estCost - 14.4) < 1e-4);
    assert.ok(Math.abs(sum.estCost - 18.9) < 1e-4);
    assert.ok(Math.abs(sum.estCostUsd - 2.625) < 1e-4);
    assert.equal(sum.bySource["deepseek-harness"].appliedRate.isCustom, true);
    assert.equal(sum.bySource["deepseek-harness"].appliedRate.currencySymbol, "¥");

    // 2. 端到端 HTTP 路由：GET/POST /stats/pricing 与逆向解析重算联动
    const agDir = join(root, "mock-ag", "conv-1", ".system_generated", "logs");
    mkdirSync(agDir, { recursive: true });
    writeFileSync(join(agDir, "transcript.jsonl"), JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: new Date(tsToday).toISOString(),
      input_tokens: 1_000_000,
      cache_read_tokens: 0,
      output_tokens: 500_000,
    }) + "\n");

    const agents = new AgentRegistry(root);
    agents.update("gemini-desktop", { enabled: true });
    const store = createStore({ root, fs });
    const analyzer = createUsageAnalyzer({
      root,
      agents,
      paths: {
        "gemini-desktop": join(root, "mock-ag"),
        "deepseek-harness": join(root, "none"),
        "kimi-wire": join(root, "none"),
        "kimi-agent": join(root, "none"),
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

    const g0 = await callRoute("GET", "/stats/pricing");
    assert.equal(g0.status, 200);
    assert.equal(g0.data.currency, "CNY");
    assert.ok(g0.data.clients.some((c) => c.source === "gemini-desktop"));

    // 更新为人民币直接定价：输入 ¥10 / 1M，输出 ¥20 / 1M → 1M*10 + 0.5M*20 = ¥20.00
    const p1 = await callRoute("POST", "/stats/pricing", {
      currency: "CNY",
      usdToCny: 7.25,
      rates: { "gemini-desktop": { input: 10, cacheRead: 2, output: 20, currency: "CNY" } },
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.data.ok, true);

    const u1 = await callRoute("GET", "/stats/usage?scope=bound");
    assert.equal(u1.data.currency, "CNY");
    assert.equal(u1.data.currencySymbol, "¥");
    assert.ok(Math.abs(u1.data.estCost - 20.0) < 1e-4, `expected ¥20, got ${u1.data.estCost}`);

    // 恢复默认单价并切回美元 $：Gemini 默认 1.25 / 5.0 → 1M*1.25 + 0.5M*5.0 = $3.75
    const p2 = await callRoute("POST", "/stats/pricing", { reset: true, currency: "USD", usdToCny: 7.25 });
    assert.equal(p2.status, 200);
    assert.deepEqual(p2.data.rates, {});

    const u2 = await callRoute("GET", "/stats/usage?scope=bound");
    assert.equal(u2.data.currency, "USD");
    assert.equal(u2.data.currencySymbol, "$");
    assert.ok(Math.abs(u2.data.estCost - 3.75) < 1e-4, `expected $3.75, got ${u2.data.estCost}`);
    store.flushOnExit();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rateSchedule 管理路由（新增/删除分段）与控制台分段单价 UI 接线", async () => {
  const root = mkdtempSync(join(tmpdir(), "td-pricing-sched-ui-"));
  const store = createStore({ root, fs });
  const agents = new AgentRegistry(root);
  agents.update("kimi-desktop", { enabled: true });
  const router = createRouter({ maxBody: 1024 * 1024 });
  registerStats(router, { store, root, agents });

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

  try {
    // 1) 创建基础单价 + 两个分段单价
    await callRoute("POST", "/stats/pricing", {
      currency: "CNY", usdToCny: 7.2,
      rates: { "kimi-desktop": { input: 10, cacheRead: 1, output: 30, currency: "CNY" } },
    });
    const add1 = await callRoute("POST", "/stats/pricing", {
      currency: "CNY", usdToCny: 7.2, effectiveFrom: "2026-12-20",
      rates: { "kimi-desktop": { input: 5, cacheRead: 0.5, output: 15, currency: "CNY" } },
    });
    assert.equal(add1.status, 200);
    assert.equal(add1.data.rateSchedule.length, 2);

    const add2 = await callRoute("POST", "/stats/pricing", {
      currency: "CNY", usdToCny: 7.2, effectiveFrom: "2026-12-28",
      rates: { "kimi-desktop": { input: 2, cacheRead: 0.2, output: 8, currency: "CNY" } },
    });
    assert.equal(add2.status, 200);
    assert.equal(add2.data.rateSchedule.length, 3);

    // 2) 不允许删除 1970-01-01 历史基线
    const badDel = await callRoute("POST", "/stats/pricing", { deleteEffectiveFrom: "1970-01-01" });
    assert.equal(badDel.status, 400);

    // 3) 删除 2026-12-28 后剩 2 段，删除 2026-12-20 后仅余基线则自动还原为统一单价
    const del1 = await callRoute("POST", "/stats/pricing", { deleteEffectiveFrom: "2026-12-28" });
    assert.equal(del1.status, 200);
    assert.equal(del1.data.rateSchedule.length, 2);
    assert.equal(del1.data.rates["kimi-desktop"].input, 5);

    const del2 = await callRoute("POST", "/stats/pricing", { deleteEffectiveFrom: "2026-12-20" });
    assert.equal(del2.status, 200);
    assert.deepEqual(del2.data.rateSchedule, []);
    assert.equal(del2.data.rates["kimi-desktop"].input, 10);

    // 4) 校验控制台 HTML / main.js / i18n.js 分段单价可视化管理面板接线
    const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
    const mainJs = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
    const i18nJs = fs.readFileSync(new URL("../web/console/i18n.js", import.meta.url), "utf8");
    assert.ok(html.includes('id="pricingScheduleBox"') && html.includes('id="pricingScheduleList"') && html.includes('id="pricingScheduleAdd"'),
      "console.html 须提供 rateSchedule 可视化管理区与新增分段按钮");
    assert.ok(mainJs.includes("function renderPricingSchedule()") && mainJs.includes("deletePricingSchedule"),
      "main.js 须实现分段单价渲染、载入编辑与删除");
    assert.ok(mainJs.includes("deleteEffectiveFrom"), "main.js 须调用 deleteEffectiveFrom 接口删除分段");
    for (const key of ["pricingScheduleTitle", "pricingScheduleAdd", "pricingScheduleEmpty", "pricingScheduleFrom", "pricingScheduleEdit", "pricingScheduleDel"]) {
      const hits = i18nJs.match(new RegExp(`\\b${key}:`, "g")) || [];
      assert.ok(hits.length >= 2, `i18n.js 须具备中英文双语词条: ${key}`);
    }
    store.flushOnExit();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
