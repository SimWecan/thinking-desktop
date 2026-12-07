/**
 * Thinking Desktop Tools — 共享协议层
 *
 * 负责标准化 v1 推送事件、脱敏敏感凭证（API Key / Bearer Token / 私钥片段），
 * 供服务端 routes/events.mjs、MCP Server 与 Hook CLI 共同使用。
 */

const SECRET_PATTERNS = [
  /\b(?:sk|pk|rk)-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
  /(?:api[_-]?key|access[_-]?token|secret[_-]?key|password)\s*[:=]\s*["']?[^\s"',;]{8,}["']?/gi,
];

/** 擦除文本中可能误入的 API Key / Token / 密码片段 */
export function scrubSecrets(raw) {
  let s = String(raw ?? "");
  for (const re of SECRET_PATTERNS) {
    s = s.replace(re, "[REDACTED]");
  }
  return s;
}

export function cleanSource(raw, fallback = "thinking-desktop-tools") {
  const s = String(raw || fallback)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return s || fallback;
}

export function cleanSession(raw) {
  return String(raw || "default").trim().slice(0, 120) || "default";
}

export const V1_EVENT_TYPES = new Set([
  "turn_start",
  "turn_end",
  "thinking",
  "output",
  "progress",
  "waiting_input",
  "tool_start",
  "tool_end",
  "token",
  "notify",
  "error",
]);

/**
 * 将单条 v1 插件事件转换为 1..N 条 Thinking Desktop 内部标准事件（store.pushEvent 格式）
 * 返回 `{ ok, events, leaseMs, source, sessionId, error }`
 */
export function normalizeV1Event(raw) {
  if (!raw || typeof raw !== "object") {
    return { ok: false, error: "event must be an object", events: [] };
  }
  const type = String(raw.type || "").trim().toLowerCase();
  if (!V1_EVENT_TYPES.has(type)) {
    return { ok: false, error: `unsupported event type: ${type || "(empty)"}`, events: [] };
  }

  const source = cleanSource(raw.source, "thinking-desktop-tools");
  const sessionId = cleanSession(raw.sessionId || raw.session);
  const parentSessionId = raw.parentSessionId ? cleanSession(raw.parentSessionId) : "";
  const role = raw.role ? scrubSecrets(String(raw.role).trim()).slice(0, 40) : "";
  const workspace = raw.workspace ? String(raw.workspace).trim().slice(0, 80) : "";
  const ts = Number.isFinite(Number(raw.ts)) && Number(raw.ts) > 0 ? Number(raw.ts) : Date.now();
  const ttlRaw = Number(raw.ttlMs);
  const leaseMs = Number.isFinite(ttlRaw) && ttlRaw > 0
    ? Math.min(10 * 60_000, Math.max(5_000, Math.round(ttlRaw)))
    : 0;

  const events = [];
  const push = (evType, payload) => {
    const p = { ...(payload || {}) };
    if (workspace && !p.workspace) p.workspace = workspace;
    if (parentSessionId && !p.parentSessionId) p.parentSessionId = parentSessionId;
    if (role && !p.role) p.role = role;
    events.push({
      source,
      type: evType,
      ts,
      session: sessionId,
      payload: p,
    });
  };

  switch (type) {
    case "turn_start": {
      const phase = raw.phase ? scrubSecrets(String(raw.phase).trim()).slice(0, 80) : "";
      push("status", { running: 1, sessionId, phase, workspace });
      if (phase) push("thought", { note: phase });
      break;
    }
    case "turn_end": {
      const summary = raw.summary || raw.text ? scrubSecrets(String(raw.summary || raw.text).trim()).slice(0, 600) : "";
      if (summary.length >= 2) push("text", { text: summary, kind: "output" });
      if (raw.usage && typeof raw.usage === "object") {
        const u = {};
        if (raw.usage.model) u.model = String(raw.usage.model).slice(0, 80);
        for (const k of ["input", "cacheRead", "output", "used", "window", "maxUsage"]) {
          if (Number.isFinite(Number(raw.usage[k]))) u[k] = Number(raw.usage[k]);
        }
        if (Object.keys(u).length > 0) push("token", u);
      }
      push("status", { running: 0, sessionId, workspace });
      break;
    }
    case "thinking": {
      const text = scrubSecrets(String(raw.text || "").trim()).slice(0, 6000);
      if (text.length >= 2) {
        push("text", { text, kind: "think", stream: true });
      } else {
        push("thought", { note: scrubSecrets(String(raw.phase || "thinking").trim()).slice(0, 80) || "thinking" });
      }
      break;
    }
    case "output": {
      const text = scrubSecrets(String(raw.text || "").trim()).slice(0, 6000);
      if (text.length >= 2) {
        push("text", { text, kind: "output" });
      } else {
        push("thought", { note: "output" });
      }
      break;
    }
    case "progress": {
      const phase = scrubSecrets(String(raw.phase || "working").trim()).slice(0, 80);
      const pct = Number.isFinite(Number(raw.percent)) ? Math.max(0, Math.min(100, Math.round(Number(raw.percent)))) : null;
      const note = pct != null ? `${phase} (${pct}%)` : phase;
      push("thought", { note, phase, percent: pct });
      const summary = scrubSecrets(String(raw.summary || raw.text || "").trim()).slice(0, 600);
      if (summary.length >= 2) {
        push("text", { text: pct != null ? `[${pct}%] ${summary}` : summary, kind: "think", stream: true });
      }
      break;
    }
    case "waiting_input": {
      const title = scrubSecrets(String(raw.title || "等待人工确认").trim()).slice(0, 80);
      const msg = scrubSecrets(String(raw.message || raw.summary || raw.text || "需要你的确认或输入").trim()).slice(0, 300);
      push("status", { waiting: true, sessionId, title, message: msg });
      push("thought", { note: "waiting_input" });
      push("notify", {
        kind: "warn",
        level: "warn",
        title,
        message: msg,
      });
      break;
    }
    case "tool_start": {
      const name = String(raw.tool || raw.name || "tool").trim().slice(0, 40) || "tool";
      push("tool_call", { name, sessionId });
      break;
    }
    case "tool_end": {
      const name = String(raw.tool || raw.name || "").trim().slice(0, 40);
      push("tool_result", { name: name || undefined, sessionId, ok: raw.ok !== false });
      break;
    }
    case "token": {
      const p = {};
      if (raw.model) p.model = String(raw.model).slice(0, 80);
      for (const k of ["input", "cacheRead", "output", "used", "window", "maxUsage"]) {
        if (Number.isFinite(Number(raw[k]))) p[k] = Number(raw[k]);
      }
      if (raw.snapshot) p.snapshot = true;
      push("token", p);
      break;
    }
    case "notify": {
      const level = ["info", "warn", "error", "done"].includes(String(raw.level || "")) ? String(raw.level) : "info";
      push("notify", {
        level,
        title: scrubSecrets(String(raw.title || "Thinking Desktop Tools").trim()).slice(0, 80),
        message: scrubSecrets(String(raw.message || raw.text || "").trim()).slice(0, 400),
      });
      break;
    }
    case "error": {
      push("error", {
        message: scrubSecrets(String(raw.message || raw.text || "error").trim()).slice(0, 300),
      });
      break;
    }
  }

  return { ok: true, type, source, sessionId, leaseMs, events };
}
