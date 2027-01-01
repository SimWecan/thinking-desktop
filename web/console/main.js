/**
 * console/main.js — 控制台主控：标签切换、运行状态/CPU 曲线、实时日志、用量账本、思考流回溯与可见性门控轮询
 */
"use strict";

/* Console theme bootstrap: Config writes the same localStorage preference. */
(function initializeTheme() {
  const key = "td.ui.theme";
  function apply(value) {
    const preference = value === "light" || value === "dark" ? value : "system";
    if (preference === "system") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.dataset.theme = preference;
  }
  try { apply(localStorage.getItem(key)); } catch { apply("system"); }
  window.addEventListener("storage", (event) => { if (event.key === key) apply(event.newValue); });
})();

let activeTab = "overview";
const tabButtons = [...document.querySelectorAll(".tab-btn[data-tab]")];
const tabList = document.querySelector(".tabs[role='tablist']");

function paintTabs(name) {
  tabButtons.forEach((button) => {
    const selected = button.dataset.tab === name;
    button.classList.toggle("on", selected);
    button.setAttribute("aria-selected", String(selected));
    button.tabIndex = selected ? 0 : -1;
    const pane = $("pane-" + button.dataset.tab);
    if (pane) {
      pane.setAttribute("role", "tabpanel");
      pane.setAttribute("aria-labelledby", button.id);
      pane.tabIndex = 0;
      pane.classList.toggle("on", selected);
      pane.hidden = !selected;
    }
  });
}

function switchTab(name, options = {}) {
  if (!tabButtons.some((button) => button.dataset.tab === name)) return;
  activeTab = name;
  paintTabs(name);
  if (options.focus) $("tab-" + name)?.focus();
  if (name === "overview") { setTimeout(fitPreview, 20); if (typeof pollUsage === "function") pollUsage(); }
  if (name === "clients") renderBinds();
  if (name === "history") loadHistory();
  if (name === "system") { pollAx(); if (typeof loadPricingConfig === "function") loadPricingConfig(); }
}

tabButtons.forEach((button, index) => {
  button.onclick = () => switchTab(button.dataset.tab);
  button.onkeydown = (event) => {
    let next = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % tabButtons.length;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (index - 1 + tabButtons.length) % tabButtons.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabButtons.length - 1;
    if (next == null) return;
    event.preventDefault();
    switchTab(tabButtons[next].dataset.tab, { focus: true });
  };
});
paintTabs(activeTab);
const compactTabs = window.matchMedia("(max-width: 960px)");
function syncTabOrientation() { tabList?.setAttribute("aria-orientation", compactTabs.matches ? "horizontal" : "vertical"); }
if (compactTabs.addEventListener) compactTabs.addEventListener("change", syncTabOrientation);
else compactTabs.addListener(syncTabOrientation);
syncTabOrientation();

let upSince = null, restarting = false;
let wallpaperEnabled = true, wallpaperBusy = false;

function renderWallpaperToggle() {
  const btn = $("toggleWallpaper");
  const txt = $("toggleWallpaperTxt");
  const inlineBtn = $("toggleWallpaperInline");
  const offCard = $("wallOffCard");
  const stage = $("prevStage");
  const meta = $("prevMeta");
  const secRow = $("prevSecTitle")?.parentElement;
  const restartWp = $("restartWallpaper");
  const prevIframe = $("prevHalo");

  if (btn) {
    btn.classList.toggle("on", wallpaperEnabled);
    btn.classList.toggle("off", !wallpaperEnabled);
    btn.disabled = wallpaperBusy;
  }
  if (txt) txt.textContent = wallpaperBusy ? t("wpSwitching") : (wallpaperEnabled ? t("wpBtnOn") : t("wpBtnOff"));
  if (inlineBtn) {
    inlineBtn.style.display = wallpaperEnabled ? "" : "none";
    inlineBtn.disabled = wallpaperBusy;
  }
  if (secRow) secRow.style.display = wallpaperEnabled ? "" : "none";
  if (offCard) offCard.classList.toggle("show", !wallpaperEnabled);
  if ($("enableWallBtn")) $("enableWallBtn").disabled = wallpaperBusy;
  if (stage) stage.style.display = wallpaperEnabled ? "" : "none";
  if (meta) meta.style.display = wallpaperEnabled ? "" : "none";
  if (restartWp) {
    restartWp.disabled = !wallpaperEnabled;
    restartWp.style.opacity = wallpaperEnabled ? "" : ".45";
  }

  // 关闭壁纸时彻底卸载控制台内嵌的 25fps 预览画布，进一步释放 GPU/CPU 与内存
  if (prevIframe) {
    const curSrc = prevIframe.getAttribute("src") || "";
    if (!wallpaperEnabled) {
      if (curSrc !== "about:blank") prevIframe.setAttribute("src", "about:blank");
    } else {
      if (!curSrc || curSrc === "about:blank") {
        prevIframe.setAttribute("src", "/haloflux/?preview=1");
        setTimeout(() => { if (typeof fitPreview === "function") fitPreview(); }, 40);
      }
    }
  }
}

async function setWallpaperEnabled(nextEnabled) {
  if (wallpaperBusy) return;
  wallpaperBusy = true;
  renderWallpaperToggle();
  const msg = $("restartMsg");
  try {
    const body = JSON.stringify({ enabled: !!nextEnabled });
    let r = await fetch("/wallpaper", { method: "POST", headers: { "Content-Type": "application/json" }, body });
    if (r.status === 403) {
      await fetch("/console", { cache: "no-store" });
      r = await fetch("/wallpaper", { method: "POST", headers: { "Content-Type": "application/json" }, body });
    }
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || ("HTTP " + r.status));
    wallpaperEnabled = d.enabled !== false;
    if (msg) msg.textContent = wallpaperEnabled ? t("wpTurnedOn") : t("wpTurnedOff");
    pollAx();
  } catch (e) {
    if (msg) msg.textContent = t("wpSwitchFailed", { e: e.message });
  } finally {
    wallpaperBusy = false;
    renderWallpaperToggle();
    if (wallpaperEnabled && typeof fitPreview === "function") setTimeout(fitPreview, 50);
  }
}

async function pollAx() {
  if (!wallpaperEnabled) {
    if ($("axState")) $("axState").textContent = t("axWallDisabled");
    return;
  }
  try {
    const r = await fetch("/ax", { cache: "no-store" });
    const d = await r.json();
    const el = $("axState");
    if (d.available === false) el.textContent = t("axAvailableFalse");
    else if (d.error) el.textContent = t("axError", { e: d.error });
    else if (d.hostTrusted === true) el.textContent = t("axTrusted");
    else if (d.hostReporting === false) el.textContent = t("axWaiting");
    else if (d.hostTrusted === false) el.textContent = t("axHostUntrusted");
    else if (d.trusted) el.textContent = t("axTrusted");
    else el.textContent = t("axUntrusted");
  } catch { $("axState").textContent = t("axUnreachable"); }
}

