/**
 * Thinking Desktop Tools — Browser Companion 站点适配器与状态机（纯逻辑，浏览器与 Node 单测共用）
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.TDSites = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const SITES = [
    {
      id: "chatgpt",
      source: "chatgpt-desktop",
      label: "ChatGPT Web",
      hosts: ["chatgpt.com", "chat.openai.com"],
      streamingSelectors: [
        'button[data-testid="stop-button"]',
        'button[aria-label*="Stop"]',
        'button[aria-label*="停止"]',
        ".result-streaming",
      ],
      textSelectors: ['[data-message-author-role="assistant"] .markdown'],
    },
    {
      id: "gemini",
      source: "gemini-desktop",
      label: "Gemini Web",
      hosts: ["gemini.google.com"],
      streamingSelectors: [
        'button[aria-label*="Stop"]',
        'button[aria-label*="停止"]',
        ".stop-icon",
        "mat-progress-bar",
        'response-container[aria-busy="true"]',
      ],
      textSelectors: ["model-response .markdown", ".response-content"],
    },
    {
      id: "claude",
      source: "claude-desktop",
      label: "Claude Web",
      hosts: ["claude.ai"],
      streamingSelectors: [
        'button[aria-label*="Stop"]',
        'button[aria-label*="停止"]',
        '[data-is-streaming="true"]',
      ],
      textSelectors: [".font-claude-message", '[data-testid="assistant-message"]'],
    },
    {
      id: "deepseek",
      source: "deepseek-harness",
      label: "DeepSeek Web",
      hosts: ["chat.deepseek.com"],
      streamingSelectors: [
        'div[role="button"][aria-label*="Stop"]',
        'button[aria-label*="停止"]',
        ".ds-loading",
        '[class*="stop-btn"]',
      ],
      textSelectors: [".ds-markdown"],
    },
    {
      id: "kimi",
      source: "kimi-desktop",
      label: "Kimi Web",
      hosts: ["kimi.moonshot.cn", "www.kimi.com", "kimi.com"],
      streamingSelectors: [
        'button[aria-label*="停止"]',
        '[class*="stop-btn"]',
        '[class*="generating"]',
      ],
      textSelectors: ['[class*="markdown"]'],
    },
    {
      id: "mimo",
      source: "mimo-desktop",
      label: "Xiaomi MiMo Web",
      hosts: ["aistudio.xiaomimimo.com", "mimo.xiaomimimo.com"],
      streamingSelectors: [
        'button[aria-label*="Stop"]',
        'button[aria-label*="停止"]',
        '[class*="stop-btn"]',
        '[class*="generating"]',
      ],
      textSelectors: ['[class*="markdown"]', ".prose"],
    },
    {
      id: "glm",
      source: "glm-desktop",
      label: "智谱清言 / Z.ai",
      hosts: ["chatglm.cn", "www.chatglm.cn", "chat.z.ai"],
      streamingSelectors: [
        'button[aria-label*="Stop"]',
        'button[aria-label*="停止"]',
        '[class*="stop-btn"]',
        '[class*="generating"]',
      ],
      textSelectors: ['[class*="markdown"]', ".markdown-body"],
    },
    {
      id: "grok",
      source: "grok-desktop",
      label: "Grok Web",
      hosts: ["grok.com", "www.grok.com"],
      streamingSelectors: [
        'button[aria-label*="Stop"]',
        'button[aria-label*="停止"]',
        '[data-testid="stop-button"]',
      ],
      textSelectors: [".message-bubble", ".prose", '[class*="markdown"]'],
    },
    {
      id: "doubao",
      source: "doubao-desktop",
      label: "豆包 Web",
      hosts: ["www.doubao.com", "doubao.com"],
      streamingSelectors: [
        'button[aria-label*="停止"]',
        '[data-testid*="stop"]',
        '[class*="stop-btn"]',
        '[class*="generating"]',
      ],
      textSelectors: ['[data-testid*="message_text"]', '[class*="markdown"]'],
    },
    {
      id: "perplexity",
      source: "custom-perplexity",
      label: "Perplexity",
      hosts: ["www.perplexity.ai", "perplexity.ai"],
      streamingSelectors: [
        'button[aria-label*="Stop"]',
        '[data-testid="stop-button"]',
      ],
      textSelectors: [".prose"],
    },
  ];

  function detectSite(hostname) {
    const h = String(hostname || "").trim().toLowerCase();
    return SITES.find((s) => s.hosts.includes(h)) || null;
  }

  /**
   * 网页生成态防抖状态机：
   * - streaming=true 且之前 idle → 立刻触发 turn_start
   * - streaming=true 持续期间 → 每 heartbeatMs 触发一次 progress 或 thinking（可选）
   * - streaming=false 连续超过 stopDebounceMs → 触发 turn_end，避免 DOM 短暂重绘误判收工
   */
  function createStreamTracker({ heartbeatMs = 4000, stopDebounceMs = 2200 } = {}) {
    let active = false;
    let lastHeartbeatAt = 0;
    let idleSince = 0;
    let lastSentSnippet = "";
    let prevTextLen = 0;
    let textGrowStreak = 0;

    return {
      isActive() { return active; },
      step({ streaming, now = Date.now(), snippet = "", captureText = false, textLen = 0 }) {
        const events = [];
        // DOM 改版兜底：即使网站改了停止按钮类名，只要回复正文长度连续增长，仍判定为 streaming
        const len = Math.max(0, Number(textLen) || 0);
        if (len > prevTextLen + 4) {
          textGrowStreak = Math.min(5, textGrowStreak + 1);
        } else {
          textGrowStreak = 0;
        }
        prevTextLen = len;
        const effectiveStreaming = !!streaming || textGrowStreak >= 2;

        if (effectiveStreaming) {
          idleSince = 0;
          if (!active) {
            active = true;
            lastHeartbeatAt = now;
            lastSentSnippet = "";
            events.push({ type: "turn_start", phase: "Generating" });
          } else if (now - lastHeartbeatAt >= heartbeatMs) {
            lastHeartbeatAt = now;
            const clean = String(snippet || "").trim().slice(-400);
            if (captureText && clean.length >= 6 && clean !== lastSentSnippet) {
              lastSentSnippet = clean;
              events.push({ type: "thinking", text: clean });
            } else {
              events.push({ type: "progress", phase: "Generating" });
            }
          }
          return events;
        }

        if (active) {
          if (!idleSince) idleSince = now;
          if (now - idleSince >= stopDebounceMs) {
            active = false;
            idleSince = 0;
            lastSentSnippet = "";
            events.push({ type: "turn_end" });
          }
        }
        return events;
      },
      reset() {
        const wasActive = active;
        active = false;
        idleSince = 0;
        lastSentSnippet = "";
        prevTextLen = 0;
        textGrowStreak = 0;
        return wasActive ? [{ type: "turn_end" }] : [];
      },
    };
  }

  return { SITES, detectSite, createStreamTracker };
});
