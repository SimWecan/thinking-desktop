/**
 * console/main.js — 控制台主控：标签切换、运行状态/CPU 曲线、实时日志、用量账本、思考流回溯与可见性门控轮询
 */
"use strict";

let activeTab = "overview";
function switchTab(name) {
  activeTab = name;
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  document.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("on", p.id === "pane-" + name));
  if (name === "overview") { setTimeout(fitPreview, 20); if (typeof pollUsage === "function") pollUsage(); }
  if (name === "clients") renderBinds();
  if (name === "history") loadHistory();
  if (name === "system") { pollAx(); if (typeof loadPricingConfig === "function") loadPricingConfig(); }
}
document.querySelectorAll(".tab-btn").forEach((b) => {
  b.onclick = () => switchTab(b.dataset.tab);
});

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

async function poll() {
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
      if (wList.length > 0) {
        wb.style.display = "flex";
        wbt.textContent = wList.map((w) => `⚠ ${w.title || "等待确认"} · ${w.role || w.source}${w.message ? ` — ${w.message}` : ""}`).join(" | ");
      } else {
        wb.style.display = "none";
      }
    }
    $("down").classList.remove("show");
    $("svc").classList.remove("down");
    svcState = "ok";
    $("svcTxt").textContent = t("svcOk");
    if (!upSince || Math.abs(h.uptimeMs - (Date.now() - upSince)) > 3000) upSince = Date.now() - h.uptimeMs;
    $("uptime").textContent = fmtUptime(h.uptimeMs);
    if ($("cpu")) $("cpu").textContent = (Number(h.cpuPct) || 0).toFixed(1);
    if ($("rss")) $("rss").textContent = h.rssMb;
    const verNorm = String(v || "").trim().replace(/^v/i, "");
    if (verNorm && !currentAppVersion) {
      currentAppVersion = verNorm;
      renderGuideStatus();
    }
    $("ver").textContent = verNorm ? "v" + verNorm : "—";
    $("conns").textContent = h.connectors.length;
    if (h.load != null) $("load").textContent = Number(h.load).toFixed(2);
    if (h.cores != null) $("cores").textContent = h.cores;
    if (h.wallpaper && typeof h.wallpaper.enabled === "boolean" && !wallpaperBusy && h.wallpaper.enabled !== wallpaperEnabled) {
      wallpaperEnabled = h.wallpaper.enabled;
      renderWallpaperToggle();
    }
    pushCpuSample(h.cpuPct || 0);
    if (activeTab === "overview" && typeof pollUsage === "function") pollUsage();
    $("chBody").innerHTML = h.connectors.map((c) => {
      const kindsTxt = (c.kinds || []).map((k) => (k === "activity" && c.dedupedActivity) ? `${k}(${LANG === "en" ? "deduped" : "自动去重"})` : k).join(" · ");
      return `
      <tr>
        <td>${escHtml(c.source)}</td>
        <td style="color:var(--dim)">${escHtml(kindsTxt)}</td>
        <td><span class="${c.busy ? "live" : "off"}">${c.busy ? "● " + escHtml(c.turn ? t("stTurn") : c.openTools ? t("stTool") : t("stWork")) : escHtml(t("stIdle"))}</span></td>
        <td class="num">${Number(c.events) || 0}</td>
        <td><span class="ago ${c.agoMs != null && c.agoMs < 12000 ? "hot" : ""}">${c.lastType ? escHtml(c.lastType) + " · " : ""}${escHtml(fmtAgo(c.agoMs))}</span></td>
      </tr>`;
    }).join("") || `<tr><td colspan="5" style="color:var(--faint)">${escHtml(t("noChannels"))}</td></tr>`;
    if (restarting && h.uptimeMs > 0 && h.uptimeMs < 15000) {
      restarting = false;
      $("restartMsg").textContent = t("restarted");
    }
  } catch {
    $("down").classList.add("show");
    $("svc").classList.add("down");
    svcState = "down";
    $("svcTxt").textContent = t("svcDown");
  }
}

