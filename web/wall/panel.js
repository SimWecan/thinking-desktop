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
const toolRowCache = new Map();
const contextRowCache = new Map();
let miniDotPool = null;
let lastWaitSig = "";
let lastSwarmSig = "";
let panelState = null;
const panelTime = (ts) => new Date(ts).toTimeString().slice(0, 8);
const fmtTokens = (n) => n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
const percentText = (v) => !Number.isFinite(v) ? "—" : v > 0 && v < .01 ? "<1%" : Math.round(v * 100) + "%";

function setPanelText(node, value) {
  const text = String(value ?? "");
  if (node && node.textContent !== text) node.textContent = text;
}
function mountPanelNodes(container, nodes = []) {
  if (typeof container.replaceChildren === "function") container.replaceChildren(...nodes);
  else {
    container.innerHTML = "";
    for (const node of nodes) container.appendChild(node);
  }
}
function syncPanelChildren(container, desired) {
  const keep = new Set(desired);
  for (const child of Array.from(container.children)) if (!keep.has(child)) child.remove();
  let cursor = container.firstElementChild;
  for (const item of desired) {
    if (item !== cursor) container.insertBefore(item, cursor || null);
    cursor = item.nextSibling;
  }
}

// 壁纸页不加载共享组件 CSS；在面板脚本内注入同一曲线，并保证自检快照收集到这些规则。
if (!document.getElementById("wallMotionStyle")) {
  const style = document.createElement("style");
  style.id = "wallMotionStyle";
  style.textContent = `
    #panel { transition: transform 220ms cubic-bezier(.23,1,.32,1), opacity 200ms cubic-bezier(.23,1,.32,1); }
    #mini { transition: opacity 200ms cubic-bezier(.23,1,.32,1); }
    #hud { transition: opacity 200ms cubic-bezier(.23,1,.32,1); }
    #pnCountdown { transition: opacity 180ms cubic-bezier(.23,1,.32,1); }
    #panel .tool .tb i { width: 100%; transform-origin: left center; transition: transform 180ms cubic-bezier(.23,1,.32,1); }
    #mini .dot { transition: opacity 180ms cubic-bezier(.23,1,.32,1); }
    #mini b { font-variant-numeric: tabular-nums; }
    #pn-stats { min-height: 14px; }
    #pn-stats > span { white-space: nowrap; }
    #pn-ctx .crow, #panel .tool { min-height: 14px; }
    #pn-ctx .crow .pc, #panel .tool .tv { font-variant-numeric: tabular-nums; }
    @media (prefers-reduced-motion: reduce) {
      #panel, #mini, #hud, #pnCountdown, #panel .tool .tb i, #mini .dot { transition: none !important; }
      #panel .ag:not(.off) .dot { animation: none !important; opacity: 1; }
      #pnCountdown i { transition: none; }
    }`;
  document.head?.appendChild(style);
}

function renderPanelStats(events, calls, clientCount) {
  const stats = document.getElementById("pn-stats");
  const key = JSON.stringify([events, calls, clientCount]);
  if (stats.dataset.renderKey === key) return;
  stats.dataset.renderKey = key;
  stats.innerHTML =
    `<span>今日事件 <b>${escHtml(events)}</b></span>` +
    `<span>今日工具调用 <b>${escHtml(calls)}</b></span>` +
    `<span>客户端 <b>${escHtml(clientCount)}</b></span>`;
}

function renderToolRows(tools, incomplete) {
  const rows = tools.slice(0, 5);
  if (incomplete || !tools.length) {
    const key = incomplete ? "incomplete" : "empty";
    if (pnTools.dataset.mode !== key) {
      pnTools.dataset.mode = key;
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = incomplete ? "部分旧记录无法归属，未计入" : "暂无工具调用记录";
      mountPanelNodes(pnTools, [empty]);
    }
    return;
  }
  if (pnTools.dataset.mode !== "rows") { pnTools.dataset.mode = "rows"; mountPanelNodes(pnTools); }
  const max = Math.max(1, ...tools.map((t) => Number(t.count) || 0));
  const desired = [];
  for (const tool of rows) {
    const key = String(tool.name);
    let entry = toolRowCache.get(key);
    if (!entry) {
      const row = document.createElement("div"); row.className = "tool";
      const name = document.createElement("span"); name.className = "tn";
      const count = document.createElement("span"); count.className = "tv";
      const track = document.createElement("span"); track.className = "tb";
      const bar = document.createElement("i");
      track.appendChild(bar); row.append(name, count, track);
      entry = { row, name, count, bar };
      toolRowCache.set(key, entry);
    }
    setPanelText(entry.name, tool.name);
    setPanelText(entry.count, Number(tool.count) || 0);
    const transform = `scaleX(${((Number(tool.count) || 0) / max).toFixed(3)})`;
    if (entry.bar.style.transform !== transform) entry.bar.style.transform = transform;
    desired.push(entry.row);
  }
  syncPanelChildren(pnTools, desired);
}

