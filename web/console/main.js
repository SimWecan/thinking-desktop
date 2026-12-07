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
  if (name === "system") pollAx();
}
document.querySelectorAll(".tab-btn").forEach((b) => {
  b.onclick = () => switchTab(b.dataset.tab);
});

let upSince = null, restarting = false;

async function pollAx() {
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
    $("ver").textContent = verNorm ? "v" + verNorm : "—";
    $("conns").textContent = h.connectors.length;
    if (h.load != null) $("load").textContent = Number(h.load).toFixed(2);
    if (h.cores != null) $("cores").textContent = h.cores;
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

let lastUsageAt = 0;
async function pollUsage() {
  const now = Date.now();
  if (now - lastUsageAt < 10000) return;
  lastUsageAt = now;
  const el = $("usageLine");
  if (!el) return;
  try {
    const d = await (await fetch("/stats/history?days=7", { cache: "no-store" })).json();
    const days = d.days || [];
    const today = days[days.length - 1] || {};
    const fmtTok = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n || 0);
    const hit = Math.round((today.cacheHitRate || 0) * 100);
    const cost7 = days.reduce((s, x) => s + (Number(x.estCostUsd) || 0), 0);
    const tok7 = days.reduce((s, x) => s + (Number(x.totalTokens) || 0), 0);
    if (!today.totalTokens && !tok7) {
      el.textContent = LANG === "en" ? "Tokens today: — (no usage events yet)" : "今日 Token：—（暂无用量事件）";
      return;
    }
    el.textContent = LANG === "en"
      ? `Today: ${fmtTok(today.totalTokens)} tok (${hit}% cache · ~$${Number(today.estCostUsd || 0).toFixed(2)}) · 7d: ${fmtTok(tok7)} (~$${cost7.toFixed(2)})`
      : `今日 Token：${fmtTok(today.totalTokens)}（缓存命中 ${hit}% · 约 $${Number(today.estCostUsd || 0).toFixed(2)}）· 近 7 日：${fmtTok(tok7)}（约 $${cost7.toFixed(2)}）`;
  } catch {}
}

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

applyLang();
poll(); pollLogs();
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  poll(); pollLogs();
  if (activeTab === "clients") renderBinds();
  if (activeTab === "system") pollAx();
});
setInterval(() => { if (!document.hidden) poll(); }, 2000);
setInterval(() => { if (!document.hidden) pollLogs(); }, 2000);
