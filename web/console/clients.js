/**
 * console/clients.js — 客户端绑定表、动图上传、专业 HSV 调色盘与本机目录浏览器（支持隐藏目录）
 */
"use strict";

const PRESET_CLIENTS = [
  ["chatgpt-desktop", "ChatGPT"], ["claude-desktop", "Claude"], ["gemini-desktop", "Gemini"],
  ["antigravity", "Antigravity"], ["deepseek-harness", "DeepSeek Harness"], ["kimi-desktop", "Kimi"],
  ["codex", "Codex"], ["anthropic", "Claude Code"], ["mimo-desktop", "MiMo"],
  ["glm-desktop", "智谱清言 / GLM"], ["grok-desktop", "Grok"], ["doubao-desktop", "豆包"],
  ["cursor", "Cursor"], ["cline", "Cline"], ["ollama", "Ollama"],
  ["workbody", "Workbody"], ["qwen-desktop", "Qwen"],
];
const CUSTOM_COLORS = { workbody: "#22C55E", "qwen-desktop": "#6D5DF6", "doubao-desktop": "#22D3EE" };
let bindCache = [];
let bindRequest = 0;

const bindNote = (msg) => {
  if (!msg) return;
  $("restartMsg").textContent = msg;
  setTimeout(() => { if ($("restartMsg").textContent === msg) $("restartMsg").textContent = ""; }, 3200);
};

function notifyClientsChanged(opts = { rescan: true }) {
  if (typeof window.onClientsChanged === "function") {
    try { window.onClientsChanged(opts); } catch {}
  }
}

async function agentsPost(body, url = "/agents") {
  const payload = JSON.stringify(body);
  const send = () => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: payload });
  let r = await send();
  if (r.status === 403) {
    await fetch("/console", { cache: "no-store" });
    r = await send();
  }
  if (!r.ok) throw new Error("HTTP " + r.status);
  const d = await r.json();
  if (d.pathOk === false) bindNote(t("pathMissing"));
  return d;
}

