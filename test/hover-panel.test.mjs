import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createStore } from "../server/core/store.mjs";
import { AgentRegistry } from "../server/agents.mjs";
import { createRouter } from "../server/core/http.mjs";
import { register } from "../server/routes/state.mjs";
import { summarizeUsage, savePricingConfig } from "../server/pricing.mjs";
import { createUsageAnalyzer } from "../server/usage-analyzer.mjs";
import { register as registerStats } from "../server/routes/stats.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), "td-panel-"));
  const store = createStore({ root, fs }), agents = new AgentRegistry(root);
  const router = createRouter();
  const ctx = { store, agents, ui: { get: () => ({}) } };
  register(router, ctx);
  agents.bindings = {
    codex: { enabled: true, captureText: true },
    "chatgpt-desktop": { enabled: true },
  };
  t.after(() => {
    store.flushOnExit();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const send = (source, type, payload = {}, ts = Date.now(), extra = {}) =>
    store.pushEvent({ source, type, payload, ts, ...extra });
  async function get(url = "/state?panel=1") {
    let result;
    await router.dispatch({ method: "GET", url }, {
      writeHead(code) { assert.equal(code, 200); },
      end(body) { result = JSON.parse(body); },
    });
    return result;
  }
  return { ctx, send, get, store, agents, root, router };
}

test("按绑定与实际来源统计，共用商标不串数据，工具次数不受榜单长度限制", async (t) => {
  const { store, agents, send, get, root } = fixture(t);
  for (let i = 0; i < 10; i++) send("codex", "tool_call", { name: "tool" + i });
  send("codex", "tool_call", { name: "TOOL0" });
  send("chatgpt-desktop", "tool_call", { name: "tool0" });
  send("ollama", "tool_call", { name: "unbound" });
  const raw = await get("/state");
  assert.equal(raw.panel, undefined);
  assert.equal(raw.tools.length, 8);
  assert.equal(raw.toolCalls, 13);
  const all = (await get()).panel;
  assert.equal(all.toolCalls, 12);
  assert.equal(all.tools.length, 5);
  assert.deepEqual(all.tools[0], { name: "tool0", count: 3 });
  assert.equal(all.events, 12);
  assert.equal(all.rate, 1.2);
  assert.equal(all.series.reduce((a, b) => a + b), 12);
  agents.setView("codex");
  const solo = (await get()).panel;
  assert.equal(solo.events, 11);
  assert.equal(solo.toolCalls, 11);
  assert.equal(solo.tools[0].count, 2);
  assert.equal(solo.rate, 1.1);
  assert.ok(solo.sessions.every((s) => s.source === "codex"));
  store.flushOnExit();
  const loaded = createStore({ root, fs });
  loaded.loadStats();
  assert.equal(loaded.toolCounts.get("tool0").bySource.codex, 2);
  store.restoreStats({ tools: { old: 19 } });
  assert.equal((await get()).panel.incomplete, true);
  assert.equal((await get()).panel.toolCalls, 0);
});

test("高峰速率不受旧的 500 条上限影响，十秒边界和未来事件不计入", async (t) => {
  const { send, get } = fixture(t);
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "log", () => {});
  for (let i = 0; i < 550; i++) send("codex", "thought", {}, now - 1000);
  send("codex", "thought", {}, now - 10000);
  send("codex", "thought", {}, now + 1000);
  assert.equal((await get()).panel.rate, 55);
});

test("用量按账本、当前币种和视图取值，未计量来源不补零，排除已禁用客户端", async (t) => {
  const { ctx, agents, send, get } = fixture(t);
  send("codex", "token", { input: 5, output: 2 });
  let calls = 0;
  ctx.usageAnalyzer = { analyze({ scope, liveUsage }) {
    calls++;
    assert.equal(scope, "bound");
    assert.equal(liveUsage.codex.input, 5);
    return { ...summarizeUsage({
      codex: { input: 300000, cacheRead: 100000, output: 50000, method: "hybrid" },
      ollama: { input: 7000000 },
    }, { currency: "CNY", rates: { codex: { input: 2, cacheRead: 1, output: 4, currency: "CNY" } } }), analyzedAt: 123 };
  } };
  await get("/state");
  assert.equal(calls, 0);
  assert.deepEqual((await get()).panel.usage, {
    total: 450000, measured: 1, estimated: true, cacheRate: .25, symbol: "¥", cost: .9, analyzedAt: 123,
  });
  agents.setView("chatgpt-desktop");
  assert.equal((await get()).panel.usage, null);
  agents.setView("codex");
  ctx.usageAnalyzer.analyze = () => { throw new Error("read failed"); };
  const fallback = (await get()).panel.usage;
  assert.equal(fallback.total, 7);
  assert.equal(fallback.analyzedAt, null);
});

test("悬停汇总与控制台今日账本一致，按总价舍入且不累加分项舍入误差", async (t) => {
  const { ctx, send, get, agents, root, router } = fixture(t);
  const rate = { input: 1, output: 1, cacheRead: 1, currency: "USD" };
  savePricingConfig(root, { currency: "USD", rates: { codex: rate, "chatgpt-desktop": rate } });
  ctx.usageAnalyzer = createUsageAnalyzer({ root, agents, paths: {} });
  registerStats(router, { ...ctx, root });
  for (const source of Object.keys(agents.bindings)) send(source, "token", { input: 7470, cacheRead: 0, output: 0 });
  const { today } = await get("/stats/history?days=7&scope=bound&includeMonth=1");
  const { usage } = (await get()).panel;
  assert.equal(today.estCost, .0149);
  assert.equal(usage.total, today.totalTokens);
  assert.equal(usage.cost, today.estCost);
  assert.equal(usage.cacheRate, today.cacheHitRate);
  agents.setView("codex");
  assert.equal((await get()).panel.usage.cost, today.bySource.codex.estCost);
});