$("axCheck").onclick = pollAx;
$("axGrant").onclick = () => { location.href = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"; };
pollAx();
setInterval(() => { if (!document.hidden && activeTab === "system") pollAx(); }, 15000);

const cpuHist = new Array(60).fill(0);
function pushCpuSample(v) {
  cpuHist.push(Math.max(0, Math.min(100, Number(v) || 0)));
  if (cpuHist.length > 60) cpuHist.shift();
  const cv = $("cpuSpark");
  if (!cv) return;
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const w = cv.clientWidth || 300, h = cv.clientHeight || 34;
  if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const x = cv.getContext("2d");
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.clearRect(0, 0, w, h);
  x.strokeStyle = "rgba(140,190,255,.85)";
  x.lineWidth = 1.2;
  x.beginPath();
  cpuHist.forEach((val, i) => {
    const px = (i / (cpuHist.length - 1)) * w;
    const py = h - (val / 100) * (h - 3) - 1.5;
    i ? x.lineTo(px, py) : x.moveTo(px, py);
  });
  x.stroke();
}

let connectionHealthState = "connecting";
let lastHealthSnapshot = null;
let lastHealthCheckAt = 0;

function setTextIfChanged(id, value) {
  const element = $(id);
  const text = String(value ?? "");
  if (element && element.textContent !== text) element.textContent = text;
}

function healthEndpoint(snapshot) {
  const host = String(snapshot?.host || snapshot?.address || location.hostname || "127.0.0.1");
  const port = Number(snapshot?.port || location.port || (location.protocol === "https:" ? 443 : 80));
  const printableHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${printableHost}:${Number.isFinite(port) && port > 0 ? port : "—"}`;
}

function renderConnectionHealth() {
  const online = connectionHealthState === "ok";
  const connecting = connectionHealthState === "connecting";
  const endpoint = healthEndpoint(lastHealthSnapshot);
  const port = endpoint.slice(endpoint.lastIndexOf(":") + 1);
  $("svc")?.classList.toggle("down", connectionHealthState === "down");
  $("connectionHealth")?.setAttribute("data-state", connectionHealthState);
  setTextIfChanged("svcTxt", t(online ? "svcOk" : connecting ? "connecting" : "svcDown"));
  setTextIfChanged("svcPort", port);
  setTextIfChanged("healthState", t(online ? "svcOk" : connecting ? "healthChecking" : "svcDown"));
  setTextIfChanged("healthEndpoint", endpoint);
  setTextIfChanged("healthDetail", online
    ? t("healthCheckOk", { n: Array.isArray(lastHealthSnapshot?.connectors) ? lastHealthSnapshot.connectors.length : 0 })
    : t(connecting ? "healthUnknown" : "healthCheckFailed"));
  setTextIfChanged("healthChecked", lastHealthCheckAt
    ? t("healthCheckedAt", { time: new Date(lastHealthCheckAt).toLocaleTimeString(LANG === "en" ? "en-US" : "zh-CN", { hour12: false }) })
    : "");
}
renderConnectionHealth();

function channelRowContent(c) {
  const kindsTxt = (c.kinds || []).map((k) => (k === "activity" && c.dedupedActivity) ? `${k}(${LANG === "en" ? "deduped" : "自动去重"})` : k).join(" · ");
  return `<td title="${escHtml(c.source)}">${escHtml(c.source)}</td>` +
    `<td style="color:var(--dim)" title="${escHtml(kindsTxt)}">${escHtml(kindsTxt)}</td>` +
    `<td><span class="${c.busy ? "live" : "off"}">${c.busy ? "● " + escHtml(c.turn ? t("stTurn") : c.openTools ? t("stTool") : t("stWork")) : escHtml(t("stIdle"))}</span></td>` +
    `<td class="num">${Number(c.events) || 0}</td>` +
    `<td><span class="ago ${c.agoMs != null && c.agoMs < 12000 ? "hot" : ""}">${c.lastType ? escHtml(c.lastType) + " · " : ""}${escHtml(fmtAgo(c.agoMs))}</span></td>`;
}

function renderChannelTable(connectors) {
  const body = $("chBody");
  if (!body) return;
  if (!connectors.length) {
    const key = "empty:" + LANG;
    if (body.dataset.renderKey !== key) {
      body.innerHTML = `<tr><td colspan="5" style="color:var(--faint)">${escHtml(t("noChannels"))}</td></tr>`;
      body.dataset.renderKey = key;
    }
    return;
  }
  const existing = new Map(Array.from(body.querySelectorAll("tr[data-source]")).map((row) => [row.dataset.source, row]));
  const desired = connectors.map((c) => {
    const key = channelRowContent(c), source = String(c.source);
    let row = existing.get(source);
    if (!row) {
      row = document.createElement("tr");
      row.dataset.source = source;
    }
    if (row.dataset.renderKey !== key) {
      row.innerHTML = key;
      row.dataset.renderKey = key;
    }
    return row;
  });
  const keep = new Set(desired);
  for (const node of Array.from(body.children)) if (!keep.has(node)) node.remove();
  let cursor = body.firstElementChild;
  for (const row of desired) {
    if (row !== cursor) body.insertBefore(row, cursor || null);
    cursor = row.nextSibling;
  }
}

let pollInFlight = false;
async function poll() {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const [h, v, st] = await Promise.all([
      fetch("/health", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
      fetch("/version", { cache: "no-store" }).then((r) => (r.ok ? r.text() : "")),
      fetch("/state", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
    ]);
    if (!h) throw new Error("health failed");
    const wb = $("waitBanner"), wbt = $("waitBannerText");
    const wList = (st && Array.isArray(st.waitingInputs)) ? st.waitingInputs : [];
    if (wb && wbt) {
      const nextDisplay = wList.length > 0 ? "flex" : "none";
      if (wb.style.display !== nextDisplay) wb.style.display = nextDisplay;
      const nextText = wList.map((w) => `⚠ ${w.title || "等待确认"} · ${w.role || w.source}${w.message ? ` — ${w.message}` : ""}`).join(" | ");
      if (wbt.textContent !== nextText) wbt.textContent = nextText;
    }
    $("down").classList.remove("show");
    svcState = "ok";
    connectionHealthState = "ok";
    lastHealthSnapshot = h;
    lastHealthCheckAt = Date.now();
    renderConnectionHealth();
    if (!upSince || Math.abs(h.uptimeMs - (Date.now() - upSince)) > 3000) upSince = Date.now() - h.uptimeMs;
    setTextIfChanged("uptime", fmtUptime(h.uptimeMs));
    setTextIfChanged("cpu", (Number(h.cpuPct) || 0).toFixed(1));
    setTextIfChanged("rss", h.rssMb);
    const verNorm = String(v || "").trim().replace(/^v/i, "");
    if (verNorm && !currentAppVersion) {
      currentAppVersion = verNorm;
      renderGuideStatus();
    }
    setTextIfChanged("ver", verNorm ? "v" + verNorm : "—");
    setTextIfChanged("conns", h.connectors.length);
    if (h.load != null) setTextIfChanged("load", Number(h.load).toFixed(2));
    if (h.cores != null) setTextIfChanged("cores", h.cores);
    if (h.wallpaper && typeof h.wallpaper.enabled === "boolean" && !wallpaperBusy && h.wallpaper.enabled !== wallpaperEnabled) {
      wallpaperEnabled = h.wallpaper.enabled;
      renderWallpaperToggle();
    }
    pushCpuSample(h.cpuPct || 0);
    if (activeTab === "overview" && typeof pollUsage === "function") pollUsage();
    renderChannelTable(Array.isArray(h.connectors) ? h.connectors : []);
    if (restarting && h.uptimeMs > 0 && h.uptimeMs < 15000) {
      restarting = false;
      $("restartMsg").textContent = t("restarted");
    }
  } catch {
    $("down").classList.add("show");
    svcState = "down";
    connectionHealthState = "down";
    lastHealthCheckAt = Date.now();
    renderConnectionHealth();
  } finally {
    pollInFlight = false;
  }
}

let lastLogKey = "", logsInFlight = false;
async function pollLogs() {
  if (logsInFlight) return;
  logsInFlight = true;
  try {
    const r = await fetch("/logs?lines=200", { cache: "no-store" });
    if (!r.ok) return;
    const d = await r.json();
    const key = d.lines.length + ":" + (d.lines[d.lines.length - 1] || "");
    if (key !== lastLogKey) {
      lastLogKey = key;
      logEmpty = !d.lines.length;
      $("log").textContent = d.lines.join("\n") || t("noLogs");
      $("logSz").textContent = d.sizeKb + " KB";
      if ($("follow").checked) $("log").scrollTop = $("log").scrollHeight;
    }
  } catch {} finally { logsInFlight = false; }
}

async function restart(target, btn) {
  const msg = $("restartMsg");
  btn.disabled = true;
  msg.textContent = target === "wallpaper" ? t("restartingWallpaper") : target === "server" ? t("restartingServer") : t("restartingAll");
  try {
    let res = await fetch("/restart", { method: "POST", body: JSON.stringify({ target }) });
    if (res.status === 403) {
      await fetch("/console", { cache: "no-store" });
      res = await fetch("/restart", { method: "POST", body: JSON.stringify({ target }) });
    }
    if (!res.ok) throw new Error(String(res.status));
    restarting = true;
    msg.textContent = t("restartSent");
  } catch (e) {
    msg.textContent = t("restartFailed", { e: e.message });
  } finally {
    btn.disabled = false;
  }
}

$("toggleWallpaper")?.addEventListener("click", () => setWallpaperEnabled(!wallpaperEnabled));
$("toggleWallpaperInline")?.addEventListener("click", () => setWallpaperEnabled(false));
$("enableWallBtn")?.addEventListener("click", () => setWallpaperEnabled(true));
$("restartServer").onclick = (e) => restart("server", e.target);
$("restartWallpaper").onclick = (e) => restart("wallpaper", e.target);
$("restartBoth").onclick = (e) => restart("both", e.target);
$("openConfig").onclick = () => { location.href = "/config"; };

// 嵌入式控制台宿主（macOS WKWebView / 旧版控制台 App）默认不会响应 <a target="_blank">，
// 侦测到嵌入式 WebView 时直接调用受令牌保护的 POST /open-url，交由系统默认浏览器打开白名单链接；
// 普通浏览器（Safari / Chrome / Firefox / Edge）仍走原生 <a target="_blank">。
const IS_EMBEDDED_WEBVIEW =
  /ThinkingDesktopConsole/i.test(navigator.userAgent || "") ||
  (/AppleWebKit/i.test(navigator.userAgent || "") && !/(Safari|Chrome|Firefox|Edg)\//i.test(navigator.userAgent || ""));

async function openExternalViaHost(url) {
  let r = await fetch("/open-url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
  if (r.status === 403) {
    await fetch("/console", { cache: "no-store" });
    r = await fetch("/open-url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
  }
  return r.ok;
}

document.addEventListener("click", (e) => {
  const a = e.target?.closest?.('a[href^="https://"]');
  if (!a || !IS_EMBEDDED_WEBVIEW) return;
  const href = a.getAttribute("href");
  if (!href) return;
  e.preventDefault();
  openExternalViaHost(href).catch(() => {
    try { window.open(href, "_blank", "noopener,noreferrer"); } catch {}
  });
});

fetch("/ui", { cache: "no-store" }).then((r) => r.json()).then((ui) => {
  if (ui && ui.ring) { ring = TDRing.clampRing(ui.ring); applyRing(false, true); }
  if (ui && ui.ringText && $("ringTextMode")) $("ringTextMode").value = ui.ringText;
  if (ui && ui.visualPreset && $("visualPreset")) $("visualPreset").value = ui.visualPreset;
  if (ui && ui.displayMode && $("displayMode")) $("displayMode").value = ui.displayMode;
  if (ui && typeof ui.wallpaperEnabled === "boolean") {
    wallpaperEnabled = ui.wallpaperEnabled;
    renderWallpaperToggle();
    if (!wallpaperEnabled) pollAx();
  }
}).catch(() => {});

renderBinds();
setInterval(() => { if (!document.hidden && activeTab === "clients") renderBinds(); }, 8000);

if (new URLSearchParams(location.search).get("demo") === "palette") {
  switchTab("clients");
  setTimeout(() => openPalette({ source: "demo", name: "Demo Agent", color: "#8B5CF6" }, document.body), 900);
}
if (new URLSearchParams(location.search).get("demo") === "fs") {
  switchTab("clients");
  setTimeout(() => openFs({ source: "demo", name: "Demo", path: "~" }, { value: "" }), 900);
}

const USAGE_SCOPE_KEY = "td.console.usageScope";
const USAGE_PERIOD_KEY = "td.console.usagePeriod";
const VALID_PERIODS = new Set(["today", "week", "7d", "month"]);
let usageScope = (() => {
  try { return localStorage.getItem(USAGE_SCOPE_KEY) === "all" ? "all" : "bound"; } catch { return "bound"; }
})();
let usagePeriod = (() => {
  try {
    const v = localStorage.getItem(USAGE_PERIOD_KEY);
    return VALID_PERIODS.has(v) ? v : "week";
  } catch { return "week"; }
})();
let selectedUsageDate = null;

// 热力图账本弹窗状态
let ledgerMonthKey = "";       // 当前热力图浏览月份 YYYY-MM（空表示当前月）
let ledgerData = null;         // 弹窗当前月份数据（与 lastUsageData 同结构）
let selectedLedgerDate = null; // 弹窗热力图点击选中的日期 YYYY-MM-DD
let selectedLedgerSource = ""; // 弹窗端口筛选（空表示全部端口）

function currentLocalMonthKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function shiftMonthKey(ym, delta) {
  const m = String(ym || currentLocalMonthKey()).match(/^(\d{4})-(\d{2})$/);
  const y = m ? Number(m[1]) : new Date().getFullYear();
  const mo = m ? Number(m[2]) : (new Date().getMonth() + 1);
  const d = new Date(y, mo - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function setUsageScopeValue(nextScope, triggerScan = true) {
  usageScope = nextScope === "all" ? "all" : "bound";
  try { localStorage.setItem(USAGE_SCOPE_KEY, usageScope); } catch {}
  if ($("usageScope")) $("usageScope").value = usageScope;
  if ($("ledgerScope")) $("ledgerScope").value = usageScope;
  if (triggerScan) {
    pollUsage(true);
    if ($("ledgerPop")?.classList.contains("show") && ledgerMonthKey && ledgerMonthKey !== currentLocalMonthKey()) {
      loadLedgerMonth(ledgerMonthKey, true);
    }
  }
}

function setUsagePeriodValue(nextPeriod) {
  usagePeriod = VALID_PERIODS.has(nextPeriod) ? nextPeriod : "today";
  selectedUsageDate = null;
  selectedLedgerDate = null;
  selectedLedgerSource = "";
  try { localStorage.setItem(USAGE_PERIOD_KEY, usagePeriod); } catch {}
  document.querySelectorAll("#usagePeriods button, #ledgerPeriods button").forEach((x) => {
    x.classList.toggle("on", x.dataset.period === usagePeriod);
  });
  renderUsagePanel();
  if ($("ledgerPop")?.classList.contains("show")) renderLedgerModal();
}

if ($("usageScope")) {
  $("usageScope").value = usageScope;
  $("usageScope").addEventListener("change", (e) => setUsageScopeValue(e.target.value, true));
}
if ($("ledgerScope")) {
  $("ledgerScope").value = usageScope;
  $("ledgerScope").addEventListener("change", (e) => setUsageScopeValue(e.target.value, true));
}
document.querySelectorAll("#usagePeriods button").forEach((b) => {
  b.classList.toggle("on", b.dataset.period === usagePeriod);
  b.addEventListener("click", () => setUsagePeriodValue(b.dataset.period));
});
document.querySelectorAll("#ledgerPeriods button").forEach((b) => {
  b.classList.toggle("on", b.dataset.period === usagePeriod);
  b.addEventListener("click", () => setUsagePeriodValue(b.dataset.period));
});

let lastUsageAt = 0;
let lastUsageData = null;

function fmtTok(n) {
  const v = Number(n) || 0;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return String(Math.round(v));
}

function fmtMoney(n, sym = "$") {
  const s = sym || "$";
  const v = Number(n) || 0;
  const sign = v < 0 ? "-" : "";
  const abs = Math.abs(v);
  if (abs === 0) return `${s}0.00`;
  if (abs < 0.01) return sign ? `-${s}0.01` : `<${s}0.01`;
  const body = abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${sign}${s}${body}`;
}

function costOf(obj) {
  if (!obj) return 0;
  return obj.estCost != null ? Number(obj.estCost) : (Number(obj.estCostUsd) || 0);
}

function symOf(obj, fallback = "$") {
  return obj?.currencySymbol || fallback || "$";
}

function usageMetaForSource(source) {
  if (Array.isArray(bindCache)) {
    const found = bindCache.find((x) => x.source === source);
    if (found) return { name: found.name || source, color: safeColor(found.color || "#93c5fd") };
  }
  const FALLBACK = {
    "gemini-desktop": { name: "Gemini", color: "#7C6BF2" },
    antigravity: { name: "Antigravity", color: "#4F8EF7" },
    "deepseek-harness": { name: "DeepSeek Harness", color: "#3B82F6" },
    "kimi-desktop": { name: "Kimi Desktop", color: "#E5E7EB" },
    "chatgpt-desktop": { name: "ChatGPT", color: "#8B5CF6" },
    "claude-desktop": { name: "Claude", color: "#D97757" },
    codex: { name: "Codex", color: "#8B5CF6" },
    anthropic: { name: "Claude Code", color: "#D97757" },
    "mimo-desktop": { name: "MiMo", color: "#FF6900" },
    "glm-desktop": { name: "智谱清言 / GLM", color: "#3B82F6" },
    "grok-desktop": { name: "Grok", color: "#E5E7EB" },
    "doubao-desktop": { name: "豆包", color: "#22D3EE" },
    cursor: { name: "Cursor", color: "#38BDF8" },
    cline: { name: "Cline / Roo", color: "#34D399" },
    ollama: { name: "Ollama", color: "#F59E0B" },
  };
  return FALLBACK[source] || { name: source, color: "#93c5fd" };
}

function innerFocusToken(element) {
  const active = typeof document !== "undefined" ? document.activeElement : null;
  if (!active || !element?.contains?.(active) || !active.getAttribute || !element.querySelectorAll) return null;
  const attr = ["data-date", "data-source", "data-period", "data-act", "data-focus", "id"]
    .find((name) => active.getAttribute(name) != null);
  const tag = String(active.tagName || "").toLowerCase();
  if (!tag) return null;
  const value = attr ? active.getAttribute(attr) : null;
  const matches = (node) => !attr || node.getAttribute(attr) === value;
  const pool = Array.from(element.querySelectorAll(tag)).filter(matches);
  const nth = pool.indexOf(active);
  return { tag, attr, value, nth: nth >= 0 ? nth : 0 };
}

function restoreInnerFocus(element, token) {
  if (!token || !element?.querySelectorAll) return;
  const current = typeof document !== "undefined" ? document.activeElement : null;
  // 仅当原焦点节点被移除（焦点落回 body / 容器）时恢复，不覆盖 onUpdate 或用户设置的新焦点。
  if (current && current !== document.body && current !== element && current.isConnected) return;
  const all = Array.from(element.querySelectorAll(token.tag));
  const list = token.attr ? all.filter((node) => node.getAttribute(token.attr) === token.value) : all;
  const target = list[token.nth] || list[0];
  if (target && !target.disabled) {
    try { target.focus({ preventScroll: true }); } catch {}
  }
}

function setMarkupIfChanged(element, key, html, onUpdate) {
  if (!element || element.dataset.renderKey === key) return false;
  const focusToken = innerFocusToken(element);
  element.dataset.renderKey = key;
  element.innerHTML = html;
  onUpdate?.();
  restoreInnerFocus(element, focusToken);
  return true;
}
function setNodeText(node, value) {
  const text = String(value ?? "");
  if (node && node.textContent !== text) node.textContent = text;
}

function renderUsageBreakdownList(listEl, active, curSym, { filterSource = "", switchBtnId = "uSwitchAllBtn" } = {}) {
  if (!listEl) return;
  const allRows = Object.entries(active?.bySource || {})
    .map(([source, u]) => ({ source, ...u }))
    .sort((a, b) => (b.total || 0) - (a.total || 0));
  const note = !filterSource && active?.chatgptUnmetered
    ? `<div class="note">${escHtml(t("uChatGPTUnmetered"))}</div>` : "";
  const rows = filterSource ? allRows.filter((r) => r.source === filterSource) : allRows;
  if (!rows.length) {
    const hintBtn = usageScope === "bound" && !filterSource
      ? ` <button class="mini" id="${escHtml(switchBtnId)}" style="margin-left:6px">${escHtml(t("uTryScanAll"))}</button>`
      : "";
    const html = `<div class="note" style="margin:0;padding:4px 2px">${escHtml(usageScope === "all" ? t("uEmptyAll") : t("uEmptyBound"))}${hintBtn}</div>${note}`;
    setMarkupIfChanged(listEl, html, html, () => {
      document.getElementById(switchBtnId)?.addEventListener("click", () => setUsageScopeValue("all", true));
    });
    return;
  }
  const maxTotal = Math.max(1, allRows[0].total || 1);
  const methodLabel = (m) => m === "exact" ? t("uMethodExact")
    : m === "estimated" ? t("uMethodEstimated")
    : m === "hybrid" ? t("uMethodHybrid")
    : t("uMethodLive");
  const methodCls = (m) => (m === "exact" || m === "estimated" || m === "hybrid" || m === "live") ? m : "live";
  const html = rows.map((r) => {
    const meta = usageMetaForSource(r.source);
    const pct = Math.max(3, Math.round(((r.total || 0) / maxTotal) * 100));
    const pTotal = (r.input || 0) + (r.cacheRead || 0);
    const rHit = pTotal > 0 ? Math.round(((r.cacheRead || 0) / pTotal) * 100) : 0;
    const m = r.method || "live";
    const rSym = symOf(r, curSym);
    const rate = r.appliedRate;
    const rateTip = rate
      ? t("uRateTip", {
          sym: rate.currencySymbol || (rate.currency === "CNY" ? "¥" : "$"),
          in: rate.input, cache: rate.cacheRead, out: rate.output,
          tag: rate.isCustom ? t("pTagCustom") : t("pTagDefault"),
        })
      : "";
    return `
    <div class="u-row">
      <div class="u-row-top">
        <span class="u-dot" style="background:${meta.color}"></span>
        <span class="u-name" title="${escHtml(meta.name)}">${escHtml(meta.name)}</span>
        ${r.model ? `<span class="u-model" title="${escHtml(r.model === "codex-multiple" ? t("uCodexMultiple") : r.model)}">${escHtml(r.model === "codex-multiple" ? t("uCodexMultiple") : r.model)}</span>` : ""}
        <span class="u-tag ${methodCls(m)}">${escHtml(methodLabel(m))}</span>
        <span class="u-right">
          <span class="u-total">${escHtml(fmtTok(r.total))}</span>
          <span class="u-cost" title="${escHtml(rateTip)}">~${escHtml(fmtMoney(costOf(r), rSym))}</span>
        </span>
      </div>
      <div class="u-bar"><i style="transform:scaleX(${(pct / 100).toFixed(3)});background:${meta.color}"></i></div>
      <div class="u-row-sub">
        <span>${escHtml(t("uRowDetail", { in: fmtTok(r.input), cache: fmtTok(r.cacheRead), hit: rHit, out: fmtTok(r.output) }))}</span>
        <span>${escHtml(t("uRowTurns", { turns: r.turns || 0, files: r.filesScanned || 0 }))}</span>
      </div>
      ${r.source === "codex" && active.date ? `<div class="u-row-sub">${escHtml(t("uCodexDaily", {
        date: active.date, total: r.total.toLocaleString("en-US"),
        fresh: (r.input + r.output).toLocaleString("en-US"), cache: r.cacheRead.toLocaleString("en-US"),
      }))}</div>` : ""}
      ${r.source === "codex" && active.codexLocal ? `<div class="u-row-sub">${escHtml(t("codexLocalParts", {
        archive: active.codexLocal.archivedTokens.toLocaleString("en-US"),
        review: active.codexLocal.reviewTokens.toLocaleString("en-US"),
      }))}</div>` : ""}
    </div>`;
  }).join("") + note;
  setMarkupIfChanged(listEl, html, html);
}

function renderUsagePanel() {
  const el = $("usageLine");
  if (!el) return;
  const data = lastUsageData;
  if (!data) return;
  const days = data.days || [];
  const today = data.today || days[days.length - 1] || {};
  const week = data.week || today;
  const sum7 = data.summary7d || week;
  const monthSum = data.month || sum7;
  const pickedDay = selectedUsageDate ? days.find((d) => d.date === selectedUsageDate) : null;
  const active = pickedDay || (
    usagePeriod === "month" ? monthSum
    : usagePeriod === "week" ? week
    : usagePeriod === "7d" ? sum7
    : today
  );

  document.querySelectorAll("#usagePeriods button").forEach((x) => {
    x.classList.toggle("on", !pickedDay && x.dataset.period === usagePeriod);
  });

  const hit = Math.round((active.cacheHitRate || 0) * 100);
  const curCode = active.currency || today.currency || week.currency || "USD";
  const curSym = symOf(active, symOf(today, curCode === "CNY" ? "¥" : "$"));
  const totalLabel = pickedDay
    ? `${pickedDay.date.slice(5)} ${t("uKpiTotalDay")}`
    : usagePeriod === "month" ? t("uKpiTotalMonth")
    : usagePeriod === "week" ? t("uKpiTotalWeek")
    : usagePeriod === "7d" ? t("uKpiTotal7d")
    : t("uKpiTotal");
  setNodeText($("uTotalLbl"), totalLabel);
  setNodeText($("uCostLbl"), t("uKpiCost", { cur: `${curSym} ${curCode}` }));
  setNodeText($("uTotal"), active.totalTokens ? fmtTok(active.totalTokens) : "0");
  setNodeText($("uInCache"), active.totalTokens ? `${fmtTok(active.totalInput)} / ${hit}%` : "—");
  setNodeText($("uOut"), active.totalTokens ? fmtTok(active.totalOutput) : "0");
  setNodeText($("uCost"), active.totalTokens ? `~${fmtMoney(costOf(active), curSym)}` : fmtMoney(0, curSym));

  const summaryText = !today.totalTokens && !week.totalTokens && !sum7.totalTokens && !monthSum.totalTokens
    ? (usageScope === "all" ? t("uEmptyAll") : t("uEmptyBound"))
    : LANG === "en"
      ? `Today: ${fmtTok(today.totalTokens)} (~${fmtMoney(costOf(today), curSym)}) · Week: ${fmtTok(week.totalTokens)} (~${fmtMoney(costOf(week), curSym)}) · 7d: ${fmtTok(sum7.totalTokens)} (~${fmtMoney(costOf(sum7), curSym)}) · Month: ${fmtTok(monthSum.totalTokens)} (~${fmtMoney(costOf(monthSum), curSym)})`
      : `今日：${fmtTok(today.totalTokens)}（约 ${fmtMoney(costOf(today), curSym)}）· 本周：${fmtTok(week.totalTokens)}（约 ${fmtMoney(costOf(week), curSym)}）· 近 7 日：${fmtTok(sum7.totalTokens)}（约 ${fmtMoney(costOf(sum7), curSym)}）· 本月：${fmtTok(monthSum.totalTokens)}（约 ${fmtMoney(costOf(monthSum), curSym)}）`;
  if (el.textContent !== summaryText) { el.textContent = summaryText; el.title = summaryText; }

  const barsEl = $("usageBars");
  if (barsEl && days.length) {
    const maxDayTok = Math.max(1, ...days.map((d) => Number(d.totalTokens) || 0));
    const weekStart = week.startDate || "";
    const todayDate = today.date || "";
    const html = days.map((d) => {
      const tok = Number(d.totalTokens) || 0;
      const hPct = tok > 0 ? Math.max(10, Math.round((tok / maxDayTok) * 100)) : 0;
      const inWeek = weekStart && d.date >= weekStart;
      const isToday = d.date === todayDate;
      const isSelected = pickedDay ? d.date === pickedDay.date : (usagePeriod === "today" && isToday);
      const cls = ["u-day", inWeek ? "in-week" : "", isToday ? "today" : "", isSelected ? "on" : ""].filter(Boolean).join(" ");
      const tip = `${d.date} · ${fmtTok(tok)} tokens · ~${fmtMoney(costOf(d), symOf(d, curSym))}`;
      return `
      <button type="button" class="${cls}" data-date="${escHtml(d.date)}" aria-pressed="${isSelected}" title="${escHtml(tip)}">
        <span class="u-day-val">${tok ? escHtml(fmtTok(tok)) : "0"}</span>
        <span class="u-day-track"><span class="u-day-fill" style="height:${hPct}%"></span></span>
        <span class="u-day-lbl">${escHtml(d.date.slice(5))}</span>
      </button>`;
    }).join("");
    setMarkupIfChanged(barsEl, html, html, () => {
      barsEl.querySelectorAll(".u-day").forEach((node) => {
        node.addEventListener("click", () => {
          const dt = node.dataset.date;
          selectedUsageDate = (selectedUsageDate === dt) ? null : dt;
          renderUsagePanel();
        });
      });
    });
  }

  renderUsageBreakdownList($("usageBreakdown"), active, curSym, { switchBtnId: "uSwitchAllBtn" });

  const tm = active.analyzedAt ? new Date(active.analyzedAt).toLocaleTimeString([], { hour12: false }) : "—";
  setNodeText($("usageMeta"), t("uFootMeta", {
    files: active.totalFilesScanned || 0, ms: active.durationMs || 0, time: tm,
  }));
}

function hmLevel(tokens, maxTok) {
  const v = Number(tokens) || 0;
  if (v <= 0 || maxTok <= 0) return 0;
  const ratio = v / maxTok;
  if (ratio >= 0.72) return 4;
  if (ratio >= 0.42) return 3;
  if (ratio >= 0.16) return 2;
  return 1;
}

function renderCodexComparison(data, day) {
  const form = $("codexCompare");
  const accountMode = $("codexHeatmapMode").checked;
  const reading = data.codexHeatmap?.[day?.date];
  form.hidden = !day || (!accountMode && (reading == null || (selectedLedgerSource && selectedLedgerSource !== "codex")));
  if (form.hidden) return;
  const input = $("codexReading");
  if (form.dataset.date !== day.date) {
    form.dataset.date = day.date;
    input.value = reading ?? "";
    $("codexSaveState").textContent = "";
  }
  $("codexClear").disabled = reading == null;
  $("codexComparison").textContent = data.codexHeatmap === null ? t("codexFailed") : t("codexCompare", {
    date: day.date, account: reading == null ? t("codexMissing") : "≈" + reading.toLocaleString("en-US"),
    local: day.bySource?.codex?.total?.toLocaleString("en-US") ?? "—",
  });
}

async function saveCodexReading(tokens) {
  const form = $("codexCompare");
  const date = form.dataset.date;
  if (form.hidden || !date) return;
  try {
    const res = await fetch("/stats/codex-heatmap", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ date, tokens }),
    });
    if (!res.ok) throw Error("save failed");
    for (const data of [ledgerData, lastUsageData]) {
      if (data?.monthKey !== date.slice(0, 7)) continue;
      data.codexHeatmap ??= {};
      if (tokens === null) delete data.codexHeatmap[date];
      else data.codexHeatmap[date] = tokens;
    }
    if (form.dataset.date === date) {
      $("codexReading").value = tokens ?? "";
      $("codexSaveState").textContent = t("codexSaved");
    }
    renderLedgerModal();
  } catch { $("codexSaveState").textContent = t("codexFailed"); }
}
$("codexCompare")?.addEventListener("submit", (event) => {
  event.preventDefault();
  const count = $("codexReading").valueAsNumber;
  if (Number.isSafeInteger(count) && count >= 0) saveCodexReading(count);
});
$("codexClear")?.addEventListener("click", () => saveCodexReading(null));
$("codexHeatmapMode")?.addEventListener("change", () => {
  selectedLedgerSource = $("codexHeatmapMode").checked ? "codex" : "";
  renderLedgerModal();
});

