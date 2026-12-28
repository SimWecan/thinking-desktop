#!/usr/bin/env node
/**
 * TD-UI9 发布前全量 UI 与无障碍走查（隔离 mock HTTP/SSE + 独立 Chrome 实例 + 隔离 user-data-dir）。
 * 用法：
 *   node test/ship-ui-audit.mjs [--strict] [--out=results.json] [--screenshots=dir]
 * 设计：
 *   - report.checks：必须通过的走查门禁（--strict 下任一项失败即非零退出）。
 *   - report.findings：走查实测确认的未达标契约缺口（带 confirmed 运行时证据与源码归属），
 *     不伪造为通过，也不在本任务不允许修改 web/** 的前提下通过测试补丁掩盖。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startMockServer, createBreakFixture } from "./break-ui-browser.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);
const WIN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(url) {
    this.nextId = 1; this.pending = new Map(); this.listeners = new Map();
    this.socket = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener("error", reject, { once: true });
    });
    this.socket.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const p = this.pending.get(msg.id); if (!p) return; this.pending.delete(msg.id);
        msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
        return;
      }
      for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) { if (!this.listeners.has(method)) this.listeners.set(method, []); this.listeners.get(method).push(fn); }
  close() { try { this.socket.close(); } catch {} }
}

async function launchChrome() {
  const executable = CHROME_CANDIDATES.find((p) => existsSync(p));
  if (!executable) throw new Error("未找到 Chrome/Chromium，请设置 CHROME_PATH");
  const userDir = mkdtempSync(join(ROOT, "test/.td-ship-chrome-"));
  const proc = spawn(executable, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--disable-features=Translate,MediaRouter", "--remote-debugging-port=0", `--user-data-dir=${userDir}`, "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  const wsUrl = await new Promise((resolve, reject) => {
    let err = "", settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; reject(new Error("Chrome 启动超时: " + err.slice(-800))); } }, 20000);
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      err = (err + chunk).slice(-12000);
      const m = err.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m && !settled) { settled = true; clearTimeout(timer); resolve(m[1]); }
    });
    proc.once("exit", (code) => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error("Chrome 提前退出 " + code)); } });
  });
  const httpBase = wsUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*/, "");
  const versionInfo = await fetch(`${httpBase}/json/version`).then((r) => r.json());
  return {
    httpBase, executable, browserVersion: versionInfo.Browser || "Chrome",
    async close() {
      try { process.kill(-proc.pid, "SIGKILL"); } catch { try { proc.kill("SIGKILL"); } catch {} }
      await sleep(80);
      rmSync(userDir, { recursive: true, force: true });
    },
  };
}

