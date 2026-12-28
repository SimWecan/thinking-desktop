/**
 * 分段生效日期定价（切换主力模型按起始日期重算）单元与路由集成测试
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import {
  summarizeUsage,
  savePricingConfig,
  loadPricingConfig,
  pricingForDate,
  rateFor,
} from "../server/pricing.mjs";
import { createStore } from "../server/core/store.mjs";
import { createRouter } from "../server/core/http.mjs";
import { createUsageAnalyzer, localDayKey, dayRange } from "../server/usage-analyzer.mjs";
import { register as registerStats } from "../server/routes/stats.mjs";
import { AgentRegistry } from "../server/agents.mjs";

function makeRouterCall(router) {
  return async (method, urlStr, bodyObj = null) => {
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
    return { status, data: out ? JSON.parse(out) : {} };
  };
}

test("pricingForDate / summarizeUsage 按生效日期选择单价快照，旧日期不受后续调价影响", () => {
  const cfg = {
    currency: "CNY",
    usdToCny: 6.67,
    rates: { "kimi-desktop": { input: 2, cacheRead: 0.04, output: 8, currency: "CNY" } },
    rateSchedule: [
      { effectiveFrom: "1970-01-01", rates: { "kimi-desktop": { input: 13, cacheRead: 1.3, output: 68, currency: "CNY" } } },
      { effectiveFrom: "2026-12-25", rates: { "kimi-desktop": { input: 2, cacheRead: 0.04, output: 8, currency: "CNY" } } },
    ],
  };
  assert.equal(pricingForDate(cfg, "2026-12-24").rates["kimi-desktop"].input, 13);
  assert.equal(pricingForDate(cfg, "2026-12-25").rates["kimi-desktop"].input, 2);
  assert.equal(rateFor("k3d2-flash", "kimi-desktop", cfg, "2026-12-24").input, 13);
  assert.equal(rateFor("k3d2-flash", "kimi-desktop", cfg, { date: "2026-12-25" }).input, 2);

  const usage = { "kimi-desktop": { input: 1_000_000, cacheRead: 10_000_000, output: 100_000, model: "k3d1-agent" } };
  const before = summarizeUsage(usage, cfg, { date: "2026-12-24" });
  const after = summarizeUsage(usage, cfg, { date: "2026-12-26" });
  // 旧价：1*13 + 10*1.3 + 0.1*68 = 32.8 CNY；新价：1*2 + 10*0.04 + 0.1*8 = 3.2 CNY
  assert.ok(Math.abs(before.estCost - 32.8) < 1e-6, `before=${before.estCost}`);
  assert.ok(Math.abs(after.estCost - 3.2) < 1e-6, `after=${after.estCost}`);
});

test("POST /stats/pricing 支持 effectiveFrom：仅重算起始日期及之后，跨日汇总为逐日之和，切币种保留计划", async () => {
  const root = mkdtempSync(join(tmpdir(), "td-pricing-sched-"));
  try {
    const d1 = "2026-12-24", d2 = "2026-12-25", d3 = "2026-12-26";
    const dayDir = join(root, "kimi-sessions");
    mkdirSync(dayDir, { recursive: true });
    const rows = [
      [dayRange(d1).startMs + 3_600_000, 1_000_000, 10_000_000, 100_000],
      [dayRange(d2).startMs + 3_600_000, 1_000_000, 10_000_000, 100_000],
      [dayRange(d3).startMs + 3_600_000, 1_000_000, 10_000_000, 100_000],
    ];
    writeFileSync(join(dayDir, "wire.jsonl"), rows.map(([ts, inputOther, inputCacheRead, output]) =>
      JSON.stringify({ type: "usage.record", time: ts, model: ts < dayRange(d2).startMs ? "k3d1-agent" : "k3d2-flash", usage: { inputOther, inputCacheRead, output } })
    ).join("\n") + "\n");

    const agents = new AgentRegistry(root);
    agents.update("kimi-desktop", { enabled: true, path: dayDir });
    const store = createStore({ root, fs });
    const analyzer = createUsageAnalyzer({
      root,
      agents,
      paths: {
        "kimi-wire": dayDir,
        "kimi-agent": join(root, "none"),
        "deepseek-harness": join(root, "none"),
        "antigravity": join(root, "none"),
        "gemini-desktop": join(root, "none"),
        "codex-sessions": join(root, "none"),
        anthropic: join(root, "none"),
        cline: [],
      },
      connectorsOff: false,
    });
    const router = createRouter({ maxBody: 1024 * 1024 });
    registerStats(router, { store, root, usageAnalyzer: analyzer, agents });
    const call = makeRouterCall(router);

    // 初始 k3.1pro 单价（全历史）
    await call("POST", "/stats/pricing", {
      currency: "CNY", usdToCny: 6.67,
      rates: { "kimi-desktop": { input: 13, cacheRead: 1.3, output: 68, currency: "CNY" } },
    });
    const h0 = await call("GET", `/stats/history?days=7&includeMonth=1&month=2026-12&refresh=1`);
    const d1Before = h0.data.monthDays.find((x) => x.date === d1);
    assert.ok(Math.abs(d1Before.bySource["kimi-desktop"].estCost - 32.8) < 1e-4, `initial 12-24 cost=${d1Before.bySource["kimi-desktop"].estCost}`);

    // 自 2026-12-25 切换为 k3.2flash 单价
    const p1 = await call("POST", "/stats/pricing", {
      currency: "CNY", usdToCny: 6.67, effectiveFrom: d2,
      rates: { "kimi-desktop": { input: 2, cacheRead: 0.04, output: 8, currency: "CNY" } },
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.data.effectiveFrom, d2);
    assert.equal(p1.data.rates["kimi-desktop"].input, 2);
    assert.ok(p1.data.rateSchedule.some((s) => s.effectiveFrom === "1970-01-01" && s.rates["kimi-desktop"].input === 13));

    const h1 = await call("GET", `/stats/history?days=7&includeMonth=1&month=2026-12&refresh=1`);
    const md = (d) => h1.data.monthDays.find((x) => x.date === d);
    assert.ok(Math.abs(md(d1).bySource["kimi-desktop"].estCost - 32.8) < 1e-4, `12-24 should keep 32.8, got ${md(d1).bySource["kimi-desktop"].estCost}`);
    assert.ok(Math.abs(md(d2).bySource["kimi-desktop"].estCost - 3.2) < 1e-4, `12-25 should use 3.2, got ${md(d2).bySource["kimi-desktop"].estCost}`);
    assert.ok(Math.abs(md(d3).bySource["kimi-desktop"].estCost - 3.2) < 1e-4);
    // 12 月总费用包含 12-24 旧价与 12-25/26 新价：32.8 + 3.2 + 3.2 = 39.2（不是全部按新价 9.6，也不是全部按旧价 101.4）
    assert.ok(Math.abs(h1.data.month.estCost - 39.2) < 1e-4, `month cost expected 39.2, got ${h1.data.month.estCost}`);
    // 磁盘 stats-*.json 同步时保留 token 用量字段
    assert.equal(loadPricingConfig(root).rateSchedule.length, 2);

    // 仅切换结算币种不清空分段计划
    const pCur = await call("POST", "/stats/pricing", { currency: "USD", usdToCny: 6.67 });
    assert.equal(pCur.status, 200);
    assert.equal(loadPricingConfig(root).rateSchedule.length, 2);
    assert.equal(loadPricingConfig(root).currency, "USD");

    // 非法日期拒绝
    const bad = await call("POST", "/stats/pricing", {
      effectiveFrom: "2026-02-30",
      rates: { "kimi-desktop": { input: 1, cacheRead: 0.1, output: 2, currency: "CNY" } },
    });
    assert.equal(bad.status, 400);

    store.flushOnExit();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("控制台前端接线：重算起始日期输入、开关与保存请求透传 effectiveFrom", () => {
  const mainJs = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  assert.match(html, /id="pricingEffectiveFrom"/);
  assert.match(html, /id="pricingEffectiveEnabled"/);
  assert.match(mainJs, /\$\("pricingEffectiveFrom"\)/);
  assert.match(mainJs, /\$\("pricingEffectiveEnabled"\)/);
  assert.match(mainJs, /payload\.effectiveFrom\s*=\s*effRaw/);
  assert.match(mainJs, /t\("pricingSavedFrom",\s*\{\s*sym:\s*d\.currencySymbol\s*\|\|\s*"\$",\s*date:\s*d\.effectiveFrom\s*\}\)/);
});
