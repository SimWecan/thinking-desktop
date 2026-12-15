/** 悬停看板只渲染同一份 /state?panel=1 快照，避免混用不同视图或不同时间的结果。 */
"use strict";
const hud = document.getElementById("hud");
const panel = document.getElementById("panel");
const mini = document.getElementById("mini");
const textpane = document.getElementById("textpane");
const pnRate = document.getElementById("pn-rate");
const pnView = document.getElementById("pn-view");
const pnAgents = document.getElementById("pn-agents");
const pnTools = document.getElementById("pn-tools");
const pnCtx = document.getElementById("pn-ctx");
const pnWait = document.getElementById("pn-wait");
const pnSwarmWrap = document.getElementById("pn-swarm-wrap");
const pnSwarm = document.getElementById("pn-swarm");
const miniRate = document.getElementById("mini-rate");
const miniDots = document.getElementById("mini-dots");
const spark = document.getElementById("pn-spark");
const miniSpark = document.getElementById("mini-spark");
const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const safeColor = (c) => (/^(#[0-9a-f]{3,8}|rgba?\([\d.,\s%]+\))$/i.test(String(c || "").trim()) ? String(c).trim() : "#ffffff");
const agentRowCache = new Map();
let lastToolsSig = null;
let lastCtxSig = "";
let lastWaitSig = "";
let lastSwarmSig = "";
let panelState = null;
const panelTime = (ts) => new Date(ts).toTimeString().slice(0, 8);
const fmtTokens = (n) => n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
const percentText = (v) => !Number.isFinite(v) ? "—" : v > 0 && v < .01 ? "<1%" : Math.round(v * 100) + "%";

function panelMessage(message) {
  panelState = null;
  document.getElementById("pn-message").textContent = message;
  panel.classList.add("unavailable");
}

function renderPanel() {
  if (!panelState) return;
  panel.classList.remove("unavailable");
  const { panel: data, view, now, agents, sources, tokens, agentSeries } = panelState;
  const { tools, usage, waiting: wList, sessions: sList } = data;
  const list = agents.filter((a) => a.enabled && (view === "all" || a.source === view));
  const title = view === "all" ? "全部已绑定" : list[0]?.name || view;
  pnView.textContent = (data.test ? (panelState.hasTestData ? "含测试数据 · " : "测试模式 · ") : "") + title + " · " + panelTime(now);
  pnView.classList.toggle("test", data.test);
  pnRate.textContent = data.rate.toFixed(1);
  drawSpark(spark, data.series, view === "all" ? "#ffffff" : colorOf(view), { height: 54 });

  // 以 source 为单位。共用商标的客户端可能有完全不同的事件和上下文。
  if (!list.length) {
    agentRowCache.clear();
    if (!pnAgents.querySelector(".empty")) pnAgents.innerHTML = `<div class="empty">未绑定 agent</div>`;
  } else {
    const emptyEl = pnAgents.querySelector(".empty");
    if (emptyEl) emptyEl.remove();
    const keep = new Set(list.map((a) => a.source));
    for (const [k, entry] of agentRowCache.entries()) {
      if (!keep.has(k)) { entry.row.remove(); agentRowCache.delete(k); }
    }
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      let entry = agentRowCache.get(a.source);
      if (!entry) {
        const row = document.createElement("div");
        const dot = document.createElement("span"); dot.className = "dot";
        const nameEl = document.createElement("span"); nameEl.className = "name";
        const cv = document.createElement("canvas"); cv.className = "sp"; cv.dataset.src = a.source;
        const cntEl = document.createElement("span"); cntEl.className = "cnt";
        const ageEl = document.createElement("span"); ageEl.className = "age";
        row.append(dot, nameEl, cv, cntEl, ageEl);
        entry = { row, nameEl, cv, cntEl, ageEl };
        agentRowCache.set(a.source, entry);
      }
      const activity = sources.find((x) => x.source === a.source);
      const waiting = wList.some((w) => w.source === a.source);
      const running = activity?.turn || activity?.openTools > 0 || sList.some((s) => s.source === a.source && (s.turn || s.openTools));
      entry.row.className = "ag" + (running || waiting ? "" : " off");
      entry.row.style.color = safeColor(a.color);
      entry.nameEl.textContent = a.name || a.source;
      entry.cntEl.textContent = String(Number(a.events) || 0);
      entry.ageEl.textContent = waiting ? "待确认" : running ? "进行中"
        : a.running === false ? "未运行" : Number.isFinite(activity?.workAgoMs) ? fmtAgo(activity.workAgoMs)
        : a.connected === false ? "未接入" : "—";
      if (pnAgents.children[i] !== entry.row) pnAgents.insertBefore(entry.row, pnAgents.children[i] || null);
      drawSpark(entry.cv, agentSeries[a.source] || [], safeColor(a.color), { height: 16, dense: true });
    }
  }

  const calls = data.incomplete ? (data.toolCalls ? "≥" + data.toolCalls : "—") : data.toolCalls;
  document.getElementById("pn-stats").innerHTML =
    `<span>今日事件 <b>${data.events}</b></span>` +
    `<span>今日工具调用 <b>${calls}</b></span>` +
    `<span>客户端 <b>${list.length}</b></span>`;

  if (pnWait) {
    const wSig = wList.map((w) => `${w.source}:${w.sessionId}:${w.role}:${w.title}:${w.message}`).join("|");
    if (wSig !== lastWaitSig) {
      lastWaitSig = wSig;
      pnWait.classList.toggle("on", wList.length > 0);
      pnWait.innerHTML = wList.slice(0, 3).map((w) =>
        `<div><b>⚠ ${escHtml(w.title || "等待人工确认")}</b> · ${escHtml(w.role || w.source)}${w.message ? ` — ${escHtml(w.message)}` : ""}</div>`
      ).join("");
    }
  }

  // 多 Agent 协同会话树（存在子会话/角色标签或 ≥2 个活跃会话时显示）
  if (pnSwarmWrap && pnSwarm) {
    const showSwarm = sList.length >= 2 || sList.some((s) => s.parentSessionId || s.role);
    const swSig = showSwarm ? sList.map((s) => `${s.source}:${s.sessionId}:${s.parentSessionId}:${s.role}:${s.phase}:${s.workspace}:${colorOf(s.source)}:${s.percent}:${s.waiting}`).join("|") : "";
    if (swSig !== lastSwarmSig) {
      lastSwarmSig = swSig;
      pnSwarmWrap.classList.toggle("on", showSwarm);
      if (showSwarm) {
        pnSwarm.innerHTML = sList.slice(0, 8).map((s) => {
          const isChild = !!s.parentSessionId;
          const badge = s.role || s.source;
          const pct = s.percent != null ? `<span class="sw-pct">${Number(s.percent)}%</span>` : "";
          const wait = s.waiting ? `<span class="sw-wait">WAIT</span>` : "";
          return `<div class="sw-row${isChild ? " child" : ""}">` +
            `<span class="sw-role" style="border-color:${safeColor(colorOf(s.source))}">${isChild ? "↳ " : ""}${escHtml(badge)}</span>` +
            `<span class="sw-phase">${escHtml(s.phase || s.workspace || s.sessionId)}</span>` +
            `${pct}${wait}</div>`;
        }).join("");
      } else {
        pnSwarm.innerHTML = "";
      }
    }
  }

  // tools
  const tmax = Math.max(1, ...tools.map((t) => t.count));
  const toolsSig = JSON.stringify([tools, data.incomplete]);
  if (toolsSig !== lastToolsSig) {
    lastToolsSig = toolsSig;
    pnTools.innerHTML = data.incomplete ? '<div class="empty">部分旧记录无法归属，未计入</div>'
      : tools.length ? "" : '<div class="empty">暂无工具调用记录</div>';
    for (const t of tools.slice(0, 5)) {
      const row = document.createElement("div");
      row.className = "tool";
      row.innerHTML =
        `<span class="tn">${escHtml(t.name)}</span><span class="tv">${Number(t.count) || 0}</span>` +
        `<span class="tb"><i style="width:${Math.round((t.count / tmax) * 100)}%"></i></span>`;
      pnTools.appendChild(row);
    }
  }

  const ctxPairs = list.map((a) => [a, tokens[a.source]]).filter(([, t]) => t && (t.used != null || t.pct != null || t.window));
  const ctxSig = JSON.stringify([ctxPairs.map(([a, t]) => [a.name, a.color, t]), usage, list.length]);
  if (ctxSig !== lastCtxSig) {
    lastCtxSig = ctxSig;
    pnCtx.innerHTML = ctxPairs.length ? "" : '<div class="empty">暂无上下文计量</div>';
    for (const [a, t] of ctxPairs) {
      const row = document.createElement("div");
      row.className = "crow";
      row.style.color = safeColor(a.color);
      const used = t.used != null ? fmtTokens(t.used) + (t.window ? "/" + fmtTokens(t.window) : " tok")
        : t.conversations ? `${t.conversations} 会话峰值` : t.model || "—";
      const mark = t.estimated && t.pct != null ? "≈" : "";
      row.innerHTML = '<span class="dot"></span>' +
        `<span class="nm">${escHtml(a.name || a.source)} · ${t.at ? panelTime(t.at) : "—"}</span>` +
        `<span class="md">${escHtml(used)}</span><span class="pc">${mark}${escHtml(percentText(t.pct))}</span>`;
      pnCtx.appendChild(row);
    }
    const summary = document.getElementById("pn-usage");
    if (!usage) summary.textContent = "今日暂无 Token 计量";
    else {
      const method = usage.analyzedAt ? "今日账本 " + panelTime(usage.analyzedAt) : "今日采集";
      const cache = usage.cacheRate == null ? "" : " · 缓存 " + Math.round(usage.cacheRate * 100) + "%";
      const cost = usage.cost > 0 && usage.cost < .01 ? "<" + usage.symbol + "0.01" : usage.symbol + usage.cost.toFixed(2);
      summary.textContent = `${method} · 已计量 ${usage.measured}/${list.length} · ${usage.estimated ? "含估算 " : ""}${fmtTokens(usage.total)} tok${cache} · 估费 ${cost}`;
    }
  }
  renderText(data.texts, data.captureText);
}

function renderMini() {
  miniRate.textContent = rate.toFixed(1);
  drawSpark(miniSpark, series, "#ffffff", { height: 26 });
  const lit = TDLogic.activeSources(sources, UI.lightsWindowSec * 1000);
  miniDots.innerHTML = lit.slice(0, 6).map((x) => `<span class="dot" style="background:${safeColor(colorOf(x.source))}"></span>`).join("");
}

function syncPanel() {
  if (HOST_POPUP) {                  // 桌面壁纸：交给原生弹窗，页内保持干净
    panel.classList.remove("show");
    mini.classList.remove("hide");
    return;
  }
  const show = PANEL_ONLY || overRing || UI.panel === "always";
  panel.classList.toggle("show", show);
  mini.classList.toggle("hide", show);
}

/** 把右侧看板（DOM）渲染成图片：外框 + canvas 图表一起，用于没有录屏权限的自检 */
async function panelShot() {
  // hostpopup 模式下页内看板是隐藏的：截图时临时显示，截完还原
  const forced = !panel.classList.contains("show");
  if (forced) panel.classList.add("show");
  try {
    const rect = panel.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const clone = panel.cloneNode(true);
    const srcCanvases = panel.querySelectorAll("canvas");
    const dstCanvases = clone.querySelectorAll("canvas");
    for (let i = 0; i < srcCanvases.length; i++) {
      const img = document.createElement("img");
      img.setAttribute("src", srcCanvases[i].toDataURL("image/png"));
      img.setAttribute("width", String(srcCanvases[i].clientWidth));
      img.setAttribute("height", String(srcCanvases[i].clientHeight));
      img.setAttribute("style", `display:block;width:${srcCanvases[i].clientWidth}px;height:${srcCanvases[i].clientHeight}px`);
      dstCanvases[i].replaceWith(img);
    }
    clone.style.width = "100%";
    clone.style.boxSizing = "border-box";
    clone.style.position = "static";
    clone.style.transform = "none";
    clone.style.opacity = "1";
    clone.style.maxHeight = "none";
    clone.classList.add("show");
    const css = Array.from(document.querySelectorAll("style")).map((n) => n.textContent).join("\n");
    const html = new XMLSerializer().serializeToString(clone);
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${rect.width}" height="${rect.height}">` +
      `<foreignObject x="0" y="0" width="${rect.width}" height="${rect.height}">` +
      `<div xmlns="http://www.w3.org/1999/xhtml" style="width:${rect.width}px;box-sizing:border-box"><style>${css}</style>${html}</div>` +
      `</foreignObject></svg>`;
    const img = new Image();
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = () => rej(new Error("svg render failed"));
      img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    });
    const cv = document.createElement("canvas");
    cv.width = Math.round(rect.width * 2);
    cv.height = Math.round(rect.height * 2);
    const cx = cv.getContext("2d");
    // 垫一层深色底，模拟壁纸上的实际观感（面板本身是半透明的）
    cx.fillStyle = "#0a0c11";
    cx.fillRect(0, 0, cv.width, cv.height);
    cx.drawImage(img, 0, 0, cv.width, cv.height);
    window.__panelShotInfo = { rect: [Math.round(rect.width), Math.round(rect.height)], out: [cv.width, cv.height] };
    return cv.toDataURL("image/png");
  } catch (e) {
    return null;
  } finally {
    if (forced) panel.classList.remove("show");
  }
}
/** 自检截图 */
let lastShotAt = 0, lastTestClick = 0, lastTestPopup = 0;
let panelMs = 0;   // 看板渲染耗时（EMA，毫秒）
async function captureShot(full) {
  if (Date.now() - lastShotAt < 1500) return;
  lastShotAt = Date.now();
  // 弹窗页没有光环，只负责把看板截给 /snapshot
  if (PANEL_ONLY) {
    const only = await panelShot();
    if (only) fetch("/snapshot", { method: "POST", body: JSON.stringify({ client: TD_CLIENT, panel: only }) }).catch(() => {});
    return;
  }
  try {
    const w = halo.contentWindow;
    // ?full=1 的自检/宣传图：临时把光环截图切到 1:1，截完恢复半分辨率
    try { w.__tdSetShotScale && w.__tdSetShotScale(full ? 1 : 0.5); } catch (e) {}
    const png = w.__tdSnapshot && w.__tdSnapshot();
    const slot = w.__tdSlotShot && w.__tdSlotShot();
    const lights = w.__tdLightsShot && w.__tdLightsShot();
    const ripple = w.__tdRippleShot && w.__tdRippleShot();
    const chart = spark && spark.toDataURL ? spark.toDataURL("image/png") : null;
    const panelPng = HOST_POPUP ? null : await panelShot();   // 壁纸页不画看板，别用空图覆盖弹窗页的截图
    if (png) fetch("/snapshot", { method: "POST", body: JSON.stringify({ client: TD_CLIENT, png, slot, lights, chart, panel: panelPng, ripple }) }).catch(() => {});
  } catch (err) {
    haloError = String((err && err.message) || err);
  }
}