test("上下文快照不沿用旧会话窗口或用量，未知占用与实测零分开", async (t) => {
  const { send, get } = fixture(t);
  send("codex", "token", { input: 300, used: 300, window: 1000 });
  assert.equal((await get()).tokens.codex.pct, .3);
  send("codex", "token", { input: 120, used: 120 });
  assert.equal((await get()).tokens.codex.pct, null);
  send("codex", "token", { input: 0, used: 0, window: 1000 });
  assert.equal((await get()).tokens.codex.pct, 0);
  send("codex", "token", { snapshot: true, maxUsage: .45 });
  const snapshot = (await get()).tokens.codex;
  assert.equal(snapshot.pct, .45);
  assert.equal(snapshot.used, null);
  assert.equal(snapshot.window, null);
  send("anthropic", "token", { input: 30, used: 30 });
  assert.equal((await get()).tokens.anthropic.pct, null);
});

test("仅显示今日授权正文和当前视图待确认项，标示演示数据，恢复后清掉模拟曲线", async (t) => {
  const { agents, store, send, get } = fixture(t);
  const now = Date.now();
  store.replaceTexts([
    { source: "codex", ts: now - 86400000, text: "昨天" },
    { source: "chatgpt-desktop", ts: now, text: "未开正文" },
    { source: "codex", ts: now, text: "今日" },
  ]);
  send("chatgpt-desktop", "status", { waiting: true, title: "确认" });
  assert.equal((await get()).panel.waiting.length, 1);
  agents.setView("codex");
  const panel = (await get()).panel;
  assert.equal(panel.waiting.length, 0);
  assert.deepEqual(panel.texts.map((x) => x.text), ["今日"]);
  const backup = store.statsSnapshot();
  send("codex", "text", { text: "模拟" }, now, { __test: true });
  assert.equal((await get()).panel.test, true);
  store.restoreStats(backup);
  const restored = (await get()).panel;
  assert.equal(restored.test, false);
  assert.equal(restored.rate, 0);
  assert.ok(restored.series.every((v) => !v));
  assert.deepEqual(restored.texts.map((x) => x.text), ["今日"]);
});

test("午夜后即使没有新事件也清零今日统计，延迟写入仍落在原日期", async (t) => {
  const { store, send, get, root } = fixture(t);
  let now = new Date(2026, 11, 15, 23, 59, 59).getTime();
  t.mock.method(Date, "now", () => now);
  send("codex", "tool_call", { name: "read" });
  assert.equal((await get()).panel.events, 1);
  now += 2000;
  const next = await get();
  assert.equal(next.date, "2026-12-16");
  assert.equal(next.panel.events, 0);
  assert.equal(next.panel.toolCalls, 0);
  assert.equal(store.statsSnapshot().totalEvents, 0);
  const saved = JSON.parse(fs.readFileSync(join(root, "data/stats-2026-12-15.json"), "utf8"));
  assert.equal(saved.tools.read.count, 1);
});

test("弹窗首屏立即请求，隐藏时停更，重新打开不闪回旧值，断线后恢复", async (t) => {
  const { send, get, agents } = fixture(t);
  agents.setView("codex");
  send("codex", "token", { used: 120, input: 120, output: 22 });
  send("codex", "text", { text: "已采集" });
  const node = () => {
    const classes = new Set();
    return {
      classList: { add: (k) => classes.add(k), remove: (k) => classes.delete(k), contains: (k) => classes.has(k),
        toggle: (k, v) => v ? classes.add(k) : classes.delete(k) },
      children: [], dataset: {}, style: {}, addEventListener() {}, querySelector: () => null,
      append(...els) { this.children.push(...els); }, appendChild(el) { this.children.push(el); },
      insertBefore(el) { this.children.push(el); }, remove() {},
    };
  };
  const html = fs.readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
  const ids = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => [m[1], node()]));
  let tick, requests = 0, offline = false;
  const page = vm.createContext({
    URLSearchParams, AbortController, performance,
    location: { search: "?panel=1" }, addEventListener() {}, EventSource: class { addEventListener() {} },
    setInterval(fn) { tick = fn; }, setTimeout() {}, clearTimeout() {},
    halo: ids.halo, document: { getElementById: (id) => ids[id], body: node(), documentElement: node(),
      createElement: node, createDocumentFragment: node, createTextNode: (text) => ({ text }) },
    async fetch(url) {
      if (url === "/debug") return {};
      assert.equal(url, "/state?panel=1");
      requests++;
      if (offline) return { ok: false, status: 503 };
      const s = await get(url);
      return { ok: true, json: async () => s };
    },
  });
  page.window = page;
  for (const name of ["lib/td-logic", "lib/panel", "wall/text", "wall/panel", "runtime", "wall/main"]) {
    vm.runInContext(fs.readFileSync(new URL("../web/" + name + ".js", import.meta.url), "utf8"), page);
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  assert.equal(requests, 1);
  assert.match(ids["pn-stats"].innerHTML, /今日事件 <b>2/);
  assert.match(ids["pn-ctx"].children[0].innerHTML, /class="pc">—/);
  assert.match(ids["pn-usage"].textContent, /142 tok/);
  page.__tdPanelVisible(false);
  await tick();
  assert.equal(requests, 1);
  offline = true;
  page.__tdPanelVisible(true);
  assert.ok(ids.panel.classList.contains("unavailable"));
  await settle();
  assert.match(ids["pn-message"].textContent, /重试/);
  offline = false;
  send("codex", "tool_call", { name: "read" });
  await tick();
  assert.ok(!ids.panel.classList.contains("unavailable"));
  assert.match(ids["pn-stats"].innerHTML, /今日工具调用 <b>1/);
});
