/**
 * console/preview.js — 桌面圆环实时预览（拖拽定位、滚轮缩放、方向键微调、预设与多屏策略）
 * 拖拽阶段 1:1 跟踪，释放阶段做阈值内磁吸；装饰性归位在减少动态下即时完成。
 */
"use strict";

const STAGE = $("prevStage"), HANDLE = $("ringHandle"), PREV = $("prevHalo"), FIT = $("prevFit");
const DEFAULT_RING = { x: 0.5, y: 0.5, scale: 0.30 };
let ring = { ...DEFAULT_RING };
let ringSaveTimer = 0, handleSettleTimer = 0;
let previewScale = 1;

const DESKTOP = (() => {
  const w = Math.round((window.screen && screen.width) || 0);
  const h = Math.round((window.screen && screen.height) || 0);
  return w >= 640 && h >= 400 ? { w, h } : { w: 1512, h: 982 };
})();
STAGE.style.aspectRatio = `${DESKTOP.w} / ${DESKTOP.h}`;

function setPreviewText(node, text) {
  const value = String(text);
  if (node && node.textContent !== value) node.textContent = value;
}
function prefersReducedMotion() {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

let bandCache = 0;
function bandPx() {
  if (bandCache) return bandCache;
  try {
    const g = PREV.contentWindow && PREV.contentWindow.__tdGeomGet && PREV.contentWindow.__tdGeomGet();
    if (g && g.RO > g.R) return (bandCache = g.RO - g.R);
  } catch (e) {}
  return TDRing.band(DESKTOP.w, DESKTOP.h);
}

function fitPreview() {
  const w = STAGE.clientWidth, h = STAGE.clientHeight;
  if (!w || !h) return;
  FIT.style.width = DESKTOP.w + "px";
  FIT.style.height = DESKTOP.h + "px";
  PREV.style.width = DESKTOP.w + "px";
  PREV.style.height = DESKTOP.h + "px";
  previewScale = Math.min(w / DESKTOP.w, h / DESKTOP.h);
  FIT.style.transform = `scale(${previewScale})`;
  setPreviewText($("ringDesk"), t("deskMeta", { w: DESKTOP.w, h: DESKTOP.h, p: Math.round(previewScale * 100) }));
  ringLayout();
}

function ringLayout() {
  const w = STAGE.clientWidth, h = STAGE.clientHeight;
  if (!w || !h) return;
  const r = TDRing.pixelRadius(w, h, ring), diameter = r * 2 + "px";
  if (HANDLE.style.width !== diameter) HANDLE.style.width = diameter;
  if (HANDLE.style.height !== diameter) HANDLE.style.height = diameter;
  if (HANDLE.style.left !== "0px") HANDLE.style.left = "0px";
  if (HANDLE.style.top !== "0px") HANDLE.style.top = "0px";
  // left/top 固定为 0，移动只改 transform，避免 pointermove 触发布局计算。
  const transform = `translate3d(${(ring.x * w - r).toFixed(2)}px, ${(ring.y * h - r).toFixed(2)}px, 0)`;
  if (HANDLE.style.transform !== transform) HANDLE.style.transform = transform;
  setPreviewText($("ringMeta"), `x ${ring.x.toFixed(2)} · y ${ring.y.toFixed(2)} · ${ring.scale.toFixed(2)}×`);
  const warn = $("ringWarn");
  if (warn) {
    const ro = (TDRing.pixelRadius(DESKTOP.w, DESKTOP.h, ring) + bandPx()) * previewScale;
    const cx = ring.x * w, cy = ring.y * h;
    const cut = [];
    if (cx - ro < -1) cut.push(t("edgeL"));
    if (cx + ro > w + 1) cut.push(t("edgeR"));
    if (cy - ro < -1) cut.push(t("edgeU"));
    if (cy + ro > h + 1) cut.push(t("edgeD"));
    setPreviewText(warn, cut.length ? t("cutWarn", { edges: cut.join(LANG === "en" ? ", " : "、") }) : "");
  }
}

let ringSentAt = 0, ringSendTimer = 0;
function postRing() {
  ringSentAt = performance.now();
  try { if (PREV.contentWindow) PREV.contentWindow.postMessage({ td: "ring", ring }, TD_ORIGIN); } catch (e) {}
}
function sendRing(immediate) {
  if (immediate) { clearTimeout(ringSendTimer); ringSendTimer = 0; postRing(); return; }
  const wait = 33 - (performance.now() - ringSentAt);
  if (wait <= 0) { postRing(); return; }
  if (!ringSendTimer) ringSendTimer = setTimeout(() => { ringSendTimer = 0; postRing(); }, wait);
}
function applyRing(save, immediate) {
  sendRing(immediate);
  ringLayout();
  if (save) {
    clearTimeout(ringSaveTimer);
    ringSaveTimer = setTimeout(saveRing, 400);
  }
}
async function saveRing() {
  try {
    const r = await fetch("/ui", { method: "POST", body: JSON.stringify({ ring }) });
    if (!r.ok) throw new Error(String(r.status));
    $("ringSaved").textContent = t("saved");
    setTimeout(() => { $("ringSaved").textContent = ""; }, 1200);
  } catch (e) { $("ringSaved").textContent = t("saveFailed"); }
}

function ringHitRadius() { return (TDRing.pixelRadius(DESKTOP.w, DESKTOP.h, ring) + bandPx()) * previewScale; }
function overRing(ev) {
  const rect = STAGE.getBoundingClientRect();
  const cx = rect.left + ring.x * rect.width, cy = rect.top + ring.y * rect.height;
  return Math.hypot(ev.clientX - cx, ev.clientY - cy) <= ringHitRadius() + 16;
}

let ringHintTimer = 0;
function setRingInteraction(state) {
  STAGE.dataset.interaction = state;
  HANDLE.classList.toggle("is-dragging", state === "dragging");
  const hint = $("ringDragHint");
  if (hint) hint.textContent = t(state === "dragging" ? "ringDragging" : state === "keyboard" ? "ringKeyboard" : "ringDragHint");
}

function magneticSnap(value, anchors = [0.25, 0.5, 0.75], threshold = 0.012) {
  let nearest = null, distance = Infinity;
  for (const anchor of anchors) {
    const candidate = Math.abs(value - anchor);
    if (candidate < distance) { nearest = anchor; distance = candidate; }
  }
  return nearest !== null && distance <= threshold ? nearest : value;
}
function magneticRingPosition(value) {
  return TDRing.clampRing({ ...value, x: magneticSnap(value.x), y: magneticSnap(value.y) });
}
function settleRing(value) {
  clearTimeout(handleSettleTimer);
  ring = magneticRingPosition(value);
  if (prefersReducedMotion()) {
    HANDLE.classList.remove("is-settling");
  } else {
    HANDLE.classList.add("is-settling");
  }
  applyRing(true, true);
  handleSettleTimer = setTimeout(() => HANDLE.classList.remove("is-settling"), 240);
}

let drag = null;
STAGE.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || !overRing(e)) return;
  const rect = STAGE.getBoundingClientRect();
  clearTimeout(handleSettleTimer);
  HANDLE.classList.remove("is-settling");
  drag = {
    dx: e.clientX - (rect.left + ring.x * rect.width),
    dy: e.clientY - (rect.top + ring.y * rect.height),
    id: e.pointerId, start: { ...ring },
  };
  try { STAGE.setPointerCapture(e.pointerId); } catch (err) {}
  STAGE.style.cursor = "grabbing";
  setRingInteraction("dragging");
  try { STAGE.focus({ preventScroll: true }); } catch (err) {}
  e.preventDefault();
});
STAGE.addEventListener("pointermove", (e) => {
  if (!drag) {
    const hover = overRing(e);
    STAGE.style.cursor = hover ? "grab" : "default";
    setRingInteraction(hover ? "hover" : "idle");
    return;
  }
  if (e.pointerId !== drag.id) return;
  const rect = STAGE.getBoundingClientRect();
  ring = TDRing.clampRing({
    ...ring,
    x: (e.clientX - drag.dx - rect.left) / (rect.width || 1),
    y: (e.clientY - drag.dy - rect.top) / (rect.height || 1),
  });
  applyRing(true);
});
function endDrag(event) {
  if (!drag) return;
  const cancelled = event?.type === "pointercancel";
  ring = cancelled ? { ...drag.start } : magneticRingPosition(ring);
  drag = null;
  STAGE.style.cursor = "grab";
  setRingInteraction("hover");
  if (cancelled || prefersReducedMotion()) {
    clearTimeout(handleSettleTimer);
    HANDLE.classList.remove("is-settling");
    applyRing(true, true);
  } else {
    settleRing(ring);
  }
}
STAGE.addEventListener("pointerup", endDrag);
STAGE.addEventListener("pointercancel", endDrag);
STAGE.addEventListener("lostpointercapture", endDrag);
STAGE.addEventListener("pointerleave", () => { if (!drag) setRingInteraction("idle"); });

