import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const html = read("web/console.html");
const clients = read("web/console/clients.js");
const preview = read("web/console/preview.js");
const main = read("web/console/main.js");

function clientContext() {
  const nodes = {};
  const $ = (id) => nodes[id] ??= {
    style: {}, dataset: {}, classList: { add() {}, remove() {} },
    addEventListener() {}, appendChild() {}, focus() {}, select() {}, setAttribute() {},
    click() { if (!this.disabled) this.onclick?.(); },
  };
  const context = vm.createContext({
    $,
    t: (key) => key,
    document: { createElement: () => ({ style: {} }) },
    setTimeout: () => 0,
  });
  vm.runInContext(clients, context);
  context.bindNote = () => {};
  return context;
}

test("客户端与账本采用渐进披露，核心 KPI 保持在明细展开区之外", () => {
  assert.match(html, /class="client-grid" id="bindList"/);
  assert.match(clients, /<details class="client-advanced"/);
  assert.match(clients, /data-act="icon-drop"/);
  assert.match(clients, /enabled: true, captureText: false/, "首次绑定不得隐式开启正文采集");

  const kpi = html.indexOf('id="usageKpis"');
  const details = html.indexOf('id="usageDetails"');
  assert.ok(kpi >= 0 && details > kpi, "四个核心指标应先于可展开明细");
  const detailBlock = html.slice(details, html.indexOf("</details>", details));
  assert.ok(detailBlock.includes('id="usageBars"'));
  assert.ok(detailBlock.includes('id="usageBreakdown"'));
  assert.ok(!detailBlock.includes('id="usageKpis"'));
  assert.match(html, /id="usageState" role="status" aria-live="polite"/);
  assert.match(html, /id="usageRetry" type="button" hidden/);
  assert.match(html, /id="ledgerState" role="status" aria-live="polite"/);
  assert.match(html, /id="ledgerRetry" type="button" hidden/);
});

test("图标拖放校验覆盖 MIME、扩展名、空文件与 8 MB 上限", () => {
  const page = clientContext();
  const validate = (file) => vm.runInContext(`validateIconFile(${JSON.stringify(file)})`, page);
  assert.equal(validate({ name: "motion.gif", type: "image/gif", size: 128 }), "");
  assert.equal(validate({ name: "logo.WEBP", type: "", size: 128 }), "", "部分拖放来源不提供 MIME，可按扩展名识别");
  assert.equal(validate({ name: "payload.svg", type: "image/svg+xml", size: 128 }), "iconTypeError");
  assert.equal(validate({ name: "empty.png", type: "image/png", size: 0 }), "cropInvalid");
  assert.equal(validate({ name: "large.png", type: "image/png", size: 8 * 1024 * 1024 + 1 }), "gifTooBig");
  assert.equal(validate(null), "");
});

test("客户端操作完成或取消后清理保存状态，失败保留行内恢复提示", async () => {
  const page = clientContext();
  const status = { textContent: "" };
  const attrs = new Map();
  const row = {
    querySelector: () => status,
    getAttribute: (key) => attrs.get(key),
    setAttribute: (key, value) => attrs.set(key, value),
    removeAttribute: (key) => attrs.delete(key),
  };
  await page.runClientAction(row, async () => {});
  assert.equal(status.textContent, "");
  assert.equal(attrs.has("aria-busy"), false);
  await page.runClientAction(row, async () => { throw new Error("offline"); });
  assert.equal(status.textContent, "clientSaveFailed");
  assert.equal(attrs.has("aria-busy"), false);
});

