/**
 * Break-UI 单元回归：不依赖 Chrome 或真实本机 Agent，直接通过 vm 验证
 * - 标记局部刷新后的焦点保持与不覆盖回调焦点
 * - Console poll / pollLogs 单飞防重入与异常后释放
 * - 价格输入框在客户端变更刷新下的焦点/草稿/光标保护
 * - Tray SSE appearance 窗口合并器（首事件立即 + 窗口合并 + 尾事件兜底）与单飞轮询
 * 运行：npm test（node --test test/*.test.mjs）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createBreakFixture, startMockServer } from "./break-ui-browser.mjs";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const consoleMain = read("web/console/main.js");
const shellCss = read("web/console/shell.css");
const clientsJs = read("web/console/clients.js");
const trayMain = read("web/tray/main.js");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 仅供上述函数切片使用的最小 DOM 模型：支持 class/id/data 属性查询、contains、closest 与焦点语义。
class MiniEl {
  constructor(tag = "div", doc = null) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentElement = null;
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.className = "";
    this.value = "";
    this.textContent = "";
    this.disabled = false;
    this.isConnected = true;
    this.type = "";
    this.selectionStart = null;
    this.selectionEnd = null;
    this._listeners = {};
  }
  get classList() {
    const self = this;
    return {
      contains: (c) => self.className.split(/\s+/).includes(c),
      add: (...cs) => { const s = new Set(self.className.split(/\s+/).filter(Boolean)); cs.forEach((c) => s.add(c)); self.className = [...s].join(" "); },
      remove: (...cs) => { const s = new Set(self.className.split(/\s+/).filter(Boolean)); cs.forEach((c) => s.delete(c)); self.className = [...s].join(" "); },
      toggle: (c, on) => { const has = self.classList.contains(c); const next = on ?? !has; if (next) self.classList.add(c); else self.classList.remove(c); return next; },
    };
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k === "class") this.className = String(v);
    if (k === "value") this.value = String(v);
    if (k === "type") this.type = String(v);
    if (k.startsWith("data-")) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
  }
  getAttribute(k) {
    if (k === "class") return this.className;
    if (k in this.attributes) return this.attributes[k];
    if (k.startsWith("data-")) {
      const key = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return this.dataset[key] ?? null;
    }
    return null;
  }
  removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  appendChild(child) {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    child.isConnected = true;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    child.parentElement = null;
    child._detach();
    return child;
  }
  _detach() {
    this.isConnected = false;
    if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
    for (const c of this.children) c._detach();
  }
  remove() { this.parentElement?.removeChild(this); }
  insertBefore(child, ref) {
    if (child.parentElement) child.parentElement.removeChild(child);
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx < 0) this.children.push(child); else this.children.splice(idx, 0, child);
    child.parentElement = this;
    child.isConnected = true;
    return child;
  }
  contains(node) { for (let p = node; p; p = p.parentElement) if (p === this) return true; return false; }
  _descendants(out = []) {
    for (const c of this.children) { out.push(c); c._descendants(out); }
    return out;
  }
  _matches(sel) { return matchesCompound(this, sel); }
  querySelectorAll(sel) {
    const sels = sel.split(",").map((s) => s.trim());
    return this._descendants().filter((el) => sels.some((s) => matchesSelector(el, s)));
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  closest(sel) {
    const sels = sel.split(",").map((s) => s.trim());
    for (let p = this; p; p = p.parentElement) if (sels.some((s) => matchesSelector(p, s))) return p;
    return null;
  }
  focus() { if (this.isConnected) { if (this.ownerDocument) this.ownerDocument.activeElement = this; } }
  blur() { if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
  setSelectionRange(s, e) { if (this.type === "number") throw new Error("InvalidStateError"); this.selectionStart = s; this.selectionEnd = e; }
  set innerHTML(html) {
    for (const c of this.children) { c.parentElement = null; c._detach(); }
    this.children = [];
    const src = String(html || "");
    if (!src) return;
    // 解析 select 块（含 selected option）以及平铺的 input/button/span。
    const selectRe = /<select\b([^>]*)>([\s\S]*?)<\/select>/g;
    const flatRe = /<(input|button|span)\b([^>]*)(?:>([\s\S]*?)<\/\1>)?/g;
    const parsed = [];
    let m;
    while ((m = selectRe.exec(src))) parsed.push({ tag: "select", attrs: m[1], body: m[2], index: m.index });
    while ((m = flatRe.exec(src))) parsed.push({ tag: m[1], attrs: m[2], body: m[3] || "", index: m.index });
    parsed.sort((a, b) => a.index - b.index);
    const applyAttrs = (el, text) => {
      const re = /([a-zA-Z-]+)(?:="([^"]*)")?/g;
      let a;
      while ((a = re.exec(text))) {
        if (["selected", "disabled"].includes(a[1]) && a[2] === undefined) { if (a[1] === "disabled") el.disabled = true; continue; }
        if (a[1] === "class") el.className = a[2] || "";
        else el.setAttribute(a[1], a[2] ?? "");
      }
    };
    for (const item of parsed) {
      const el = new MiniEl(item.tag, this.ownerDocument);
      applyAttrs(el, item.attrs);
      if (item.tag === "select") {
        const opts = [...item.body.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/g)];
        for (const [, oa, label] of opts) {
          const opt = new MiniEl("option", this.ownerDocument);
          applyAttrs(opt, oa);
          opt.textContent = label;
          el.appendChild(opt);
          if (/\bselected\b/.test(oa) || !el.value) el.value = opt.getAttribute("value") || label;
        }
      } else {
        el.textContent = item.body;
      }
      this.appendChild(el);
    }
  }
  get innerHTML() { return ""; }
}

function matchesCompound(el, compound) {
  const m = compound.trim().match(/^([^.#]*)([\s\S]*)$/);
  const tag = (m?.[1] || "").trim();
  if (tag && tag !== "*" && el.tagName !== tag.toUpperCase()) return false;
  for (const token of (m?.[2] || "").match(/[.#][^.#]+/g) || []) {
    if (token.startsWith(".") && !el.classList.contains(token.slice(1))) return false;
    if (token.startsWith("#") && (el.getAttribute("id") || el.id) !== token.slice(1)) return false;
  }
  return true;
}

function matchesSelector(el, sel) {
  const chain = sel.trim().split(/\s+/);
  if (!chain.length || !matchesCompound(el, chain.at(-1))) return false;
  let cur = el.parentElement;
  for (let i = chain.length - 2; i >= 0; i--) {
    while (cur && !matchesCompound(cur, chain[i])) cur = cur.parentElement;
    if (!cur) return false;
    cur = cur.parentElement;
  }
  return true;
}

function makeDoc() {
  const doc = { activeElement: null };
  doc.body = new MiniEl("body", doc);
  doc.activeElement = doc.body;
  doc.createElement = (tag) => new MiniEl(tag, doc);
  doc.querySelectorAll = (sel) => doc.body.querySelectorAll(sel);
  return doc;
}

function loadFocusHelpers(doc) {
  const start = consoleMain.indexOf("function innerFocusToken(");
  const end = consoleMain.indexOf("function setNodeText(", start);
  assert.ok(start >= 0 && end > start);
  const ctx = vm.createContext({ document: doc });
  vm.runInContext(consoleMain.slice(start, end), ctx);
  return ctx;
}

test("setMarkupIfChanged：DOM 重建后按 data-date/data-source 恢复焦点，且不覆盖回调设置的新焦点", () => {
  const doc = makeDoc();
  const ctx = loadFocusHelpers(doc);
  const box = new MiniEl("div", doc);
  doc.body.appendChild(box);
  const outside = new MiniEl("input", doc);
  doc.body.appendChild(outside);

  const html1 = '<button class="u-day" data-date="2026-12-22">22</button><button class="u-day" data-date="2026-12-23">23</button>';
  ctx.setMarkupIfChanged(box, "v1", html1);
  const first = box.querySelectorAll("button")[1];
  first.focus();
  assert.equal(doc.activeElement, first);

  const html2 = '<button class="u-day" data-date="2026-12-22">22</button><button class="u-day" data-date="2026-12-23">23</button><button class="u-day" data-date="2026-12-24">24</button>';
  const changed = ctx.setMarkupIfChanged(box, "v2", html2);
  assert.equal(changed, true);
  assert.equal(doc.activeElement?.dataset?.date, "2026-12-23", "数据变化重建后焦点回到同日期柱");
  assert.equal(doc.activeElement === first, false, "原节点已被替换，焦点在等效新节点上");

  // renderKey 未变时不触碰 DOM。
  const nodeBefore = doc.activeElement;
  assert.equal(ctx.setMarkupIfChanged(box, "v2", html2), false);
  assert.equal(doc.activeElement, nodeBefore);

  // 外部输入框有焦点时，容器重建不影响它。
  outside.focus();
  ctx.setMarkupIfChanged(box, "v3", html2.replace("24", "25"));
  assert.equal(doc.activeElement, outside);

  // onUpdate 主动转移焦点时，恢复逻辑不覆盖回调意图。
  box.querySelectorAll("button")[0].focus();
  ctx.setMarkupIfChanged(box, "v4", html2, () => { outside.focus(); });
  assert.equal(doc.activeElement, outside, "onUpdate 主动聚焦外部控件时不得被抢回");
});

test("Console poll 与 pollLogs 单飞：并发调用只发一组请求，异常后标志位正确释放", async () => {
  const start = consoleMain.indexOf("let pollInFlight = false;");
  const end = consoleMain.indexOf("async function restart(", start);
  assert.ok(start >= 0 && end > start);
  const counts = { health: 0, logs: 0 };
  let failHealth = false;
  const nodes = {};
  const nodeFor = (id) => nodes[id] ||= {
    style: {}, classList: { add() {}, remove() {} }, dataset: {},
    textContent: "", innerHTML: "", scrollTop: 0, scrollHeight: 0,
  };
  const ctx = vm.createContext({
    $: (id) => nodeFor(id),
    document: { hidden: false },
    svcState: "", connectionHealthState: "", lastHealthSnapshot: null, lastHealthCheckAt: 0,
    renderConnectionHealth() {}, upSince: 0, renderGuideStatus() {}, currentAppVersion: "",
    wallpaperBusy: false, wallpaperEnabled: true, renderWallpaperToggle() {}, pushCpuSample() {},
    activeTab: "overview", pollUsage() {}, renderChannelTable() {}, restarting: false,
    logEmpty: false, t: (k) => k, fmtUptime: () => "1h", setTextIfChanged(id, val) { nodeFor(id).textContent = String(val); },
    setTimeout, clearTimeout,
    fetch: async (url) => {
      if (url.startsWith("/health")) {
        counts.health++;
        await sleep(40);
        if (failHealth) return { ok: false, json: async () => ({}) };
        return { ok: true, json: async () => ({ ok: true, uptimeMs: 100000, cpuPct: 10, rssMb: 200, connectors: [], wallpaper: { enabled: true } }) };
      }
      if (url.startsWith("/version")) return { ok: true, text: async () => "261221" };
      if (url.startsWith("/state")) return { ok: true, json: async () => ({ waitingInputs: [] }) };
      if (url.startsWith("/logs")) {
        counts.logs++;
        await sleep(25);
        return { ok: true, json: async () => ({ lines: ["line-a"], sizeKb: 1 }) };
      }
      return { ok: true, json: async () => ({}) };
    },
  });
  vm.runInContext(consoleMain.slice(start, end), ctx);
  await Promise.all([ctx.poll(), ctx.poll(), ctx.poll(), ctx.pollLogs(), ctx.pollLogs()]);
  assert.equal(counts.health, 1, "并发 poll 只发出 1 个 /health");
  assert.equal(counts.logs, 1, "并发 pollLogs 只发出 1 个 /logs");

  failHealth = true;
  await ctx.poll();
  failHealth = false;
  await ctx.poll();
  assert.equal(counts.health, 3, "失败 finally 释放单飞锁，后续轮询可正常恢复");
});

test("价格表刷新保留行内输入焦点、草稿值与汇率草稿", async () => {
  const doc = makeDoc();
  const wrap = new MiniEl("div", doc);
  wrap.setAttribute("id", "pricingRows");
  doc.body.appendChild(wrap);
  const fxInput = new MiniEl("input", doc);
  fxInput.value = "7.25";
  const nodes = { pricingRows: wrap, pricingFx: fxInput };
  const $ = (id) => nodes[id] || (nodes[id] = new MiniEl("div", doc));
  const start = consoleMain.indexOf("let pricingDraftRates = {};");
  const end = consoleMain.indexOf("async function loadPricingConfig(", start);
  assert.ok(start >= 0 && end > start);

  const serverClients = [
    { source: "kimi-desktop", name: "Kimi", color: "#4D6BFE", effectiveRate: { input: 2.5, cacheRead: 0.25, output: 10, currency: "USD", isCustom: false } },
    { source: "deepseek-harness", name: "DeepSeek Harness", color: "#2E9BFF", effectiveRate: { input: 1.2, cacheRead: 0.1, output: 4, currency: "USD", isCustom: false } },
  ];
  const ctx = vm.createContext({
    document: doc, $, t: (k) => k, escHtml: (s) => String(s), safeColor: (c) => c || "#fff",
    pricingCache: { currency: "USD", usdToCny: 7.25, clients: serverClients },
    pricingDraftCur: "USD", pricingDraftFx: 7.25,
    fetch: async () => ({ ok: true, json: async () => ({ currency: "USD", usdToCny: 7.25, clients: serverClients }) }),
  });
  const lpStart = consoleMain.indexOf("async function loadPricingConfig(");
  const lpEnd = consoleMain.indexOf("function syncHistorySourceOptions(", lpStart);
  vm.runInContext(consoleMain.slice(start, end) + "\n" + consoleMain.slice(lpStart, lpEnd), ctx);

  ctx.renderPricingPanel();
  assert.equal(wrap.querySelectorAll(".p-row").length, 2);

  // 汇率输入框聚焦期间后台刷新不覆盖其未提交文本。
  fxInput.focus();
  fxInput.value = "8.88";
  await ctx.loadPricingConfig({ preserveDrafts: true });
  assert.equal(fxInput.value, "8.88", "聚焦中的汇率草稿不被后台响应覆盖");
  assert.equal(doc.activeElement, fxInput);

  // 行内价格输入草稿在 renderPricingPanel 后保留值与焦点。
  fxInput.blur();
  const targetRow = wrap.querySelectorAll(".p-row")[1];
  const pIn = targetRow.querySelector(".p-in");
  pIn.focus();
  pIn.value = "77.5";
  pIn._listeners.input.forEach((fn) => fn());
  ctx.renderPricingPanel();
  const liveRow = wrap.querySelectorAll(".p-row").find((r) => r.dataset.source === "deepseek-harness");
  const liveInput = liveRow.querySelector(".p-in");
  assert.equal(liveInput.value, "77.5", "行草稿值保留");
  assert.equal(doc.activeElement, liveInput, "行草稿输入框焦点保留在存活的新节点上");
});

test("Tray createWindowCoalescer：120 突发合并为首尾两次、单事件即时执行、取消与 flush 语义正确", () => {
  const ctx = vm.createContext({
    document: { getElementById: () => ({ setAttribute() {}, removeAttribute() {}, classList: { toggle() {} }, querySelector() { return null; }, getBoundingClientRect: () => ({ height: 48 }) }), addEventListener() {}, hidden: false },
    location: { search: "" }, URLSearchParams, console,
    addEventListener() {}, setInterval: () => 0,
    setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id),
    fetch: async () => ({ ok: true, json: async () => ({ agents: [], view: "all" }) }),
    TDRuntime: { subscribe() {} }, build() {},
  });
  vm.runInContext(trayMain, ctx);

  let now = 10000;
  const timers = new Map();
  let timerSeq = 1;
  const runLog = [];
  const coalesce = ctx.createWindowCoalescer(() => runLog.push(now), {
    windowMs: 120,
    nowFn: () => now,
    setTimerFn: (fn, ms) => { const id = timerSeq++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimerFn: (id) => timers.delete(id),
  });
  const advance = (ms) => {
    now += ms;
    for (const [id, t] of [...timers.entries()]) {
      if (t.at <= now) { timers.delete(id); t.fn(); }
    }
  };

  // 1) 120 次同步突发：立即 1 次，窗口末 1 次，共 2 次。
  for (let i = 0; i < 120; i++) coalesce();
  assert.equal(runLog.length, 1, "首事件立即执行（leading）");
  advance(120);
  assert.equal(runLog.length, 2, "突发结束后补跑一次 trailing 保证最终一致");
  advance(1000);
  assert.equal(runLog.length, 2, "无新事件时不产生多余执行");

  // 2) 窗口期外孤立事件零延迟执行。
  coalesce();
  assert.equal(runLog.length, 3);
  advance(120);

  // 3) cancel 取消待执行 trailing，flush 立即执行一次 pending。
  coalesce(); // 立即执行 #4，开启窗口
  coalesce(); // 产生 pending
  coalesce.cancel();
  advance(500);
  assert.equal(runLog.length, 4, "cancel 后不执行 trailing");
  coalesce();
  coalesce();
  coalesce.flush();
  assert.equal(runLog.length, 6, "flush 立即执行一次 pending 且不重复");
  advance(500);
  assert.equal(runLog.length, 6);
});

test("Tray /agents/changes 仅响应 appearance 并合并拉取；慢响应期间 poll 单飞且补跑最新状态", async () => {
  const subs = {};
  let agentsGet = 0, inFlight = 0, maxInFlight = 0, buildCalls = 0;
  let responseAgents = [{ source: "kimi-desktop", enabled: true, thinking: true }];
  const mkEl = () => ({
    style: { setProperty() {} }, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}, removeAttribute() {}, getAttribute: () => "false", addEventListener() {},
    querySelector: () => null, querySelectorAll: () => [], getBoundingClientRect: () => ({ height: 48 }),
  });
  const composite = mkEl();
  const ctx = vm.createContext({
    document: {
      getElementById: (id) => (id === "composite" ? composite : mkEl()),
      documentElement: { style: {} }, body: { style: {} }, addEventListener() {}, hidden: false,
      querySelectorAll: () => [],
    },
    location: { search: "?expanded=1" }, URLSearchParams, console,
    addEventListener() {}, setInterval: () => 0,
    setTimeout, clearTimeout,
    fetch: async (url, opts) => {
      if (String(url) === "/agents" && (!opts || !opts.method || opts.method === "GET")) {
        agentsGet++; inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(35);
        inFlight--;
        return { ok: true, json: async () => ({ agents: responseAgents.map((a) => ({ ...a })), view: "all", shot: false }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
    TDRuntime: { subscribe: (channel, cb) => { subs[channel] = cb; } },
    build: () => { buildCalls++; },
  });
  vm.runInContext(trayMain, ctx);
  await sleep(60); // 等初始 poll(true) 完成
  const baseGets = agentsGet;

  // 非 appearance 事件不触发 /agents 拉取。
  for (let i = 0; i < 20; i++) subs["/agents/changes"]?.({ type: "thinking_delta" });
  await sleep(50);
  assert.equal(agentsGet, baseGets, "非 appearance 事件不拉取 /agents");

  // 120 条 appearance 突发：请求数 ≤3 且最终状态同步到 build。
  for (let i = 0; i < 120; i++) subs["/agents/changes"]?.({ type: "appearance" });
  await sleep(250);
  assert.ok(agentsGet - baseGets <= 3, `appearance 突发合并后 /agents 次数应 ≤3，实际 ${agentsGet - baseGets}`);
  assert.ok(buildCalls >= 2, "拉取后执行 build 更新图标");

  // 慢响应期间并发 10 次 poll(true)：最大在途请求恒为 1，且会补跑拿到最新响应。
  responseAgents = [{ source: "kimi-desktop", enabled: true, thinking: false }];
  const beforeConcurrent = agentsGet;
  await Promise.all(Array.from({ length: 10 }, () => ctx.poll(true)));
  assert.equal(maxInFlight, 1, "任意时刻最多 1 个 /agents 请求在途");
  assert.ok(agentsGet > beforeConcurrent, "完成在途请求后有尾随补跑");
  vm.runInContext("scheduleAppearancePoll.cancel()", ctx);
});

test("金额与时长格式化：千分位、负数退款、零值、极小值与按天进位、时钟回拨", () => {
  const mStart = consoleMain.indexOf("function fmtMoney(");
  const mEnd = consoleMain.indexOf("function costOf(", mStart);
  const fmCtx = vm.createContext({});
  vm.runInContext(consoleMain.slice(mStart, mEnd), fmCtx);
  assert.equal(fmCtx.fmtMoney(12345678.9, "$"), "$12,345,678.90");
  assert.equal(fmCtx.fmtMoney(-42.5, "$"), "-$42.50", "负数退款不得被误判为 <$0.01");
  assert.equal(fmCtx.fmtMoney(0, "¥"), "¥0.00");
  assert.equal(fmCtx.fmtMoney(null, "$"), "$0.00");
  assert.equal(fmCtx.fmtMoney(0.001, "$"), "<$0.01");
  assert.equal(fmCtx.fmtMoney(-0.001, "$"), "-$0.01");

  const dictSrc = read("web/console/i18n.js");
  const iStart = dictSrc.indexOf("function fmtUptime(");
  const iEnd = dictSrc.indexOf("function applyLang(", iStart);
  const ctx = vm.createContext({ LANG: "zh", location: { origin: "http://127.0.0.1" } });
  vm.runInContext(dictSrc.slice(0, dictSrc.indexOf("const LANG_KEY")) + "\n" + dictSrc.slice(iStart, iEnd) + `
    globalThis.t = (key, vars = {}) => {
      const s = I18N[LANG][key] || key;
      return s.replace(/\\{n\\}/g, String(vars.n));
    };
  `, ctx);
  assert.equal(ctx.fmtUptime(1284 * 3600000), "53 天 12 小时");
  ctx.LANG = "en";
  assert.equal(ctx.fmtUptime(1284 * 3600000), "53d 12h");
  assert.equal(ctx.fmtAgo(12 * 86400000), "12d ago");
  ctx.LANG = "zh";
  assert.equal(ctx.fmtAgo(12 * 86400000), "12 天前");
  assert.equal(ctx.fmtAgo(-5000), "刚刚", "未来时钟偏差按刚刚处理");
  assert.equal(ctx.fmtAgo(null), "—");
});

test("图标缩写 grapheme 安全：emoji/ZWJ 序列不截半成乱码，跳过罗马尾缀并支持拉丁首字母与 CJK", () => {
  const cStart = clientsJs.indexOf("function iconInitials(");
  const cEnd = clientsJs.indexOf("function bindRow(", cStart);
  const ctx = vm.createContext({});
  vm.runInContext(clientsJs.slice(cStart, cEnd), ctx);
  assert.equal(ctx.iconInitials({ name: "🦊" }), "🦊", "纯 emoji 不截断代理对");
  assert.equal(ctx.iconInitials({ name: "🧑🏽‍💻" }), "🧑🏽‍💻", "ZWJ + 肤色 emoji 序列保持完整");
  assert.equal(ctx.iconInitials({ name: "🦊 王秀英" }), "王", "emoji 前缀优先取有意义文字");
  assert.equal(ctx.iconInitials({ name: "Christopher Alexander Montgomery III" }), "CA", "跳过 III 尾缀，不取 C+I");
  assert.equal(ctx.iconInitials({ name: "  Sam   Lee " }), "SL");
  assert.equal(ctx.iconInitials({ name: "王秀英" }), "王");
  assert.equal(ctx.iconInitials({ name: "J" }), "J");
  assert.equal(ctx.iconInitials({ name: "" }), "?");
});

test("Dev-only 预览面板：URL state 刷新后重放同一数据集，切换通过 API 数据边界生效", async () => {
  const mock = await startMockServer(createBreakFixture(40));
  try {
    const r1 = await fetch(`${mock.url}/__preview?state=one&surface=console`);
    assert.equal(r1.status, 200);
    const html = await r1.text();
    assert.match(html, /Worst case/);
    assert.match(html, /1,000 rows/);
    assert.match(html, /history\.replaceState/);
    const afterUrlOne = await (await fetch(`${mock.url}/agents`)).json();
    assert.equal(afterUrlOne.agents.length, 1, "带 state=one 的 URL 加载后服务端数据即为 1 项");

    for (const [mode, expected] of [["demo", 4], ["empty", 0], ["huge", 1000], ["worst", 48]]) {
      const r = await fetch(`${mock.url}/__dataset`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode }) });
      const body = await r.json();
      assert.equal(body.count, expected, `${mode} 切换返回客户端数量`);
      const data = await (await fetch(`${mock.url}/agents`)).json();
      assert.equal(data.agents.length, expected, `${mode} 通过 /agents 数据边界生效`);
    }
    // 生产入口页面 HTML 本身不包含预览切换条，确保 toggle 绝不随生产发布。
    const prodConsole = await (await fetch(`${mock.url}/console`)).text();
    assert.ok(!prodConsole.includes("Demo data / Worst case") && !prodConsole.includes("td-break-bar"), "切换控件只存在于 dev-only 预览路由");
  } finally {
    mock.server.closeAllConnections?.();
    await new Promise((resolve) => mock.server.close(resolve));
  }
});

test("Break-UI 布局与图标回退静态契约 + 极端夹具无副作用导出", () => {
  assert.match(shellCss, /grid-template-columns:\s*minmax\(0,\s*1fr\);\s*grid-template-rows:\s*auto minmax\(0,\s*1fr\)/, "窄屏 main 轨道必须为 minmax(0, 1fr)");
  assert.match(shellCss, /\.u-row-top\s*\{\s*flex-wrap:\s*wrap/);
  assert.match(shellCss, /\.hm-grid,\s*\.hm-wdays\s*\{\s*grid-template-columns:\s*repeat\(7,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(shellCss, /\.pricing-table\s*\{\s*overflow-x:\s*auto/);
  assert.match(shellCss, /\.client-icon\.no-icon::after/);
  assert.match(clientsJs, /iconImg\.onerror = syncIconFallback/);
  assert.match(clientsJs, /iconImg\.onload = syncIconFallback/);

  // 导入 break-ui-browser.mjs 不应启动服务器或 Chrome（isMain 守卫）。
  const fx = createBreakFixture(48);
  assert.equal(fx.agents.length, 48);
  assert.equal(new Set(fx.agents.map((a) => a.source)).size, 48, "source 全部唯一，keyed 更新不串行");
  assert.ok(fx.agents.some((a) => a.iconUrl === "/icon/missing-break-ui.png"));
  assert.ok(fx.agents.some((a) => a.name.includes("data-injected")));
  assert.ok(fx.usage.days.length === 7 && fx.usage.monthDays.length === 28);
  assert.equal(fx.ui.wallpaperEnabled, true);
  assert.ok(fx.agents.some((a) => a.captureText === false), "夹具同时覆盖未授权正文采集状态");
});
