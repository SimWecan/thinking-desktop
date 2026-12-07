"use strict";

const $ = (id) => document.getElementById(id);
let currentCfg = null;

function renderStatus(stats) {
  const b = $("badge");
  b.className = "badge";
  if (stats.status === "connected") {
    b.textContent = `已连接 · ${stats.pushed}`;
    b.classList.add("ok");
  } else if (stats.status === "offline") {
    b.textContent = "服务离线";
    b.classList.add("err");
  } else if (stats.status === "error") {
    b.textContent = stats.lastError || "错误";
    b.classList.add("err");
  } else {
    b.textContent = "未配对";
  }
}

function renderSites(cfg) {
  const wrap = $("sites");
  wrap.innerHTML = "";
  for (const s of window.TDSites.SITES) {
    const label = document.createElement("label");
    label.className = "chk";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !!(cfg.sites && cfg.sites[s.id]);
    cb.addEventListener("change", async () => {
      currentCfg.sites[s.id] = cb.checked;
      await chrome.storage.local.set({ tdConfig: currentCfg });
      $("msg").textContent = `${s.label} 已${cb.checked ? "开启" : "关闭"}`;
    });
    const span = document.createElement("span");
    span.textContent = s.label;
    label.append(cb, span);
    wrap.appendChild(label);
  }
}

async function init() {
  const res = await chrome.runtime.sendMessage({ kind: "TD_STATUS" });
  currentCfg = res.cfg;
  $("token").value = currentCfg.ingestToken || "";
  $("captureText").checked = currentCfg.captureText === true;
  renderStatus(res.stats);
  renderSites(currentCfg);
}

$("captureText").addEventListener("change", async (e) => {
  if (!currentCfg) return;
  currentCfg.captureText = e.target.checked;
  await chrome.storage.local.set({ tdConfig: currentCfg });
  $("msg").textContent = e.target.checked ? "已开启简短思考摘要上报" : "已切换为仅信号模式";
});

$("save").addEventListener("click", async () => {
  if (!currentCfg) return;
  currentCfg.ingestToken = $("token").value.trim();
  await chrome.storage.local.set({ tdConfig: currentCfg });
  $("msg").textContent = currentCfg.ingestToken ? "配对令牌已保存，正在测试连接…" : "已清除配对令牌";
  if (currentCfg.ingestToken) {
    const r = await chrome.runtime.sendMessage({ kind: "TD_TEST" });
    $("msg").textContent = r.ok ? "配对成功 ✓ 本机 Thinking Desktop 已响应" : `连接失败：${r.error || r.status}`;
    const st = await chrome.runtime.sendMessage({ kind: "TD_STATUS" });
    renderStatus(st.stats);
  }
});

$("test").addEventListener("click", async () => {
  $("msg").textContent = "测试连接中…";
  const r = await chrome.runtime.sendMessage({ kind: "TD_TEST" });
  $("msg").textContent = r.ok ? "连接正常 ✓" : `失败：${r.error || r.status}`;
  const st = await chrome.runtime.sendMessage({ kind: "TD_STATUS" });
  renderStatus(st.stats);
});

init();
