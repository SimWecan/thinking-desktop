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

function clientRowKey(a) {
  return JSON.stringify([
    typeof LANG !== "undefined" ? LANG : "", a.source, a.name, a.color, a.icon, a.iconUrl, a.iconCrop, a.path, a.captureText,
    a.installed, a.custom,
  ]);
}

function updateClientStatus(row, a) {
  const chips = row.querySelectorAll(".client-status-line .client-chip");
  const boundClass = a.enabled ? "client-chip bound" : "client-chip", boundText = t(a.enabled ? "clientBound" : "clientDisabled");
  const active = Boolean(a.busy || a.thinking), activeClass = active ? "client-chip active" : "client-chip", activeText = t(active ? "stWork" : "stIdle");
  if (chips[0]) {
    if (chips[0].className !== boundClass) chips[0].className = boundClass;
    if (chips[0].textContent !== boundText) chips[0].textContent = boundText;
  }
  if (chips[1]) {
    if (chips[1].className !== activeClass) chips[1].className = activeClass;
    if (chips[1].textContent !== activeText) chips[1].textContent = activeText;
  }
}

// 只移除离开列表的节点、插入新节点或移动顺序变化的节点；未变化的数据零 DOM 写入。
function syncKeyedChildren(container, desired) {
  const keep = new Set(desired);
  for (const child of Array.from(container.children)) {
    if (!keep.has(child)) child.remove();
  }
  let cursor = container.firstElementChild;
  for (const item of desired) {
    if (item !== cursor) container.insertBefore(item, cursor || null);
    cursor = item.nextSibling;
  }
}

function restoreClientFocus(box, focused) {
  if (!focused?.act) return;
  const scope = focused.source === "__add__"
    ? Array.from(box.children).find((el) => el.classList.contains("client-add"))
    : Array.from(box.querySelectorAll("[data-source]")).find((el) => el.dataset.source === focused.source);
  const target = scope && Array.from(scope.querySelectorAll("[data-act]")).find((el) => el.dataset.act === focused.act);
  if (target && document.activeElement !== target) {
    try { target.focus({ preventScroll: true }); } catch {}
  }
}

