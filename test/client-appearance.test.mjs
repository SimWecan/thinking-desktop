import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import vm from "node:vm";
import { AgentRegistry } from "../server/agents.mjs";
import { createRouter } from "../server/core/http.mjs";
import { register } from "../server/routes/agents.mjs";

const script = (path) => readFileSync(new URL("../web/" + path, import.meta.url), "utf8");
const ui = vm.createContext({});
vm.runInContext(script("lib/icon-crop.js"), ui);
const crop = ui.TDIcon.selection({ left: .25, top: .25, right: .75, bottom: .5, x: 0, y: 0, zoom: 1 });

test("自由选框等比居中，托盘换图更新裁切，切回默认图标清空样式", () => {
  assert.deepEqual({ ...crop }, { zoom: 2, x: 0, y: .25, width: 1, height: .5 });
  vm.runInContext(script("tray/icons.js"), ui);
  const el = { classList: new Set() };
  el.classList.remove = el.classList.delete;
  const img = { dataset: {}, style: {}, removeAttribute(key) { delete this[key]; } };
  const agent = { source: "codex", icon: "chatgpt-desktop" };
  ui.showLogo(el, img, agent);
  img.onerror();
  assert.ok(el.classList.has("no-icon"));
  ui.showLogo(el, img, { ...agent, iconUrl: "/icon/custom/codex.gif?v=1", iconCrop: crop });
  assert.ok(!el.classList.has("no-icon"));
  assert.equal(img.srcset, undefined);
  assert.equal(img.style.transform, "translate(0%, 25%) scale(2)");
  assert.equal(img.style.clipPath, "inset(25% 25% 50% 25%)");
  ui.showLogo(el, img, { ...agent, iconUrl: "/icon/custom/codex.gif?v=2" });
  assert.equal(img.src, "/icon/custom/codex.gif?v=2");
  assert.equal(img.style.transform, "");
  ui.showLogo(el, img, agent);
  assert.equal(img.srcset, "/icon/chatgpt-desktop@2x.png 2x");
});

test("导入保留动图字节，立即通知托盘，覆盖同格式时换地址并持久化选框", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "td-icon-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agents = new AgentRegistry(root), router = createRouter(), events = [];
  register(router, { root, agents, store: { flags: {} }, agentChanges: { broadcast: (e) => events.push(e) } });
  async function request(url, data) {
    const req = Readable.from(data ? [JSON.stringify(data)] : []);
    const res = { writeHead(status) { this.status = status; return this; }, end(body) { this.body = body; } };
    await router.dispatch(Object.assign(req, { url, method: data ? "POST" : "GET" }), res);
    return res;
  }
  // 1×1 双帧 GIF，第二帧切换调色板索引。
  const bytes = Buffer.from("47494638396101000100800000000000ffffff" +
    "21f904000a0000002c0000000001000100000202440100" +
    "21f90400140000002c00000000010001000002024c01003b", "hex");
  const dataUrl = "data:image/gif;base64," + bytes.toString("base64");
  for (const source of ["codex", agents.createCustom({ name: "Sample" }), agents.registerPluginSource("sample.client")]) {
    const post = (iconCrop) => request("/agents/icon", { source, dataUrl, iconCrop });
    const first = JSON.parse((await post()).body);
    const next = JSON.parse((await post(crop)).body);
    assert.notEqual(first.iconUrl, next.iconUrl);
    assert.deepEqual(readFileSync(join(root, "data/icons/custom", source + ".gif")), bytes);
    assert.equal((await post({ ...crop, zoom: 0 })).status, 400);
    const current = JSON.parse((await request("/agents")).body).agents.find((a) => a.source === source);
    assert.equal(current.iconUrl, next.iconUrl);
    assert.deepEqual(current.iconCrop, { ...crop });
    const saved = new AgentRegistry(root).agents().find((a) => a.source === source);
    assert.equal(saved.iconUrl, next.iconUrl);
    assert.deepEqual(saved.iconCrop, current.iconCrop);
  }
  assert.deepEqual(events.map((e) => e.type), Array(6).fill("appearance"));
});

