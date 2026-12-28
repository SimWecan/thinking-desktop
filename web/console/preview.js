/**
 * console/preview.js — 桌面圆环实时预览（拖拽定位、滚轮缩放、方向键微调、预设与多屏策略）
 */
"use strict";

const STAGE = $("prevStage"), HANDLE = $("ringHandle"), PREV = $("prevHalo"), FIT = $("prevFit");
const DEFAULT_RING = { x: 0.5, y: 0.5, scale: 0.30 };
let ring = { ...DEFAULT_RING };
let ringSaveTimer = 0;
let previewScale = 1;

const DESKTOP = (() => {
  const w = Math.round((window.screen && screen.width) || 0);
  const h = Math.round((window.screen && screen.height) || 0);
  return w >= 640 && h >= 400 ? { w, h } : { w: 1512, h: 982 };
})();
STAGE.style.aspectRatio = `${DESKTOP.w} / ${DESKTOP.h}`;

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
  const desk = $("ringDesk");
  if (desk) desk.textContent = t("deskMeta", { w: DESKTOP.w, h: DESKTOP.h, p: Math.round(previewScale * 100) });
  ringLayout();
}

function ringLayout() {
  const w = STAGE.clientWidth, h = STAGE.clientHeight;
  if (!w || !h) return;
  const r = TDRing.pixelRadius(w, h, ring);
  HANDLE.style.width = HANDLE.style.height = r * 2 + "px";
  HANDLE.style.left = ring.x * 100 + "%";
  HANDLE.style.top = ring.y * 100 + "%";
  $("ringMeta").textContent = `x ${ring.x.toFixed(2)} · y ${ring.y.toFixed(2)} · ${ring.scale.toFixed(2)}×`;
  const warn = $("ringWarn");
  if (warn) {
    const ro = (TDRing.pixelRadius(DESKTOP.w, DESKTOP.h, ring) + bandPx()) * previewScale;
    const cx = ring.x * w, cy = ring.y * h;
    const cut = [];
    if (cx - ro < -1) cut.push(t("edgeL"));
    if (cx + ro > w + 1) cut.push(t("edgeR"));
    if (cy - ro < -1) cut.push(t("edgeU"));
    if (cy + ro > h + 1) cut.push(t("edgeD"));
    warn.textContent = cut.length ? t("cutWarn", { edges: cut.join(LANG === "en" ? ", " : "、") }) : "";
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

let drag = null;
STAGE.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || !overRing(e)) return;
  const rect = STAGE.getBoundingClientRect();
  drag = { dx: e.clientX - (rect.left + ring.x * rect.width), dy: e.clientY - (rect.top + ring.y * rect.height), id: e.pointerId };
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
  const rect = STAGE.getBoundingClientRect();
  ring = TDRing.clampRing({
    ...ring,
    x: (e.clientX - drag.dx - rect.left) / (rect.width || 1),
    y: (e.clientY - drag.dy - rect.top) / (rect.height || 1),
  });
  applyRing(true);
});
function endDrag() {
  if (!drag) return;
  drag = null;
  STAGE.style.cursor = "grab";
  setRingInteraction("hover");
  applyRing(true, true);
}
STAGE.addEventListener("pointerup", endDrag);
STAGE.addEventListener("pointercancel", endDrag);
STAGE.addEventListener("lostpointercapture", endDrag);
STAGE.addEventListener("pointerleave", () => { if (!drag) setRingInteraction("idle"); });

STAGE.addEventListener("dblclick", (e) => {
  ring = { ...ring, ...TDRing.fromMove(STAGE.getBoundingClientRect(), e.clientX, e.clientY) };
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
  applyRing(true, e.key === "Home" || e.key === "0");
  setRingInteraction("keyboard");
  clearTimeout(ringHintTimer);
  ringHintTimer = setTimeout(() => setRingInteraction("idle"), 700);
});

$("ringReset").onclick = () => { ring = { ...DEFAULT_RING }; applyRing(true, true); STAGE.focus({ preventScroll: true }); };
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