let lastLogKey = "";
async function pollLogs() {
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
  } catch {}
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
let usageScope = (() => {
  try { return localStorage.getItem(USAGE_SCOPE_KEY) === "all" ? "all" : "bound"; } catch { return "bound"; }
})();
let usagePeriod = (() => {
  try {
    const v = localStorage.getItem(USAGE_PERIOD_KEY);
    return (v === "today" || v === "week" || v === "7d") ? v : "week";
  } catch { return "week"; }
})();
let selectedUsageDate = null;

if ($("usageScope")) {
  $("usageScope").value = usageScope;
  $("usageScope").addEventListener("change", (e) => {
    usageScope = e.target.value === "all" ? "all" : "bound";
    try { localStorage.setItem(USAGE_SCOPE_KEY, usageScope); } catch {}
    pollUsage(true);
  });
}
document.querySelectorAll("#usagePeriods button").forEach((b) => {
  b.classList.toggle("on", b.dataset.period === usagePeriod);
  b.addEventListener("click", () => {
    usagePeriod = b.dataset.period || "today";
    selectedUsageDate = null;
    try { localStorage.setItem(USAGE_PERIOD_KEY, usagePeriod); } catch {}
    document.querySelectorAll("#usagePeriods button").forEach((x) => x.classList.toggle("on", x.dataset.period === usagePeriod));
    renderUsagePanel();
  });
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
  if (v === 0) return `${s}0.00`;
  if (v < 0.01) return `<${s}0.01`;
  return `${s}${v.toFixed(2)}`;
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
    codex: { name: "Codex", color: "#8B5CF6" },
    anthropic: { name: "Claude Code", color: "#F59E0B" },
    cline: { name: "Cline / Roo", color: "#34D399" },
    ollama: { name: "Ollama", color: "#94A3B8" },
  };
  return FALLBACK[source] || { name: source, color: "#93c5fd" };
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
  const pickedDay = selectedUsageDate ? days.find((d) => d.date === selectedUsageDate) : null;
  const active = pickedDay || (usagePeriod === "week" ? week : usagePeriod === "7d" ? sum7 : today);

  document.querySelectorAll("#usagePeriods button").forEach((x) => {
    x.classList.toggle("on", !pickedDay && x.dataset.period === usagePeriod);
  });

  const hit = Math.round((active.cacheHitRate || 0) * 100);
  const curCode = active.currency || today.currency || week.currency || "USD";
  const curSym = symOf(active, symOf(today, curCode === "CNY" ? "¥" : "$"));
  if ($("uTotalLbl")) {
    $("uTotalLbl").textContent = pickedDay
      ? `${pickedDay.date.slice(5)} ${t("uKpiTotalDay")}`
      : usagePeriod === "week" ? t("uKpiTotalWeek")
      : usagePeriod === "7d" ? t("uKpiTotal7d")
      : t("uKpiTotal");
  }
  if ($("uCostLbl")) {
    $("uCostLbl").textContent = t("uKpiCost", { cur: `${curSym} ${curCode}` });
  }
  if ($("uTotal")) $("uTotal").textContent = active.totalTokens ? fmtTok(active.totalTokens) : "0";
  if ($("uInCache")) $("uInCache").textContent = active.totalTokens ? `${fmtTok(active.totalInput)} / ${hit}%` : "—";
  if ($("uOut")) $("uOut").textContent = active.totalTokens ? fmtTok(active.totalOutput) : "0";
  if ($("uCost")) $("uCost").textContent = active.totalTokens ? `~${fmtMoney(costOf(active), curSym)}` : fmtMoney(0, curSym);

  if (!today.totalTokens && !week.totalTokens && !sum7.totalTokens) {
    el.textContent = usageScope === "all" ? t("uEmptyAll") : t("uEmptyBound");
  } else {
    el.textContent = LANG === "en"
      ? `Today: ${fmtTok(today.totalTokens)} (~${fmtMoney(costOf(today), curSym)}) · This week (${week.startDate?.slice(5) || "—"}~${week.endDate?.slice(5) || "—"}): ${fmtTok(week.totalTokens)} (~${fmtMoney(costOf(week), curSym)}) · 7d: ${fmtTok(sum7.totalTokens)} (~${fmtMoney(costOf(sum7), curSym)})`
      : `今日：${fmtTok(today.totalTokens)}（约 ${fmtMoney(costOf(today), curSym)}）· 本周（${week.startDate?.slice(5) || "—"}~${week.endDate?.slice(5) || "—"}）：${fmtTok(week.totalTokens)}（约 ${fmtMoney(costOf(week), curSym)}）· 近 7 日：${fmtTok(sum7.totalTokens)}（约 ${fmtMoney(costOf(sum7), curSym)}）`;
  }

  // 7 日柱状图（蓝色高亮本周，白色高亮今日，点击单日可下钻）
  const barsEl = $("usageBars");
  if (barsEl && days.length) {
    const maxDayTok = Math.max(1, ...days.map((d) => Number(d.totalTokens) || 0));
    const weekStart = week.startDate || "";
    const todayDate = today.date || "";
    barsEl.innerHTML = days.map((d) => {
      const tok = Number(d.totalTokens) || 0;
      const hPct = tok > 0 ? Math.max(10, Math.round((tok / maxDayTok) * 100)) : 0;
      const inWeek = weekStart && d.date >= weekStart;
      const isToday = d.date === todayDate;
      const isSelected = pickedDay ? d.date === pickedDay.date : (usagePeriod === "today" && isToday);
      const cls = ["u-day", inWeek ? "in-week" : "", isToday ? "today" : "", isSelected ? "on" : ""].filter(Boolean).join(" ");
      const tip = `${d.date} · ${fmtTok(tok)} tokens · ~${fmtMoney(costOf(d), symOf(d, curSym))}`;
      return `
      <div class="${cls}" data-date="${escHtml(d.date)}" title="${escHtml(tip)}">
        <span class="u-day-val">${tok ? escHtml(fmtTok(tok)) : "0"}</span>
        <div class="u-day-track"><div class="u-day-fill" style="height:${hPct}%"></div></div>
        <span class="u-day-lbl">${escHtml(d.date.slice(5))}</span>
      </div>`;
    }).join("");
    barsEl.querySelectorAll(".u-day").forEach((node) => {
      node.addEventListener("click", () => {
        const dt = node.dataset.date;
        selectedUsageDate = (selectedUsageDate === dt) ? null : dt;
        renderUsagePanel();
      });
    });
  }

  const listEl = $("usageBreakdown");
  if (listEl) {
    const rows = Object.entries(active.bySource || {})
      .map(([source, u]) => ({ source, ...u }))
      .sort((a, b) => (b.total || 0) - (a.total || 0));
    if (!rows.length) {
      const hintBtn = usageScope === "bound"
        ? ` <button class="mini" id="uSwitchAllBtn" style="margin-left:6px">${escHtml(t("uTryScanAll"))}</button>`
        : "";
      listEl.innerHTML = `<div class="note" style="margin:0;padding:4px 2px">${escHtml(usageScope === "all" ? t("uEmptyAll") : t("uEmptyBound"))}${hintBtn}</div>`;
      $("uSwitchAllBtn")?.addEventListener("click", () => {
        usageScope = "all";
        if ($("usageScope")) $("usageScope").value = "all";
        try { localStorage.setItem(USAGE_SCOPE_KEY, "all"); } catch {}
        pollUsage(true);
      });
    } else {
      const maxTotal = Math.max(1, rows[0].total || 1);
      const methodLabel = (m) => m === "exact" ? t("uMethodExact")
        : m === "estimated" ? t("uMethodEstimated")
        : m === "hybrid" ? t("uMethodHybrid")
        : t("uMethodLive");
      const methodCls = (m) => (m === "exact" || m === "estimated" || m === "hybrid" || m === "live") ? m : "live";
      listEl.innerHTML = rows.map((r) => {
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
              in: rate.input,
              cache: rate.cacheRead,
              out: rate.output,
              tag: rate.isCustom ? t("pTagCustom") : t("pTagDefault"),
            })
          : "";
        return `
        <div class="u-row">
          <div class="u-row-top">
            <span class="u-dot" style="background:${meta.color}"></span>
            <span class="u-name">${escHtml(meta.name)}</span>
            ${r.model ? `<span class="u-model">${escHtml(r.model)}</span>` : ""}
            <span class="u-tag ${methodCls(m)}">${escHtml(methodLabel(m))}</span>
            <span class="u-right">
              <span class="u-total">${escHtml(fmtTok(r.total))}</span>
              <span class="u-cost" title="${escHtml(rateTip)}">~${escHtml(fmtMoney(costOf(r), rSym))}</span>
            </span>
          </div>
          <div class="u-bar"><i style="width:${pct}%;background:${meta.color}"></i></div>
          <div class="u-row-sub">
            <span>${escHtml(t("uRowDetail", { in: fmtTok(r.input), cache: fmtTok(r.cacheRead), hit: rHit, out: fmtTok(r.output) }))}</span>
            <span>${escHtml(t("uRowTurns", { turns: r.turns || 0, files: r.filesScanned || 0 }))}</span>
          </div>
        </div>`;
      }).join("");
    }
  }

  const metaEl = $("usageMeta");
  if (metaEl) {
    const tm = active.analyzedAt ? new Date(active.analyzedAt).toLocaleTimeString([], { hour12: false }) : "—";
    metaEl.textContent = t("uFootMeta", {
      files: active.totalFilesScanned || 0,
      ms: active.durationMs || 0,
      time: tm,
    });
  }
}

