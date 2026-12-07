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

/* 未使用：图标地址现在直接内联在 <img src>/srcset 里，保留备查
function SRC_NAME(source) {
  const a = agents.find((x) => x.source === source);
  return (a && a.name) || source;
}

function iconUrl(source, scale = 1) {
  return `/icon/${encodeURIComponent(source)}.png` + (scale > 1 ? "?x=2" : "");
}
*/

function build() {
  reportHeight();

  // 同一商标的厂商（ChatGPT / Codex）合并成一个图标，点击切到该商标的主来源
  const groups = new Map();
  for (const a of agents) {
    if (!a.enabled) continue;
    const key = a.icon || a.source;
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
      el = document.createElement("div");
      el.className = "icon " + motionClass(primary.anim);
      el.dataset.src = key;
      el.innerHTML =
        `<div class="fx"><i class="aura"></i><i class="ring"></i>` +
        `<div class="orbit"><i></i><i class="b"></i></div><i class="ping"></i></div>` +
        `<span class="logoWrap">` +
        `<img class="logo" alt="" src="${primary.iconUrl || `/icon/${key}.png`}"` +
        (primary.iconUrl ? "" : ` srcset="/icon/${key}@2x.png 2x"`) + ` draggable="false">` +
        `<span class="tilefx"><i class="glow"></i><i class="tide"></i><i class="scan"></i><i class="sheen"></i><i class="meteor"></i><i class="meteor"></i><i class="cursor"></i></span>` +
        `</span>`;
      // 没有本地商标图时才用中性字母牌（不伪造 logo）
      const img = el.querySelector("img");
      img.addEventListener("error", () => {
        img.remove();
        const mono = document.createElement("span");
        mono.className = "mono";
        mono.textContent = primary.short || key.slice(0, 2).toUpperCase();
        const wrap = el.querySelector(".logoWrap");
        if (wrap) wrap.insertBefore(mono, wrap.firstChild);
        else el.insertBefore(mono, el.firstChild);
      }, { once: true });
      el.onclick = async () => { await select(primary.source); expanded = false; build(); };
      tray.appendChild(el);
      icons.set(key, el);
    }
    // 自定义图标/动图优先（用户上传的品牌动画）
    const iconSrc = primary.iconUrl || `/icon/${key}.png`;
    const logoImg = el.querySelector("img.logo");
    if (logoImg && logoImg.dataset.src !== iconSrc) {
      logoImg.dataset.src = iconSrc;
      logoImg.src = iconSrc;
      if (primary.iconUrl) logoImg.removeAttribute("srcset");
      else logoImg.srcset = `/icon/${key}@2x.png 2x`;
    }
    el.style.setProperty("--c", primary.color);
    // 状态分层：思考中 > 未接入（无检测通道）> 未运行（进程探测器确认软件没开）> 静态
    const offline = list.every((a) => a.connected === false);
    const notrun = !offline && !thinking && list.every((a) => a.running === false);
    el.classList.toggle("think", thinking);
    el.classList.toggle("offline", offline);
    el.classList.toggle("notrun", notrun);
    el.classList.toggle("hidden", !expanded);
    el.classList.toggle("sel", list.some((a) => a.source === view));
    const names = list.map((a) => a.name || a.source).join(" / ");
    el.title = names + (thinking ? " · 思考中" : offline ? " · 未接入检测通道" : notrun ? " · 未运行" : "") + (list.some((a) => a.source === view) ? " · 当前形态" : "");
  }

  const solo = view !== "all" ? agents.find((x) => x.source === view) : null;
  const soloIcon = solo ? (solo.icon || solo.source) : null;
  composite.classList.toggle("solo-mode", !!solo);
  composite.classList.toggle("sel", view === "all");
  for (const m of ALL_MOTIONS) composite.classList.remove(m);
  if (solo) {
    composite.classList.add(motionClass(solo.anim));
    composite.style.setProperty("--c", solo.color);
    composite.classList.toggle("think", !!solo.thinking);
    composite.title = `${solo.name || solo.source} · 当前形态（点击展开）`;
    const img = composite.querySelector(".solo");
    const mono = composite.querySelector(".solo-mono");
    mono.textContent = solo.short || soloIcon.slice(0, 2).toUpperCase();
    if (img.dataset.src !== soloIcon) {
      img.dataset.src = soloIcon;
      composite.classList.remove("no-icon");
      img.onerror = () => composite.classList.add("no-icon");
      img.src = solo.iconUrl || `/icon/${soloIcon}.png`;
      if (solo.iconUrl) img.removeAttribute("srcset");
      else img.srcset = `/icon/${soloIcon}@2x.png 2x`;
    }
  } else {
    composite.classList.remove("no-icon");
    composite.classList.toggle("think", agents.some((a) => a.enabled && a.thinking));
    composite.title = "综合形态 · 全部 agent";
  }
}
