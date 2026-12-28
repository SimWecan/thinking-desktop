/**
 * tray/icons.js — 托盘图标构建：厂商商标 + 内容层动效（深潜声呐/流星/棱镜脉动/环形流光/暖光呼吸/终端脉冲/雷达涟漪）
 * 商标底层图零改动：动态全部发生在内容层（tilefx/fx）。依赖运行时：select（main.js）
 */
"use strict";
// 动效风格：商标底层图零改动——每个厂商只保留 1 个核心内层特效 + 1 个轻量外圈光晕。
const MOTION = {
  sonar: "v-sonar",
  whale: "v-sonar",
  moon: "v-meteor",
  prism: "v-prism",
  spark4: "v-prism",
  knot: "v-flow",
  asterisk: "v-glow",
  term: "v-cursor",
  ping: "v-ping",
  pulse: "v-ping",
};
const ALL_MOTIONS = ["v-sonar", "v-meteor", "v-prism", "v-flow", "v-glow", "v-cursor", "v-ping"];
const motionClass = (anim) => MOTION[anim] || "v-glow";
const setTrayText = (node, value) => { const text = String(value); if (node && node.textContent !== text) node.textContent = text; };
const setTrayAttr = (node, name, value) => { const text = String(value); if (node.getAttribute(name) !== text) node.setAttribute(name, text); };

/* 未使用：图标地址现在直接内联在 <img src>/srcset 里，保留备查
function SRC_NAME(source) {
  const a = agents.find((x) => x.source === source);
  return (a && a.name) || source;
}

function iconUrl(source, scale = 1) {
  return `/icon/${encodeURIComponent(source)}.png` + (scale > 1 ? "?x=2" : "");
}
*/

// 轮询时不反复重启动图。保留加载失败的 img，以便导入后从字母占位切回图片。
function showLogo(el, img, agent) {
  const key = encodeURIComponent(agent.icon || agent.source);
  const src = agent.iconUrl || `/icon/${key}.png`;
  if (img.dataset.src === src) return;
  img.dataset.src = src;
  el.classList.remove("no-icon");
  img.onerror = () => el.classList.add("no-icon");
  img.onload = () => el.classList.remove("no-icon");
  TDIcon.apply(img, agent.iconCrop);
  if (agent.iconUrl) img.removeAttribute("srcset");
  else img.srcset = `/icon/${key}@2x.png 2x`;
  img.src = src;
}

function build() {

  // 同一商标的厂商（ChatGPT / Codex）合并成一个图标，点击切到该商标的主来源
  const groups = new Map();
  for (const a of agents) {
    if (!a.enabled) continue;
    // 上传独立商标后不再与同厂商其他通道合并。
    const key = a.iconUrl ? "custom:" + a.source : a.icon || a.source;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }
  for (const key of [...icons.keys()]) {
    if (!groups.has(key)) { icons.get(key)?.remove(); icons.delete(key); }
  }

  for (const [key, list] of groups) {
    const primary = list.find((a) => a.source === key) || list[0];
    const thinking = list.some((a) => a.thinking);
    let el = icons.get(key);
    if (!el) {
      el = document.createElement("button");
      el.type = "button";
      el.innerHTML =
        `<span class="fx" aria-hidden="true"><i class="aura"></i><i class="ring"></i>` +
        `<span class="orbit"><i></i><i class="b"></i></span><i class="ping"></i></span>` +
        `<span class="logoWrap">` +
        `<img class="logo" alt="" draggable="false"><span class="mono"></span>` +
        `<span class="tilefx" aria-hidden="true"><i class="glow"></i><i class="tide"></i><i class="scan"></i><i class="sheen"></i><i class="meteor"></i><i class="meteor"></i><i class="cursor"></i></span>` +
        `</span>`;
      tray.appendChild(el);
      icons.set(key, el);
    }
    if (el.dataset.src !== primary.source) {
      el.dataset.src = primary.source;
      el.className = "icon " + motionClass(primary.anim);
      el.onclick = async () => {
        await select(primary.source);
        expanded = false;
        build();
        composite.focus({ preventScroll: true });
      };
    }
    setTrayText(el.querySelector(".mono"), primary.short || primary.source.slice(0, 2).toUpperCase());
    showLogo(el, el.querySelector("img.logo"), primary);
    if (el.style.getPropertyValue("--c") !== primary.color) el.style.setProperty("--c", primary.color);
    // 状态分层：思考中 > 未接入（无检测通道）> 未运行（进程探测器确认软件没开）> 静态
    const offline = list.every((a) => a.connected === false);
    const notrun = !offline && !thinking && list.every((a) => a.running === false);
    el.classList.toggle("think", thinking);
    el.classList.toggle("offline", offline);
    el.classList.toggle("notrun", notrun);
    el.classList.toggle("hidden", !expanded);
    const selected = list.some((a) => a.source === view);
    el.classList.toggle("sel", selected);
    const names = list.map((a) => a.name || a.source).join(" / ");
    const state = thinking ? "思考中" : offline ? "未接入检测通道" : notrun ? "未运行" : "待机";
    const title = `${names} · ${state}${selected ? " · 当前形态" : ""}`;
    if (el.title !== title) el.title = title;
    setTrayAttr(el, "aria-label", `${title}，切换为单一形态`);
    setTrayAttr(el, "aria-pressed", String(selected));
  }

  const solo = view !== "all" ? agents.find((x) => x.source === view) : null;
  const soloIcon = solo ? (solo.icon || solo.source) : null;
  composite.classList.toggle("solo-mode", !!solo);
  composite.classList.toggle("sel", view === "all");
  for (const m of ALL_MOTIONS) composite.classList.remove(m);
  if (solo) {
    composite.classList.add(motionClass(solo.anim));
    if (composite.style.getPropertyValue("--c") !== solo.color) composite.style.setProperty("--c", solo.color);
    composite.classList.toggle("think", !!solo.thinking);
    if (composite.title !== `${solo.name || solo.source} · 当前形态`) composite.title = `${solo.name || solo.source} · 当前形态`;
    const img = composite.querySelector(".solo");
    const mono = composite.querySelector(".solo-mono");
    setTrayText(mono, solo.short || soloIcon.slice(0, 2).toUpperCase());
    showLogo(composite, img, solo);
  } else {
    composite.classList.remove("no-icon");
    composite.classList.toggle("think", agents.some((a) => a.enabled && a.thinking));
    if (composite.title !== "综合形态 · 全部 agent") composite.title = "综合形态 · 全部 agent";
  }
  setTrayAttr(composite, "aria-expanded", String(expanded));
  setTrayAttr(composite, "aria-pressed", String(view === "all"));
  setTrayAttr(composite, "aria-label", `${composite.title}，${expanded ? "收起客户端列表并返回综合形态" : "展开客户端列表"}`);
  // 在 DOM 和展开状态稳定后测量，避免把上一次状态的高度报告给原生宿主。
  reportHeight();
}