async function pollUsage(force = false) {
  const now = Date.now();
  if (!force && now - lastUsageAt < 10000) return;
  lastUsageAt = now;
  const el = $("usageLine");
  if (!el) return;
  const btn = $("usageRescan");
  if (force && btn) { btn.disabled = true; btn.textContent = t("usageRescanning"); }
  try {
    let data;
    if (force) {
      let r = await fetch("/stats/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: usageScope, days: 7, sync: true }),
      });
      if (r.status === 403) {
        await fetch("/console", { cache: "no-store" });
        r = await fetch("/stats/analyze", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope: usageScope, days: 7, sync: true }),
        });
      }
      data = r.ok ? await r.json() : null;
    }
    if (!data) {
      const qs = new URLSearchParams({ days: "7", scope: usageScope });
      data = await (await fetch("/stats/history?" + qs.toString(), { cache: "no-store" })).json();
    }
    lastUsageData = data;
    renderUsagePanel();
  } catch {} finally {
    if (force && btn) { btn.disabled = false; btn.textContent = t("usageRescan"); }
  }
}
$("usageRescan")?.addEventListener("click", () => pollUsage(true));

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
    return;
  }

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
      <input class="p-in" type="number" min="0" max="100000" step="0.01" value="${escHtml(inVal)}">
      <input class="p-cache" type="number" min="0" max="100000" step="0.01" value="${escHtml(cacheVal)}">
      <input class="p-out" type="number" min="0" max="100000" step="0.01" value="${escHtml(outVal)}">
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
}