test("HEX 手输三位后可继续输入六位，非法值禁止提交，回车提交规范色号", async () => {
  const nodes = {}, sent = [];
  const $ = (id) => nodes[id] ??= {
    style: {}, classList: { add() {}, remove() {} }, addEventListener() {}, appendChild() {},
    focus() {}, select() {}, setAttribute() {}, click() { if (!this.disabled) this.onclick(); },
  };
  $("svCanvas").getContext = () => ({
    fillRect() {}, createLinearGradient: () => ({ addColorStop() {} }), beginPath() {}, arc() {}, stroke() {},
  });
  const page = vm.createContext({ $, t: (key) => key, document: { createElement: () => ({ style: {} }) } });
  vm.runInContext(script("lib/color.js"), page);
  vm.runInContext(script("console/clients.js"), page);
  page.agentsPost = async (body) => sent.push({ ...body });
  page.renderBinds = page.notifyClientsChanged = () => {};
  page.openPalette({ name: "Sample", source: "codex", color: "#123456" });
  const input = $("palHex");
  const type = (s) => { input.value = s; input.oninput(); };
  type("abc");
  assert.equal(input.value, "abc");
  assert.equal($("palPreview").style.background, "#AABBCC");
  type("abcd");
  input.onkeydown({ key: "Enter" });
  assert.equal($("palOk").disabled, true);
  assert.equal(sent.length, 0);
  type("abcdef");
  assert.equal($("palPreview").style.background, "#ABCDEF");
  input.onkeydown({ key: "Enter" });
  assert.deepEqual(sent, [{ source: "codex", color: "#ABCDEF" }]);
});

test("动图编辑取消不上传，确认一次即可把预览结果应用到刷新后的绑定行", async () => {
  const nodes = {}, sent = [], thumbnail = { style: {} };
  const $ = (id) => nodes[id] ??= { style: {}, addEventListener() {}, removeAttribute(key) { delete this[key]; } };
  const dialog = $("cropDialog"), stage = $("cropStage"), img = $("cropImage"), slider = $("cropZoom");
  Object.assign(dialog, { showModal() { this.open = true; }, close() { this.open = false; this.onclose(); } });
  Object.assign(stage, { setPointerCapture() {}, getBoundingClientRect: () => ({ width: 256 }) });
  Object.assign(img, { naturalWidth: 400, naturalHeight: 200 });
  Object.assign(slider, { min: "25", max: "400" });
  const page = vm.createContext({
    $, t: (key) => key, URL: { createObjectURL: () => "blob:sample", revokeObjectURL() {} },
    FileReader: class { readAsDataURL(file) { this.result = file; this.onload(); } },
  });
  for (const name of ["lib/icon-crop", "console/icon-editor", "console/clients"]) {
    vm.runInContext(script(name + ".js"), page);
  }
  page.bindNote = () => {};
  page.agentsPost = async (body, url) => {
    sent.push({ body, url });
    return { ok: true, iconUrl: "/icon/custom/codex.gif?v=5", iconCrop: body.iconCrop };
  };
  const open = () => {
    vm.runInContext('openIconEditor({source:"codex", name:"Codex"}, "sample")', page);
    img.onload();
  };
  open();
  $("cropCancel").onclick();
  assert.equal(sent.length, 0);
  open();
  slider.value = 50;
  slider.oninput();
  assert.match($("cropSample").style.transform, /scale\(0\.5\)/);
  $("cropReset").onclick();
  stage.onpointerdown({ button: 0, pointerId: 1, clientX: 0, clientY: 0, target: { dataset: { corner: "nw" } } });
  stage.onpointermove({ pointerId: 1, clientX: 64, clientY: 32 });
  stage.onlostpointercapture();
  slider.value = 175;
  slider.oninput();
  vm.runInContext('bindCache = [{source:"codex"}]', page);
  $("bindList").children = [{ dataset: { source: "codex" }, querySelector: () => thumbnail }];
  await $("cropApply").onclick();
  assert.equal(dialog.open, false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "/agents/icon");
  assert.equal(sent[0].body.iconCrop.zoom, 2);
  assert.equal(thumbnail.src, "/icon/custom/codex.gif?v=5");
  assert.deepEqual(thumbnail.style, $("cropSample").style);
});