async function renderBinds() {
  const box = $("bindList");
  if (box.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return;
  const request = ++bindRequest;
  try {
    const [s, tc] = await Promise.all([
      fetch("/agents", { cache: "no-store" }).then((r) => r.json()),
      fetch("/tools/config", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    if (request !== bindRequest) return;
    bindCache = s.agents;
    const shown = s.agents.filter((a) => a.enabled || a.custom);
    const bound = new Set(shown.map((a) => a.source));
    const candMap = new Map();
    for (const [k, n] of PRESET_CLIENTS) if (!bound.has(k)) candMap.set(k, n);
    for (const a of s.agents) if (!a.custom && !bound.has(a.source) && !candMap.has(a.source)) candMap.set(a.source, a.name || a.source);
    box.innerHTML = "";
    for (const a of shown) box.appendChild(bindRow(a));
    box.appendChild(emptyRow([...candMap.entries()]));

    const unregBox = $("unregPlugins");
    const unreg = (tc && Array.isArray(tc.unregisteredPlugins)) ? tc.unregisteredPlugins : [];
    if (unregBox) {
      if (!unreg.length) {
        unregBox.style.display = "none";
        unregBox.innerHTML = "";
      } else {
        unregBox.style.display = "flex";
        unregBox.innerHTML = `<span style="color:#7dd3fc;font-size:11px">${escHtml(t("unregFound"))}</span>`;
        for (const p of unreg) {
          const btn = document.createElement("button");
          btn.className = "btn ghost";
          btn.style.cssText = "padding:2px 9px;font-size:10px;border-color:rgba(56,189,248,.45)";
          btn.textContent = `${p.source} · ${t("quickBind")}`;
          btn.onclick = async () => {
            await agentsPost({ action: "register", source: p.source });
            bindNote(`${p.source} ${t("saved")}`);
            await renderBinds();
            notifyClientsChanged({ rescan: true });
          };
          unregBox.appendChild(btn);
        }
      }
    }
  } catch (e) {
    if (request !== bindRequest) return;
    box.innerHTML = `<div class="note" style="padding:10px">${escHtml(t("loadFailed", { e: e.message }))}</div>`;
  }
}

// 编辑时列表可能已被定时刷新。按来源更新当前行，并忽略上传前发出的旧查询。
function applyUploadedIcon(source, { iconUrl, iconCrop }) {
  const agent = bindCache.find((a) => a.source === source);
  const row = Array.from($("bindList").children).find((el) => el.dataset.source === source);
  if (!row || !agent) return renderBinds();
  ++bindRequest;
  Object.assign(agent, { iconUrl, iconCrop });
  const img = row.querySelector(".icon-prev img");
  TDIcon.apply(img, iconCrop);
  img.src = iconUrl;
}

function bindRow(a) {
  const row = document.createElement("div");
  row.className = "bind-row";
  row.dataset.source = a.source;
  const iconSrc = a.iconUrl || `/icon/${encodeURIComponent(a.icon || a.source)}.png`;
  const color = safeColor(a.color || "#fff");
  row.innerHTML =
    `<span class="bind-cell" title="${escHtml(a.name)}">${escHtml(a.name)}${a.custom ? "" : `<span class="hex">${a.installed ? "" : escHtml(t("notInstalled"))}</span>`}</span>` +
    `<span class="bind-cell">` +
      `<span class="icon-prev"><img src="${escHtml(iconSrc)}" alt=""></span>` +
      `<button class="mini" data-act="icon">${escHtml(t("importGif"))}</button>` +
      `<input type="file" accept="image/png,image/gif,image/webp,image/jpeg" hidden>` +
    `</span>` +
    `<span class="bind-cell">` +
      `<input type="text" value="${escHtml(a.path || "")}" placeholder="${escHtml(t("defaultPath"))}">` +
      `<button class="mini" data-act="browse">${escHtml(t("browse"))}</button>` +
    `</span>` +
    `<span class="bind-cell">` +
      `<button class="swatch" data-act="color" aria-label="${escHtml(t("particleColor"))}" style="background:${color}"></button>` +
      `<button class="mini hex" data-act="hex">${escHtml((a.color || "").toUpperCase())}</button>` +
    `</span>` +
    `<label class="bind-cap" title="${escHtml(t("bindTextTip"))}"><input type="checkbox" data-act="cap" ${a.captureText ? "checked" : ""}><span>${escHtml(t("bindText"))}</span></label>` +
    `<button class="mini" data-act="del" title="${escHtml(a.custom ? t("remove") : t("disable"))}">${a.custom ? "−" : "◻"}</button>`;

  TDIcon.apply(row.querySelector(".icon-prev img"), a.iconCrop);
  const path = row.querySelector("input[type=text]");
  path.onchange = async () => {
    await agentsPost({ source: a.source, path: path.value.trim() });
    bindNote(path.value.trim() ? t("folderSaved") : t("pathReset"));
    await renderBinds();
    notifyClientsChanged({ rescan: true });
  };
  row.querySelector('[data-act="browse"]').onclick = () => openFs(a, path);
  row.querySelector('[data-act="color"]').onclick = (e) => openPalette(a, e.currentTarget);
  row.querySelector('[data-act="hex"]').onclick = (e) => openPalette(a, e.currentTarget);
  row.querySelector('[data-act="cap"]').onchange = async (e) => {
    await agentsPost({ source: a.source, enabled: true, captureText: e.target.checked });
    await renderBinds();
    notifyClientsChanged({ rescan: false });
  };
  row.querySelector('[data-act="del"]').onclick = async () => {
    if (a.custom) {
      if (!confirm(t("confirmDelete", { name: a.name }))) return;
      await agentsPost({ action: "remove", source: a.source });
    } else {
      await agentsPost({ source: a.source, enabled: false });
    }
    await renderBinds();
    notifyClientsChanged({ rescan: true });
  };
  const file = row.querySelector('input[type="file"]');
  row.querySelector('[data-act="icon"]').onclick = () => file.click();
  file.onchange = () => {
    const f = file.files && file.files[0];
    file.value = "";
    if (!f) return;
    if (f.size > 8 * 1024 * 1024) { bindNote(t("gifTooBig")); return; }
    openIconEditor(a, f);
  };
  return row;
}

function emptyRow(candidates) {
  const row = document.createElement("div");
  row.className = "bind-row empty";
  row.innerHTML =
    `<span class="bind-cell"><select><option value="">${escHtml(t("chooseClient"))}</option>` +
      candidates.map(([k, n]) => `<option value="${escHtml(k)}">${escHtml(n)}</option>`).join("") +
      `<option value="__custom__">${escHtml(t("customEllipsis"))}</option></select></span>` +
    `<span class="bind-cell"><span class="icon-prev empty">—</span></span>` +
    `<span class="bind-cell"><input type="text" placeholder="${escHtml(t("pickClientFirst"))}" disabled></span>` +
    `<span class="bind-cell"><span class="swatch" style="background:transparent;border-style:dashed"></span></span>` +
    `<span></span>` +
    `<span></span>`;
  const sel = row.querySelector("select");
  sel.onchange = async () => {
    const v = sel.value;
    if (!v) return;
    const label = (PRESET_CLIENTS.find(([k]) => k === v) || [, v])[1];
    if (v === "__custom__") {
      const name = prompt(t("customName"));
      if (!name || !name.trim()) { sel.value = ""; return; }
      await agentsPost({ action: "create", name: name.trim() });
    } else if (bindCache.some((a) => a.source === v)) {
      // 隐私默认：首次绑定仅启用状态/活动度采集，正文采集需用户在行内显式勾选
      await agentsPost({ source: v, enabled: true, captureText: false });
    } else {
      await agentsPost({ action: "create", name: label, color: CUSTOM_COLORS[v] || "#8B5CF6" });
    }
    await renderBinds();
    notifyClientsChanged({ rescan: true });
  };
  return row;
}

// ---------- 调色盘 ----------
let pal = { h: 265, s: 0.62, v: 0.96, target: null, btn: null };
const PAL_PRO = ["#1E3A8A","#2563EB","#3B82F6","#06B6D4","#10B981","#22C55E","#EAB308","#F97316","#EF4444","#EC4899","#8B5CF6","#A855F7","#6366F1","#0EA5E9","#14B8A6","#84CC16","#F59E0B","#D97757","#FFFFFF","#9CA3AF"];
const hsvToRgb = (h, s, v) => TDColor.hsvToRgb(h, s, v);
const rgbHex = (rgb) => TDColor.rgbToHex(rgb);
const hexToHsv = (hex) => TDColor.hexToHsv(hex);

function drawPalette(typing = false) {
  const cv = $("svCanvas"), x = cv.getContext("2d");
  const w = cv.width, h = cv.height;
  x.fillStyle = `hsl(${pal.h},100%,50%)`; x.fillRect(0, 0, w, h);
  const gw = x.createLinearGradient(0, 0, w, 0); gw.addColorStop(0, "rgba(255,255,255,1)"); gw.addColorStop(1, "rgba(255,255,255,0)");
  x.fillStyle = gw; x.fillRect(0, 0, w, h);
  const gh = x.createLinearGradient(0, 0, 0, h); gh.addColorStop(0, "rgba(0,0,0,0)"); gh.addColorStop(1, "rgba(0,0,0,1)");
  x.fillStyle = gh; x.fillRect(0, 0, w, h);
  const px = pal.s * w, py = (1 - pal.v) * h;
  x.strokeStyle = "#000"; x.lineWidth = 2; x.beginPath(); x.arc(px, py, 5, 0, Math.PI * 2); x.stroke();
  x.strokeStyle = "#fff"; x.lineWidth = 1; x.beginPath(); x.arc(px, py, 5, 0, Math.PI * 2); x.stroke();
  const hex = rgbHex(hsvToRgb(pal.h, pal.s, pal.v));
  if (!typing) $("palHex").value = hex;
  $("palHex").setAttribute("aria-invalid", "false");
  $("palError").textContent = "";
  $("palOk").disabled = false;
  $("palPreview").style.background = hex;
  $("hueSlider").value = pal.h;
}

function openPalette(agent, btn) {
  pal.target = agent; pal.btn = btn;
  const hsv = hexToHsv(agent.color) || { h: 265, s: .62, v: .96 };
  pal = { ...pal, ...hsv };
  $("palTarget").textContent = agent.name;
  const sw = $("palSwatches");
  sw.innerHTML = "";
  for (const c of PAL_PRO) {
    const i = document.createElement("i");
    i.style.background = c; i.title = c;
    i.onclick = () => { const h2 = hexToHsv(c); if (h2) { pal = { ...pal, ...h2 }; drawPalette(); } };
    sw.appendChild(i);
  }
  drawPalette();
  $("palettePop").classList.add("show");
  $("palHex").focus();
  $("palHex").select();
}

function bindPaletteEvents() {
  const cv = $("svCanvas");
  const pick = (e) => {
    const r = cv.getBoundingClientRect();
    pal.s = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    pal.v = Math.max(0, Math.min(1, 1 - (e.clientY - r.top) / r.height));
    drawPalette();
  };
  let drag = false;
  cv.addEventListener("pointerdown", (e) => { drag = true; cv.setPointerCapture(e.pointerId); pick(e); });
  cv.addEventListener("pointermove", (e) => { if (drag) pick(e); });
  cv.addEventListener("pointerup", () => { drag = false; });
  $("hueSlider").oninput = (e) => { pal.h = Number(e.target.value); drawPalette(); };
  const input = $("palHex");
  input.oninput = () => {
    const hsv = hexToHsv(input.value);
    if (!hsv) {
      input.setAttribute("aria-invalid", "true");
      $("palError").textContent = t("hexError");
      $("palOk").disabled = true;
      return;
    }
    pal = { ...pal, ...hsv };
    drawPalette(true); // 三位简写也合法，输入到第三位时不要改写光标后的内容
  };
  input.onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter") $("palOk").click();
    if (e.key === "Escape") $("palCancel").click();
  };
  $("palCancel").onclick = () => {
    $("palettePop").classList.remove("show");
    pal.btn?.focus();
  };
  $("palOk").onclick = async () => {
    const hex = TDColor.normalizeHex(input.value);
    if (!hex || !pal.target) return;
    const target = pal.target;
    $("palOk").disabled = true;
    try {
      await agentsPost({ source: target.source, color: hex });
      if (pal.target === target) $("palettePop").classList.remove("show");
      await renderBinds();
      notifyClientsChanged({ rescan: false });
    } catch {
      $("palError").textContent = t("saveFailed");
      $("palOk").disabled = false;
    }
  };
}

// ---------- 文件夹浏览 ----------
let fsState = { path: "~", agent: null, input: null, parent: null };
async function fsLoad(path) {
  const showHidden = $("fsHidden")?.checked ? "&hidden=1" : "";
  const r = await fetch("/fs?path=" + encodeURIComponent(path) + showHidden, { cache: "no-store" });
  if (!r.ok) { $("fsPath").textContent = t("cannotRead", { p: path }); return; }
  const d = await r.json();
  fsState.path = d.path;
  $("fsPath").textContent = d.path;
  const list = $("fsList");
  list.innerHTML = "";
  for (const dir of d.dirs) {
    const el = document.createElement("div");
    el.textContent = "▸ " + dir.name;
    el.onclick = () => fsLoad(dir.path);
    list.appendChild(el);
  }
  if (!d.dirs.length) list.innerHTML = `<div style="color:var(--faint);cursor:default">${escHtml(t("emptyFolder"))}</div>`;
  fsState.parent = d.parent;
}

function openFs(agent, input) {
  fsState.agent = agent; fsState.input = input;
  $("fsPop").classList.add("show");
  fsLoad(prompt(t("browseFrom"), agent.path || "~") || "~");
}

function bindFsEvents() {
  $("fsCancel").onclick = () => $("fsPop").classList.remove("show");
  $("fsUp").onclick = () => { if (fsState.parent) fsLoad(fsState.parent); };
  $("fsHidden")?.addEventListener("change", () => fsLoad(fsState.path || "~"));
  $("fsPick").onclick = async () => {
    $("fsPop").classList.remove("show");
    if (!fsState.agent || !fsState.input) return;
    fsState.input.value = fsState.path;
    await agentsPost({ source: fsState.agent.source, path: fsState.path });
    bindNote(t("folderSaved"));
    await renderBinds();
    notifyClientsChanged({ rescan: true });
  };
}

bindPaletteEvents();
bindFsEvents();