async function loadPricingConfig() {
  try {
    const r = await fetch("/stats/pricing", { cache: "no-store" });
    if (!r.ok) return;
    pricingCache = await r.json();
    pricingDraftCur = pricingCache.currency === "CNY" ? "CNY" : "USD";
    pricingDraftFx = Number(pricingCache.usdToCny) || 7.25;
    pricingDraftRates = {};
    if ($("pricingFx")) $("pricingFx").value = String(pricingDraftFx);
    renderPricingPanel();
  } catch {}
}

async function savePricingConfig(reset = false) {
  const btn = $("pricingSave");
  const msg = $("pricingMsg");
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
    renderPricingPanel();
    if (msg) {
      msg.style.color = "#6ee7b7";
      msg.textContent = reset ? t("pricingResetDone") : t("pricingSaved", { sym: d.currencySymbol || "$" });
      setTimeout(() => { if (msg) { msg.style.color = ""; msg.textContent = t("pricingNote"); } }, 3800);
    }
    // 立即按新单价与币种重算概览页 Token 账本
    pollUsage(true);
  } catch (e) {
    if (msg) {
      msg.style.color = "#fca5a5";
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
    const qs = new URLSearchParams({ days: "7", scope: usageScope });
    lastUsageData = await (await fetch("/stats/history?" + qs.toString(), { cache: "no-store" })).json();
    lastUsageAt = Date.now();
    renderUsagePanel();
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
  if (e.key === "Escape" && $("guidePop")?.classList.contains("show")) closeGuide();
});
document.querySelectorAll("[data-guide-jump]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.guideJump;
    closeGuide();
    if (target === "pricing") {
      switchTab("system");
      setTimeout(() => $("pricingCard")?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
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