function renderLedgerModal() {
  const pop = $("ledgerPop");
  if (!pop || !pop.classList.contains("show")) return;
  const data = ledgerData || lastUsageData;
  if (!data) return;

  const curMonth = currentLocalMonthKey();
  const activeMonthKey = data.monthKey || ledgerMonthKey || curMonth;
  const isCurrentMonth = activeMonthKey === curMonth;
  const days7 = data.days || [];
  const monthDays = Array.isArray(data.monthDays) ? data.monthDays : [];
  const today = data.today || days7[days7.length - 1] || {};
  const week = data.week || today;
  const sum7 = data.summary7d || week;
  const monthSum = data.month || sum7;

  const pickedDay = selectedLedgerDate
    ? (monthDays.find((d) => d.date === selectedLedgerDate) || days7.find((d) => d.date === selectedLedgerDate) || null)
    : null;
  const active = pickedDay || (
    !isCurrentMonth ? monthSum
    : usagePeriod === "month" ? monthSum
    : usagePeriod === "week" ? week
    : usagePeriod === "7d" ? sum7
    : today
  );

  if ($("ledgerScope")) $("ledgerScope").value = usageScope;
  document.querySelectorAll("#ledgerPeriods button").forEach((x) => {
    x.classList.toggle("on", !pickedDay && isCurrentMonth && x.dataset.period === usagePeriod);
  });
  if ($("ledgerMonthLbl")) $("ledgerMonthLbl").textContent = activeMonthKey;
  if ($("ledgerNextMonth")) $("ledgerNextMonth").disabled = activeMonthKey >= curMonth;
  if ($("ledgerTodayMonth")) $("ledgerTodayMonth").style.display = isCurrentMonth ? "none" : "";

  const curCode = active.currency || today.currency || monthSum.currency || "USD";
  const curSym = symOf(active, symOf(today, curCode === "CNY" ? "¥" : "$"));
  const rows = Object.entries(active.bySource || {})
    .map(([source, u]) => ({ source, ...u }))
    .sort((a, b) => (b.total || 0) - (a.total || 0));
  // 点选本月该端口无记录的一天时，保留筛选，避免误显示其他端口的合计。
  const accountMode = $("codexHeatmapMode").checked;
  if (accountMode) selectedLedgerSource = "codex";
  if (selectedLedgerSource && !rows.some((r) => r.source === selectedLedgerSource)) {
    if (accountMode || monthDays.some((d) => d.bySource?.[selectedLedgerSource])) rows.push({ source: selectedLedgerSource, total: 0 });
    else selectedLedgerSource = "";
  }
  renderCodexComparison(data, pickedDay || (isCurrentMonth ? today : monthDays.at(-1)));
  const dayValue = (d) => selectedLedgerSource ? d.bySource?.[selectedLedgerSource] : d;
  const dayTokens = (d) => accountMode ? data.codexHeatmap?.[d.date] ?? 0
    : Number(selectedLedgerSource ? dayValue(d)?.total : d.totalTokens) || 0;

  if ($("ledgerRangeBadge")) {
    $("ledgerRangeBadge").textContent = pickedDay
      ? pickedDay.date
      : !isCurrentMonth ? activeMonthKey
      : usagePeriod === "month" ? activeMonthKey
      : usagePeriod === "week" ? `${week.startDate?.slice(5) || "—"} ~ ${week.endDate?.slice(5) || "—"}`
      : usagePeriod === "7d" ? `${sum7.startDate?.slice(5) || "—"} ~ ${sum7.endDate?.slice(5) || "—"}`
      : (today.date || "—");
  }
  if ($("ledgerSummary")) {
    $("ledgerSummary").textContent = LANG === "en"
      ? `Today: ${fmtTok(today.totalTokens)} (~${fmtMoney(costOf(today), curSym)}) · Week: ${fmtTok(week.totalTokens)} (~${fmtMoney(costOf(week), curSym)}) · 7d: ${fmtTok(sum7.totalTokens)} (~${fmtMoney(costOf(sum7), curSym)}) · ${activeMonthKey}: ${fmtTok(monthSum.totalTokens)} (~${fmtMoney(costOf(monthSum), curSym)})`
      : `今日：${fmtTok(today.totalTokens)}（约 ${fmtMoney(costOf(today), curSym)}）· 本周：${fmtTok(week.totalTokens)}（约 ${fmtMoney(costOf(week), curSym)}）· 近 7 日：${fmtTok(sum7.totalTokens)}（约 ${fmtMoney(costOf(sum7), curSym)}）· ${activeMonthKey}：${fmtTok(monthSum.totalTokens)}（约 ${fmtMoney(costOf(monthSum), curSym)}）`;
  }

  // 星期表头（周一 ~ 周日）
  const wdaysEl = $("ledgerWdays");
  if (wdaysEl) {
    const labels = String(t("hmWeekdays")).split(",");
    const html = labels.map((l) => `<span>${escHtml(l)}</span>`).join("");
    setMarkupIfChanged(wdaysEl, html, html);
  }

  // 月度日历热力图
  const hmEl = $("ledgerHeatmap");
  if (hmEl) {
    if (!monthDays.length) {
      const html = `<div class="note" style="grid-column:1/-1;padding:12px;text-align:center">${escHtml(t("ledgerLoadingMonth", { m: activeMonthKey }))}</div>`;
      setMarkupIfChanged(hmEl, html, html);
    } else {
      const [yNum, mNum] = activeMonthKey.split("-").map(Number);
      const firstWeekday = (new Date(yNum, mNum - 1, 1).getDay() + 6) % 7; // Mon=0..Sun=6
      const maxMonthTok = Math.max(1, ...monthDays.map(dayTokens));
      const todayDate = today.date || "";
      const weekStart = week.startDate || "";
      const d7Start = sum7.startDate || "";

      let html = "";
      for (let i = 0; i < firstWeekday; i++) html += `<div class="hm-pad" aria-hidden="true"></div>`;
      for (const d of monthDays) {
        const tok = dayTokens(d);
        const isFuture = !!d.future;
        const lv = isFuture ? 0 : hmLevel(tok, maxMonthTok);
        const isToday = d.date === todayDate;
        const isSelected = !!pickedDay && d.date === pickedDay.date;
        const inPeriod = !pickedDay && !isFuture && isCurrentMonth && (
          (usagePeriod === "today" && isToday) ||
          (usagePeriod === "week" && weekStart && d.date >= weekStart && d.date <= todayDate) ||
          (usagePeriod === "7d" && d7Start && d.date >= d7Start && d.date <= todayDate)
        );
        const cls = [
          "hm-cell",
          `lv${lv}`,
          isToday ? "today" : "",
          inPeriod ? "in-period" : "",
          isSelected ? "on" : "",
          isFuture ? "future" : "",
        ].filter(Boolean).join(" ");
        const topSources = Object.entries(d.bySource || {})
          .filter(([src]) => !accountMode && (!selectedLedgerSource || src === selectedLedgerSource))
          .sort((a, b) => (b[1]?.total || 0) - (a[1]?.total || 0))
          .slice(0, 3)
          .map(([src]) => usageMetaForSource(src));
        const dotsHtml = topSources.map((m) => `<i style="background:${m.color}"></i>`).join("");
        const label = selectedLedgerSource ? d.date + " · " + usageMetaForSource(selectedLedgerSource).name : d.date;
        const ref = data.codexHeatmap?.[d.date];
        const tip = accountMode ? label + " · " + (ref == null ? t("codexMissing") : "≈" + ref.toLocaleString("en-US"))
          : tok > 0
          ? t("ledgerDayTip", { date: label, tok: tok.toLocaleString("en-US"), cost: fmtMoney(costOf(dayValue(d)), symOf(dayValue(d), curSym)) })
          : t("ledgerNoActivity", { date: label });
        const dayNum = Number(d.date.slice(8, 10)) || d.date.slice(8);
        html += `
        <button type="button" class="${cls}" data-date="${escHtml(d.date)}" ${isFuture ? "disabled" : ""} title="${escHtml(tip)}">
          <div class="hm-cell-top">
            <span class="hm-cell-day">${escHtml(dayNum)}</span>
            <span class="hm-cell-dots">${dotsHtml}</span>
          </div>
          <span class="hm-cell-val">${accountMode && ref != null ? "≈" + (LANG !== "en" && ref >= 10000 ? (ref / 10000).toFixed(1) + "万" : fmtTok(ref)) : tok > 0 ? escHtml(fmtTok(tok)) : (isFuture ? "" : "·")}</span>
        </button>`;
      }
      setMarkupIfChanged(hmEl, html, html, () => {
        hmEl.querySelectorAll(".hm-cell:not(.future)").forEach((node) => {
          node.addEventListener("click", () => {
            const dt = node.dataset.date;
            selectedLedgerDate = (selectedLedgerDate === dt) ? null : dt;
            renderLedgerModal();
          });
        });
      });
    }
  }

  // 端口/客户端筛选标签（可点击查看单端口用量与费用）
  const tabsEl = $("ledgerSourceTabs");
  if (tabsEl) {
    const html = !rows.length ? "" : (() => {
      const sumTot = Math.max(1, Number(active.totalTokens) || rows.reduce((sum, r) => sum + (r.total || 0), 0));
      const allPill = `<button type="button" class="port-pill${selectedLedgerSource === "" ? " on" : ""}" data-source="">${escHtml(t("ledgerAllPorts"))} <span class="p-share">(${Object.keys(active.bySource || {}).length})</span></button>`;
      const portPills = rows.map((r) => {
        const meta = usageMetaForSource(r.source);
        const share = Math.round(((r.total || 0) / sumTot) * 100);
        const rSym = symOf(r, curSym);
        return `<button type="button" class="port-pill${selectedLedgerSource === r.source ? " on" : ""}" data-source="${escHtml(r.source)}"><span class="u-dot" style="background:${meta.color}"></span><span>${escHtml(meta.name)}</span><span class="p-share">${share}% · ~${escHtml(fmtMoney(costOf(r), rSym))}</span></button>`;
      }).join("");
      return allPill + portPills;
    })();
    setMarkupIfChanged(tabsEl, html, html, () => {
      tabsEl.querySelectorAll(".port-pill").forEach((pill) => {
        pill.addEventListener("click", () => {
          selectedLedgerSource = pill.dataset.source || "";
          if (selectedLedgerSource !== "codex") $("codexHeatmapMode").checked = false;
          renderLedgerModal();
        });
      });
    });
  }

  // KPI 面板（选中端口时展示该端口明细，否则展示当前日期/周期汇总）
  const pickedPort = selectedLedgerSource ? rows.find((r) => r.source === selectedLedgerSource) : null;
  const kpiTotal = pickedPort ? (pickedPort.total || 0) : (active.totalTokens || 0);
  const kpiIn = pickedPort ? (pickedPort.input || 0) : (active.totalInput || 0);
  const kpiCache = pickedPort ? (pickedPort.cacheRead || 0) : (active.totalCacheRead || 0);
  const kpiOut = pickedPort ? (pickedPort.output || 0) : (active.totalOutput || 0);
  const kpiHit = (kpiIn + kpiCache) > 0 ? Math.round((kpiCache / (kpiIn + kpiCache)) * 100) : 0;
  const kpiCost = pickedPort ? costOf(pickedPort) : costOf(active);
  const kpiSym = pickedPort ? symOf(pickedPort, curSym) : curSym;

  const totalLabel = pickedPort
    ? t("ledgerPortTotal", { name: usageMetaForSource(pickedPort.source).name })
    : pickedDay ? `${pickedDay.date.slice(5)} ${t("uKpiTotalDay")}`
    : (!isCurrentMonth || usagePeriod === "month") ? t("uKpiTotalMonth")
    : usagePeriod === "week" ? t("uKpiTotalWeek")
    : usagePeriod === "7d" ? t("uKpiTotal7d") : t("uKpiTotal");
  setNodeText($("lmTotalLbl"), totalLabel);
  setNodeText($("lmCostLbl"), t("uKpiCost", { cur: `${kpiSym} ${curCode}` }));
  setNodeText($("lmTotal"), kpiTotal ? fmtTok(kpiTotal) : pickedPort ? "—" : "0");
  setNodeText($("lmInCache"), kpiTotal ? `${fmtTok(kpiIn)} / ${kpiHit}%` : "—");
  setNodeText($("lmOut"), kpiTotal ? fmtTok(kpiOut) : "0");
  setNodeText($("lmCost"), kpiTotal ? `~${fmtMoney(kpiCost, kpiSym)}` : fmtMoney(0, kpiSym));

  renderUsageBreakdownList($("ledgerBreakdown"), active, curSym, {
    filterSource: selectedLedgerSource,
    switchBtnId: "lmSwitchAllBtn",
  });
}