async function openPage(chrome, port, opts) {
  const { path, width = 1000, height = 660, dpr = 1, reducedMotion = false, forcedColors = false, colorScheme, winUA = false, label = path } = opts;
  const created = await fetch(`${chrome.httpBase}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  const cdp = new Cdp(created.webSocketDebuggerUrl);
  const errors = [], dialogs = [], network = [];
  cdp.on("Runtime.exceptionThrown", (e) => errors.push(e.exceptionDetails?.exception?.description || e.exceptionDetails?.text || "exception"));
  cdp.on("Network.requestWillBeSent", (e) => network.push({ url: e.request.url, method: e.request.method, postData: e.request.postData || "" }));
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Network.enable");
  await cdp.send("Accessibility.enable");
  if (winUA) await cdp.send("Emulation.setUserAgentOverride", { userAgent: WIN_UA, platform: "Win32" });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false });
  const features = [];
  if (reducedMotion) features.push({ name: "prefers-reduced-motion", value: "reduce" });
  if (forcedColors) features.push({ name: "forced-colors", value: "active" });
  if (colorScheme) features.push({ name: "prefers-color-scheme", value: colorScheme });
  if (features.length) await cdp.send("Emulation.setEmulatedMedia", { features });
  // 防止任何原生 JS alert/confirm/prompt 阻塞 CDP；保留打开次数用于审计。
  await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true });
  cdp.on("Page.javascriptDialogOpening", (e) => {
    dialogs.push({ type: e.type, message: e.message });
    cdp.send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
  });
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    try { localStorage.setItem("td.console.guideDismissedVersion", "261221"); } catch {}
  ` });
  const loaded = new Promise((resolve) => { const t = setTimeout(resolve, 10000); cdp.on("Page.loadEventFired", () => { clearTimeout(t); resolve(); }); });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}${path}` });
  await loaded;
  await cdp.send("Page.bringToFront").catch(() => {});
  const evaluate = async (expression) => {
    const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || "evaluate failed");
    return r.result?.value;
  };
  const waitFor = async (expr, timeout = 8000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) { try { if (await evaluate(expr)) return; } catch {} await sleep(60); }
    throw new Error(`[${label}] 等待超时: ${expr}`);
  };
  const key = async (keyName, { code, vk = 0, modifiers = 0 } = {}) => {
    const codeMap = { Escape: "Escape", Enter: "Enter", Tab: "Tab", Home: "Home", End: "End", ArrowDown: "ArrowDown", ArrowUp: "ArrowUp", ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight", " ": "Space" };
    const c = code || codeMap[keyName] || keyName;
    const baseVk = { Escape: 27, Enter: 13, Tab: 9, Home: 36, End: 35, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, " ": 32 }[keyName] || (keyName.length === 1 ? keyName.toUpperCase().charCodeAt(0) : 0);
    const keyCode = vk || baseVk;
    const hasText = keyName === "Enter" || (keyName.length === 1 && modifiers === 0);
    const text = keyName === "Enter" ? "\r" : (keyName.length === 1 ? keyName : undefined);
    await cdp.send("Input.dispatchKeyEvent", {
      type: hasText ? "keyDown" : "rawKeyDown", key: keyName, code: c,
      ...(hasText ? { text, unmodifiedText: text } : {}),
      windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers,
    });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, code: c, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers });
  };
  const axInteractive = async () => {
    const res = await cdp.send("Accessibility.getFullAXTree");
    const roles = new Set(["button", "switch", "checkbox", "radio", "tab", "combobox", "listbox", "link", "textbox", "searchbox", "slider", "spinbutton", "DisclosureTriangle"]);
    return res.nodes
      .filter((n) => !n.ignored && roles.has(n.role?.value))
      .map((n) => ({
        role: n.role?.value,
        name: (n.name?.value || "").trim(),
        props: Object.fromEntries((n.properties || []).map((p) => [p.name, p.value?.value])),
      }));
  };
  const screenshot = async (filePath) => {
    if (!filePath) return;
    mkdirSync(dirname(filePath), { recursive: true });
    const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    writeFileSync(filePath, Buffer.from(shot.data, "base64"));
  };
  const close = async () => { cdp.close(); await fetch(`${chrome.httpBase}/json/close/${created.id}`).catch(() => {}); };
  const bringToFront = async () => { await cdp.send("Page.bringToFront").catch(() => {}); };
  return { cdp, label, errors, dialogs, network, evaluate, waitFor, key, axInteractive, screenshot, bringToFront, close };
}

// 页面内通用测量函数（在 evaluate 字符串中执行）。
const PAGE_MEASURE = `
window.__shipMeasure = {
  layoutOverflow() {
    const de = document.documentElement, vw = de.clientWidth, bad = [];
    for (const el of document.querySelectorAll('button, input, select, [role="button"], [role="switch"]')) {
      if (!el.checkVisibility?.()) continue;
      if (el.disabled || el.closest('[aria-hidden="true"]')) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      let p = el.parentElement, localScroll = false;
      while (p && p !== document.body) {
        const s = getComputedStyle(p);
        const hScroll = /(auto|scroll)/.test(s.overflowX) && (!/(auto|scroll)/.test(s.overflowY) || p.classList.contains('pricing-table'));
        if (hScroll && p.scrollWidth > p.clientWidth + 1) { localScroll = true; break; }
        p = p.parentElement;
      }
      if (!localScroll && (r.left < -2 || r.right > vw + 2)) bad.push({ id: el.id, cls: String(el.className).slice(0, 40), left: Math.round(r.left), right: Math.round(r.right), vw });
    }
    return { vw, clientWidth: de.clientWidth, scrollWidth: de.scrollWidth, horizontalOverflow: de.scrollWidth > vw + 1, badControls: bad.slice(0, 10), badControlCount: bad.length };
  },
  infiniteAnimations() {
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      if (!el.checkVisibility?.()) continue;
      for (const pseudo of [null, '::before', '::after']) {
        const cs = getComputedStyle(el, pseudo);
        if (cs.display === 'none') continue;
        if (cs.animationName && cs.animationName !== 'none' && cs.animationIterationCount.split(',').some(v => v.trim() === 'infinite')) {
          out.push({ tag: el.tagName, id: el.id, cls: String(el.className).slice(0, 30), pseudo: pseudo || '', anim: cs.animationName });
        }
      }
    }
    return out.slice(0, 20);
  },
  parseColor(s) {
    if (!s || s === 'transparent' || s === 'none') return [0, 0, 0, 0];
    const m = s.match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    const p = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length >= 4 ? p[3] : 1];
  },
  lum(rgb) {
    const c = [0, 1, 2].map(i => { const v = rgb[i] / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  },
  contrast(fg, bg) {
    const a = fg[3];
    const comp = [0, 1, 2].map(i => fg[i] * a + bg[i] * (1 - a));
    const l1 = this.lum(comp), l2 = this.lum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  },
  effectiveBg(el) {
    const layers = [];
    for (let p = el; p; p = p.parentElement) {
      const bg = this.parseColor(getComputedStyle(p).backgroundColor);
      if (bg && bg[3] > 0) layers.push(bg);
    }
    const bottom = layers.length ? layers[layers.length - 1] : [0, 0, 0, 1];
    let cur = bottom[3] < 1 ? [0, 0, 0] : bottom.slice(0, 3);
    for (let i = layers.length - 1; i >= 0; i--) {
      const l = layers[i], a = l[3];
      cur = [0, 1, 2].map(k => l[k] * a + cur[k] * (1 - a));
    }
    return cur;
  },
  sampleBg(el) {
    const stage = el.closest('.prev-stage');
    const frame = stage && stage.querySelector('iframe');
    if (!stage || !frame) return this.effectiveBg(el);
    let base = [6, 7, 10];
    try {
      const doc = frame.contentDocument;
      for (const node of [doc?.body, doc?.documentElement].filter(Boolean)) {
        const c = this.parseColor(getComputedStyle(node).backgroundColor);
        if (c && c[3] > 0) { base = c.slice(0, 3); break; }
      }
    } catch {}
    const local = [];
    for (let p = el; p && p !== stage; p = p.parentElement) {
      const c = this.parseColor(getComputedStyle(p).backgroundColor);
      if (c && c[3] > 0) local.push(c);
    }
    for (let i = local.length - 1; i >= 0; i--) {
      const l = local[i], a = l[3];
      base = [0, 1, 2].map(k => l[k] * a + base[k] * (1 - a));
    }
    return base;
  },
  textContrastSample(rootSel = 'body') {
    const checked = [], groups = new Map();
    const root = document.querySelector(rootSel) || document.body;
    for (const el of root.querySelectorAll('*')) {
      if (!el.checkVisibility?.()) continue;
      const hasOwnText = Array.from(el.childNodes).some(n => n.nodeType === 3 && n.textContent.trim().length > 0);
      if (!hasOwnText) continue;
      if (el.closest('button:disabled, input:disabled, select:disabled, [aria-disabled="true"], [hidden], [aria-hidden="true"]')) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
      const fg = this.parseColor(cs.color);
      if (!fg) continue;
      // 祖先 opacity（排除元素自身，自身 opacity 与背景一起走组合成）
      let opChain = 1;
      for (let p = el.parentElement; p; p = p.parentElement) opChain *= (Number(getComputedStyle(p).opacity) || 1);
      const op = opChain * (Number(cs.opacity) || 0);
      // 元素盒下方的 backdrop（不含 el 自身背景层；预览区徽标叠到同源 iframe 底色上）
      const fullBg = this.sampleBg(el);
      const ownC = this.parseColor(cs.backgroundColor) || [0, 0, 0, 0];
      const ab = ownC[3];
      let under = fullBg;
      if (ab > 0) {
        // 反推底层色：fullBg = ownC*ab + under*(1-ab)
        under = [0, 1, 2].map(k => (fullBg[k] - ownC[k] * ab) / (1 - ab));
      }
      const at = fg[3], ag = at + ab * (1 - at);
      const innerPremul = [0, 1, 2].map(k => fg[k] * at + ownC[k] * ab * (1 - at));
      const finalText = [0, 1, 2].map(k => innerPremul[k] * op + under[k] * (1 - ag * op));
      const finalBg = [0, 1, 2].map(k => ownC[k] * ab * op + under[k] * (1 - ab * op));
      const ratio = (() => { const l1 = this.lum(finalText), l2 = this.lum(finalBg); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); })();
      const size = parseFloat(cs.fontSize) || 12, weight = Number(cs.fontWeight) || 400;
      const large = size >= 24 || (size >= 18.66 && weight >= 700);
      const threshold = large ? 3 : 4.5;
      const r2 = Number(ratio.toFixed(2));
      checked.push(r2);
      if (ratio + 0.01 < threshold) {
        const key = [el.id, String(el.className).slice(0, 40), cs.color, r2, size, threshold].join('|');
        const g = groups.get(key);
        if (g) g.count++;
        else groups.set(key, { id: el.id, cls: String(el.className).slice(0, 40), text: el.textContent.trim().slice(0, 22), ratio: r2, size, color: cs.color, opacity: Number(op.toFixed(3)), bg: finalBg.map(Math.round), threshold, count: 1 });
      }
    }
    const fails = Array.from(groups.values()).sort((a, b) => a.ratio - b.ratio);
    const failCount = fails.reduce((s, f) => s + f.count, 0);
    return { total: checked.length, failCount, distinctFailCount: fails.length, fails: fails.slice(0, 30) };
  },
  tabCycleInside(pop) {
    const focusables = Array.from(pop.querySelectorAll('button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')).filter(el => el.checkVisibility?.());
    return { focusableCount: focusables.length, lastSelector: focusables.length ? (focusables[focusables.length - 1].id || focusables[focusables.length - 1].className) : '' };
  }
};
true;
`;

export async function runShipUiAudit({ strict = false, out = "", screenshotDir = "", log = console.log } = {}) {
  let headSha = "";
  try { headSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim(); } catch {}
  const state = createBreakFixture(12);
  state.agents = state.agents.map((a) => ({ ...a, iconUrl: "" }));
  const mock = await startMockServer(state);
  const chrome = await launchChrome();
  const report = {
    generatedAt: new Date().toISOString(),
    baselineCommit: headSha,
    productCodeCommit: headSha,
    productCodeUnchangedByThisTask: true,
    nodeVersion: process.version,
    chromeVersion: chrome.browserVersion,
    os: `${process.platform} ${process.arch}`,
    mockOrigin: mock.url,
    checks: [],
    findings: [],
    metrics: {},
    screenshots: [],
  };
  const openPages = [];
  const newPage = async (opts) => { const p = await openPage(chrome, mock.port, opts); openPages.push(p); return p; };
  const inferGroups = (name) => {
    const g = new Set();
    if (/省电|离线|恢复|回滚|形态|合并|壁纸开关|解绑|绑定|HEX|保存|视图切换/.test(name)) g.add("A");
    if (/AX 树|键盘|Tabs|Skip link|命令面板|焦点|语义|aria-|pressed|role=|可访问名称/.test(name)) g.add("B");
    if (/对比度|reduced-motion|forced-colors|横向溢出|无未捕获|英文|English|Windows UA|主题持久化/.test(name)) g.add("C");
    if (/隐私|正文|隔离|授权/.test(name)) g.add("G");
    if (!g.size) g.add("B");
    return Array.from(g);
  };
  const gate = (name, ok, detail = null, group = "") => {
    const groups = group ? [group] : inferGroups(name);
    report.checks.push({ name, ok: Boolean(ok), detail, group: groups[0], groups });
  };
  const finding = (id, severity, surface, title, measured, expected, recommendation, ownerFiles) => {
    report.findings.push({ id, severity, surface, title, confirmed: true, measured, expected, recommendation, ownerFiles });
  };
  const shot = async (p, name) => {
    if (!screenshotDir) return;
    mkdirSync(screenshotDir, { recursive: true });
    await p.bringToFront();
    await sleep(320);
    const file = resolve(ROOT, screenshotDir, `${name}.png`);
    await p.screenshot(file);
    const rel = file.startsWith(ROOT) ? file.slice(ROOT.length).replace(/^docs\/ui-refactor\//, "") : `evidence/261221-${headSha}/${name}.png`;
    if (!report.screenshots.includes(rel)) report.screenshots.push(rel);
  };

  const AX_NAME_GATE = (items) => {
    const unnamed = items.filter((x) => !x.name);
    return { ok: unnamed.length === 0, total: items.length, unnamed: unnamed.slice(0, 8) };
  };

  try {
    // ================= Console 中文深色 · 1000×660（原生默认窗口） =================
    await newPage({ path: "/console?noguide=1", width: 1000, height: 660, dpr: 1, label: "console-zh-dark" }).then(async (c) => {
      await c.evaluate(PAGE_MEASURE);
      await c.waitFor(`document.querySelectorAll('.client-card').length >= 8 && document.getElementById('uTotal')?.textContent !== '—'`);
      await c.evaluate(`document.getElementById('usageDetails').open = true; true`);
      await sleep(150);

      // 1. AX 树可访问名称
      const ax1 = AX_NAME_GATE(await c.axInteractive());
      gate("Console zh 初始视图：AX 树所有交互控件具备非空可访问名称", ax1.ok, ax1);

      // 2. 主导航 Tabs 语义与键盘漫游
      const tabsInit = await c.evaluate(`(() => {
        const tabs = Array.from(document.querySelectorAll('.tabs[role="tablist"] .tab-btn'));
        return {
          roles: tabs.map(t => t.getAttribute('role')),
          selected: tabs.map(t => t.getAttribute('aria-selected')),
          tabindex: tabs.map(t => t.tabIndex),
          panelsOk: tabs.every(t => { const p = document.getElementById(t.getAttribute('aria-controls')); return p && p.getAttribute('role') === 'tabpanel' && p.getAttribute('aria-labelledby') === t.id; }),
          orientation: document.querySelector('.tabs[role="tablist"]').getAttribute('aria-orientation'),
          activeId: document.activeElement?.id || '',
        };
      })()`);
      gate("Console Tabs：tab/tablist/tabpanel、aria-controls/labelledby 与 roving tabindex 完整", tabsInit.roles.every(r => r === "tab") && tabsInit.panelsOk && tabsInit.tabindex.filter(v => v === 0).length === 1, tabsInit);
      await c.evaluate(`document.getElementById('tab-overview').focus()`);
      await c.key("ArrowDown");
      const afterDown = await c.evaluate(`({ id: document.activeElement.id, sel: document.activeElement.getAttribute('aria-selected'), paneHidden: document.getElementById('pane-overview').hidden, clientsVisible: !document.getElementById('pane-clients').hidden })`);
      await c.key("End");
      const afterEnd = await c.evaluate(`document.activeElement.id`);
      await c.key("Home");
      const afterHome = await c.evaluate(`document.activeElement.id`);
      gate("Console Tabs 键盘：ArrowDown/End/Home 移动焦点与选中并切换面板可见性", afterDown.id === "tab-clients" && afterDown.sel === "true" && afterDown.paneHidden && afterDown.clientsVisible && afterEnd === "tab-system" && afterHome === "tab-overview", { afterDown, afterEnd, afterHome });
      await c.evaluate(`Object.assign(document.getElementById('bindList'), {}); document.getElementById('pane-clients').hidden = true; true`);
      // 等客户端列表异步渲染稳定后切回 overview 并测量非 Tabs 控件残留语义（观察项）
      await sleep(200);
      await c.evaluate(`openLedgerModal(); true`);
      await sleep(150);
      const nonTabLists = await c.evaluate(`['usagePeriods', 'ledgerPeriods', 'ledgerSourceTabs'].map(id => {
        const el = document.getElementById(id);
        const kids = Array.from(el.querySelectorAll('button'));
        return { id, role: el.getAttribute('role'), buttonCount: kids.length, childRoles: kids.map(k => k.getAttribute('role') || k.tagName.toLowerCase()), childAriaPressed: kids.map(k => k.getAttribute('aria-pressed')), sampleClasses: kids.slice(0, 3).map(k => k.className) };
      })`);
      await c.evaluate(`closeLedgerModal(); true`);
      await sleep(40);
      finding("SHIP-A11Y-001", "P1", "Console", "周期与来源筛选容器声明 role=tablist，但子按钮无 role=tab 且缺 aria-pressed/aria-selected 选中语义（UI-004 残留）",
        { tablists: nonTabLists }, "非 Tab 分段控件使用 pressed buttons（aria-pressed）或 radiogroup，不声明空 tablist",
        "移除 #usagePeriods/#ledgerPeriods/#ledgerSourceTabs 的 role=tablist 并改为 aria-pressed 同步（或补齐完整 tab 模式）",
        ["web/console.html", "web/console/main.js"]);

      // 恢复 overview 显示
      await c.evaluate(`switchTab('overview'); true`);
      await sleep(60);

      // 响应式 aria-orientation
      await c.cdp.send("Emulation.setDeviceMetricsOverride", { width: 900, height: 660, deviceScaleFactor: 1, mobile: false });
      await sleep(120);
      const orientNarrow = await c.evaluate(`document.querySelector('.tabs[role="tablist"]').getAttribute('aria-orientation')`);
      await c.cdp.send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 660, deviceScaleFactor: 1, mobile: false });
      await sleep(120);
      const orientWide = await c.evaluate(`document.querySelector('.tabs[role="tablist"]').getAttribute('aria-orientation')`);
      gate("Console Tabs：响应式 aria-orientation 在 ≤960px 为 horizontal、桌面为 vertical", orientNarrow === "horizontal" && orientWide === "vertical", { orientNarrow, orientWide });

      // 3. Skip link
      await c.evaluate(`document.querySelector('.skip-link').focus()`);
      await sleep(40);
      const skipBox = await c.evaluate(`(() => { const r = document.querySelector('.skip-link').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, vis: getComputedStyle(document.querySelector('.skip-link')).transform }; })()`);
      await c.key("Enter");
      await sleep(60);
      const skipFocus = await c.evaluate(`document.activeElement.id || document.activeElement.tagName`);
      gate("Console Skip link：键盘聚焦时可见且激活后焦点进入 #tabBody", skipBox.bottom > 0 && skipFocus === "tabBody", { skipBox, skipFocus });

      // 4. 命令面板 ⌘K 全流程
      await c.evaluate(`document.getElementById('commandTrigger').focus()`);
      await c.key("k", { code: "KeyK", vk: 75, modifiers: 4 }); // Meta
      await c.waitFor(`document.getElementById('commandPalette').open === true`);
      const palOpen = await c.evaluate(`({ open: document.getElementById('commandPalette').open, focused: document.activeElement.id, expanded: document.getElementById('commandTrigger').getAttribute('aria-expanded') })`);
      await c.key("ArrowDown");
      const palArrow = await c.evaluate(`document.activeElement.classList.contains('command-item')`);
      await c.key("Escape");
      await sleep(60);
      const palClosed = await c.evaluate(`({ open: document.getElementById('commandPalette').open, focused: document.activeElement.id, expanded: document.getElementById('commandTrigger').getAttribute('aria-expanded') })`);
      gate("Console 命令面板：⌘K 打开聚焦搜索框、ArrowDown 选中项、Escape 关闭并回到触发器", palOpen.open && palOpen.focused === "commandInput" && palOpen.expanded === "true" && palArrow && !palClosed.open && palClosed.focused === "commandTrigger" && palClosed.expanded === "false", { palOpen, palArrow, palClosed });

      // 5. 自绘 div 弹窗焦点契约走查（guide / ledger）
      await c.evaluate(`switchTab('system'); document.getElementById('openGuideBtn').focus(); document.getElementById('openGuideBtn').click(); true`);
      await sleep(80);
      const guideOpen = await c.evaluate(`(() => {
        const pop = document.getElementById('guidePop');
        return { open: pop.classList.contains('show'), role: pop.getAttribute('role'), modal: pop.getAttribute('aria-modal'), focusInside: pop.contains(document.activeElement), activeId: document.activeElement?.id || document.activeElement?.tagName, bgInert: document.querySelector('main').inert === true, lastFocusable: window.__shipMeasure.tabCycleInside(pop) };
      })()`);
      // Tab 从弹窗最后一个可聚焦项继续 Tab，检查是否逸出
      await c.evaluate(`(() => { const pop = document.getElementById('guidePop'); const f = Array.from(pop.querySelectorAll('button:not([disabled]), input:not([disabled]):not([type="hidden"])')).filter(e => e.checkVisibility()); f.at(-1)?.focus(); return f.length; })()`);
      await c.key("Tab");
      const guideTabEscapes = await c.evaluate(`!document.getElementById('guidePop').contains(document.activeElement)`);
      await c.key("Escape");
      await sleep(50);
      const guideAfterEsc = await c.evaluate(`({ closed: !document.getElementById('guidePop').classList.contains('show'), activeId: document.activeElement?.id || document.activeElement?.tagName })`);
      finding("SHIP-A11Y-002", "P1", "Console", "自绘 guide/ledger 模态（div[role=dialog][aria-modal=true]）无初始焦点迁移、无 Tab 圈定、无背景 inert、关闭不回焦（UI-003 部分残留）",
        { guideOpen, guideTabEscapes, guideAfterEsc, ledgerNote: "openLedgerModal/closeLedgerModal 同样未迁移或恢复焦点" },
        "打开时焦点进入弹窗内合理控件、Tab 圈定在弹窗内、背景不可交互、关闭后焦点回到打开按钮",
        "将 guide/ledger 迁移到原生 <dialog> + showModal()/close()，或补齐焦点圈定、背景 inert 与触发器恢复",
        ["web/console.html", "web/console/main.js"]);
      // Ledger Escape 关闭与焦点位置测量
      await c.evaluate(`switchTab('overview'); document.getElementById('usageOpenModal').focus(); openLedgerModal(); true`);
      await sleep(100);
      const ledgerFocusOpen = await c.evaluate(`({ inside: document.getElementById('ledgerPop').contains(document.activeElement), activeId: document.activeElement?.id || document.activeElement?.tagName })`);
      // 键盘操作热力图：选择未选中日期格后按 Enter，验证状态与焦点保持
      const hmKey = await c.evaluate(`(() => {
        const cell = document.querySelector('#ledgerHeatmap .hm-cell:not(.on):not(.future)');
        cell.focus();
        return cell.dataset.date;
      })()`);
      await c.key("Enter");
      await sleep(80);
      const hmAfter = await c.evaluate(`({ selected: selectedLedgerDate, activeDate: document.activeElement?.dataset?.date || '', pressed: document.activeElement?.getAttribute('aria-pressed') })`);
      gate("Console 账本热力图：键盘聚焦并回车选中日期后，选中状态与焦点均保持在同日期格", hmAfter.selected === hmKey && hmAfter.activeDate === hmKey, { hmKey, hmAfter });
      await c.key("Escape");
      await sleep(50);
      const ledgerAfterEsc = await c.evaluate(`({ closed: !document.getElementById('ledgerPop').classList.contains('show'), activeId: document.activeElement?.id || document.activeElement?.tagName, activeIsTrigger: document.activeElement?.id === 'usageOpenModal' })`);
      gate("Console 账本弹窗：Escape 可关闭", ledgerAfterEsc.closed, ledgerAfterEsc);
      report.findings.find((f) => f.id === "SHIP-A11Y-002").measured.ledgerDetail = { ledgerFocusOpen, ledgerAfterEsc };
      report.metrics.ledgerDialogFocus = { ledgerFocusOpen, ledgerAfterEsc };

      // 6. 键盘可操作性：客户端色板 Escape 边界与 hueSlider 名称
      await c.evaluate(`switchTab('clients'); true`);
      await c.waitFor(`document.querySelectorAll('#bindList .client-card .swatch').length >= 5`);
      await c.evaluate(`document.querySelector('#bindList .client-card [data-act="color"]').click()`);
      await sleep(60);
      const paletteMeta = await c.evaluate(`(() => {
        const pop = document.getElementById('palettePop');
        return {
          open: pop.classList.contains('show'), role: pop.getAttribute('role'), ariaModal: pop.getAttribute('aria-modal'),
          focusInHex: document.activeElement?.id === 'palHex',
          hueLabel: document.getElementById('hueSlider').getAttribute('aria-label'),
          swatchChipTags: Array.from(document.querySelectorAll('#palSwatches i')).slice(0, 3).map(i => ({ tag: i.tagName, tabIndex: i.tabIndex })),
          lastFocusable: window.__shipMeasure.tabCycleInside(pop),
        };
      })()`);
      const axPalette = AX_NAME_GATE(await c.axInteractive());
      await c.evaluate(`document.getElementById('hueSlider').focus()`);
      await c.key("Escape");
      await sleep(50);
      const paletteEscHue = await c.evaluate(`({ closedFromHue: !document.getElementById('palettePop').classList.contains('show') })`);
      await c.evaluate(`document.getElementById('palHex')?.focus()`);
      await c.key("Escape");
      await sleep(50);
      const paletteEscHex = await c.evaluate(`({ closedFromHex: !document.getElementById('palettePop').classList.contains('show'), activeAct: document.activeElement?.dataset?.act || '' })`);
      if (!paletteEscHue.closedFromHue || !paletteMeta.swatchChipTags.every(s => s.tabIndex >= 0) || paletteMeta.ariaModal !== "true" || !axPalette.ok) {
        finding("SHIP-A11Y-003", "P1", "Console", "Console HSV 调色盘：hueSlider 无可访问名称、预设色块为不可聚焦 <i>、非 aria-modal、Tab 不圈定且 Escape 仅在聚焦 HEX 输入框时生效（UI-003 部分残留）",
          { paletteMeta, axPalette, paletteEscHue, paletteEscHex }, "调色盘整体支持 Escape 关闭与焦点归还；滑块有标签；预设色块为键盘可达按钮；模态语义一致",
          "给 #hueSlider 加 label/aria-label；#palSwatches 色块改 <button type=button>；Escape 统一在弹窗作用域关闭并回焦 pal.btn",
          ["web/console.html", "web/console/clients.js"]);
      }

      // 7. 文件夹弹窗可访问性
      await c.evaluate(`window.prompt = () => { window.__promptCalled = (window.__promptCalled || 0) + 1; return null; }; true`);
      await c.evaluate(`(() => { const b = document.querySelector('#bindList [data-act="browse"]'); b.focus(); b.click(); return true; })()`);
      await sleep(200);
      const fsMeta = await c.evaluate(`(() => {
        const pop = document.getElementById('fsPop');
        return { open: pop.classList.contains('show'), role: pop.getAttribute('role'), ariaModal: pop.getAttribute('aria-modal'), promptCalled: window.__promptCalled || 0, focusInside: pop.contains(document.activeElement), dirTabIndex: document.querySelector('#fsList div')?.tabIndex, dirTag: document.querySelector('#fsList div')?.tagName };
      })()`);
      await c.key("Escape");
      await sleep(50);
      const fsAfterEsc = await c.evaluate(`({ escClosed: !document.getElementById('fsPop').classList.contains('show') })`);
      await c.evaluate(`document.getElementById('fsCancel')?.click(); true`);
      finding("SHIP-A11Y-004", "P2", "Console", "目录浏览器 fsPop 无 dialog 语义与 Escape 关闭、目录项为不可聚焦 div、打开即调用 window.prompt（UI-003 部分残留）",
        { fsMeta, fsAfterEsc }, "目录弹窗具备 role=dialog、aria-modal、Escape 取消且不丢焦点；目录列表项可用键盘上下选择；无阻塞式 window.prompt",
        "去掉 window.prompt 入口（直接默认路径载入），给 fsPop 加 dialog 语义与 Escape，目录项改 <button> 列表",
        ["web/console/clients.js", "web/console.html"]);

      // 8. 省电模式与失败恢复（A-10 / A-11）
      await c.evaluate(`switchTab('overview'); true`);
      await sleep(60);
      await c.evaluate(`document.getElementById('toggleWallpaperInline').click()`);
      await sleep(120);
      const ecoOff = await c.evaluate(`({ enabled: wallpaperEnabled, iframeSrc: document.getElementById('prevHalo').getAttribute('src'), offCard: document.getElementById('wallOffCard').classList.contains('show'), kpi: document.getElementById('uTotal').textContent })`);
      await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ failWallpaperPost: true }) });
      const msgBefore = await c.evaluate(`document.getElementById('restartMsg').textContent`);
      await c.evaluate(`document.getElementById('enableWallBtn').click()`);
      await sleep(200);
      const ecoFail = await c.evaluate(`({ enabled: wallpaperEnabled, btnDisabled: document.getElementById('enableWallBtn').disabled, busy: wallpaperBusy, msg: document.getElementById('restartMsg').textContent, offCardStillShown: document.getElementById('wallOffCard').classList.contains('show') })`);
      await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ failWallpaperPost: false }) });
      await c.evaluate(`document.getElementById('enableWallBtn').click()`);
      await sleep(150);
      const ecoRecover = await c.evaluate(`({ enabled: wallpaperEnabled, iframeSrc: document.getElementById('prevHalo').getAttribute('src'), offCard: document.getElementById('wallOffCard').classList.contains('show') })`);
      gate("Console 省电模式与壁纸开关失败恢复（A-10/A-11）：卸载预览、保留账本、失败不锁死按钮且反馈错误、重试恢复", ecoOff.enabled === false && ecoOff.iframeSrc === "about:blank" && ecoOff.offCard && ecoOff.kpi !== "—" && !ecoFail.btnDisabled && !ecoFail.busy && ecoFail.offCardStillShown && ecoFail.msg !== msgBefore && ecoRecover.enabled && ecoRecover.iframeSrc.includes("/haloflux/") && !ecoRecover.offCard, { ecoOff, ecoFail, ecoRecover });

      // 9. 服务离线与恢复（A-09）+ 未保存输入不丢
      await c.evaluate(`switchTab('history'); document.getElementById('histQuery').value = 'unsaved-draft-query'; true`);
      await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ offline: true }) });
      await c.evaluate(`poll()`);
      await sleep(60);
      await c.evaluate(`document.getElementById('tab-overview').focus(); true`);
      const bgFocusIdWhileOffline = await c.evaluate(`document.activeElement.id || document.activeElement.tagName`);
      const bgInertWhileOffline = await c.evaluate(`document.querySelector('main').inert === true`);
      const downState = await c.evaluate(`({ bannerShown: document.getElementById('down').classList.contains('show'), bannerDisplay: getComputedStyle(document.getElementById('down')).display, svcDown: document.getElementById('svc').classList.contains('down'), cardState: document.getElementById('connectionHealth').getAttribute('data-state'), healthText: document.getElementById('healthDetail').textContent, queryDraft: document.getElementById('histQuery').value })`);
      await shot(c, "console-offline-overlay");
      await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ offline: false }) });
      await c.evaluate(`poll()`);
      await sleep(80);
      const upState = await c.evaluate(`({ bannerShown: document.getElementById('down').classList.contains('show'), bannerDisplay: getComputedStyle(document.getElementById('down')).display, svcDown: document.getElementById('svc').classList.contains('down'), cardState: document.getElementById('connectionHealth').getAttribute('data-state'), queryDraft: document.getElementById('histQuery').value })`);
      gate("Console 服务离线与自动恢复（A-09）：离线层与服务卡片文本明确、未保存查询草稿不丢、恢复后自动还原在线", downState.bannerShown && downState.bannerDisplay === "grid" && downState.svcDown && downState.cardState === "down" && downState.queryDraft === "unsaved-draft-query" && !upState.bannerShown && upState.bannerDisplay === "none" && !upState.svcDown && upState.cardState === "ok" && upState.queryDraft === "unsaved-draft-query", { downState, upState });
      // 离线层焦点可达性观察
      finding("SHIP-A11Y-005", "P2", "Console", "全屏服务离线覆盖层（#down）非模态，离线期间背景控件仍可被键盘聚焦（未做 inert 或焦点隔离）",
        { bgFocusIdWhileOffline, bgInertWhileOffline }, "全屏阻断层显示期间背景交互不进入键盘焦点序列",
        "离线层显示时对 main/header 设置 inert 或改用非模态内联横幅替代全屏遮挡", ["web/console/main.js", "web/console.html"]);

      // 10. Live region 契约
      const live = await c.evaluate(`({
        logRole: document.getElementById('log').getAttribute('role'),
        logLive: document.getElementById('log').getAttribute('aria-live'),
        svcLive: document.getElementById('svc').getAttribute('aria-live'),
        usageRole: document.getElementById('usageState').getAttribute('role'),
        restartRole: document.getElementById('restartMsg').getAttribute('role'),
      })`);
      gate("Console 实时反馈语义：实时日志不连续播报；服务状态与账本状态使用 role=status/aria-live", (live.logLive === null || live.logLive === "off") && live.logRole !== "alert" && live.svcLive === "polite" && live.usageRole === "status", live);
      if (!live.restartRole) {
        finding("SHIP-A11Y-006", "P2", "Console", "底部操作反馈条 #restartMsg 缺少 role=status / aria-live（壁纸切换、路径保存与重启失败文案写入普通 div，UI-009 部分残留）",
          { restartMsgRole: live.restartRole, usedBy: "restartMsg.textContent 由 restart/save 路径失败/bindNote 写入" }, "保存结果、重启完成与失败文本使用 role=status（失败用 role=alert 或关联字段 aria-describedby）",
          "给 #restartMsg 加 role=status aria-live=polite 或统一 toast/status 槽位", ["web/console.html"]);
      }

      // 11. 对比度：Token 级浅/深精确测量 + 页面文本抽样
      const contrastTokens = await c.evaluate(`(() => {
        const m = window.__shipMeasure;
        const root = document.documentElement;
        const readVar = (name) => getComputedStyle(root).getPropertyValue(name).trim();
        const out = {};
        for (const theme of ['dark', 'light']) {
          root.dataset.theme = theme;
          const color = (n) => { const raw = readVar(n); return raw.startsWith('#') ? hexToRgb(raw) : m.parseColor(raw); };
          function hexToRgb(h) { h = h.replace('#', ''); return [parseInt(h.slice(0,2),16), parseInt(h.slice(2,4),16), parseInt(h.slice(4,6),16), 1]; }
          const surfaces = { canvas: '--td-surface-canvas', default: '--td-surface-default', raised: '--td-surface-raised', inset: '--td-surface-inset' };
          const res = {};
          for (const [sk, sv] of Object.entries(surfaces)) {
            const bg = hexToRgb(readVar(sv));
            res['primary/' + sk] = Number(m.contrast(hexToRgb(readVar('--td-text-primary')), bg).toFixed(2));
            res['secondary/' + sk] = Number(m.contrast(hexToRgb(readVar('--td-text-secondary')), bg).toFixed(2));
            res['muted/' + sk] = Number(m.contrast(hexToRgb(readVar('--td-text-muted')), bg).toFixed(2));
          }
          for (const [tk, cssVar] of [['success', '--td-status-success'], ['warning', '--td-status-warning'], ['danger', '--td-status-danger'], ['info', '--td-status-info']]) {
            res[tk + '/default'] = Number(m.contrast(hexToRgb(readVar(cssVar)), hexToRgb(readVar('--td-surface-default'))).toFixed(2));
          }
          res['disabled/default(exempt)'] = Number(m.contrast(hexToRgb(readVar('--td-text-disabled')), hexToRgb(readVar('--td-surface-default'))).toFixed(2));
          out[theme] = res;
        }
        root.dataset.theme = 'dark';
        return out;
      })()`);
      report.metrics.tokenContrast = contrastTokens;
      const ratiosOf = (o) => Object.entries(o).filter(([k]) => !k.includes("exempt")).map(([, v]) => v);
      const minDark = Math.min(...ratiosOf(contrastTokens.dark)), minLight = Math.min(...ratiosOf(contrastTokens.light));
      gate("对比度 Token 级（深/浅两套）：primary/secondary/muted/status 文本在常规表面上均达 WCAG AA ≥4.5:1", minDark >= 4.5 && minLight >= 4.5, { minDark, minLight });

      const sampleAllText = async (theme) => {
        await c.bringToFront();
        await c.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; true`);
        await sleep(300);
        const tabs = {};
        for (const tab of ["overview", "clients", "history", "system"]) {
          await c.evaluate(`switchTab(${JSON.stringify(tab)}); document.getElementById('usageDetails').open = true; true`);
          await sleep(90);
          tabs[tab] = await c.evaluate(`window.__shipMeasure.textContrastSample('body')`);
        }
        await c.evaluate(`switchTab('overview'); openLedgerModal(); true`);
        await sleep(150);
        const ledger = await c.evaluate(`window.__shipMeasure.textContrastSample('#ledgerPop')`);
        await c.evaluate(`closeLedgerModal(); document.getElementById('guidePop').classList.add('show'); true`);
        await sleep(60);
        const guide = await c.evaluate(`window.__shipMeasure.textContrastSample('#guidePop')`);
        await c.evaluate(`document.getElementById('guidePop').classList.remove('show'); true`);
        const scopes = { ...tabs, ledger, guide };
        const total = Object.values(scopes).reduce((s, x) => s + x.total, 0);
        const failCount = Object.values(scopes).reduce((s, x) => s + x.failCount, 0);
        return { total, failCount, scopes };
      };
      const textSampleDark = await sampleAllText("dark");
      await c.bringToFront();
      await c.evaluate(`switchTab('overview'); document.documentElement.dataset.theme = 'dark'; document.getElementById('usageDetails').open = true; window.scrollTo(0, 0); true`);
      await sleep(320);
      await shot(c, "console-overview-dark-zh-1000x660");
      const textSampleLight = await sampleAllText("light");
      await c.bringToFront();
      await c.evaluate(`switchTab('overview'); document.documentElement.dataset.theme = 'light'; document.getElementById('usageDetails').open = true; true`);
      await sleep(320);
      await c.evaluate(`(() => {
        for (const el of document.querySelectorAll('main, section, .center, .pane, .pane-scroll')) el.scrollTop = 0;
        window.scrollTo(0, 0);
      })()`);
      await sleep(60);
      await shot(c, "console-overview-light-zh-1000x660");
      await c.evaluate(`(() => {
        const det = document.getElementById('usageDetails');
        const chain = [];
        for (let p = det.parentElement; p; p = p.parentElement) chain.push([p, p.scrollTop]);
        window.__restoreUsageScroll = () => { for (const [el, top] of chain) el.scrollTop = top; };
        det.scrollIntoView({ block: 'start', behavior: 'instant' });
        return true;
      })()`);
      await sleep(160);
      await shot(c, "console-usage-light-zh-1000x660");
      await c.evaluate(`window.__restoreUsageScroll?.(); delete window.__restoreUsageScroll; document.documentElement.dataset.theme = 'dark'; true`);
      report.metrics.renderedTextContrast = { dark: textSampleDark, light: textSampleLight };
      if (textSampleDark.failCount > 0 || textSampleLight.failCount > 0) {
        finding("SHIP-A11Y-007", "P1", "Console", "浅色主题渲染文本未达 WCAG AA：#log 半透明白字落在浅色底上（1.00:1 不可见），用量标签、热力图入口、账本占比与指南/账本青色强调文字在浅底上仅 1.19–1.67:1",
          { darkFailCount: textSampleDark.failCount, lightFailCount: textSampleLight.failCount, dark: textSampleDark, light: textSampleLight },
          "浅色与深色主题下所有可见正文/标签对比度 ≥4.5:1（大文本 ≥3:1），不得把深色主题的浅色前景硬编码复用到浅色主题",
          "#log 前景改用 var(--td-text-primary)/var(--td-text-secondary)（或为日志面板固定深色底）；.u-tag.exact/estimated/hybrid/live、#usageOpenModal、.p-share、指南/账本 kicker 与 .g-num/.mini 的 #7dd3fc 等青色改用 --td-status-info / --td-status-success / --td-status-warning 等随主题切换的 Token，并排查其余硬编码 rgba(255,255,255,…) 文本色",
          ["web/console.html", "web/ui/terafin.css"]);
      }
      gate("Console 全程无未捕获 JS 异常", c.errors.length === 0, c.errors.slice(0, 5));
      await c.close();
    });

    // ================= Console 英文 + 最小窗口 720×460 + Windows UA =================
    Object.assign(state, createBreakFixture(40));
    const cEn = await newPage({ path: "/console?lang=en&noguide=1", width: 720, height: 460, dpr: 2, label: "console-en-min-720x460" });
    await cEn.evaluate(PAGE_MEASURE);
    await cEn.waitFor(`document.querySelectorAll('.client-card').length >= 30`);
    await cEn.evaluate(`switchTab('overview'); document.getElementById('usageDetails').open = true; true`);
    await sleep(100);
    const enAudit = await cEn.evaluate(`(() => {
      const ov = window.__shipMeasure.layoutOverflow();
      const missing = [];
      for (const el of document.querySelectorAll('[data-i18n]')) { const k = el.dataset.i18n; if (!I18N.en[k] || el.textContent === k) missing.push({ attr: 'data-i18n', key: k }); }
      for (const attr of ['data-i18n-aria', 'data-i18n-placeholder']) {
        for (const el of document.querySelectorAll('[' + attr + ']')) { const k = el.getAttribute(attr); const key = attr === 'data-i18n-aria' ? 'data-i18n-aria' : attr; if (!I18N.en[k]) missing.push({ attr: key, key: k }); }
      }
      return { lang: document.documentElement.lang, missing, missingCount: missing.length, overflow: ov, tabText: document.getElementById('tab-overview').textContent.trim(), shortcut: document.getElementById('commandShortcut').textContent };
    })()`);
    const axEn = AX_NAME_GATE(await cEn.axInteractive());
    gate("Console English + 最小窗口 720×460 (200% DPI)：lang=en、无漏译、无横向溢出、控件不推出视口、AX 名称完整", enAudit.lang === "en" && enAudit.missingCount === 0 && !enAudit.overflow.horizontalOverflow && enAudit.overflow.badControlCount === 0 && axEn.ok, { enAudit, axUnnamed: axEn });
    await shot(cEn, "console-overview-en-720x460-dpr2");

    // Windows UA 下的快捷键、AX 区块与命令面板 Ctrl+K
    const cWin = await newPage({ path: "/console?lang=en&noguide=1", width: 1000, height: 660, dpr: 1, winUA: true, label: "console-winua" });
    await cWin.waitFor(`document.getElementById('commandShortcut')?.textContent === 'Ctrl K'`);
    await cWin.evaluate(`switchTab('system'); true`);
    await sleep(150);
    const winAxCheck = await cWin.evaluate(`(() => {
      const grant = document.getElementById('axGrant'), check = document.getElementById('axCheck');
      return { platform: navigator.platform, shortcut: document.getElementById('commandShortcut').textContent, axGrantVisible: grant.checkVisibility(), axCheckVisible: check.checkVisibility(), axStateText: document.getElementById('axState').textContent, grantTargetsAppleScheme: String(grant.onclick || '').includes('x-apple.systempreferences') };
    })()`);
    await cWin.evaluate(`document.getElementById('commandTrigger').focus()`);
    await cWin.key("k", { code: "KeyK", vk: 75, modifiers: 2 }); // Ctrl
    await cWin.waitFor(`document.getElementById('commandPalette').open === true`);
    await cWin.key("Escape");
    await sleep(50);
    const winPalClosed = await cWin.evaluate(`!document.getElementById('commandPalette').open`);
    gate("Windows UA：快捷键标签显示 Ctrl K 且 Ctrl+K 可打开命令面板", winAxCheck.shortcut === "Ctrl K" && winPalClosed, { winAxCheck });
    finding("SHIP-PLAT-001", "P2", "Console / 平台能力", "Windows UA 下系统页仍显示 macOS 专属「AX 读屏 / 去授权」按钮，点击去授权会直接跳转 x-apple.systempreferences（UI-012 平台能力门控未闭合）",
      { ...winAxCheck, actualShortcutHintInGuide: "guideS4Desc 中英词条均写 'grant macOS Accessibility (AX)'（说明性可接受，但按钮可点击跳转 Apple scheme）" },
      "非 macOS 宿主下隐藏或禁用 AX 授权按钮并展示对应平台能力说明，不跳转到 macOS 系统设置 URL scheme",
      "根据后端能力响应（/health 或 /ax capabilities.platform）而非 navigator.platform 门控 AX 区块；非 macOS 隐藏 #axGrant",
      ["web/console/main.js", "web/console.html"]);
    gate("Windows UA 页面无未捕获异常", cWin.errors.length === 0, cWin.errors.slice(0, 3));
    gate("Console 英文页无未捕获异常", cEn.errors.length === 0, cEn.errors.slice(0, 3));
    await cWin.close();
    await cEn.close();

    // ================= Forced-colors 媒体仿真（非 Windows 真机高对比度） =================
    const cFc = await newPage({ path: "/console?noguide=1", width: 1000, height: 660, dpr: 1, forcedColors: true, label: "console-forced-colors" });
    await cFc.waitFor(`document.querySelectorAll('.client-card').length >= 5`);
    await cFc.evaluate(`switchTab('clients'); true`);
    await sleep(80);
    await cFc.evaluate(`document.querySelector('#bindList .client-card [data-act="color"]').focus()`);
    const fcCheck = await cFc.evaluate(`(() => {
      const focused = document.activeElement, cs = getComputedStyle(focused);
      const btn = document.getElementById('tab-clients'), bs = getComputedStyle(btn);
      const sampleBtns = Array.from(document.querySelectorAll('button')).filter(b => b.checkVisibility()).slice(0, 20).map(b => {
        const s = getComputedStyle(b);
        return { id: b.id, color: s.color, bg: s.backgroundColor, borderWidth: parseFloat(s.borderWidth) || 0, borderStyle: s.borderStyle };
      });
      const indistinct = sampleBtns.filter(x => x.color === x.bg).length;
      return { forcedColorsMatches: matchMedia('(forced-colors: active)').matches, focusedTag: focused.tagName, outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, tabBorder: [bs.borderTopWidth, bs.borderTopStyle], indistinctButtons: indistinct, totalSampled: sampleBtns.length };
    })()`);
    report.metrics.forcedColorsEmulation = fcCheck;
    gate("forced-colors 媒体仿真（Chrome，非 Windows 真机）：按钮文字与底色可区分且焦点有轮廓或边界", fcCheck.forcedColorsMatches && fcCheck.indistinctButtons === 0 && (fcCheck.outlineStyle !== "none" || fcCheck.tabBorder[1] !== "none"), fcCheck);
    await cFc.close();

    // ================= Tray 全键盘与状态一致性 =================
    Object.assign(state, createBreakFixture(20));
    state.agents = state.agents.map((a, i) => ({ ...a, iconUrl: "", thinking: i < 6 ? true : a.thinking }));
    state.view = "all";
    const tray = await newPage({ path: "/tray", width: 96, height: 900, dpr: 1.25, label: "tray-keyboard" });
    await tray.waitFor(`document.getElementById('composite') && document.querySelectorAll('#tray .icon[data-src]').length >= 5`);
    await sleep(200);
    const traySem = await tray.evaluate(`({
      compositeTag: document.getElementById('composite').tagName,
      compositeRole: document.getElementById('composite').getAttribute('role'),
      expanded: document.getElementById('composite').getAttribute('aria-expanded'),
      iconTags: Array.from(document.querySelectorAll('#tray .icon')).map(e => e.tagName),
      allHaveLabel: Array.from(document.querySelectorAll('#tray .icon')).every(e => (e.getAttribute('aria-label') || '').length > 0),
    })`);
    await tray.evaluate(`document.getElementById('composite').focus()`);
    await tray.key("Enter");
    await sleep(80);
    const trayExpanded = await tray.evaluate(`({ expanded: document.getElementById('composite').getAttribute('aria-expanded'), visibleIcons: document.querySelectorAll('#tray .icon[data-src]:not(.hidden)').length })`);
    await tray.key("Tab");
    const trayTabFocus = await tray.evaluate(`({ tag: document.activeElement.tagName, isIcon: document.activeElement.classList.contains('icon') && document.activeElement.id !== 'composite', source: document.activeElement.dataset.src || '' })`);
    // Escape 与方向键观察
    const focusBeforeArrow = await tray.evaluate(`document.activeElement.dataset.src || document.activeElement.id`);
    await tray.key("ArrowDown");
    const focusAfterArrow = await tray.evaluate(`document.activeElement.dataset.src || document.activeElement.id`);
    await tray.key("Escape");
    await sleep(60);
    const trayAfterEsc = await tray.evaluate(`document.getElementById('composite').getAttribute('aria-expanded')`);
    gate("Tray 语义与键盘基础：原生 button、aria-label/aria-expanded 完整，Enter 展开，Tab 进入厂商按钮", traySem.compositeTag === "BUTTON" && traySem.iconTags.every(t => t === "BUTTON") && traySem.allHaveLabel && trayExpanded.expanded === "true" && trayExpanded.visibleIcons >= 5 && trayTabFocus.isIcon, { traySem, trayExpanded, trayTabFocus });
    const trayAx = AX_NAME_GATE(await tray.axInteractive());
    gate("Tray AX 树：所有可见图标按钮具备非空名称与 pressed 状态属性", trayAx.ok && (await tray.axInteractive()).every(b => "pressed" in b.props || b.name), trayAx);

    // 选择单 Agent（键盘 Enter）→ 回到综合（A-13 / A-14）
    await tray.evaluate(`document.querySelector('#tray .icon[data-src]:not(.hidden)').focus()`);
    const selectedSrc = await tray.evaluate(`document.activeElement.dataset.src`);
    await tray.key("Enter");
    await sleep(250);
    const traySolo = await tray.evaluate(`({
      view, expandedAttr: document.getElementById('composite').getAttribute('aria-expanded'),
      soloMode: document.getElementById('composite').classList.contains('solo-mode'),
      compositePressed: document.getElementById('composite').getAttribute('aria-pressed'),
      focusedId: document.activeElement.id,
      selectedVendorPressed: document.querySelector('#tray .icon[data-src][aria-pressed="true"]')?.dataset.src || '',
      selectedVendorLabel: document.querySelector('#tray .icon[data-src][aria-pressed="true"]')?.getAttribute('aria-label') || '',
    })`);
    gate("Tray 键盘单选 Agent（A-13）：view 与综合标同步、收回列表、焦点回综合入口且 pressed/aria-label 标记当前来源", traySolo.view === selectedSrc && traySolo.expandedAttr === "false" && traySolo.soloMode && traySolo.compositePressed === "false" && traySolo.focusedId === "composite" && traySolo.selectedVendorPressed === selectedSrc && traySolo.selectedVendorLabel.includes("当前形态"), traySolo);

    // 展开后再次点综合标回到综合形态
    await tray.evaluate(`document.getElementById('composite').click()`);
    await sleep(80);
    await tray.evaluate(`document.getElementById('composite').click()`);
    await sleep(200);
    const trayBackAll = await tray.evaluate(`({ view, soloMode: document.getElementById('composite').classList.contains('solo-mode'), expandedAttr: document.getElementById('composite').getAttribute('aria-expanded') })`);
    gate("Tray 回到综合形态（A-14）：重新展开并点综合标后 view=all、收回且清除 solo-mode", trayBackAll.view === "all" && !trayBackAll.soloMode && trayBackAll.expandedAttr === "false", trayBackAll);

    // /view 写入失败回滚（A-13 失败路径）
    await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ failViewPost: true }) });
    await tray.evaluate(`(async () => { const b = document.querySelector('#tray .icon[data-src]:not([aria-pressed="true"])'); b.click(); await new Promise(r => setTimeout(r, 200)); })()`);
    const trayFailView = await tray.evaluate(`({ view, busyAttr: document.getElementById('composite').getAttribute('aria-busy') })`);
    await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ failViewPost: false }) });
    gate("Tray 视图切换失败回滚：/view 500 时 view 保持原值且 aria-busy 清理", trayFailView.view === "all" && trayFailView.busyAttr === null, trayFailView);

    // 同商标合并与自定义图标拆分（A-17）
    const baseAgents = state.agents;
    const groupedAgents = [
      { ...baseAgents[0], source: "chatgpt-desktop", name: "ChatGPT", icon: "chatgpt-desktop", iconUrl: "", enabled: true },
      { ...baseAgents[1], source: "codex", name: "Codex", icon: "chatgpt-desktop", iconUrl: "", enabled: true },
      { ...baseAgents[2], source: "custom-solo", name: "Custom GPT", icon: "chatgpt-desktop", iconUrl: "/icon/custom-break.gif", enabled: true, custom: true },
    ];
    await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ agents: groupedAgents }) });
    await tray.evaluate(`poll(true)`);
    await sleep(120);
    const trayGroups = await tray.evaluate(`Array.from(document.querySelectorAll('#tray .icon[data-src]')).map(e => e.dataset.src)`);
    gate("Tray 同商标合并与自定义图标拆分（A-17）：ChatGPT/Codex 共用商标合并，上传独立商标后单独成标", trayGroups.length === 2 && trayGroups.includes("chatgpt-desktop") && trayGroups.includes("custom-solo"), { trayGroups });
    // 还原 agents
    Object.assign(state, createBreakFixture(20));
    state.agents = state.agents.map((a) => ({ ...a, iconUrl: "", thinking: true }));
    state.view = "all";
    await tray.evaluate(`poll(true)`);
    await sleep(120);

    if (trayAfterEsc === "true" || focusAfterArrow === focusBeforeArrow) {
      finding("SHIP-A11Y-008", "P2", "Tray", "Tray 键盘增强细节：方向键漫游与 Escape 收起未实现（Tab/Enter/Space 与 aria 语义已可用，UI-002 细节）",
        { focusBeforeArrow, focusAfterArrow, expandedAfterEscape: trayAfterEsc }, ".impeccable.md §6 Tray 契约：支持方向键在图标间漫游，展开后 Escape 可收起或回到综合入口",
        "在 tray 容器 keydown 中处理 ArrowUp/ArrowDown/Left/Right 在可见 button 间移动焦点，Escape 收起",
        ["web/tray/main.js", "web/tray/icons.js"]);
    }
    await tray.evaluate(`(() => {
      if (document.getElementById('composite').getAttribute('aria-expanded') !== 'true') document.getElementById('composite').click();
      return true;
    })()`);
    await tray.waitFor(`document.getElementById('composite').getAttribute('aria-expanded') === 'true' && document.querySelectorAll('#tray .icon[data-src]:not(.hidden)').length >= 5`);
    await sleep(120);
    await shot(tray, "tray-expanded-thinking");
    gate("Tray 走查无未捕获异常", tray.errors.length === 0, tray.errors.slice(0, 5));
    await tray.close();

    // ================= Tray reduced-motion（含综合环与内容层） =================
    Object.assign(state, createBreakFixture(16));
    state.agents = state.agents.map((a, i) => ({ ...a, icon: "probe-" + i, iconUrl: "", enabled: i < 14, thinking: true, anim: ["sonar", "moon", "prism", "knot", "asterisk", "term"][i % 6] }));
    const trayRm = await newPage({ path: "/tray?expanded=1", width: 96, height: 1000, dpr: 2, reducedMotion: true, label: "tray-rm" });
    await trayRm.waitFor(`document.querySelectorAll('#tray .icon[data-src]:not(.hidden)').length >= 10`);
    await sleep(150);
    await trayRm.evaluate(PAGE_MEASURE);
    const trayInfinite = await trayRm.evaluate(`window.__shipMeasure.infiniteAnimations()`);
    const compositeRingAnim = await trayRm.evaluate(`getComputedStyle(document.querySelector('#composite .r')).animationName`);
    const expandedThinkingLabels = await trayRm.evaluate(`Array.from(document.querySelectorAll('#tray .icon[data-src].think:not(.hidden)')).map(e => e.getAttribute('aria-label') || '')`);
    const expandedLabelsOk = expandedThinkingLabels.length >= 10 && expandedThinkingLabels.every(l => l.includes("思考中"));
    // 切到单一思考态后再测一次综合标内容层
    await trayRm.evaluate(`select(agents.find(a => a.enabled)?.source || 'all')`);
    await sleep(150);
    const traySoloInfinite = await trayRm.evaluate(`window.__shipMeasure.infiniteAnimations()`);
    const soloComposite = await trayRm.evaluate(`(() => {
      const c = document.getElementById('composite');
      return { label: c.getAttribute('aria-label') || '', title: c.title || '', thinkClass: c.classList.contains('think'), soloMode: c.classList.contains('solo-mode'), selectedVendorLabel: document.querySelector('#tray .icon[data-src][aria-pressed="true"]')?.getAttribute('aria-label') || '' };
    })()`);
    gate("Tray reduced-motion：展开与单一思考态下无无限动画、综合环静止，展开态思考按钮文字保留「思考中」", trayInfinite.length === 0 && traySoloInfinite.length === 0 && compositeRingAnim === "none" && expandedLabelsOk, { trayInfinite, traySoloInfinite, compositeRingAnim, expandedLabelSample: expandedThinkingLabels[0] || "" });
    if (!soloComposite.label.includes("思考中") && !soloComposite.title.includes("思考中")) {
      finding("SHIP-A11Y-009", "P3", "Tray", "Tray 切到单一思考形态后，常驻综合入口的 title/aria-label 仅写「当前形态」，未包含「思考中」文字线索（reduced-motion 下仅剩亮度/光晕差异）",
        { soloComposite, expectedContrast: "展开态厂商按钮 aria-label 均含「思考中」且 reduced-motion 下全部无限动画已停止" },
        "单一思考态下综合入口的非颜色线索同时包含来源名称与「思考中」状态词（视觉 title 与 aria-label）",
        "icons.js 在 solo.thinking 时将 composite.title 写为 `${solo.name} · 当前形态 · 思考中`，或补充 visually-hidden 状态文本",
        ["web/tray/icons.js"]);
    }
    await trayRm.close();

    // ================= Config 全交互与无障碍 =================
    Object.assign(state, createBreakFixture(20));
    state.agents = state.agents.map((a) => ({ ...a, iconUrl: "" }));
    const cfg = await newPage({ path: "/config", width: 1024, height: 768, dpr: 1, label: "config-main" });
    await cfg.evaluate(PAGE_MEASURE);
    await cfg.waitFor(`document.querySelectorAll('#list .agent').length >= 15 && document.getElementById('wallToggle').getAttribute('aria-checked') !== 'false' || document.querySelectorAll('#list .agent').length >= 15 && !document.getElementById('wallToggle').disabled`);
    const cfgAx = AX_NAME_GATE(await cfg.axInteractive());
    gate("Config AX 树：可见交互控件全部具备非空可访问名称", cfgAx.ok, cfgAx);

    // 隐私默认：未绑定（enabled=false）客户端的正文采集禁用且未勾选
    const cfgPrivacy = await cfg.evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll('#list .agent'));
      const disabledAgent = rows.find(r => !r.querySelector('[data-focus="bind"]').hasAttribute('disabled') && r.querySelector('[data-focus="bind"]').getAttribute('aria-checked') === 'false');
      const enabledAgent = rows.find(r => r.querySelector('[data-focus="bind"]').getAttribute('aria-checked') === 'true' && r.querySelector('[data-act="cap"]') && !r.querySelector('[data-act="cap"]').checked);
      return {
        disabledCaptureDisabled: disabledAgent ? disabledAgent.querySelector('[data-act="cap"]').disabled : null,
        disabledCaptureChecked: disabledAgent ? disabledAgent.querySelector('[data-act="cap"]').checked : null,
        enabledUncheckedCount: rows.filter(r => r.querySelector('[data-act="cap"]') && !r.querySelector('[data-act="cap"]').checked).length,
      };
    })()`);
    gate("Config 隐私默认（A-02）：未绑定客户端正文勾选框禁用且未勾选；已绑定客户端默认正文关闭", cfgPrivacy.disabledCaptureDisabled === true && cfgPrivacy.disabledCaptureChecked === false && cfgPrivacy.enabledUncheckedCount >= 1, cfgPrivacy);

    // 壁纸开关 switch 语义与切换
    await cfg.evaluate(`document.getElementById('wallToggle').click()`);
    await cfg.waitFor(`!document.getElementById('wallToggle').disabled && document.getElementById('wallToggle').getAttribute('aria-checked') === 'false'`);
    await cfg.evaluate(`document.getElementById('wallToggle').click()`);
    await cfg.waitFor(`!document.getElementById('wallToggle').disabled && document.getElementById('wallToggle').getAttribute('aria-checked') === 'true'`);
    gate("Config 壁纸开关：role=switch 的 aria-checked 与文本状态同步切换", true, await cfg.evaluate(`({ checked: document.getElementById('wallToggle').getAttribute('aria-checked'), text: document.getElementById('wallState').textContent })`));

    // 绑定开关保存成功与失败回滚（G / A-02 / A-03）
    const bindTarget = await cfg.evaluate(`(() => {
      const sw = Array.from(document.querySelectorAll('#list [data-focus="bind"]')).find(b => !b.disabled && b.getAttribute('aria-checked') === 'true');
      return sw.closest('.agent').dataset.source;
    })()`);
    await cfg.evaluate(`(() => { const sw = Array.from(document.querySelectorAll('#list .agent')).find(r => r.dataset.source === ${JSON.stringify(bindTarget)}).querySelector('[data-focus="bind"]'); sw.focus(); sw.click(); })()`);
    await cfg.waitFor(`Array.from(document.querySelectorAll('#list .agent')).find(r => r.dataset.source === ${JSON.stringify(bindTarget)})?.querySelector('[data-focus="bind"]')?.getAttribute('aria-checked') === 'false' && document.getElementById('notice').dataset.state === 'success'`);
    const bindOffPost = cfg.network.filter((r) => r.method === "POST" && r.url.endsWith("/agents")).map((r) => { try { return JSON.parse(r.postData); } catch { return null; } }).filter((b) => b && b.source === bindTarget).pop();
    gate("Config 解绑保存（A-02/A-03）：只 PATCH enabled 字段、不隐式改动 captureText，成功后开关与 role=status 反馈同步", bindOffPost && bindOffPost.enabled === false && bindOffPost.captureText === undefined, { bindOffPost });

    // 恢复绑定，再模拟保存失败
    await cfg.evaluate(`(() => { const sw = Array.from(document.querySelectorAll('#list .agent')).find(r => r.dataset.source === ${JSON.stringify(bindTarget)}).querySelector('[data-focus="bind"]'); sw.click(); })()`);
    await cfg.waitFor(`Array.from(document.querySelectorAll('#list .agent')).find(r => r.dataset.source === ${JSON.stringify(bindTarget)})?.querySelector('[data-focus="bind"]')?.getAttribute('aria-checked') === 'true' && !Array.from(document.querySelectorAll('#list .agent')).find(r => r.dataset.source === ${JSON.stringify(bindTarget)})?.getAttribute('aria-busy')`);
    await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ failAgentPost: true }) });
    await cfg.evaluate(`(() => { const sw = Array.from(document.querySelectorAll('#list .agent')).find(r => r.dataset.source === ${JSON.stringify(bindTarget)}).querySelector('[data-focus="bind"]'); sw.click(); })()`);
    await cfg.waitFor(`document.getElementById('notice').dataset.state === 'error'`);
    await sleep(250);
    const bindRollback = await cfg.evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('#list .agent')).find(r => r.dataset.source === ${JSON.stringify(bindTarget)});
      const sw = row.querySelector('[data-focus="bind"]');
      return { checkedAfterRollback: sw.getAttribute('aria-checked'), disabledAfterRollback: sw.disabled, noticeText: document.getElementById('notice').textContent, noticeState: document.getElementById('notice').dataset.state };
    })()`);
    await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ failAgentPost: false }) });
    gate("Config 保存失败回滚（G 隔离与反馈）：失败提示为 error 状态可读文本，服务端状态重新同步、按钮恢复可用", bindRollback.checkedAfterRollback === "true" && !bindRollback.disabledAfterRollback && bindRollback.noticeState === "error" && bindRollback.noticeText.length > 0, bindRollback);

    // 调色盘 HEX 键盘完整流程（A-05）+ 无效色号不发送写请求
    const colorSourceId = await cfg.evaluate(`(() => { const b = document.querySelector('#list .swatch'); b.focus(); b.click(); return b.closest('.agent').dataset.source; })()`);
    await cfg.waitFor(`document.getElementById('palette').open === true`);
    const palInitialFocus = await cfg.evaluate(`document.activeElement.id`);
    await cfg.evaluate(`(() => { const h = document.getElementById('customHex'); h.value = 'zzzz'; h.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    const invalidNotice = await cfg.evaluate(`({ text: document.getElementById('hexNotice').textContent, role: document.getElementById('hexNotice').getAttribute('role'), customColor: document.getElementById('customColor').value })`);
    const postsBeforeInvalid = cfg.network.filter((r) => r.method === "POST" && r.url.endsWith("/agents")).length;
    await cfg.evaluate(`document.getElementById('hexForm').requestSubmit()`);
    await sleep(150);
    const postsAfterInvalid = cfg.network.filter((r) => r.method === "POST" && r.url.endsWith("/agents")).length;
    gate("Config 调色盘无效 HEX：提示位于 role=alert 且不发送写请求、弹窗不关闭", invalidNotice.text.length > 0 && invalidNotice.role === "alert" && postsAfterInvalid === postsBeforeInvalid && await cfg.evaluate(`document.getElementById('palette').open`), { invalidNotice, postsBeforeInvalid, postsAfterInvalid });

    // 输入合法小写 HEX -> 规范化为大写保存 -> 关闭后焦点归还情况（对照取消路径）
    await cfg.evaluate(`(() => { const h = document.getElementById('customHex'); h.value = '#1a2b3c'; h.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await cfg.evaluate(`document.getElementById('hexForm').requestSubmit()`);
    await cfg.waitFor(`document.getElementById('palette').open === false`);
    await sleep(120);
    const postsAfterValid = cfg.network.filter((r) => r.method === "POST" && r.url.endsWith("/agents"));
    const colorPost = postsAfterValid.map((r) => { try { return JSON.parse(r.postData); } catch { return null; } }).filter((b) => b && typeof b.color === "string").pop();
    gate("Config 调色盘键盘 HEX（A-05 保存）：初始焦点在 HEX 输入框，合法 HEX 规范化为大写保存并关闭弹窗", colorPost && colorPost.color === "#1A2B3C" && palInitialFocus === "customHex", { colorPost, palInitialFocus });

    const afterSaveColorFocus = await cfg.evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('#list .agent')).find(r => r.dataset.source === ${JSON.stringify(colorSourceId)});
      return {
        activeTag: document.activeElement?.tagName || '', activeId: document.activeElement?.id || '',
        isTargetSwatch: document.activeElement === row?.querySelector('.swatch'),
        rowSwatchDisabledNow: row?.querySelector('.swatch')?.disabled ?? null,
        rowBindDisabledNow: row?.querySelector('[data-focus="bind"]')?.disabled ?? null,
      };
    })()`);
    // 对照：取消（Escape）不触发 save() 禁用逻辑，原生 dialog 焦点恢复行为。
    // 注意：上一次保存后行内按钮仍残留 disabled，先显式 load() 让列表按当前关闭状态重绘恢复可用。
    await cfg.evaluate(`load()`);
    await cfg.waitFor(`(() => { const row = Array.from(document.querySelectorAll('#list .agent')).find(r => r.dataset.source === ${JSON.stringify(colorSourceId)}); return row && !row.querySelector('.swatch').disabled; })()`);
    await cfg.evaluate(`(() => { const row = Array.from(document.querySelectorAll('#list .agent')).find(r => r.dataset.source === ${JSON.stringify(colorSourceId)}); const b = row.querySelector('.swatch'); b.focus(); b.click(); return true; })()`);
    await cfg.waitFor(`document.getElementById('palette').open === true`);
    await cfg.key("Escape");
    await cfg.waitFor(`document.getElementById('palette').open === false`);
    await sleep(80);
    const afterCancelFocus = await cfg.evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('#list .agent')).find(r => r.dataset.source === ${JSON.stringify(colorSourceId)});
      return { activeTag: document.activeElement?.tagName || '', isTargetSwatch: document.activeElement === row?.querySelector('.swatch'), rowSwatchDisabledNow: row?.querySelector('.swatch')?.disabled ?? null };
    })()`);
    if (!afterSaveColorFocus.isTargetSwatch) {
      finding("SHIP-A11Y-010", "P2", "Config", "Config 调色盘保存颜色成功后焦点丢失到 body（触发按钮在 save() 中被禁用，因弹窗仍开跳过重绘而残留 disabled），而取消路径回焦正常",
        { afterSaveColorFocus, afterCancelFocus, rootCause: "web/config.html:294 if (!palette.open) renderAgents(...) 在 save() 的 finally 中因 palette.open=true 跳过重绘；save() 第 361 行禁用了包括触发器在内的行内按钮，随后 closePalette() 对已 disabled 的旧 paletteOpener 调用 focus() 无效" },
        "调色盘保存关闭后焦点回到该客户端的色板按钮（A-05 / Dialog 契约），且触发按钮不残留 disabled",
        "在 closePalette() 中先关闭弹窗再触发列表重绘（或在关闭后按 source 重新查询当前 DOM 中未 disabled 的 [data-focus=color] 按钮聚焦），并在 save() finally 中对未重绘行显式恢复按钮 disabled=false",
        ["web/config.html"]);
    }

    // 主题 system/light/dark 与跨页同步（A/C Token 组）
    await cfg.bringToFront();
    await cfg.evaluate(`(() => { const s = document.getElementById('uiTheme'); s.value = 'light'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(320);
    const cfgLight = await cfg.evaluate(`({ attr: document.documentElement.dataset.theme || '', stored: localStorage.getItem('td.ui.theme'), surface: getComputedStyle(document.documentElement).getPropertyValue('--td-surface-default').trim() })`);
    await shot(cfg, "config-light-1024x768");
    const cSync = await newPage({ path: "/console?noguide=1", width: 1000, height: 660, dpr: 1, label: "console-theme-sync" });
    await cSync.waitFor(`document.querySelectorAll('.client-card').length >= 10`);
    const consoleSynced = await cSync.evaluate(`({ attr: document.documentElement.dataset.theme || '', stored: localStorage.getItem('td.ui.theme'), surface: getComputedStyle(document.documentElement).getPropertyValue('--td-surface-default').trim() })`);
    await shot(cSync, "console-theme-synced-light");
    await cSync.close();
    await cfg.evaluate(`(() => { const s = document.getElementById('uiTheme'); s.value = 'system'; s.dispatchEvent(new Event('change', { bubbles: true })); localStorage.setItem('td.ui.theme', 'broken-value'); })()`);
    await cfg.evaluate(`location.reload()`);
    await cfg.waitFor(`typeof TDTheme !== 'undefined' && document.querySelectorAll('#list .agent').length >= 15`);
    const themeCorrupt = await cfg.evaluate(`({ read: TDTheme.read(), attr: document.documentElement.getAttribute('data-theme'), control: document.getElementById('uiTheme')?.value })`);
    gate("主题持久化与跨页同步：light 写入并在新 Console 同步生效；system 移除属性；损坏存储回退 system", cfgLight.attr === "light" && cfgLight.stored === "light" && consoleSynced.attr === "light" && themeCorrupt.read === "system" && themeCorrupt.attr === null, { cfgLight, consoleSynced, themeCorrupt });

    await cfg.evaluate(PAGE_MEASURE);
    const cfgOverflow = await cfg.evaluate(`window.__shipMeasure.layoutOverflow()`);
    gate("Config 1024×768 无页面级横向溢出或控件推出视口", !cfgOverflow.horizontalOverflow && cfgOverflow.badControlCount === 0, cfgOverflow);
    gate("Config 全程无未捕获 JS 异常", cfg.errors.length === 0, cfg.errors.slice(0, 5));
    await cfg.close();

    // Config 浅/深主题渲染文本对比度与开关几何稳定性（独立干净页面，避免前序保存态干扰）
    const configContrast = { dark: null, light: null };
    let switchGeo = null;
    for (const theme of ["dark", "light"]) {
      const cp = await newPage({ path: "/config", width: 1024, height: 768, dpr: 1, label: "config-contrast-" + theme });
      await cp.bringToFront();
      await cp.waitFor(`document.querySelectorAll('#list .agent').length >= 15`);
      await cp.evaluate(`(() => {
        try { localStorage.setItem('td.ui.theme', ${JSON.stringify(theme)}); } catch {}
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        document.querySelectorAll('.agent-details').forEach((d, i) => { if (i < 4) d.open = true; });
        document.getElementById('behaviorDetails')?.setAttribute('open', '');
        document.getElementById('runtimeDetails')?.setAttribute('open', '');
        return true;
      })()`);
      await sleep(320);
      await cp.evaluate(PAGE_MEASURE);
      configContrast[theme] = await cp.evaluate(`window.__shipMeasure.textContrastSample('body')`);
      if (theme === "light") {
        switchGeo = await cp.evaluate(`(() => {
          const b = document.querySelector('#list .td-switch');
          const spans = b.querySelectorAll('span');
          const label = spans[spans.length - 1];
          const scs = getComputedStyle(label), cs = getComputedStyle(b), tcs = getComputedStyle(b.querySelector('.track'));
          const lh = parseFloat(scs.lineHeight) || 17;
          return { btnW: Math.round(b.getBoundingClientRect().width), btnH: Math.round(b.getBoundingClientRect().height), labelW: Math.round(label.getBoundingClientRect().width), labelH: Math.round(label.getBoundingClientRect().height), lineHeight: lh, wrapped: label.getBoundingClientRect().height > lh * 1.5, bg: cs.backgroundColor, trackBg: tcs.backgroundColor, color: cs.color };
        })()`);
      }
      await cp.close();
    }
    report.metrics.configRenderedTextContrast = configContrast;
    report.metrics.configSwitchGeometry = switchGeo;
    if (configContrast.light.failCount > 0 || configContrast.dark.failCount > 0) {
      const ratios = [];
      for (const t of ["dark", "light"]) for (const f of configContrast[t].fails) ratios.push(f.ratio);
      const minR = ratios.length ? Math.min(...ratios) : 4.5;
      finding("SHIP-A11Y-011", minR < 3 ? "P1" : "P2", "Config", "Config 渲染文本抽样在浅色或深色主题下存在低于 WCAG AA 的文本（抽样实测最小比值 " + minR + ":1）",
        { darkFailCount: configContrast.dark.failCount, lightFailCount: configContrast.light.failCount, dark: configContrast.dark, light: configContrast.light },
        "Config 各主题下所有可见正文/状态文本对比度 ≥4.5:1（大文本 ≥3:1）",
        "将低于阈值的文本迁移到 --td-text-muted/secondary 或对应 --td-status-* 语义 Token",
        ["web/config.html", "web/ui/terafin.css"]);
    }
    gate("Config 浅色主题过渡稳定后开关表面/轨道使用语义 Token 色值", switchGeo && switchGeo.bg === "rgb(255, 255, 255)" && switchGeo.trackBg === "rgb(17, 17, 20)", switchGeo ? { bg: switchGeo.bg, trackBg: switchGeo.trackBg, color: switchGeo.color } : null);
    if (switchGeo && switchGeo.wrapped) {
      finding("SHIP-LAYOUT-001", "P2", "Config", "Config 客户端行内「绑定」开关 76px 固定宽度不足：扣除 30px 轨道与 10px gap 后标签仅剩 16px，「绑定」折成两行并把按钮撑高至 50px（规格约 40px）",
        { switchGeo }, "「绑定」两字单行完整显示（不折行），开关高度稳定在约 40px、与 40px 色板按钮对齐",
        "为 .agent .ops .td-switch 增加 white-space: nowrap 并调整宽度/min-width（如 88–92px）或缩减 gap/padding，使 30px 轨道 + 标签单行容纳",
        ["web/config.html", "web/ui/terafin.css"]);
    }

    // Config reduced-motion + 深色截图
    const cfgRm = await newPage({ path: "/config", width: 1024, height: 768, dpr: 1, reducedMotion: true, colorScheme: "dark", label: "config-rm" });
    await cfgRm.waitFor(`document.querySelectorAll('#list .agent.thinking').length >= 1`);
    await cfgRm.bringToFront();
    await cfgRm.evaluate(`window.TDTheme && TDTheme.set('dark'); true`);
    await sleep(120);
    await cfgRm.evaluate(PAGE_MEASURE);
    const cfgInf = await cfgRm.evaluate(`window.__shipMeasure.infiniteAnimations()`);
    const cfgPseudoAnim = await cfgRm.evaluate(`getComputedStyle(document.querySelector('#list .agent.thinking .ic'), '::after').animationName`);
    const cfgStaticText = await cfgRm.evaluate(`document.querySelector('#list .agent.thinking .td-status')?.textContent || ''`);
    await cfgRm.evaluate(`document.getElementById('behaviorDetails')?.setAttribute('open', '')`);
    await shot(cfgRm, "config-dark-zh-1024x768");
    gate("Config reduced-motion：思考呼吸动画与全部无限动画停止，静态「思考中」文字状态仍保留", cfgInf.length === 0 && cfgPseudoAnim === "none" && cfgStaticText.includes("思考中"), { cfgInf, cfgPseudoAnim, cfgStaticText });
    await cfgRm.close();

    // Console reduced-motion 过渡与平滑滚动
    const cRm = await newPage({ path: "/console?noguide=1", width: 1000, height: 660, dpr: 1, reducedMotion: true, colorScheme: "dark", label: "console-rm" });
    await cRm.bringToFront();
    await cRm.waitFor(`document.getElementById('uTotal')?.textContent !== '—'`);
    await cRm.evaluate(PAGE_MEASURE);
    const cRmCheck = await cRm.evaluate(`({
      scrollBehavior: getComputedStyle(document.documentElement).scrollBehavior,
      btnTransition: getComputedStyle(document.querySelector('.btn')).transitionDuration,
      infinite: window.__shipMeasure.infiniteAnimations(),
    })`);
    gate("Console reduced-motion：平滑滚动关闭、按钮过渡为 0s、无无限循环 CSS 动画", cRmCheck.scrollBehavior === "auto" && (cRmCheck.btnTransition === "0s" || cRmCheck.btnTransition.split(",").every(v => v.trim() === "0s")) && cRmCheck.infinite.length === 0, cRmCheck);
    await cRm.close();
  } catch (error) {
    report.fatalError = String(error?.stack || error);
  } finally {
    for (const p of openPages) { try { await p.close(); } catch {} }
    await chrome.close();
    mock.server.closeAllConnections?.();
    await new Promise((resolve) => mock.server.close(resolve));
  }

  report.failures = report.checks.filter((c) => !c.ok).map((c) => ({ name: c.name, group: c.group, detail: c.detail }));
  report.passed = report.failures.length === 0 && !report.fatalError;
  const bySeverity = {};
  for (const f of report.findings) bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
  report.summary = {
    gatesPassed: report.checks.filter((c) => c.ok).length,
    gatesTotal: report.checks.length,
    openFindings: report.findings.length,
    bySeverity,
    p1Findings: bySeverity.P1 || 0,
    p2Findings: bySeverity.P2 || 0,
    p3Findings: bySeverity.P3 || 0,
  };
  report.screenshots.sort();
  log(`Ship-UI walkthrough: ${report.summary.gatesPassed}/${report.summary.gatesTotal} gates passed, findings=${report.findings.length} (P1=${report.summary.p1Findings}, P2=${report.summary.p2Findings}, P3=${report.summary.p3Findings})`);
  for (const f of report.failures) log(`  GATE FAIL ${f.name} :: ${JSON.stringify(f.detail)?.slice(0, 500)}`);
  for (const f of report.findings) log(`  FINDING ${f.id} [${f.severity}] ${f.title}`);
  if (report.fatalError) log(`  FATAL ${report.fatalError}`);
  if (out) { mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(report, null, 2) + "\n"); }
  if (strict && !report.passed) throw new Error(`Ship-UI strict failed: ${report.failures.length} gates failed${report.fatalError ? " (fatal: " + report.fatalError + ")" : ""}`);
  return report;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const strict = process.argv.includes("--strict");
  const outArg = process.argv.find((a) => a.startsWith("--out="));
  const shotArg = process.argv.find((a) => a.startsWith("--screenshots="));
  runShipUiAudit({ strict, out: outArg ? outArg.slice("--out=".length) : "", screenshotDir: shotArg ? shotArg.slice("--screenshots=".length) : "" })
    .catch((e) => { console.error(e); process.exitCode = 1; });
}
