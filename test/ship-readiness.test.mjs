/**
 * TD-UI9 发布前走查回归（纯 Node 离线，不启动 Chrome、不访问真实端口或真实账本）。
 * 覆盖：语义 Token WCAG 对比度与单色边界、theme.js 状态机、Console i18n 完整性、
 * reduced-motion / focus-visible / Tray 无冗余写入契约，以及已提交走查证据与文档诚实性。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

const tokensCss = read("web/ui/tokens.css");
const terafinCss = read("web/ui/terafin.css");
const shellCss = read("web/console/shell.css");
const trayHtml = read("web/tray.html");
const trayIconsJs = read("web/tray/icons.js");

function parseVars(block) {
  const out = {};
  for (const m of block.matchAll(/(--[a-zA-Z0-9-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

function hexRgb(hex) {
  assert.match(hex, /^#[0-9a-f]{6}$/i, `expected 6-digit hex token, got ${hex}`);
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

function relLum(hex) {
  const [r, g, b] = hexRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const l1 = relLum(a), l2 = relLum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const darkVars = parseVars(tokensCss.match(/^:root\s*\{([^}]+)\}/m)[1]);
const lightVars = parseVars(tokensCss.match(/:root\[data-theme="light"\]\s*\{([^}]+)\}/)[1]);

test("语义 Token：浅/深主题 primary/secondary/muted 在全部常规表面、status 在 default 上均达 WCAG AA ≥4.5:1", () => {
  for (const [name, vars] of [["dark", darkVars], ["light", lightVars]]) {
    for (const surface of ["canvas", "default", "raised", "overlay", "inset"]) {
      const bg = vars[`--td-surface-${surface}`];
      for (const role of ["primary", "secondary", "muted"]) {
        const fg = vars[`--td-text-${role}`];
        const r = contrast(fg, bg);
        assert.ok(r >= 4.5, `${name} text/${role} on surface/${surface} (${fg} on ${bg}) = ${r.toFixed(2)} < 4.5`);
      }
    }
    for (const status of ["success", "warning", "danger", "info", "waiting"]) {
      const fg = vars[`--td-status-${status}`];
      const bg = vars["--td-surface-default"];
      const r = contrast(fg, bg);
      assert.ok(r >= 4.5, `${name} status/${status} on default (${fg} on ${bg}) = ${r.toFixed(2)} < 4.5`);
    }
  }
});

test("语义 Token：muted 与 disabled 角色分离，兼容别名指向 muted，表面/文字 Token 保持黑白灰单色", () => {
  assert.equal(darkVars["--dim"], "var(--td-text-muted)");
  assert.equal(darkVars["--faint"], "var(--td-text-muted)");
  for (const alias of ["--ink", "--paper", "--panel", "--raise", "--line", "--line-2"]) {
    assert.ok(darkVars[alias]?.startsWith("var(--td-"), `legacy alias ${alias} must map to semantic token`);
  }
  for (const [name, vars] of [["dark", darkVars], ["light", lightVars]]) {
    const d = contrast(vars["--td-text-disabled"], vars["--td-surface-default"]);
    const m = contrast(vars["--td-text-muted"], vars["--td-surface-default"]);
    assert.ok(d < m && d < 4.5, `${name} disabled (${d.toFixed(2)}) must be visually distinct from readable muted (${m.toFixed(2)})`);
    for (const key of Object.keys(vars)) {
      if (!/^--td-(surface-(canvas|default|raised|overlay|inset)|text-(primary|secondary|muted|disabled|inverse))$/.test(key)) continue;
      const [r, g, b] = hexRgb(vars[key]);
      assert.ok(Math.max(r, g, b) - Math.min(r, g, b) <= 10, `${name} ${key}=${vars[key]} is not neutral/cool grayscale`);
    }
  }
  for (const line of terafinCss.split("\n")) {
    if (line.includes("var(--td-text-disabled)")) assert.ok(line.includes(":disabled"), `disabled text token used outside :disabled rule: ${line.trim()}`);
  }
});

function makeThemeHarness({ throwOnStorage = false } = {}) {
  const store = new Map();
  const storage = {
    getItem(k) { if (throwOnStorage) throw new Error("storage denied"); return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { if (throwOnStorage) throw new Error("storage denied"); store.set(k, String(v)); },
    removeItem(k) { if (throwOnStorage) throw new Error("storage denied"); store.delete(k); },
  };
  const winListeners = {}, docListeners = {};
  const control = {
    value: "",
    addEventListener(type, fn) { this[`on_${type}`] = fn; },
  };
  const docEl = {
    dataset: {},
    setAttribute(k, v) { if (k === "data-theme") this.dataset.theme = String(v); },
    removeAttribute(k) { if (k === "data-theme") delete this.dataset.theme; },
    getAttribute(k) { return k === "data-theme" ? (this.dataset.theme ?? null) : null; },
  };
  const document = {
    documentElement: docEl,
    getElementById(id) { return id === "uiTheme" ? control : null; },
    addEventListener(type, fn) { docListeners[type] = fn; },
  };
  const window = {
    localStorage: storage,
    addEventListener(type, fn) { winListeners[type] = fn; },
  };
  const ctx = vm.createContext({ window, document });
  vm.runInContext(read("web/ui/theme.js"), ctx);
  return { window, docEl, control, docListeners, winListeners, store };
}

test("theme.js：system/light/dark 持久化、非法值归一化、storage 跨页同步与 #uiTheme 双向同步", () => {
  const h = makeThemeHarness();
  assert.equal(h.window.TDTheme.read(), "system");
  assert.equal(h.docEl.getAttribute("data-theme"), null);
  h.docListeners.DOMContentLoaded();
  assert.equal(h.control.value, "system");

  h.window.TDTheme.set("dark");
  assert.equal(h.docEl.getAttribute("data-theme"), "dark");
  assert.equal(h.store.get("td.ui.theme"), "dark");
  assert.equal(h.control.value, "dark");

  h.window.TDTheme.set("light");
  assert.equal(h.docEl.getAttribute("data-theme"), "light");
  assert.equal(h.store.get("td.ui.theme"), "light");

  h.window.TDTheme.apply("dark");
  assert.equal(h.docEl.getAttribute("data-theme"), "dark");
  assert.equal(h.store.get("td.ui.theme"), "light", "apply() 只改当前文档，不改存储");

  h.window.TDTheme.set("broken-value");
  assert.equal(h.docEl.getAttribute("data-theme"), null);
  assert.equal(h.store.get("td.ui.theme"), "system");
  assert.equal(h.window.TDTheme.read(), "system");

  h.winListeners.storage({ key: "td.other", newValue: "dark" });
  assert.equal(h.docEl.getAttribute("data-theme"), null, "无关 storage key 不触发主题切换");
  h.winListeners.storage({ key: "td.ui.theme", newValue: "dark" });
  assert.equal(h.docEl.getAttribute("data-theme"), "dark");
  assert.equal(h.control.value, "dark");
  h.winListeners.storage({ key: "td.ui.theme", newValue: null });
  assert.equal(h.docEl.getAttribute("data-theme"), null);
  assert.equal(h.control.value, "system");

  h.control.on_change({ target: { value: "light" } });
  assert.equal(h.docEl.getAttribute("data-theme"), "light");
  assert.equal(h.store.get("td.ui.theme"), "light");
});

test("theme.js：localStorage 被禁用/抛错时回退 system 且不阻断当前会话主题应用", () => {
  const h = makeThemeHarness({ throwOnStorage: true });
  assert.equal(h.window.TDTheme.read(), "system");
  assert.equal(h.docEl.getAttribute("data-theme"), null);
  assert.doesNotThrow(() => h.window.TDTheme.set("dark"));
  assert.equal(h.docEl.getAttribute("data-theme"), "dark");
  assert.equal(h.control.value, "dark");

  const cfgHtml = read("web/config.html");
  assert.ok(cfgHtml.indexOf('src="/ui/theme.js"') < cfgHtml.indexOf('href="/ui/terafin.css"'), "Config 必须在共享 CSS 前加载 theme.js 防止主题闪烁");
});

test("Console i18n：中英词典键集合完全一致、HTML data-i18n* 引用零缺失、插值占位符一致", () => {
  const src = read("web/console/i18n.js");
  const cut = src.indexOf("const LANG_KEY");
  assert.ok(cut > 0, "i18n.js 应包含 LANG_KEY 分段标记");
  const ctx = vm.createContext({ location: { origin: "http://127.0.0.1" } });
  vm.runInContext(src.slice(0, cut) + "\n;globalThis.__I18N = I18N;", ctx);
  const I18N = ctx.__I18N;
  const zhKeys = Object.keys(I18N.zh).sort(), enKeys = Object.keys(I18N.en).sort();
  assert.deepEqual(zhKeys, enKeys, "zh/en 词典键集合必须完全一致");

  const ph = (s) => Array.from(String(s).matchAll(/\{[a-zA-Z0-9_]+\}/g), (m) => m[0]).sort();
  for (const k of zhKeys) {
    assert.equal(typeof I18N.zh[k], "string");
    assert.ok(I18N.zh[k].trim().length > 0 && I18N.en[k].trim().length > 0, `empty translation for ${k}`);
    assert.deepEqual(ph(I18N.zh[k]), ph(I18N.en[k]), `placeholder mismatch on ${k}`);
  }

  const html = read("web/console.html");
  const used = new Set();
  for (const m of html.matchAll(/data-i18n(?:-aria|-placeholder|-html)?="([^"]+)"/g)) used.add(m[1]);
  assert.ok(used.size >= 150, `expected substantial i18n surface, got ${used.size}`);
  for (const k of used) {
    assert.ok(I18N.zh[k] && I18N.en[k], `console.html data-i18n key missing in dictionary: ${k}`);
  }
  assert.ok(I18N.zh.dayAgo.includes("{n}") && I18N.en.dayAgo.includes("{n}"));
});

test("动效与无障碍静态契约：统一 motion Token、tabular-nums、focus-visible、reduced-motion 与 Tray 无冗余 DOM 写入", () => {
  for (const decl of ["--td-motion-press: 160ms", "--td-motion-ui: 180ms", "--td-motion-snap: 220ms", "--td-ease-out: cubic-bezier(0.23, 1, 0.32, 1)"]) {
    assert.ok(terafinCss.includes(decl), `missing motion token ${decl}`);
  }
  assert.match(terafinCss, /font-variant-numeric:\s*tabular-nums/);
  assert.match(terafinCss, /font-feature-settings:\s*"tnum"\s*1/);
  assert.match(terafinCss, /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--td-border-focus\)/);
  assert.match(terafinCss, /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*scroll-behavior:\s*auto/);
  assert.match(terafinCss, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.agent\.thinking \.ic::after\s*\{\s*animation:\s*none/);
  assert.match(shellCss, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?transition:\s*none !important/);
  assert.doesNotMatch(terafinCss, /#595960/i);
  assert.doesNotMatch(shellCss, /#595960/i);

  assert.match(trayHtml, /<button[^>]*id="composite"[^>]*aria-expanded="false"[^>]*aria-pressed="true"/);
  assert.match(trayHtml, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?#composite \.r\s*\{\s*animation:\s*none !important/);
  assert.match(trayHtml, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.icon \.tilefx i/);

  assert.match(trayIconsJs, /document\.createElement\("button"\)/);
  assert.match(trayIconsJs, /setTrayAttr\(el, "aria-pressed"/);
  assert.match(trayIconsJs, /setTrayAttr\(composite, "aria-expanded"/);
  assert.match(trayIconsJs, /node\.getAttribute\(name\) !== text/, "setTrayAttr 必须先比较再写入，避免轮询触发无障碍树重复事件");
  assert.match(trayIconsJs, /node\.textContent !== text/, "setTrayText 必须先比较再写入");
});

test("走查证据与文档诚实性：门禁全绿、截图可溯、开放 P1 与未验证平台如实记录不得静默抹除", () => {
  const evDir = "docs/ui-refactor/evidence/261221-d70b824";
  const report = JSON.parse(read(`${evDir}/results.json`));
  assert.equal(report.passed, true, "committed ship-ui results must pass hard gates");
  assert.ok(!report.fatalError, "report.fatalError must be empty");
  assert.equal(report.summary.gatesPassed, report.summary.gatesTotal);
  assert.ok(report.checks.every((c) => c.ok));
  assert.equal(report.productCodeUnchangedByThisTask, true);
  assert.ok(report.findings.length > 0, "findings must remain recorded until fixed in web/");
  for (const f of report.findings) {
    assert.equal(f.confirmed, true, `${f.id} must carry measured runtime evidence`);
    assert.ok(f.measured && typeof f.measured === "object");
    assert.ok(["P1", "P2", "P3"].includes(f.severity));
    assert.ok(Array.isArray(f.ownerFiles) && f.ownerFiles.length > 0);
  }

  const breakReport = JSON.parse(read(`${evDir}/break-ui.json`));
  assert.equal(breakReport.passed, true);
  assert.equal(breakReport.checks.length, 223);
  assert.ok(breakReport.checks.every((c) => c.ok));

  assert.ok(Array.isArray(report.screenshots) && report.screenshots.length >= 9);
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  for (const rel of report.screenshots) {
    const abs = join(ROOT, "docs/ui-refactor", rel);
    assert.ok(existsSync(abs), `screenshot missing on disk: ${rel}`);
    assert.ok(statSync(abs).size > 10000, `screenshot suspiciously small: ${rel}`);
    assert.deepEqual(readFileSync(abs).subarray(0, 4), pngMagic, `not a PNG file: ${rel}`);
  }

  const impeccable = read(".impeccable.md");
  for (const s of ["--td-surface-default", "--td-text-muted", "--td-motion-ui", "web/ui/tokens.css", "docs/ui-refactor/ship-readiness.md", "SHIP-A11Y-007"]) {
    assert.ok(impeccable.includes(s), `.impeccable.md missing ${s}`);
  }

  const shipDoc = read("docs/ui-refactor/ship-readiness.md");
  for (const f of report.findings) {
    assert.ok(shipDoc.includes(f.id), `ship-readiness.md must document finding ${f.id}`);
  }

  const acceptance = read("docs/ui-refactor/acceptance.md");
  assert.ok(acceptance.includes("TD-UI9"));
  for (const f of report.findings.filter((x) => x.severity === "P1")) {
    assert.ok(acceptance.includes(f.id), `acceptance.md must keep P1 finding ${f.id} visible`);
  }
  for (const subject of ["Windows", "VoiceOver", "Narrator"]) {
    const re = new RegExp(`${subject}[^。\\n]{0,60}未验证|未验证[^。\\n]{0,60}${subject}`);
    assert.ok(re.test(acceptance), `acceptance.md must mark ${subject} as 未验证`);
  }
});