let usageRequest = 0, ledgerRequest = 0;

function setUsageStatus(state, error = null) {
  const box = $("usageState"), text = $("usageStateText"), retry = $("usageRetry");
  if (!box || !text) return;
  const hasData = Boolean(lastUsageData);
  box.dataset.state = state;
  box.hidden = state === "ready" || (state === "loading" && hasData);
  const nextText = state === "error"
    ? t(hasData ? "usageLoadFailed" : "usageLoadFailedEmpty", { e: error?.message || "unknown" })
    : t(hasData ? "usageRefreshing" : "usageLoading");
  if (text.textContent !== nextText) { text.textContent = nextText; text.title = nextText; }
  if (retry) retry.hidden = state !== "error";
  if ($("usageCard")) $("usageCard").dataset.state = state;
}

function setLedgerStatus(state, error = null) {
  const box = $("ledgerState"), text = $("ledgerStateText"), retry = $("ledgerRetry");
  if (!box || !text) return;
  const hasData = Boolean(ledgerData);
  const matchingData = Boolean(ledgerData && (!ledgerData.monthKey || ledgerData.monthKey === ledgerMonthKey));
  box.dataset.state = state;
  box.hidden = state === "ready" || (state === "loading" && matchingData);
  text.textContent = state === "error"
    ? t(hasData ? "usageLoadFailed" : "usageLoadFailedEmpty", { e: error?.message || "unknown" })
    : t("ledgerLoading");
  if (retry) retry.hidden = state !== "error";
}

