/**
 * Thinking Desktop Tools — Browser Companion Content Script
 * 仅在用户于扩展弹窗显式勾选当前站点后生效；默认只上报状态信号，不采集页面正文。
 */
(function () {
  "use strict";
  const api = window.TDSites;
  if (!api) return;
  const site = api.detectSite(location.hostname);
  if (!site) return;

  const sessionId = `web-${site.id}-${Math.random().toString(36).slice(2, 8)}`;
  const tracker = api.createStreamTracker({ heartbeatMs: 4000, stopDebounceMs: 2200 });
  let enabled = false;
  let captureText = false;
  let lastScanAt = 0;

  async function refreshConfig() {
    try {
      const res = await chrome.storage.local.get(["tdConfig"]);
      const cfg = res.tdConfig || {};
      const nextEnabled = !!(cfg.ingestToken && cfg.sites && cfg.sites[site.id] === true);
      captureText = cfg.captureText === true;
      if (enabled && !nextEnabled) {
        const endEvents = tracker.reset();
        if (endEvents.length) emit(endEvents);
      }
      enabled = nextEnabled;
    } catch { /* ignore */ }
  }

  function isStreamingDom() {
    for (const sel of site.streamingSelectors) {
      try {
        const el = document.querySelector(sel);
        if (el && el.offsetParent !== null) return true;
      } catch { /* ignore invalid selector */ }
    }
    return false;
  }

  function readResponseMetrics() {
    for (const sel of site.textSelectors) {
      try {
        const nodes = document.querySelectorAll(sel);
        if (!nodes.length) continue;
        const last = nodes[nodes.length - 1];
        const raw = String(last.innerText || "");
        return {
          textLen: raw.length,
          snippet: captureText ? raw.trim().slice(-320) : "",
        };
      } catch { /* ignore */ }
    }
    return { textLen: 0, snippet: "" };
  }

  function emit(rawEvents) {
    if (!rawEvents.length) return;
    const payload = rawEvents.map((e) => ({
      ...e,
      source: site.source,
      sessionId,
      workspace: site.label,
      ttlMs: 120_000,
    }));
    try {
      chrome.runtime.sendMessage({ kind: "TD_PUSH", events: payload }).catch?.(() => {});
    } catch { /* extension reloaded */ }
  }

  function tick() {
    if (!enabled) return;
    const now = Date.now();
    lastScanAt = now;
    const streaming = isStreamingDom();
    const { textLen, snippet } = readResponseMetrics();
    const out = tracker.step({ streaming, now, snippet, captureText, textLen });
    if (out.length) emit(out);
  }

  const mo = new MutationObserver(() => {
    if (!enabled) return;
    if (Date.now() - lastScanAt >= 800) tick();
  });

  function start() {
    refreshConfig();
    chrome.storage.onChanged.addListener((changes) => {
      if (changes.tdConfig) refreshConfig();
    });
    if (document.body) mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-busy", "data-is-streaming"] });
    setInterval(() => {
      if (enabled && (tracker.isActive() || !document.hidden)) tick();
    }, 1500);
    window.addEventListener("beforeunload", () => {
      const endEvents = tracker.reset();
      if (endEvents.length) emit(endEvents);
    });
  }

  start();
})();