test("圆环拖拽状态同步到预览容器、手柄和提示文本", () => {
  const start = preview.indexOf("let ringHintTimer");
  const end = preview.indexOf("let drag = null", start);
  assert.ok(start >= 0 && end > start);
  const hint = { textContent: "" };
  const toggles = [];
  const context = vm.createContext({
    STAGE: { dataset: {} },
    HANDLE: { classList: { toggle: (name, on) => toggles.push([name, on]) } },
    $: (id) => id === "ringDragHint" ? hint : null,
    t: (key) => key,
  });
  vm.runInContext(preview.slice(start, end), context);
  context.setRingInteraction("dragging");
  assert.equal(context.STAGE.dataset.interaction, "dragging");
  assert.equal(hint.textContent, "ringDragging");
  assert.deepEqual(toggles.at(-1), ["is-dragging", true]);
  context.setRingInteraction("keyboard");
  assert.equal(hint.textContent, "ringKeyboard");
  context.setRingInteraction("idle");
  assert.deepEqual(toggles.at(-1), ["is-dragging", false]);
  assert.match(preview, /lostpointercapture", endDrag/);
});

test("账本请求失败保留旧数据与指标，成功重试后恢复 ready", async () => {
  const start = main.indexOf("let usageRequest = 0");
  const statusEnd = main.indexOf("async function loadLedgerMonth", start);
  const pollStart = main.indexOf("async function pollUsage", statusEnd);
  const pollEnd = main.indexOf('$("usageRescan")?.addEventListener', pollStart);
  assert.ok(start >= 0 && statusEnd > start && pollEnd > pollStart);

  const nodes = {
    usageLine: {}, usageState: { dataset: {} }, usageStateText: {}, usageRetry: {},
    usageCard: { dataset: {} }, usageRescan: { disabled: false, textContent: "" },
    ledgerPop: { classList: { contains: () => false } },
  };
  const previous = { days: [], marker: "keep" };
  let renders = 0;
  const context = vm.createContext({
    $: (id) => nodes[id] || null,
    t: (key, vars) => key + (vars?.e ? ":" + vars.e : ""),
    lastUsageData: previous,
    ledgerData: null,
    ledgerMonthKey: "",
    lastUsageAt: 0,
    usageScope: "bound",
    URLSearchParams,
    fetch: async () => { throw new Error("offline"); },
    currentLocalMonthKey: () => "2026-12",
    renderUsagePanel: () => { renders++; },
    renderLedgerModal: () => {},
  });
  vm.runInContext(main.slice(start, statusEnd) + "\n" + main.slice(pollStart, pollEnd), context);
  await context.pollUsage(true);
  assert.equal(context.lastUsageData, previous, "失败不得把旧账本替换为 null 或零值");
  assert.equal(nodes.usageCard.dataset.state, "error");
  assert.equal(nodes.usageState.hidden, false);
  assert.equal(nodes.usageRetry.hidden, false);
  assert.match(nodes.usageStateText.textContent, /usageLoadFailed:offline/);
  assert.equal(nodes.usageRescan.disabled, false);
  assert.equal(renders, 0);

  const fresh = { days: [], today: {}, marker: "fresh" };
  context.fetch = async () => ({ ok: true, json: async () => fresh });
  await context.pollUsage(true);
  assert.equal(context.lastUsageData, fresh);
  assert.equal(nodes.usageCard.dataset.state, "ready");
  assert.equal(nodes.usageState.hidden, true);
  assert.equal(nodes.usageRetry.hidden, true);
  assert.equal(renders, 1);
});

test("新增可见文案具备中英文词条", () => {
  const dict = read("web/console/i18n.js");
  const context = vm.createContext({ location: { origin: "http://127.0.0.1" } });
  vm.runInContext(dict.slice(0, dict.indexOf("const LANG_KEY")) + "\nglobalThis.dict = I18N;", context);
  const keys = [
    "clientAdvanced", "clientIconDrop", "clientEmptyTitle", "clientLoadRecovery",
    "usageDetails", "usageLoading", "usageLoadFailed", "ledgerLoading",
    "ringDragHint", "ringDragging", "ringKeyboard", "retry",
  ];
  for (const lang of ["zh", "en"]) {
    for (const key of keys) assert.equal(typeof context.dict[lang][key], "string", `${lang}.${key}`);
  }
});