function ledgerTimeoutSignal(ms) {
  try {
    return (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") ? AbortSignal.timeout(ms) : undefined;
  } catch { return undefined; }
}

function normalizeLedgerError(e) {
  if (e && (e.name === "TimeoutError" || e.name === "AbortError")) {
    return new Error("请求超时，服务端可能正忙，请点击重试 (request timed out, please retry)");
  }
  return e;
}

async function loadLedgerMonth(ym, force = false) {
  const targetYm = ym || currentLocalMonthKey();
  const request = ++ledgerRequest;
  ledgerMonthKey = targetYm;
  setLedgerStatus("loading");
  const btn = $("ledgerRescan");
  if (force && btn) { btn.disabled = true; btn.textContent = t("usageRescanning"); }
  try {
    let data = null;
    if (force) {
      let r = await fetch("/stats/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: ledgerTimeoutSignal(90000),
        body: JSON.stringify({ scope: usageScope, days: 7, sync: true, includeMonth: true, month: targetYm }),
      });
      if (r.status === 403) {
        await fetch("/console", { cache: "no-store" });
        r = await fetch("/stats/analyze", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: ledgerTimeoutSignal(90000),
          body: JSON.stringify({ scope: usageScope, days: 7, sync: true, includeMonth: true, month: targetYm }),
        });
      }
      data = r.ok ? await r.json() : null;
    }
    if (!data) {
      const qs = new URLSearchParams({ days: "7", scope: usageScope, includeMonth: "1", month: targetYm });
      const r = await fetch("/stats/history?" + qs.toString(), { cache: "no-store", signal: ledgerTimeoutSignal(60000) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      data = await r.json();
    }
    if (request !== ledgerRequest) return;
    if (!data || !Array.isArray(data.days)) throw new Error("Invalid usage response");
    ledgerData = data;
    if (targetYm === currentLocalMonthKey()) {
      lastUsageData = data;
      lastUsageAt = Date.now();
      setUsageStatus("ready");
      renderUsagePanel();
    }
    setLedgerStatus("ready");
    renderLedgerModal();
  } catch (e) {
    if (request === ledgerRequest) setLedgerStatus("error", normalizeLedgerError(e));
  } finally {
    if (request === ledgerRequest && force && btn) { btn.disabled = false; btn.textContent = t("usageRescan"); }
  }
}

function openLedgerModal() {
  const pop = $("ledgerPop");
  if (!pop) return;
  selectedLedgerDate = selectedUsageDate;
  selectedLedgerSource = "";
  ledgerMonthKey = selectedLedgerDate ? selectedLedgerDate.slice(0, 7) : currentLocalMonthKey();
  if (lastUsageData && lastUsageData.monthKey === ledgerMonthKey && Array.isArray(lastUsageData.monthDays)) {
    ledgerData = lastUsageData;
  }
  const needsLoad = !ledgerData || ledgerData.monthKey !== ledgerMonthKey || !Array.isArray(ledgerData.monthDays);
  pop.classList.add("show");
  setLedgerStatus(needsLoad ? "loading" : "ready");
  renderLedgerModal();
  if (needsLoad) loadLedgerMonth(ledgerMonthKey, false);
}

function closeLedgerModal() {
  $("ledgerPop")?.classList.remove("show");
}

$("usageOpenModal")?.addEventListener("click", openLedgerModal);
$("ledgerX")?.addEventListener("click", closeLedgerModal);
$("ledgerClose")?.addEventListener("click", closeLedgerModal);
$("ledgerPop")?.addEventListener("click", (e) => { if (e.target === $("ledgerPop")) closeLedgerModal(); });
$("ledgerRescan")?.addEventListener("click", () => loadLedgerMonth(ledgerMonthKey || currentLocalMonthKey(), true));
$("ledgerRetry")?.addEventListener("click", () => loadLedgerMonth(ledgerMonthKey || currentLocalMonthKey(), true));
$("ledgerPrevMonth")?.addEventListener("click", () => {
  selectedLedgerDate = null;
  selectedLedgerSource = "";
  loadLedgerMonth(shiftMonthKey(ledgerMonthKey || currentLocalMonthKey(), -1), false);
});
$("ledgerNextMonth")?.addEventListener("click", () => {
  const cur = currentLocalMonthKey();
  const next = shiftMonthKey(ledgerMonthKey || cur, 1);
  if (next > cur) return;
  selectedLedgerDate = null;
  selectedLedgerSource = "";
  loadLedgerMonth(next, false);
});
$("ledgerTodayMonth")?.addEventListener("click", () => {
  selectedLedgerDate = null;
  selectedLedgerSource = "";
  loadLedgerMonth(currentLocalMonthKey(), false);
});
$("ledgerGoPricing")?.addEventListener("click", () => {
  closeLedgerModal();
  switchTab("system");
  setTimeout(() => $("pricingCard")?.scrollIntoView({ behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" }), 60);
});

async function pollUsage(force = false) {
  const now = Date.now();
  if (!force && now - lastUsageAt < 10000) return;
  lastUsageAt = now;
  const request = ++usageRequest;
  const el = $("usageLine");
  if (!el) return;
  setUsageStatus("loading");
  const btn = $("usageRescan");
  if (force && btn) { btn.disabled = true; btn.textContent = t("usageRescanning"); }
  try {
    let data;
    if (force) {
      let r = await fetch("/stats/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: usageScope, days: 7, sync: true, includeMonth: true }),
      });
      if (r.status === 403) {
        await fetch("/console", { cache: "no-store" });
        r = await fetch("/stats/analyze", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope: usageScope, days: 7, sync: true, includeMonth: true }),
        });
      }
      data = r.ok ? await r.json() : null;
    }
    if (!data) {
      const qs = new URLSearchParams({ days: "7", scope: usageScope, includeMonth: "1" });
      const r = await fetch("/stats/history?" + qs.toString(), { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      data = await r.json();
    }
    if (request !== usageRequest) return;
    if (!data || !Array.isArray(data.days)) throw new Error("Invalid usage response");
    lastUsageData = data;
    if (!ledgerMonthKey || ledgerMonthKey === currentLocalMonthKey()) {
      ledgerData = data;
    }
    setUsageStatus("ready");
    renderUsagePanel();
    if ($("ledgerPop")?.classList.contains("show")) renderLedgerModal();
  } catch (e) {
    if (request === usageRequest) setUsageStatus("error", e);
  } finally {
    if (request === usageRequest && force && btn) { btn.disabled = false; btn.textContent = t("usageRescan"); }
  }
}
$("usageRescan")?.addEventListener("click", () => pollUsage(true));
$("usageRetry")?.addEventListener("click", () => pollUsage(true));

let histCache = [];
async function loadHistory() {
  const listEl = $("histList");
  if (!listEl) return;
  const date = $("histDate")?.value || "";
  const source = $("histSource")?.value || "";
  const q = $("histQuery")?.value?.trim() || "";
  const params = new URLSearchParams({ limit: "120" });
  if (date) params.set("date", date);
  if (source) params.set("source", source);
  if (q) params.set("q", q);
  try {
    const d = await (await fetch("/texts/history?" + params.toString(), { cache: "no-store" })).json();
    const dateSel = $("histDate");
    if (dateSel) {
      const prev = dateSel.value;
      const opts = (d.dates || []).map((x) => `<option value="${escHtml(x)}">${escHtml(x)}</option>`).join("");
      dateSel.innerHTML = opts + `<option value="all">${escHtml(t("histAllDates"))}</option>`;
      if (prev && [...dateSel.options].some((o) => o.value === prev)) dateSel.value = prev;
      else if (d.date) dateSel.value = d.date;
    }
    const srcSel = $("histSource");
    if (srcSel && srcSel.options.length <= 1 && bindCache.length) {
      for (const a of bindCache) {
        const opt = document.createElement("option");
        opt.value = a.source; opt.textContent = a.name;
        srcSel.appendChild(opt);
      }
    }
    histCache = d.items || [];
    if (!histCache.length) {
      listEl.innerHTML = `<div class="note" style="padding:10px">${escHtml(t("histEmpty"))}</div>`;
      return;
    }
    listEl.innerHTML = "";
    for (const item of histCache) {
      const row = document.createElement("div");
      row.className = "hist-item";
      const meta = document.createElement("div");
      meta.className = "hist-meta";
      const tm = new Date(item.ts || 0).toLocaleTimeString([], { hour12: false });
      const badge = item.workspace ? `${item.source} · ${item.workspace}` : item.source;
      const b = document.createElement("b"); b.textContent = badge;
      const s = document.createElement("span"); s.textContent = tm;
      meta.append(b, s);
      const txt = document.createElement("div");
      txt.className = "hist-txt";
      txt.textContent = item.text || "";
      row.append(meta, txt);
      listEl.appendChild(row);
    }
  } catch {}
}
$("histRefresh")?.addEventListener("click", loadHistory);
$("histDate")?.addEventListener("change", loadHistory);
$("histSource")?.addEventListener("change", loadHistory);
$("histQuery")?.addEventListener("keydown", (e) => { if (e.key === "Enter") loadHistory(); });
$("histExport")?.addEventListener("click", () => {
  const lines = histCache.map((x) => JSON.stringify(x)).join("\n");
  const blob = new Blob([lines], { type: "application/x-ndjson;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `thinking-history-${$("histDate")?.value || "export"}.jsonl`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

let lastUpdateInfo = null;
function renderUpdateState() {
  const stEl = $("updState"), metaEl = $("updMeta"), dlBtn = $("updDownload"), badge = $("verUpdate");
  if (!stEl) return;
  const d = lastUpdateInfo;
  if (!d) { stEl.textContent = t("updChecking"); return; }
  if (!d.ok) {
    stEl.textContent = t("updFailed", { e: d.error || "network" });
    if (metaEl) metaEl.textContent = "";
    if (dlBtn) dlBtn.style.display = "none";
    if (badge) badge.style.display = "none";
    return;
  }
  const cur = d.currentVersion || "—", lat = d.latestVersion || "—";
  if (d.hasUpdate) {
    stEl.textContent = t("updAvailable", { cur, lat });
    if (badge) { badge.textContent = t("updBadge", { lat }); badge.style.display = ""; }
  } else if (d.status === "ahead") {
    stEl.textContent = t("updAhead", { cur, lat });
    if (badge) badge.style.display = "none";
  } else {
    stEl.textContent = t("updUpToDate", { cur, lat });
    if (badge) badge.style.display = "none";
  }
  if (dlBtn) {
    dlBtn.style.display = d.hasUpdate && d.artifact && d.artifact.sha256 ? "" : "none";
  }
  if (metaEl) {
    const parts = [];
    if (d.artifact) {
      parts.push(t("updMetaLine", {
        src: d.source === "manifest" ? "software.terrafin.top/downloads/thinking-version.json" : "software.terrafin.top/thinkingwallpaperdownload.html",
        name: d.artifact.name || "—",
        sha: d.artifact.sha256 ? d.artifact.sha256.slice(0, 16) + "…" : "—",
      }));
    }
    if (d.notes) parts.push(d.notes);
    metaEl.textContent = parts.join(" · ");
  }
}

async function checkUpdate(force = false) {
  const stEl = $("updState");
  if (force && stEl) stEl.textContent = t("updChecking");
  try {
    const r = await fetch("/update/check" + (force ? "?force=1" : ""), { cache: "no-store" });
    lastUpdateInfo = await r.json();
  } catch (e) {
    lastUpdateInfo = { ok: false, error: e.message };
  }
  renderUpdateState();
}

async function downloadUpdate() {
  const btn = $("updDownload"), stEl = $("updState");
  if (!btn || !stEl) return;
  btn.disabled = true;
  stEl.textContent = t("updDownloading");
  try {
    let r = await fetch("/update/download", { method: "POST", body: JSON.stringify({}) });
    if (r.status === 403) {
      await fetch("/console", { cache: "no-store" });
      r = await fetch("/update/download", { method: "POST", body: JSON.stringify({}) });
    }
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || ("HTTP " + r.status));
    stEl.textContent = t("updDownloaded", { file: d.file });
    bindNote(t("updDownloaded", { file: d.name }));
  } catch (e) {
    stEl.textContent = t("updDownloadFailed", { e: e.message });
  } finally {
    btn.disabled = false;
  }
}

$("updCheck")?.addEventListener("click", () => checkUpdate(true));
$("updDownload")?.addEventListener("click", downloadUpdate);
$("verUpdate")?.addEventListener("click", () => switchTab("system"));
checkUpdate(false);

let toolsCfgCache = null;
function renderToolsState() {
  const st = $("toolsState");
  if (!st || !toolsCfgCache) return;
  st.textContent = t("toolsReady", {
    ver: toolsCfgCache.version || "—",
    n: (toolsCfgCache.activePlugins || []).length,
  });
  const wrap = $("toolsTargets");
  if (!wrap) return;
  const targets = Array.isArray(toolsCfgCache.targets) ? toolsCfgCache.targets : [];
  wrap.innerHTML = "";
  for (const item of targets) {
    const card = document.createElement("div");
    card.style.cssText = "display:flex;align-items:center;gap:8px;padding:7px 10px;border:1px solid var(--line);background:var(--panel);border-radius:4px";
    const info = document.createElement("div");
    info.style.cssText = "flex:1;min-width:0";
    const title = document.createElement("div");
    title.style.cssText = "font-size:11px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
    title.textContent = item.name;
    const sub = document.createElement("div");
    sub.style.cssText = `font-size:10px;color:${item.installed ? "#6ee7b7" : "var(--dim)"};white-space:nowrap;overflow:hidden;text-overflow:ellipsis`;
    sub.title = item.configPath;
    sub.textContent = `${item.installed ? "● " + t("targetInstalled") : t("targetNotInstalled")} · ${item.kind.toUpperCase()}`;
    info.append(title, sub);
    const btn = document.createElement("button");
    btn.className = item.installed ? "btn ghost" : "btn";
    btn.style.cssText = "padding:3px 9px;font-size:10px;flex:none";
    btn.textContent = item.installed ? t("targetUninstallBtn") : t("targetInstallBtn");
    btn.onclick = async () => {
      btn.disabled = true;
      const action = item.installed ? "uninstall" : "install";
      try {
        let r = await fetch("/tools/install", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ target: item.id, action }),
        });
        if (r.status === 403) {
          await fetch("/console", { cache: "no-store" });
          r = await fetch("/tools/install", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ target: item.id, action }),
          });
        }
        const d = await r.json();
        if (!r.ok || !d.ok) throw new Error(d.error || ("HTTP " + r.status));
        if (d.targets) toolsCfgCache.targets = d.targets;
        renderToolsState();
        if ($("toolsState")) {
          $("toolsState").textContent = action === "install" ? t("targetSaved", { name: item.name }) : t("targetRemoved", { name: item.name });
          setTimeout(renderToolsState, 3200);
        }
      } catch (e) {
        if ($("toolsState")) $("toolsState").textContent = t("targetFailed", { e: e.message });
      } finally {
        btn.disabled = false;
      }
    };
    card.append(info, btn);
    wrap.appendChild(card);
  }
}