STAGE.addEventListener("dblclick", (e) => {
  ring = { ...ring, ...TDRing.fromMove(STAGE.getBoundingClientRect(), e.clientX, e.clientY) };
  HANDLE.classList.remove("is-settling");
  applyRing(true, true);
});
STAGE.addEventListener("wheel", (e) => {
  e.preventDefault();
  const k = e.altKey ? 0.0004 : e.shiftKey ? 0.0005 : 0.0015;
  ring = TDRing.clampRing({ ...ring, scale: ring.scale * Math.exp(-e.deltaY * k) });
  applyRing(true);
}, { passive: false });
STAGE.addEventListener("keydown", (e) => {
  const fine = e.altKey, coarse = e.shiftKey;
  const step = fine ? 0.001 : coarse ? 0.02 : 0.004;
  const zmul = fine ? 1.005 : coarse ? 1.15 : 1.06;
  let next = { ...ring }, handled = true;
  switch (e.key) {
    case "ArrowLeft": next.x -= step; break;
    case "ArrowRight": next.x += step; break;
    case "ArrowUp": next.y -= step; break;
    case "ArrowDown": next.y += step; break;
    case "+": case "=": next.scale *= zmul; break;
    case "-": case "_": next.scale /= zmul; break;
    case "0": case "Home": next = { ...DEFAULT_RING }; break;
    default: handled = false;
  }
  if (!handled) return;
  e.preventDefault();
  ring = TDRing.clampRing(next);
  HANDLE.classList.remove("is-settling");
  applyRing(true, e.key === "Home" || e.key === "0");
  setRingInteraction("keyboard");
  clearTimeout(ringHintTimer);
  ringHintTimer = setTimeout(() => setRingInteraction("idle"), 700);
});

