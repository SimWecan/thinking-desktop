/**
 * tray/main.js — 托盘编排：形态切换 / 宿主高度上报 / 自检截图 / 1.5s 轮询
 * 依赖运行时：build（icons.js）
 */
"use strict";
const tray = document.getElementById("tray");
const composite = document.getElementById("composite");
const icons = new Map();
let expanded = new URLSearchParams(location.search).has("expanded");   // ?expanded=1 供浏览器预览/自检
let view = "all", agents = [];

async function select(agent) {
  const previous = view;
  view = agent;
  composite.setAttribute("aria-busy", "true");
  try {
    const response = await fetch("/view", { method: "POST", body: JSON.stringify({ agent }) });
    if (!response.ok) throw new Error("HTTP " + response.status);
  } catch (error) {
    view = previous;
    fetch("/debug", { method: "POST", body: JSON.stringify({ client: "tray", pageError: "view: " + error.message }) }).catch(() => {});
  } finally {
    composite.removeAttribute("aria-busy");
    build();
  }
}

let reportTimer = 0, lastReportedHeight = 0;
function reportHeight() {
  clearTimeout(reportTimer);
  reportTimer = setTimeout(() => {
    const el = document.getElementById("tray");
    const h = Math.ceil(el.getBoundingClientRect().height) + 2;
    if (h === lastReportedHeight && document.documentElement.style.height === h + "px") return;
    lastReportedHeight = h;
    document.documentElement.style.height = h + "px";
    document.body.style.height = h + "px";
    const msg = { height: h };
    try { window.webkit?.messageHandlers?.tray?.postMessage(msg); } catch (e) {}      // macOS 宿主
    try { window.chrome?.webview?.postMessage(msg); } catch (e) {}                    // Windows 宿主
  }, 30);
}
addEventListener("resize", reportHeight);

composite.onclick = async () => {
  if (!expanded) { expanded = true; build(); return; }   // 单击综合按钮：展开侧栏
  await select("all");                                    // 已展开时再点：回到综合形态并收回
  expanded = false;
  build();
};
composite.oncontextmenu = (e) => { e.preventDefault(); expanded = !expanded; build(); };

/** 自检：把托盘渲染成 PNG（商标图先转成 data URL，foreignObject 才能渲染） */
async function shot() {
  try {
    const el = document.getElementById("tray");
    const hidden = Array.from(el.querySelectorAll(".icon.hidden"));
    hidden.forEach((n) => n.classList.remove("hidden"));
    const rect = el.getBoundingClientRect();
    hidden.forEach((n) => n.classList.add("hidden"));
    if (!rect.width || !rect.height) return null;

    const liveIcons = Array.from(el.querySelectorAll(".icon"));
    const liveColors = liveIcons.map((n) => getComputedStyle(n).color);
    const clone = el.cloneNode(true);
    clone.querySelectorAll(".icon.hidden").forEach((n) => n.classList.remove("hidden"));   // 自检时全部展开
    clone.querySelectorAll(".icon").forEach((n, i) => { if (liveColors[i]) n.style.color = liveColors[i]; });

    // 图片转 data URL（SVG 图片渲染不允许外链）
    const liveImgs = Array.from(el.querySelectorAll("img"));
    const cloneImgs = Array.from(clone.querySelectorAll("img"));
    for (let i = 0; i < liveImgs.length; i++) {
      const src = liveImgs[i];
      try {
        const cv = document.createElement("canvas");
        cv.width = src.naturalWidth || 128;
        cv.height = src.naturalHeight || 128;
        cv.getContext("2d").drawImage(src, 0, 0);
        cloneImgs[i].src = cv.toDataURL("image/png");
      } catch { cloneImgs[i].remove(); }
    }

    // 外链 Token / 组件样式也必须进入自检 SVG；@import 递归展开，避免 SVG 外链失效。
    const readRules = (sheet) => Array.from(sheet.cssRules || [])
      .map((rule) => rule.styleSheet ? readRules(rule.styleSheet) : rule.cssText).join("\n");
    const css = Array.from(document.styleSheets).map((sheet) => {
      try { return readRules(sheet); } catch { return ""; }
    }).join("\n");
    const html = new XMLSerializer().serializeToString(clone);
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${rect.width}" height="${rect.height}">` +
      `<foreignObject x="0" y="0" width="${rect.width}" height="${rect.height}">` +
      `<div xmlns="http://www.w3.org/1999/xhtml" style="width:${rect.width}px;box-sizing:border-box"><style>${css}</style>${html}</div>` +
      `</foreignObject></svg>`;
    const img = new Image();
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = () => rej(new Error("render failed"));
      img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    });
    const cv = document.createElement("canvas");
    cv.width = Math.round(rect.width * 2);
    cv.height = Math.round(rect.height * 2);
    const x = cv.getContext("2d");
    x.fillStyle = "#0a0c11";
    x.fillRect(0, 0, cv.width, cv.height);
    x.drawImage(img, 0, 0, cv.width, cv.height);
    return cv.toDataURL("image/png");
  } catch (e) { return null; }
}

let lastShotOk = null, pollN = 0, lastDebugKey = "", lastDebugAt = 0, pollId = 0;
addEventListener("error", (e) => {
  fetch("/debug", { method: "POST", body: JSON.stringify({ client: "tray", pageError: String(e.message || e.error), src: (e.filename || "") + ":" + e.lineno }) }).catch(() => {});
});