async function renderBinds({ force = false } = {}) {
  const box = $("bindList");
  const active = document.activeElement;
  if (!force && active && box.contains(active) && active.matches?.("input, select, textarea")) return;
  const request = ++bindRequest;
  box.setAttribute("aria-busy", "true");
  try {
    const [s, tc] = await Promise.all([
      fetch("/agents", { cache: "no-store" }).then((r) => {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      }),
      fetch("/tools/config", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    if (request !== bindRequest) return;
    if (!s || !Array.isArray(s.agents)) throw new Error("Invalid agents response");
    bindCache = s.agents;
    const shown = s.agents.filter((a) => a.enabled || a.custom);
    const bound = new Set(shown.map((a) => a.source));
    const candMap = new Map();
    for (const [k, n] of PRESET_CLIENTS) if (!bound.has(k)) candMap.set(k, n);
    for (const a of s.agents) if (!a.custom && !bound.has(a.source) && !candMap.has(a.source)) candMap.set(a.source, a.name || a.source);

    const openDetails = new Set(Array.from(box.querySelectorAll("details[data-client-details][open]"))
      .map((el) => el.dataset.clientDetails));
    const currentFocus = document.activeElement;
    const focused = currentFocus && box.contains(currentFocus) ? {
      source: currentFocus.closest("[data-source]")?.dataset.source || (currentFocus.closest(".client-add") ? "__add__" : ""),
      act: currentFocus.dataset.act || "",
    } : null;
    const directRows = new Map(Array.from(box.children).filter((el) => el.dataset.source)
      .map((el) => [el.dataset.source, el]));
    const desired = [];
    if (!shown.length) {
      let empty = Array.from(box.children).find((el) => el.classList.contains("client-empty-state"));
      if (!empty) {
        empty = document.createElement("div");
        empty.className = "client-state empty client-empty-state";
        empty.innerHTML = `<b>${escHtml(t("clientEmptyTitle"))}</b><span>${escHtml(t("clientEmptyBody"))}</span><button type="button" class="mini" data-act="choose">${escHtml(t("clientEmptyAction"))}</button>`;
        empty.querySelector("button").onclick = () => box.querySelector(".client-add select")?.focus();
      }
      desired.push(empty);
    }
    for (const a of shown) {
      let row = directRows.get(a.source);
      if (row && row.dataset.renderKey !== clientRowKey(a)) row = null;
      if (!row) {
        row = bindRow(a);
        if (openDetails.has(a.source)) row.querySelector("details").open = true;
      }
      updateClientStatus(row, a);
      desired.push(row);
    }
    const candidates = [...candMap.entries()];
    const candidateKey = JSON.stringify([LANG, candidates]);
    let addRow = Array.from(box.children).find((el) => el.classList.contains("client-add"));
    if (!addRow || addRow.dataset.renderKey !== candidateKey) {
      addRow = emptyRow(candidates);
      addRow.dataset.renderKey = candidateKey;
    }
    desired.push(addRow);
    syncKeyedChildren(box, desired);
    restoreClientFocus(box, focused);

    const unregBox = $("unregPlugins");
    const unreg = (tc && Array.isArray(tc.unregisteredPlugins)) ? tc.unregisteredPlugins : [];
    const unregKey = JSON.stringify([LANG, unreg.map((p) => p.source)]);
    if (unregBox && unregBox.dataset.renderKey !== unregKey) {
      unregBox.dataset.renderKey = unregKey;
      if (!unreg.length) {
        unregBox.style.display = "none";
        unregBox.replaceChildren();
      } else {
        unregBox.style.display = "flex";
        unregBox.innerHTML = `<span style="color:var(--td-status-info);font-size:11px">${escHtml(t("unregFound"))}</span>`;
        for (const p of unreg) {
          const btn = document.createElement("button");
          btn.className = "btn ghost";
          btn.style.cssText = "padding:2px 9px;font-size:10px;border-color:var(--td-status-info)";
          btn.textContent = `${p.source} · ${t("quickBind")}`;
          btn.onclick = async () => {
            try {
              await agentsPost({ action: "register", source: p.source });
              bindNote(`${p.source} ${t("saved")}`);
              await renderBinds({ force: true });
              notifyClientsChanged({ rescan: true });
            } catch (e) { bindNote(t("clientSaveFailed", { e: e.message })); }
          };
          unregBox.appendChild(btn);
        }
      }
    }
  } catch (e) {
    if (request !== bindRequest) return;
    renderBindError(box, e);
  } finally {
    if (request === bindRequest) box.removeAttribute("aria-busy");
  }
}

function renderBindError(box, error) {
  // 自动刷新失败时保留已有卡片，不能把旧绑定状态替换为空白或“未绑定”。
  if (!box.querySelector(".client-card, .client-add")) box.innerHTML = "";
  let state = box.querySelector(".client-state.error");
  if (!state) {
    state = document.createElement("div");
    state.className = "client-state error";
    box.prepend(state);
  }
  state.innerHTML = `<b>${escHtml(t("loadFailed", { e: error.message }))}</b><span>${escHtml(t("clientLoadRecovery"))}</span><button type="button" class="mini">${escHtml(t("retry"))}</button>`;
  state.querySelector("button").onclick = () => renderBinds();
}

function clientRowMessage(row, message) {
  const status = row.querySelector(".client-row-status");
  if (status) status.textContent = message || "";
}

async function runClientAction(row, task) {
  if (row.getAttribute("aria-busy") === "true") return false;
  row.setAttribute("aria-busy", "true");
  clientRowMessage(row, t("saving"));
  try {
    await task();
    clientRowMessage(row, "");
    return true;
  } catch (e) {
    const message = t("clientSaveFailed", { e: e.message });
    clientRowMessage(row, message);
    bindNote(message);
    return false;
  } finally {
    row.removeAttribute("aria-busy");
  }
}

// 编辑时列表可能已被定时刷新。按来源更新当前行，并忽略上传前发出的旧查询。
function applyUploadedIcon(source, { iconUrl, iconCrop }) {
  const agent = bindCache.find((a) => a.source === source);
  const row = Array.from($("bindList").children).find((el) => el.dataset.source === source);
  if (!row || !agent) return renderBinds();
  ++bindRequest;
  Object.assign(agent, { iconUrl, iconCrop });
  row.dataset.renderKey = clientRowKey(agent);
  const img = row.querySelector(".icon-prev img");
  TDIcon.apply(img, iconCrop);
  img.src = iconUrl;
}

function validateIconFile(file) {
  if (!file) return "";
  const types = ["image/png", "image/gif", "image/webp", "image/jpeg"];
  const extensionOk = /\.(png|gif|webp|jpe?g)$/i.test(file.name || "");
  if (!types.includes(file.type) && !(file.type === "" && extensionOk)) return "iconTypeError";
  if (!file.size) return "cropInvalid";
  if (file.size > 8 * 1024 * 1024) return "gifTooBig";
  return "";
}

function acceptIconFile(agent, file, row) {
  const error = validateIconFile(file);
  if (error) {
    clientRowMessage(row, t(error));
    bindNote(t(error));
    return false;
  }
  if (file) openIconEditor(agent, file);
  return true;
}

function iconInitials(a) {
  const raw = String(a?.short || a?.name || a?.source || "").trim();
  if (!raw) return "?";
  const allWords = raw.match(/[A-Za-z0-9]+/g) || [];
  const words = allWords.length > 1 && /^(I|II|III|IV|V)$/i.test(allWords.at(-1)) ? allWords.slice(0, -1) : allWords;
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  if (words.length === 1 && words[0].length >= 2) return words[0].slice(0, 2).toUpperCase();
  // 非拉丁或纯符号名称：按字素簇切分，绝不把 emoji/ZWJ 序列截成半个代理对（"�"）。
  const segmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh", { granularity: "grapheme" }) : null;
  const clusters = segmenter ? Array.from(segmenter.segment(raw), (s) => s.segment) : Array.from(raw);
  const firstLetter = clusters.find((g) => /[\p{L}\p{N}]/u.test(g));
  return firstLetter || clusters[0] || "?";
}

function bindRow(a) {
  const row = document.createElement("article");
  row.className = "bind-row client-card";
  row.dataset.source = a.source;
  const iconSrc = a.iconUrl || `/icon/${encodeURIComponent(a.icon || a.source)}.png`;
  const color = safeColor(a.color || "#fff");
  const active = Boolean(a.busy || a.thinking);
  row.innerHTML =
    `<div class="client-card-summary">` +
      `<span class="client-icon icon-prev"><img src="${escHtml(iconSrc)}" alt=""></span>` +
      `<div class="client-ident"><div class="client-name-line"><b>${escHtml(a.name)}</b>${a.custom || a.installed ? "" : `<span class="hex">${escHtml(t("notInstalled"))}</span>`}</div>` +
        `<div class="client-status-line"><span class="client-chip ${a.enabled ? "bound" : ""}">${escHtml(t(a.enabled ? "clientBound" : "clientDisabled"))}</span><span class="client-chip ${active ? "active" : ""}">${escHtml(t(active ? "stWork" : "stIdle"))}</span></div></div>` +
      `<div class="client-color"><button class="swatch" data-act="color" aria-label="${escHtml(a.name + " · " + t("particleColor"))}" style="background:${color}"></button><button class="mini hex" data-act="hex">${escHtml((a.color || "").toUpperCase())}</button></div>` +
      `<button class="mini client-remove" data-act="del" title="${escHtml(a.custom ? t("remove") : t("disable"))}" aria-label="${escHtml(a.name + " · " + (a.custom ? t("remove") : t("disable")))}">${a.custom ? "−" : "◻"}</button>` +
    `</div>` +
    `<details class="client-advanced" data-client-details="${escHtml(a.source)}">` +
      `<summary data-act="advanced"><span>${escHtml(t("clientAdvanced"))}</span><span>${escHtml(t("clientAdvancedHint"))}</span></summary>` +
      `<div class="client-advanced-body">` +
        `<section class="client-field"><b>${escHtml(t("bindIcon"))}</b>` +
          `<div class="icon-dropzone" data-act="icon-drop" role="button" tabindex="0"><span>${escHtml(t("clientIconDrop"))}</span><small>${escHtml(t("clientIconFormats"))}</small><button type="button" class="mini" data-act="icon">${escHtml(t("importGif"))}</button></div>` +
          `<input type="file" accept="image/png,image/gif,image/webp,image/jpeg" hidden></section>` +
        `<section class="client-field"><label for="path-${escHtml(a.source)}">${escHtml(t("bindFolder"))}</label><div class="client-path"><input id="path-${escHtml(a.source)}" data-act="path" type="text" value="${escHtml(a.path || "")}" placeholder="${escHtml(t("defaultPath"))}"><button class="mini" data-act="browse">${escHtml(t("browse"))}</button></div></section>` +
        `<label class="bind-cap client-capture" title="${escHtml(t("bindTextTip"))}"><input type="checkbox" data-act="cap" ${a.captureText ? "checked" : ""}><span>${escHtml(t("bindText"))}</span><small>${escHtml(t("bindTextTip"))}</small></label>` +
      `</div><div class="client-row-status" role="status" aria-live="polite"></div>` +
    `</details>`;

  const iconImg = row.querySelector(".icon-prev img");
  const iconWrap = row.querySelector(".client-icon");
  const syncIconFallback = () => {
    if (!iconImg || !iconWrap) return;
    const broken = iconImg.complete && iconImg.naturalWidth === 0;
    iconWrap.classList.toggle("no-icon", broken);
    iconWrap.dataset.fallback = iconInitials(a);
  };
  if (iconImg) {
    iconImg.onerror = syncIconFallback;
    iconImg.onload = syncIconFallback;
  }
  TDIcon.apply(iconImg, a.iconCrop);
  syncIconFallback();
  const path = row.querySelector("input[type=text]");
  path.onchange = () => runClientAction(row, async () => {
    await agentsPost({ source: a.source, path: path.value.trim() });
    bindNote(path.value.trim() ? t("folderSaved") : t("pathReset"));
    await renderBinds({ force: true });
    notifyClientsChanged({ rescan: true });
  });
  row.querySelector('[data-act="browse"]').onclick = () => openFs(a, path);
  row.querySelector('[data-act="color"]').onclick = (e) => openPalette(a, e.currentTarget);
  row.querySelector('[data-act="hex"]').onclick = (e) => openPalette(a, e.currentTarget);
  row.querySelector('[data-act="cap"]').onchange = async (e) => {
    const ok = await runClientAction(row, async () => {
      await agentsPost({ source: a.source, enabled: true, captureText: e.target.checked });
      await renderBinds({ force: true });
      notifyClientsChanged({ rescan: false });
    });
    if (!ok) e.target.checked = a.captureText === true;
  };
  row.querySelector('[data-act="del"]').onclick = () => runClientAction(row, async () => {
    if (a.custom) {
      if (!confirm(t("confirmDelete", { name: a.name }))) return;
      await agentsPost({ action: "remove", source: a.source });
    } else {
      await agentsPost({ source: a.source, enabled: false });
    }
    await renderBinds({ force: true });
    notifyClientsChanged({ rescan: true });
  });
  const file = row.querySelector('input[type="file"]');
  const zone = row.querySelector('[data-act="icon-drop"]');
  const resetZone = () => {
    zone.classList.remove("is-dragover");
    zone.style.removeProperty("transform");
  };
  row.querySelector('[data-act="icon"]').onclick = () => file.click();
  zone.onclick = (e) => { if (!e.target.closest("button")) file.click(); };
  zone.onkeydown = (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    file.click();
  };
  file.onchange = () => {
    const f = file.files && file.files[0];
    file.value = "";
    acceptIconFile(a, f, row);
  };
  zone.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    zone.classList.add("is-dragover");
    // 直接写入当前拖放目标自身的 transform；位移上限 5px，不给追踪过程加缓动。
    if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      const rect = zone.getBoundingClientRect();
      const clamp = (n) => Math.max(-5, Math.min(5, n));
      const x = clamp((e.clientX - (rect.left + rect.width / 2)) * 0.04);
      const y = clamp((e.clientY - (rect.top + rect.height / 2)) * 0.04);
      zone.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) scale(.99)`;
    }
  });
  zone.addEventListener("dragleave", (e) => {
    if (!e.relatedTarget || !zone.contains(e.relatedTarget)) resetZone();
  });
  zone.addEventListener("drop", (e) => {
    e.preventDefault();
    resetZone();
    acceptIconFile(a, e.dataTransfer?.files?.[0], row);
  });
  zone.addEventListener("dragend", resetZone);
  row.dataset.renderKey = clientRowKey(a);
  return row;
}

function emptyRow(candidates) {
  const row = document.createElement("article");
  row.className = "bind-row empty client-add";
  row.innerHTML =
    `<div class="client-add-copy"><b>${escHtml(t("clientAddTitle"))}</b><span>${escHtml(t("clientAddHint"))}</span></div>` +
    `<label><span class="sr-only">${escHtml(t("chooseClient"))}</span><select data-act="add-select"><option value="">${escHtml(t("chooseClient"))}</option>` +
      candidates.map(([k, n]) => `<option value="${escHtml(k)}">${escHtml(n)}</option>`).join("") +
      `<option value="__custom__">${escHtml(t("customEllipsis"))}</option></select></label><div class="client-row-status" role="status"></div>`;
  const sel = row.querySelector("select");
  sel.onchange = () => runClientAction(row, async () => {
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
    await renderBinds({ force: true });
    notifyClientsChanged({ rescan: true });
  });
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
      await renderBinds({ force: true });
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
    await renderBinds({ force: true });
    notifyClientsChanged({ rescan: true });
  };
}

bindPaletteEvents();
bindFsEvents();