async function pollToolsConfig() {
  try {
    const r = await fetch("/tools/config", { cache: "no-store" });
    if (!r.ok) return;
    toolsCfgCache = await r.json();
    renderToolsState();
  } catch {}
}

async function copyToolsSnippet(text, label) {
  const pre = $("toolsSnippet");
  if (pre) {
    pre.textContent = text;
    pre.style.display = "block";
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch {}
    ta.remove();
  }
  const st = $("toolsState");
  if (st) {
    st.textContent = t("toolsCopied", { label });
    setTimeout(renderToolsState, 2200);
  }
}

$("copyMcpCfg")?.addEventListener("click", async () => {
  if (!toolsCfgCache) await pollToolsConfig();
  if (!toolsCfgCache) return;
  copyToolsSnippet(JSON.stringify(toolsCfgCache.mcpConfig, null, 2), "MCP JSON");
});
$("copyHooksCfg")?.addEventListener("click", async () => {
  if (!toolsCfgCache) await pollToolsConfig();
  if (!toolsCfgCache) return;
  copyToolsSnippet(JSON.stringify(toolsCfgCache.claudeHooks, null, 2), "Claude Hooks");
});
$("copySkillPath")?.addEventListener("click", async () => {
  if (!toolsCfgCache) await pollToolsConfig();
  if (!toolsCfgCache) return;
  copyToolsSnippet(toolsCfgCache.skillPath, "Skill Path");
});
$("copyPairToken")?.addEventListener("click", async () => {
  try {
    let r = await fetch("/tools/pairing-token", { method: "POST" });
    if (r.status === 403) {
      await fetch("/console", { cache: "no-store" });
      r = await fetch("/tools/pairing-token", { method: "POST" });
    }
    const d = await r.json();
    if (!r.ok || !d.ingestToken) throw new Error("failed");
    copyToolsSnippet(d.ingestToken, LANG === "en" ? "Extension Pairing Token (ingest-only)" : "扩展配对令牌（只写作用域）");
  } catch {}
});
$("dismissWaitBtn")?.addEventListener("click", async () => {
  try {
    let r = await fetch("/api/v1/waiting/dismiss", { method: "POST", body: "{}" });
    if (r.status === 403) {
      await fetch("/console", { cache: "no-store" });
      r = await fetch("/api/v1/waiting/dismiss", { method: "POST", body: "{}" });
    }
    if (r.ok) {
      const wb = $("waitBanner");
      if (wb) wb.style.display = "none";
      poll();
    }
  } catch {}
});
pollToolsConfig();

// ---------- 系统·集成：Token 单价与结算币种配置 ----------
let pricingCache = null;
let pricingDraftCur = "USD";
let pricingDraftFx = 7.25;
let pricingDraftRates = {};
let pricingEffectiveDirty = false;