$("ringReset").onclick = () => {
  ring = { ...DEFAULT_RING };
  HANDLE.classList.remove("is-settling");
  applyRing(true, true);
  STAGE.focus({ preventScroll: true });
};
$("ringTextMode").onchange = async (e) => {
  try {
    await fetch("/ui", { method: "POST", body: JSON.stringify({ ringText: e.target.value }) });
    $("ringSaved").textContent = t("textSwitched");
    setTimeout(() => { $("ringSaved").textContent = ""; }, 1500);
  } catch (err) { $("ringSaved").textContent = t("saveFailed"); }
};
$("visualPreset").onchange = async (e) => {
  try {
    await fetch("/ui", { method: "POST", body: JSON.stringify({ visualPreset: e.target.value }) });
    $("ringSaved").textContent = t("saved");
    setTimeout(() => { $("ringSaved").textContent = ""; }, 1500);
  } catch { $("ringSaved").textContent = t("saveFailed"); }
};
$("displayMode").onchange = async (e) => {
  try {
    await fetch("/ui", { method: "POST", body: JSON.stringify({ displayMode: e.target.value }) });
    $("ringSaved").textContent = t("saved");
    setTimeout(() => { $("ringSaved").textContent = ""; }, 1500);
  } catch { $("ringSaved").textContent = t("saveFailed"); }
};

PREV.addEventListener("load", () => { fitPreview(); applyRing(false, true); });
if (window.ResizeObserver) new ResizeObserver(fitPreview).observe(STAGE);
fitPreview();
setTimeout(() => applyRing(false, true), 800);