let pollRunning = false, pollAgain = false, pollForceAgain = false;
async function poll(force = false) {
  // 托盘被宿主隐藏（非 Finder 前台 / 窗口不可见）时降频跳过，恢复可见立即刷新
  if (!force && document.hidden && pollN > 0 && pollN % 6 !== 0) { pollN++; return; }
  // 单飞：慢请求期间只记一次尾随补跑，避免并发请求互相作废或成倍占用端口。
  if (pollRunning) {
    pollAgain = true;
    pollForceAgain = pollForceAgain || force;
    return;
  }
  pollRunning = true;
  let nextForce = force, rounds = 0;
  try {
    do {
      pollAgain = false;
      const runForce = nextForce || pollForceAgain;
      nextForce = false;
      pollForceAgain = false;
      await pollOnce(runForce);
      rounds++;
    } while (pollAgain && rounds < 4);
  } finally {
    pollRunning = false;
    if (pollAgain) setTimeout(() => { poll(false); }, 80);
  }
}

async function pollOnce(force = false) {
  const id = ++pollId;
  try {
    const s = await (await fetch("/agents", { cache: "no-store" })).json();
    if (id !== pollId) return;
    agents = s.agents;
    if (view !== s.view) view = s.view;
    build();
    if (s.shot) {
      const png = await shot();
      lastShotOk = !!png;
      if (png) fetch("/snapshot", { method: "POST", body: JSON.stringify({ tray: png }) }).catch(() => {});
    }
    // 动效自检遥测：getComputedStyle 会强制样式重算，仅在需要上报时采样
    pollN++;
    const motion = Array.from(icons.values()).map((el) => (el.className.match(/v-[a-z]+/) || [""])[0]);
    const dbgKey = `${agents.length}|${view}|${expanded}|${!!s.shot}|${lastShotOk}|${motion.join(",")}`;
    const now = Date.now();
    const shouldReport = !!s.shot || dbgKey !== lastDebugKey || (now - lastDebugAt >= 15000);
    if (shouldReport) {
      lastDebugKey = dbgKey;
      lastDebugAt = now;
      let anims = [], sheen = [], logoAnims = [], glyphAnims = [];
      if (s.shot || pollN % 3 === 0) {
        anims = Array.from(document.querySelectorAll(".icon.think .tilefx i, .icon.think .fx i"))
          .map((el) => getComputedStyle(el).animationName)
          .filter((n) => n && n !== "none");
        sheen = Array.from(document.querySelectorAll(".icon.think .tilefx .sheen"))
          .map((el) => getComputedStyle(el).animationName);
        // 自检：底层商标图必须静止；动态只发生在内容层（tilefx / fx 特效层）
        logoAnims = Array.from(document.querySelectorAll(".icon.think img.logo, .icon.think img.solo"))
          .map((el) => getComputedStyle(el).animationName)
          .filter((n) => n && n !== "none");
      }
      fetch("/debug", {
        method: "POST",
        body: JSON.stringify({ client: "tray", agents: agents.length, expanded, shot: !!s.shot, lastShotOk, anims, sheen, logoAnims, glyphAnims, motion }),
      }).catch(() => {});
    }
  } catch (e) {
    lastShotOk = "poll-error";
    // 轮询异常必须可见：否则页面会静默停更（曾因 build() 抛错导致托盘遥测直接停摆）
    fetch("/debug", { method: "POST", body: JSON.stringify({ client: "tray", pageError: String((e && e.stack) || e) }) }).catch(() => {});
  }
}
// Leading + trailing 窗口合并：首个外观事件立即生效，密集窗口内合并，窗口末补跑一次确保最终一致。
function createWindowCoalescer(run, options = {}) {
  const windowMs = options.windowMs ?? 120;
  const nowFn = options.nowFn || (() => Date.now());
  const setTimerFn = options.setTimerFn || ((fn, ms) => setTimeout(fn, ms));
  const clearTimerFn = options.clearTimerFn || ((id) => clearTimeout(id));
  let timer = null, pending = false, lastRunAt = -Infinity;

  const fireFromTimer = () => {
    timer = null;
    if (!pending) return;
    pending = false;
    lastRunAt = nowFn();
    run();
  };
  const arm = (delay) => {
    if (timer !== null) clearTimerFn(timer);
    timer = setTimerFn(fireFromTimer, Math.max(0, delay));
  };
  const trigger = () => {
    pending = true;
    const elapsed = nowFn() - lastRunAt;
    if (timer === null && elapsed >= windowMs) {
      pending = false;
      lastRunAt = nowFn();
      run();
      arm(windowMs);
    } else if (timer === null) {
      arm(windowMs - elapsed);
    }
  };
  trigger.flush = () => {
    if (!pending) return;
    if (timer !== null) { clearTimerFn(timer); timer = null; }
    fireFromTimer();
  };
  trigger.cancel = () => {
    if (timer !== null) clearTimerFn(timer);
    timer = null;
    pending = false;
  };
  return trigger;
}

document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(true); });
// 控制台与托盘可以位于不同宿主进程，导入后由服务通知立即刷新，保留轮询兜底。
TDRuntime.subscribe("/stream");
const scheduleAppearancePoll = createWindowCoalescer(() => { poll(true); }, { windowMs: 120 });
TDRuntime.subscribe("/agents/changes", (event) => { if (event && event.type === "appearance") scheduleAppearancePoll(); });
poll(true);
setInterval(() => poll(false), 1500);