function currentLocalDayKey() {
  const now = new Date();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${m}-${d}`;
}

function roundRate(n) {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

function captureDirtyPricingDrafts() {
  document.querySelectorAll("#pricingRows .p-row").forEach((row) => {
    if (row.dataset.dirty !== "1" || !row.dataset.source) return;
    pricingDraftRates[row.dataset.source] = {
      currency: row.querySelector(".p-cur")?.value === "CNY" ? "CNY" : "USD",
      input: Math.max(0, Number(row.querySelector(".p-in")?.value) || 0),
      cacheRead: Math.max(0, Number(row.querySelector(".p-cache")?.value) || 0),
      output: Math.max(0, Number(row.querySelector(".p-out")?.value) || 0),
    };
  });
}

function renderPricingPanel() {
  const wrap = $("pricingRows");
  if (!wrap || !pricingCache) return;
  captureDirtyPricingDrafts();
  const fx = Number($("pricingFx")?.value) || pricingCache.usdToCny || 7.25;
  pricingDraftFx = (Number.isFinite(fx) && fx >= 1 && fx <= 100) ? fx : 7.25;

  document.querySelectorAll("#pricingCurrencyGroup button").forEach((b) => {
    b.classList.toggle("on", b.dataset.cur === pricingDraftCur);
  });
  if ($("pricingFx") && document.activeElement !== $("pricingFx")) {
    $("pricingFx").value = String(pricingDraftFx);
  }

  const clients = Array.isArray(pricingCache.clients) ? pricingCache.clients : [];
  if (!clients.length) {
    wrap.innerHTML = `<div class="note" style="padding:10px;margin:0">${escHtml(t("pEmptyClients"))}</div>`;
    renderPricingSchedule();
    return;
  }

  const activeInput = typeof document !== "undefined" ? document.activeElement : null;
  const activeRow = activeInput?.closest?.("#pricingRows .p-row");
  const focusSpec = activeRow && wrap.contains?.(activeInput) ? {
    source: activeRow.dataset.source,
    cls: ["p-cur", "p-in", "p-cache", "p-out"].find((cls) => activeInput.classList?.contains(cls)) || "",
    start: typeof activeInput.selectionStart === "number" ? activeInput.selectionStart : null,
    end: typeof activeInput.selectionEnd === "number" ? activeInput.selectionEnd : null,
  } : null;
  wrap.innerHTML = "";
  for (const c of clients) {
    const draft = pricingDraftRates[c.source];
    const eff = draft
      ? { ...draft, isCustom: true }
      : (c.effectiveRate || c.defaultRate || { input: 1, cacheRead: 0.25, output: 4, currency: "USD", isCustom: false });
    const isCustom = !!eff.isCustom;
    // 未自定义时，若全局切换为人民币，自动按参考汇率预览折算后的默认单价，方便直观修改
    let rowCur = eff.currency || "USD";
    let inVal = eff.input;
    let cacheVal = eff.cacheRead;
    let outVal = eff.output;
    if (!isCustom && pricingDraftCur === "CNY" && rowCur === "USD") {
      rowCur = "CNY";
      inVal = roundRate(eff.input * pricingDraftFx);
      cacheVal = roundRate(eff.cacheRead * pricingDraftFx);
      outVal = roundRate(eff.output * pricingDraftFx);
    }

    const row = document.createElement("div");
    row.className = "p-row";
    row.dataset.source = c.source;
    row.dataset.custom = isCustom ? "1" : "0";
    row.dataset.dirty = draft ? "1" : "0";
    row.innerHTML = `
      <div class="p-ai">
        <span class="u-dot" style="background:${safeColor(c.color || "#93c5fd")}"></span>
        <b title="${escHtml(c.source)}">${escHtml(c.name || c.source)}</b>
        <span class="p-badge ${isCustom ? "custom" : ""}">${escHtml(isCustom ? t("pTagCustom") : t("pTagDefault"))}</span>
      </div>
      <select class="p-cur" aria-label="Currency">
        <option value="USD"${rowCur === "USD" ? " selected" : ""}>$ USD</option>
        <option value="CNY"${rowCur === "CNY" ? " selected" : ""}>¥ CNY</option>
      </select>
      <input class="p-in" type="number" min="0" max="100000" step="0.01" value="${escHtml(inVal)}" aria-label="${escHtml(t("pColIn"))}" title="${escHtml(t("pColIn"))}">
      <input class="p-cache" type="number" min="0" max="100000" step="0.01" value="${escHtml(cacheVal)}" aria-label="${escHtml(t("pColCache"))}" title="${escHtml(t("pColCache"))}">
      <input class="p-out" type="number" min="0" max="100000" step="0.01" value="${escHtml(outVal)}" aria-label="${escHtml(t("pColOut"))}" title="${escHtml(t("pColOut"))}">
    `;
    const markDirty = () => {
      row.dataset.dirty = "1";
      const badge = row.querySelector(".p-badge");
      if (badge) { badge.className = "p-badge custom"; badge.textContent = t("pTagCustom"); }
    };
    row.querySelector(".p-cur")?.addEventListener("change", markDirty);
    row.querySelector(".p-in")?.addEventListener("input", markDirty);
    row.querySelector(".p-cache")?.addEventListener("input", markDirty);
    row.querySelector(".p-out")?.addEventListener("input", markDirty);
    wrap.appendChild(row);
  }
  if (focusSpec?.source && focusSpec.cls) {
    const row = Array.from(wrap.children).find((el) => el.dataset?.source === focusSpec.source);
    const target = row?.querySelector?.("." + focusSpec.cls);
    if (target) {
      try {
        target.focus({ preventScroll: true });
        if (focusSpec.start != null && target.setSelectionRange) target.setSelectionRange(focusSpec.start, focusSpec.end);
      } catch {}
    }
  }
  renderPricingSchedule();
}

function renderPricingSchedule() {
  const listEl = $("pricingScheduleList");
  const countEl = $("pricingScheduleCount");
  if (!listEl || !pricingCache) return;
  const schedule = Array.isArray(pricingCache.rateSchedule) ? pricingCache.rateSchedule : [];
  if (countEl) {
    countEl.textContent = schedule.length ? t("pricingScheduleCount", { n: schedule.length }) : "";
  }
  if (!schedule.length) {
    listEl.innerHTML = `<div class="note" style="margin:0">${escHtml(t("pricingScheduleEmpty"))}</div>`;
    return;
  }
  const todayKey = currentLocalDayKey();
  let activeDate = "";
  for (const snap of schedule) {
    if (snap.effectiveFrom && snap.effectiveFrom <= todayKey) activeDate = snap.effectiveFrom;
  }
  const nameBySource = new Map((pricingCache.clients || []).map((c) => [c.source, c.name || c.source]));
  listEl.innerHTML = "";
  for (const snap of schedule) {
    const eff = String(snap.effectiveFrom || "");
    const isBaseline = eff === "1970-01-01";
    const isActive = eff === activeDate;
    const item = document.createElement("div");
    item.className = "ps-item" + (isActive ? " active" : "");
    item.dataset.effectiveFrom = eff;

    const rateEntries = Object.entries(snap.rates || {});
    const chipsHtml = rateEntries.length
      ? rateEntries.map(([src, r]) => {
          const sym = r.currency === "CNY" ? "¥" : "$";
          const label = nameBySource.get(src) || src;
          return `<span class="ps-chip">${escHtml(label)}: ${escHtml(sym)}${escHtml(r.input)} / ${escHtml(r.cacheRead)} / ${escHtml(r.output)}</span>`;
        }).join("")
      : `<span class="ps-chip">${escHtml(t("pricingScheduleDefaultRates"))}</span>`;

    const dateLabel = isBaseline ? t("pricingScheduleBaseline") : t("pricingScheduleFrom", { date: eff });
    const activeBadge = isActive ? `<span class="p-badge custom">${escHtml(t("pricingScheduleActive"))}</span>` : "";
    const delBtn = isBaseline
      ? ""
      : `<button type="button" class="btn ghost ps-del" style="padding:2px 7px;font-size:10px">${escHtml(t("pricingScheduleDel"))}</button>`;

    item.innerHTML = `
      <div class="ps-meta">
        <div class="ps-date-row"><b>${escHtml(dateLabel)}</b>${activeBadge}</div>
        <div class="ps-rates">${chipsHtml}</div>
      </div>
      <div class="ps-actions">
        <button type="button" class="btn ghost ps-edit" style="padding:2px 7px;font-size:10px">${escHtml(t("pricingScheduleEdit"))}</button>
        ${delBtn}
      </div>
    `;
    item.querySelector(".ps-edit")?.addEventListener("click", () => {
      const effInput = $("pricingEffectiveFrom");
      const effCheck = $("pricingEffectiveEnabled");
      if (effCheck) effCheck.checked = true;
      if (effInput) effInput.value = isBaseline ? todayKey : eff;
      pricingEffectiveDirty = true;
      pricingDraftRates = {};
      for (const [src, r] of rateEntries) {
        pricingDraftRates[src] = {
          currency: r.currency === "CNY" ? "CNY" : "USD",
          input: Number(r.input) || 0,
          cacheRead: Number(r.cacheRead) || 0,
          output: Number(r.output) || 0,
        };
      }
      renderPricingPanel();
      const msg = $("pricingMsg");
      if (msg) {
        msg.style.color = "";
        msg.textContent = t("pricingScheduleLoaded", { date: isBaseline ? todayKey : eff });
      }
    });
    item.querySelector(".ps-del")?.addEventListener("click", () => {
      if (typeof deletePricingSchedule === "function") deletePricingSchedule(eff);
    });
    listEl.appendChild(item);
  }
}

async function loadPricingConfig({ preserveDrafts = false } = {}) {
  try {
    if (preserveDrafts) captureDirtyPricingDrafts();
    const r = await fetch("/stats/pricing", { cache: "no-store" });
    if (!r.ok) return;
    pricingCache = await r.json();
    pricingDraftCur = pricingCache.currency === "CNY" ? "CNY" : "USD";
    pricingDraftFx = Number(pricingCache.usdToCny) || 7.25;
    if (!preserveDrafts) pricingDraftRates = {};
    if ($("pricingFx") && document.activeElement !== $("pricingFx")) $("pricingFx").value = String(pricingDraftFx);
    const effInput = $("pricingEffectiveFrom");
    if (effInput && !pricingEffectiveDirty && !effInput.value) effInput.value = currentLocalDayKey();
    renderPricingPanel();
  } catch {}
}

function syncHistorySourceOptions() {
  const srcSel = $("histSource");
  if (!srcSel || !Array.isArray(bindCache) || !bindCache.length) return;
  const prev = srcSel.value;
  const firstOpt = srcSel.options[0];
  const firstLabel = firstOpt ? firstOpt.textContent : "";
  srcSel.innerHTML = "";
  const allOpt = document.createElement("option");
  allOpt.value = "";
  allOpt.textContent = firstLabel || t("histAllSources");
  srcSel.appendChild(allOpt);
  for (const a of bindCache) {
    const opt = document.createElement("option");
    opt.value = a.source;
    opt.textContent = a.name;
    srcSel.appendChild(opt);
  }
  if (prev && [...srcSel.options].some((o) => o.value === prev)) srcSel.value = prev;
}

// 通道·客户端发生新增/启用/停用/删除/路径或颜色变更时，同步刷新系统·集成价目表与概览·预览 Token 账本
window.onClientsChanged = async function onClientsChanged({ rescan = true } = {}) {
  syncHistorySourceOptions();
  const tasks = [loadPricingConfig({ preserveDrafts: true })];
  lastUsageAt = 0;
  if (rescan) {
    tasks.push(pollUsage(true));
  } else {
    renderUsagePanel();
  }
  await Promise.allSettled(tasks);
};

async function savePricingConfig(reset = false) {
  const btn = $("pricingSave");
  const msg = $("pricingMsg");
  const effEnabled = !reset && ($("pricingEffectiveEnabled") ? $("pricingEffectiveEnabled").checked : false);
  const effRaw = String($("pricingEffectiveFrom")?.value || "").trim();
  if (effEnabled && effRaw) {
    const dm = effRaw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const dt = dm ? new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])) : null;
    const valid = !!(dt && dt.getFullYear() === Number(dm[1]) && dt.getMonth() === Number(dm[2]) - 1 && dt.getDate() === Number(dm[3]));
    if (!valid) {
      if (msg) { msg.style.color = "var(--td-status-danger)"; msg.textContent = t("pricingInvalidDate"); }
      return;
    }
  }
  if (btn) { btn.disabled = true; btn.textContent = t("pricingSaving"); }
  try {
    const fxVal = Number($("pricingFx")?.value) || 7.25;
    const fx = (Number.isFinite(fxVal) && fxVal >= 1 && fxVal <= 100) ? fxVal : 7.25;
    const payload = { currency: pricingDraftCur, usdToCny: fx };
    if (reset) {
      payload.reset = true;
    } else {
      const rates = { ...(pricingCache?.rates || {}) };
      document.querySelectorAll("#pricingRows .p-row").forEach((row) => {
        const src = row.dataset.source;
        if (!src) return;
        const shouldSave = row.dataset.dirty === "1" || row.dataset.custom === "1";
        if (!shouldSave) return;
        const cur = row.querySelector(".p-cur")?.value === "CNY" ? "CNY" : "USD";
        const input = Math.max(0, Number(row.querySelector(".p-in")?.value) || 0);
        const cacheRead = Math.max(0, Number(row.querySelector(".p-cache")?.value) || 0);
        const output = Math.max(0, Number(row.querySelector(".p-out")?.value) || 0);
        rates[src] = { input, cacheRead, output, currency: cur };
      });
      payload.rates = rates;
      if (effEnabled && effRaw) payload.effectiveFrom = effRaw;
    }

    let r = await fetch("/stats/pricing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (r.status === 403) {
      await fetch("/console", { cache: "no-store" });
      r = await fetch("/stats/pricing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    }
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || ("HTTP " + r.status));
    pricingCache = d;
    pricingDraftCur = d.currency === "CNY" ? "CNY" : "USD";
    pricingDraftFx = Number(d.usdToCny) || 7.25;
    pricingDraftRates = {};
    pricingEffectiveDirty = false;
    if ($("pricingEffectiveFrom")) $("pricingEffectiveFrom").value = d.effectiveFrom || currentLocalDayKey();
    renderPricingPanel();
    if (msg) {
      msg.style.color = "var(--td-status-success)";
      msg.textContent = reset
        ? t("pricingResetDone")
        : (d.effectiveFrom
          ? t("pricingSavedFrom", { sym: d.currencySymbol || "$", date: d.effectiveFrom })
          : t("pricingSaved", { sym: d.currencySymbol || "$" }));
      setTimeout(() => { if (msg) { msg.style.color = ""; msg.textContent = t("pricingNote"); } }, 3800);
    }
    // 立即按新单价与币种重算概览页 Token 账本
    pollUsage(true);
  } catch (e) {
    if (msg) {
      msg.style.color = "var(--td-status-danger)";
      msg.textContent = t("pricingFailed", { e: e.message });
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t("pricingSave"); }
  }
}

async function syncPricingCurrencyImmediate() {
  const fxVal = Number($("pricingFx")?.value) || pricingDraftFx || 7.25;
  pricingDraftFx = (Number.isFinite(fxVal) && fxVal >= 1 && fxVal <= 100) ? fxVal : 7.25;
  renderPricingPanel();
  lastUsageAt = 0;
  try {
    const body = JSON.stringify({ currency: pricingDraftCur, usdToCny: pricingDraftFx });
    let r = await fetch("/stats/pricing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    if (r.status === 403) {
      await fetch("/console", { cache: "no-store" });
      r = await fetch("/stats/pricing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
    }
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || ("HTTP " + r.status));
    // 保留未保存的行草稿，仅同步最新服务端 currency/usdToCny/clients
    pricingCache = d;
    renderPricingPanel();
    const qs = new URLSearchParams({ days: "7", scope: usageScope, includeMonth: "1" });
    lastUsageData = await (await fetch("/stats/history?" + qs.toString(), { cache: "no-store" })).json();
    if (!ledgerMonthKey || ledgerMonthKey === currentLocalMonthKey()) ledgerData = lastUsageData;
    lastUsageAt = Date.now();
    renderUsagePanel();
    if ($("ledgerPop")?.classList.contains("show")) renderLedgerModal();
    const msg = $("pricingMsg");
    if (msg) {
      msg.style.color = "#6ee7b7";
      msg.textContent = t("pricingCurSynced", { sym: d.currencySymbol || "$", cur: d.currency || "USD" });
      setTimeout(() => { if (msg) { msg.style.color = ""; msg.textContent = t("pricingNote"); } }, 2800);
    }
  } catch (e) {
    const msg = $("pricingMsg");
    if (msg) {
      msg.style.color = "#fca5a5";
      msg.textContent = t("pricingFailed", { e: e.message });
    }
  }
}

document.querySelectorAll("#pricingCurrencyGroup button").forEach((b) => {
  b.addEventListener("click", () => {
    pricingDraftCur = b.dataset.cur === "CNY" ? "CNY" : "USD";
    syncPricingCurrencyImmediate();
  });
});
$("pricingFx")?.addEventListener("change", () => syncPricingCurrencyImmediate());
$("pricingEffectiveFrom")?.addEventListener("input", () => { pricingEffectiveDirty = true; });
$("pricingEffectiveFrom")?.addEventListener("change", () => { pricingEffectiveDirty = true; });
async function deletePricingSchedule(effectiveFrom) {
  const msg = $("pricingMsg");
  try {
    let r = await fetch("/stats/pricing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deleteEffectiveFrom: effectiveFrom }),
    });
    if (r.status === 403) {
      await fetch("/console", { cache: "no-store" });
      r = await fetch("/stats/pricing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deleteEffectiveFrom: effectiveFrom }),
      });
    }
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || ("HTTP " + r.status));
    pricingCache = d;
    pricingDraftRates = {};
    renderPricingPanel();
    if (msg) {
      msg.style.color = "var(--td-status-success)";
      msg.textContent = t("pricingScheduleDeleted", { date: effectiveFrom });
      setTimeout(() => { if (msg) { msg.style.color = ""; msg.textContent = t("pricingNote"); } }, 3200);
    }
    pollUsage(true);
  } catch (e) {
    if (msg) {
      msg.style.color = "var(--td-status-danger)";
      msg.textContent = t("pricingFailed", { e: e.message });
    }
  }
}

$("pricingScheduleAdd")?.addEventListener("click", () => {
  const effInput = $("pricingEffectiveFrom");
  const effCheck = $("pricingEffectiveEnabled");
  if (effCheck) effCheck.checked = true;
  if (effInput) {
    if (!effInput.value) effInput.value = currentLocalDayKey();
    pricingEffectiveDirty = true;
    try { effInput.focus(); } catch {}
  }
  const msg = $("pricingMsg");
  if (msg) {
    msg.style.color = "";
    msg.textContent = t("pricingScheduleAddHint");
  }
});

$("pricingSave")?.addEventListener("click", () => savePricingConfig(false));
$("pricingReset")?.addEventListener("click", () => savePricingConfig(true));
loadPricingConfig();

// ==================== 使用指南弹窗（版本门控自动弹出 + 系统·集成重开） ====================
const GUIDE_STORAGE_KEY = "td.console.guideDismissedVersion";
let currentAppVersion = "";
let guideDismissedVersion = (() => {
  try { return String(localStorage.getItem(GUIDE_STORAGE_KEY) || "").trim().replace(/^v/i, ""); } catch { return ""; }
})();

function renderGuideStatus() {
  const el = $("guideStatusNote");
  const verEl = $("guideVer");
  if (verEl) verEl.textContent = currentAppVersion ? "v" + currentAppVersion : "v—";
  if (!el) return;
  if (currentAppVersion && guideDismissedVersion === currentAppVersion) {
    el.textContent = t("guideStatusMuted", { v: currentAppVersion });
  } else {
    el.textContent = t("guideStatusAuto");
  }
}

function openGuide() {
  const pop = $("guidePop");
  if (!pop) return;
  const chk = $("guideNoShow");
  if (chk) chk.checked = !!(currentAppVersion && guideDismissedVersion === currentAppVersion);
  renderGuideStatus();
  pop.classList.add("show");
}

async function persistGuideDismissed(nextVer) {
  const clean = String(nextVer || "").trim().replace(/^v/i, "");
  guideDismissedVersion = clean;
  try { localStorage.setItem(GUIDE_STORAGE_KEY, clean); } catch {}
  renderGuideStatus();
  try {
    const body = JSON.stringify({ guideDismissedVersion: clean });
    let r = await fetch("/ui", { method: "POST", headers: { "Content-Type": "application/json" }, body });
    if (r.status === 403) {
      await fetch("/console", { cache: "no-store" });
      r = await fetch("/ui", { method: "POST", headers: { "Content-Type": "application/json" }, body });
    }
    if (r.ok) {
      const d = await r.json();
      guideDismissedVersion = String(d?.guideDismissedVersion || "").trim().replace(/^v/i, "");
      try { localStorage.setItem(GUIDE_STORAGE_KEY, guideDismissedVersion); } catch {}
      renderGuideStatus();
    }
  } catch {}
}

function closeGuide() {
  const pop = $("guidePop");
  if (!pop || !pop.classList.contains("show")) return;
  const wantMute = !!$("guideNoShow")?.checked;
  const nextDismissed = (wantMute && currentAppVersion) ? currentAppVersion : "";
  pop.classList.remove("show");
  if (nextDismissed !== guideDismissedVersion) {
    persistGuideDismissed(nextDismissed);
  }
}

$("openGuideBtn")?.addEventListener("click", () => openGuide());
$("guideClose")?.addEventListener("click", () => closeGuide());
$("guideX")?.addEventListener("click", () => closeGuide());
$("guidePop")?.addEventListener("click", (e) => {
  if (e.target === $("guidePop")) closeGuide();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if ($("ledgerPop")?.classList.contains("show")) closeLedgerModal();
  if ($("guidePop")?.classList.contains("show")) closeGuide();
});
document.querySelectorAll("[data-guide-jump]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.guideJump;
    closeGuide();
    if (target === "pricing") {
      switchTab("system");
      setTimeout(() => $("pricingCard")?.scrollIntoView({ behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" }), 60);
    } else if (target) {
      switchTab(target);
    }
  });
});

async function initOnboardingGuide() {
  try {
    const [verRaw, uiCfg] = await Promise.all([
      fetch("/version", { cache: "no-store" }).then((r) => (r.ok ? r.text() : "")).catch(() => ""),
      fetch("/ui", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    const ver = String(verRaw || "").trim().replace(/^v/i, "");
    if (ver) currentAppVersion = ver;
    if (uiCfg && typeof uiCfg.guideDismissedVersion === "string") {
      guideDismissedVersion = uiCfg.guideDismissedVersion.trim().replace(/^v/i, "");
      try { localStorage.setItem(GUIDE_STORAGE_KEY, guideDismissedVersion); } catch {}
    }
    renderGuideStatus();
    const skipAuto = new URLSearchParams(location.search).get("noguide") === "1";
    if (!skipAuto && currentAppVersion && guideDismissedVersion !== currentAppVersion) {
      openGuide();
    }
  } catch {}
}

applyLang();
poll(); pollLogs();
initOnboardingGuide();
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  poll(); pollLogs();
  if (activeTab === "clients") renderBinds();
  if (activeTab === "system") pollAx();
});
setInterval(() => { if (!document.hidden) poll(); }, 2000);
setInterval(() => { if (!document.hidden) pollLogs(); }, 2000);
