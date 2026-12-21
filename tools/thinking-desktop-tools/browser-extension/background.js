/**
 * Thinking Desktop Tools — Browser Companion MV3 Service Worker
 * 仅向本机 /api/v1/events 转发受配对令牌保护的事件。
 */

importScripts("runtime.js");

const DEFAULT_CFG = {
  ingestToken: "",
  captureText: false,
  sites: {
    chatgpt: false,
    gemini: false,
    claude: false,
    deepseek: false,
    kimi: false,
    perplexity: false,
  },
};

const stats = {
  status: "unpaired",
  pushed: 0,
  lastAt: 0,
  lastError: "",
};

async function loadConfig() {
  const res = await chrome.storage.local.get(["tdConfig"]);
  const saved = res.tdConfig || {};
  return {
    ...DEFAULT_CFG,
    ...saved,
    sites: { ...DEFAULT_CFG.sites, ...(saved.sites || {}) },
  };
}

async function postEvents(events, { test = false } = {}) {
  const cfg = await loadConfig();
  if (!cfg.ingestToken) {
    stats.status = "unpaired";
    stats.lastError = "未配置配对令牌";
    return { ok: false, status: 0, error: "unpaired" };
  }
  try {
    const body = JSON.stringify(Array.isArray(events) ? { events } : events);
    const res = await postToRuntime(cfg, body, test);
    if (res.ok) {
      stats.status = "connected";
      stats.pushed += Array.isArray(events) ? events.length : 1;
      stats.lastAt = Date.now();
      stats.lastError = "";
      return { ok: true, status: res.status };
    }
    stats.status = res.status === 403 ? "unpaired" : "error";
    stats.lastError = `HTTP ${res.status}`;
    return { ok: false, status: res.status, error: stats.lastError };
  } catch (err) {
    stats.status = "offline";
    stats.lastError = err?.name === "TimeoutError" ? "超时" : "请检查本机服务及 runtime.json 授权";
    return { ok: false, status: 0, error: stats.lastError };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.kind === "TD_PUSH") {
    postEvents(msg.events).then(sendResponse);
    return true;
  }
  if (msg.kind === "TD_TEST") {
    postEvents(
      { source: "thinking-desktop-tools", type: "progress", phase: "Browser Companion Test", sessionId: "ext-test" },
      { test: true },
    ).then(sendResponse);
    return true;
  }
  if (msg.kind === "TD_STATUS") {
    loadConfig().then((cfg) => {
      if (!cfg.ingestToken) stats.status = "unpaired";
      sendResponse({ cfg, stats });
    });
    return true;
  }
});
