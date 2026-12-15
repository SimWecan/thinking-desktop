/**
 * wall/text.js — 思考文本墙：截流文本缓冲 + 上环扁平化 + 右侧滚动区渲染
 * 依赖（运行时共享）：TDLogic、haloMsg、syncPanel、agentsList、UI
 */
"use strict";
const SOURCE_COLORS = {
  "deepseek-harness": "#1E3A8A",  // 深蓝
  "kimi-desktop": "#FFFFFF",      // 白
  "gemini-desktop": "#7C6BF2",    // 蓝紫
  "antigravity": "#4F8EF7",       // 天蓝
  "chatgpt-desktop": "#8B5CF6",   // 紫
  "codex": "#8B5CF6",             // 紫
  "claude-desktop": "#D97757",
  "anthropic": "#D97757",
  "mimo-desktop": "#FF6900",      // 小米橙
  "glm-desktop": "#3B82F6",       // 智谱蓝
  "grok-desktop": "#E5E7EB",      // 银白
  "doubao-desktop": "#22D3EE",    // 豆包青
  "cursor": "#38BDF8",
  "cline": "#10B981",
  "ollama": "#F59E0B",
};
const SRC_LABEL = {
  "deepseek-harness": "DSH",
  "kimi-desktop": "Kimi",
  codex: "Codex",
  "gemini-desktop": "Gemini",
  "antigravity": "AG",
  "chatgpt-desktop": "GPT",
  "claude-desktop": "Claude",
  "anthropic": "ClaudeCode",
  "mimo-desktop": "MiMo",
  "glm-desktop": "GLM",
  "grok-desktop": "Grok",
  "doubao-desktop": "豆包",
  "cursor": "Cursor",
  "cline": "Cline",
  "ollama": "Ollama",
  tail: "LOG",
};

/** 思考日志上墙：raw 保留换行，环带用扁平版；stream=true 的快照会原地替换而不是叠行 */
let textPushes = 0;
function pushText(text, source, kind, stream, workspace) {
  textPushes++;
  const raw = String(text || "").replace(/\r/g, "").trim();
  if (raw.length < 2) return;
  const ws = workspace ? String(workspace).trim().slice(0, 24) : "";
  const last = textLines[textLines.length - 1];
  const grow = stream && last && last.key === source &&
    (raw.startsWith(last.text) || last.text.startsWith(raw));
  if (grow) {
    if (raw.length >= last.text.length) last.text = raw.slice(0, 6000);
    if (ws && !last.workspace) last.workspace = ws;
  } else {
    const id = ++textSeq;
    textLines.push({ id, src: SRC_LABEL[source] ?? (source || ""), key: source, kind, workspace: ws, text: raw.slice(0, 6000) });
    if (textLines.length > 60) textLines.shift();
  }
  lastTextAt = Date.now();
  const flat = UI.ringText === "headline"
    ? TDLogic.headline(raw, UI.ringChars)
    : raw.replace(/\s+/g, " ").slice(0, 220);
  if (grow) {
    last.id = ++textSeq;
    haloMsg({ td: "text", id: last.id, text: flat, replace: true });
  } else {
    haloMsg({ td: "text", id: textLines[textLines.length - 1].id, text: flat });
  }
  syncPanel();
}

let lastTextSig = "";
function renderText(recent, captureText) {
  const sig = JSON.stringify([captureText, recent.map((line) => [line, colorOf(line.source)])]);
  if (sig === lastTextSig) return;
  lastTextSig = sig;
  textpane.innerHTML = recent.length ? "" : `<div class="empty">${captureText ? "今日暂无正文记录" : "未开启正文采集"}</div>`;
  const frag = document.createDocumentFragment();
  recent.forEach((line, i) => {
    const div = document.createElement("div");
    div.className = "tp-line" + (i < recent.length - 2 ? " dim" : "");
    const tag = document.createElement("span");
    tag.className = "tp-src";
    const src = SRC_LABEL[line.source] || line.source;
    tag.textContent = panelTime(line.ts) + " · " + src + (line.workspace ? " · " + line.workspace : "");
    tag.style.color = colorOf(line.source);
    div.appendChild(tag);
    div.appendChild(document.createTextNode(line.text));
    frag.appendChild(div);
  });
  textpane.appendChild(frag);
}

function resendText() {
  textLines.slice(-8).forEach((line) => {
    const text = UI.ringText === "headline"
      ? TDLogic.headline(line.text, UI.ringChars)
      : line.text.replace(/\s+/g, " ").slice(0, 220);
    haloMsg({ td: "text", id: line.id, text });
  });
}