function renderContextRows(ctxPairs, usage, clientCount) {
  if (!ctxPairs.length) {
    if (pnCtx.dataset.mode !== "empty") {
      pnCtx.dataset.mode = "empty";
      const empty = document.createElement("div"); empty.className = "empty"; empty.textContent = "暂无上下文计量";
      mountPanelNodes(pnCtx, [empty]);
    }
  } else {
    if (pnCtx.dataset.mode !== "rows") { pnCtx.dataset.mode = "rows"; mountPanelNodes(pnCtx); }
    const desired = [];
    for (const [agent, t] of ctxPairs) {
      const used = t.used != null ? fmtTokens(t.used) + (t.window ? "/" + fmtTokens(t.window) : " tok")
        : t.conversations ? `${t.conversations} 会话峰值` : t.model || "—";
      const mark = t.estimated && t.pct != null ? "≈" : "";
      let entry = contextRowCache.get(agent.source);
      if (!entry) {
        const row = document.createElement("div"); row.className = "crow";
        row.innerHTML = '<span class="dot"></span>' +
          `<span class="nm">${escHtml(agent.name || agent.source)} · ${t.at ? escHtml(panelTime(t.at)) : "—"}</span>` +
          `<span class="md">${escHtml(used)}</span><span class="pc">${mark}${escHtml(percentText(t.pct))}</span>`;
        const name = row.querySelector?.(".nm") || document.createElement("span");
        const usedEl = row.querySelector?.(".md") || document.createElement("span");
        const pct = row.querySelector?.(".pc") || document.createElement("span");
        entry = { row, name, usedEl, pct };
        contextRowCache.set(agent.source, entry);
      }
      const color = safeColor(agent.color);
      if (entry.row.style.color !== color) entry.row.style.color = color;
      setPanelText(entry.name, `${agent.name || agent.source} · ${t.at ? panelTime(t.at) : "—"}`);
      setPanelText(entry.usedEl, used);
      setPanelText(entry.pct, mark + percentText(t.pct));
      desired.push(entry.row);
    }
    syncPanelChildren(pnCtx, desired);
  }
  const summary = document.getElementById("pn-usage");
  if (!usage) setPanelText(summary, "今日暂无 Token 计量");
  else {
    const method = usage.analyzedAt ? "今日账本 " + panelTime(usage.analyzedAt) : "今日采集";
    const cache = usage.cacheRate == null ? "" : " · 缓存 " + Math.round(usage.cacheRate * 100) + "%";
    const cost = usage.cost > 0 && usage.cost < .01 ? "<" + usage.symbol + "0.01" : usage.symbol + usage.cost.toFixed(2);
    setPanelText(summary, `${method} · 已计量 ${usage.measured}/${clientCount} · ${usage.estimated ? "含估算 " : ""}${fmtTokens(usage.total)} tok${cache} · 估费 ${cost}`);
  }
}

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
  setPanelText(pnView, (data.test ? (panelState.hasTestData ? "含测试数据 · " : "测试模式 · ") : "") + title + " · " + panelTime(now));
  pnView.classList.toggle("test", data.test);
  setPanelText(pnRate, data.rate.toFixed(1));
  drawSpark(spark, data.series, view === "all" ? "#ffffff" : colorOf(view), { height: 54 });

  // 以 source 为单位。共用商标的客户端可能有完全不同的事件和上下文。
  if (!list.length) {
    for (const entry of agentRowCache.values()) entry.row.remove();
    agentRowCache.clear();
    if (!pnAgents.querySelector(".empty")) {
      const empty = document.createElement("div"); empty.className = "empty"; empty.textContent = "未绑定 agent";
      mountPanelNodes(pnAgents, [empty]);
    }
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
      setPanelText(entry.nameEl, a.name || a.source);
      setPanelText(entry.cntEl, String(Number(a.events) || 0));
      setPanelText(entry.ageEl, waiting ? "待确认" : running ? "进行中"
        : a.running === false ? "未运行" : Number.isFinite(activity?.workAgoMs) ? fmtAgo(activity.workAgoMs)
        : a.connected === false ? "未接入" : "—");
      if (pnAgents.children[i] !== entry.row) pnAgents.insertBefore(entry.row, pnAgents.children[i] || null);
      drawSpark(entry.cv, agentSeries[a.source] || [], safeColor(a.color), { height: 16, dense: true });
    }
  }

  const calls = data.incomplete ? (data.toolCalls ? "≥" + data.toolCalls : "—") : data.toolCalls;
  renderPanelStats(data.events, calls, list.length);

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

  renderToolRows(tools, data.incomplete);
  const ctxPairs = list.map((a) => [a, tokens[a.source]]).filter(([, t]) => t && (t.used != null || t.pct != null || t.window));
  renderContextRows(ctxPairs, usage, list.length);
  renderText(data.texts, data.captureText);
}

function renderMini() {
  setPanelText(miniRate, rate.toFixed(1));
  miniRate.style.fontVariantNumeric = "tabular-nums";
  miniRate.style.display = "inline-block";
  miniRate.style.minWidth = "4ch";
  miniRate.style.textAlign = "right";
  drawSpark(miniSpark, series, "#ffffff", { height: 26 });
  if (!miniDotPool) {
    miniDotPool = Array.from({ length: 6 }, () => {
      const dot = document.createElement("span"); dot.className = "dot"; miniDots.appendChild(dot); return dot;
    });
  }
  const lit = TDLogic.activeSources(sources, UI.lightsWindowSec * 1000).slice(0, 6);
  miniDotPool.forEach((dot, i) => {
    const active = Boolean(lit[i]);
    const opacity = active ? "1" : "0";
    if (dot.style.opacity !== opacity) dot.style.opacity = opacity;
    if (active) {
      const color = safeColor(colorOf(lit[i].source));
      if (dot.style.background !== color) dot.style.background = color;
    }
  });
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

