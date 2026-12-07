/**
 * Thinking Desktop Tools — Browser Companion MV3 Service Worker
 * 仅向本机 http://127.0.0.1:7799/api/v1/events 转发受配对令牌保护的事件。
 */

const DEFAULT_CFG = {
  endpoint: "http://127.0.0.1:7799/api/v1/events",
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

function isLocalEndpoint(raw) {
  try {
    const u = new URL(String(raw || ""));
    return (u.protocol === "http:" || u.protocol === "https:") &&
      (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]");
  } catch {
    return false;
  }
}

async function postEvents(events, { test = false } = {}) {
  const cfg = await loadConfig();
  if (!cfg.ingestToken) {
    stats.status = "unpaired";
    stats.lastError = "未配置配对令牌";
    return { ok: false, status: 0, error: "unpaired" };
  }
  const url = isLocalEndpoint(cfg.endpoint) ? cfg.endpoint : DEFAULT_CFG.endpoint;
  const target = test ? `${url}?test=1` : url;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1800);
  try {
    const res = await fetch(target, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-TD-Token": cfg.ingestToken,
      },
      body: JSON.stringify(Array.isArray(events) ? { events } : events),
      signal: ctrl.signal,
    });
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
    stats.lastError = err?.name === "AbortError" ? "超时" : "本机服务未运行";
    return { ok: false, status: 0, error: stats.lastError };
  } finally {
    clearTimeout(timer);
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
