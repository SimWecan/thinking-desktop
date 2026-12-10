/**
 * Grok Build（xAI 官方 CLI / Desktop）会话连接器：
 * 增量尾随 `~/.grok/sessions/<percent-encoded-cwd>/<uuidv7>/chat_history.jsonl` 与 `events.jsonl`。
 *
 * 隐私边界：
 * - 默认 `captureText: false`：仅发射回合状态（status）、工具调用（tool_call / tool_result）、
 *   非正文思考信号（thought）与显式 Token 用量（token），绝不泄露任何对话或推理正文。
 * - 显式开启 `captureText: true` 时，才上报 reasoning / assistant 文本片段。
 */

import { existsSync, openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { Connector } from "./base.mjs";

function extractText(content) {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (typeof p === "string") return p;
        if (!p || typeof p !== "object") return "";
        return p.text || p.thinking || p.reasoning || "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return "";
}

function extractUsage(obj) {
  const u = (obj?.usage && typeof obj.usage === "object") ? obj.usage : null;
  if (!u) return null;
  const cached = Math.max(0, Number(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? u.cache_read_tokens ?? u.cached_input_tokens) || 0);
  if (u.prompt_tokens != null || u.completion_tokens != null) {
    const rawIn = Math.max(0, Number(u.prompt_tokens) || 0);
    const input = Math.max(0, rawIn - cached);
    const output = Math.max(0, Number(u.completion_tokens) || 0);
    if (input + cached + output > 0) return { input, cacheRead: cached, output };
  }
  if (u.input_tokens != null || u.output_tokens != null) {
    const rawIn = Math.max(0, Number(u.input_tokens) || 0);
    const input = u.cached_input_tokens != null && rawIn >= cached ? Math.max(0, rawIn - cached) : rawIn;
    const output = Math.max(0, Number(u.output_tokens) || 0);
    if (input + cached + output > 0) return { input, cacheRead: cached, output };
  }
  return null;
}

/**
 * 纯函数：将单行 Grok Build `chat_history.jsonl` 或 `events.jsonl` 映射为统一事件数组。
 * @param {string} line
 * @param {{ captureText?: boolean, model?: string }} [opts]
 */
export function mapGrokBuildLine(line, { captureText = false, model = "grok-build" } = {}) {
  if (!line || !line.trim()) return [];
  let obj;
  try { obj = JSON.parse(line); } catch { return []; }
  if (!obj || typeof obj !== "object") return [];

  const out = [];
  const type = String(obj.type || "").toLowerCase();
  const effModel = obj.model || obj.model_fingerprint || model;

  if (type === "turn_started") {
    out.push({ type: "status", payload: { running: 1 } });
    return out;
  }
  if (type === "turn_ended") {
    if (obj.outcome === "error") {
      out.push({ type: "error", payload: { message: String(obj.error || "turn error").slice(0, 140) } });
    }
    out.push({ type: "status", payload: { running: 0 } });
    return out;
  }

  if (type === "user") {
    out.push({ type: "status", payload: { running: 1 } });
    return out;
  }

  if (type === "reasoning") {
    const text = extractText(obj.content ?? obj.text ?? obj.reasoning);
    if (captureText && text.length >= 2) {
      out.push({ type: "text", payload: { text: text.slice(0, 6000), kind: "think" } });
    } else {
      out.push({ type: "thought", payload: { note: "grok reasoning" } });
    }
    return out;
  }

  if (type === "backend_tool_call") {
    const name = String(obj.tool_type || obj.name || "tool").slice(0, 40);
    out.push({ type: "tool_call", payload: { name } });
    return out;
  }

  if (type === "tool_result") {
    out.push({ type: "tool_result", payload: {} });
    return out;
  }

  if (type === "assistant") {
    if (Array.isArray(obj.tool_calls)) {
      for (const tc of obj.tool_calls) {
        const name = String(tc?.function?.name || tc?.name || tc?.tool_type || "tool").slice(0, 40);
        out.push({ type: "tool_call", payload: { name } });
      }
    }
    const text = extractText(obj.content ?? obj.text);
    if (text.length >= 2) {
      if (captureText) {
        out.push({ type: "text", payload: { text: text.slice(0, 6000), kind: "output" } });
      } else if (!Array.isArray(obj.tool_calls) || obj.tool_calls.length === 0) {
        out.push({ type: "thought", payload: { note: "grok response" } });
      }
    }
    const u = extractUsage(obj);
    if (u) {
      out.push({
        type: "token",
        payload: {
          model: effModel,
          used: u.input + u.cacheRead,
          input: u.input,
          cacheRead: u.cacheRead,
          output: u.output,
        },
      });
    }
  }

  return out;
}

const MAX_CHUNK = 2 * 1024 * 1024;

export class GrokBuildConnector extends Connector {
  constructor({
    dir,
    source = "grok-desktop",
    captureText = false,
    rescanMs = 15000,
    drainMs = 1200,
    activeWindowMs = 15 * 60_000,
  }) {
    super(source, "session");
    this.dir = dir;
    this.captureText = !!captureText;
    this.rescanMs = rescanMs;
    this.drainMs = drainMs;
    this.activeWindowMs = activeWindowMs;
    this._files = new Map();
    this._timer = null;
    this._drainTimer = null;
    this._draining = false;
    this._startedAt = Date.now();
  }

  start() {
    this._startedAt = Date.now();
    if (!existsSync(this.dir)) {
      console.warn(`[${this.source}] Grok Build sessions dir not found, waiting: ${this.dir}`);
    }
    this._scan(true);
    this._timer = setInterval(() => this._scan(false), this.rescanMs);
    this._drainTimer = setInterval(() => this._drain(), this.drainMs);
    this._timer.unref?.();
    this._drainTimer.unref?.();
    console.log(`[${this.source}] tailing ${this._files.size} Grok Build session file(s)`);
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    if (this._drainTimer) clearInterval(this._drainTimer);
    this._timer = null;
    this._drainTimer = null;
    this._files.clear();
  }

  _scan(initial = false) {
    const now = Date.now();
    const found = new Set();
    const walk = (d, depth) => {
      if (depth > 3) return;
      let entries;
      try { entries = readdirSync(d); } catch { return; }
      for (const n of entries) {
        if (n.startsWith(".")) continue;
        const p = join(d, n);
        let st;
        try { st = statSync(p); } catch { continue; }
        if (st.isDirectory()) {
          walk(p, depth + 1);
        } else if ((n === "chat_history.jsonl" || n === "events.jsonl") && now - st.mtimeMs <= this.activeWindowMs) {
          found.add(p);
          if (!this._files.has(p)) {
            this._files.set(p, {
              offset: initial ? st.size : 0,
              mtimeMs: st.mtimeMs,
              minTs: initial ? 0 : (this._startedAt - 60_000),
            });
          }
        }
      }
    };
    if (this.dir && existsSync(this.dir)) walk(this.dir, 0);
    for (const f of [...this._files.keys()]) if (!found.has(f)) this._files.delete(f);
  }

  _drain() {
    if (this._draining) return;
    this._draining = true;
    try {
      for (const [file, state] of this._files) {
        let fd;
        try {
          fd = openSync(file, "r");
          const size = statSync(file).size;
          if (size < state.offset) state.offset = 0;
          if (size === state.offset) continue;
          const toRead = Math.min(size - state.offset, MAX_CHUNK);
          const buf = Buffer.alloc(toRead);
          const n = readSync(fd, buf, 0, toRead, state.offset);
          if (n <= 0) continue;
          const slice = buf.subarray(0, n);
          const lastNl = slice.lastIndexOf(0x0a);
          if (lastNl < 0) {
            if (n >= MAX_CHUNK) state.offset += n;
            continue;
          }
          state.offset += lastNl + 1;
          const sessionDir = file.slice(0, file.length - basename(file).length - 1);
          for (const line of slice.subarray(0, lastNl).toString("utf8").split("\n")) {
            if (state.minTs && line.trim()) {
              try {
                const rawObj = JSON.parse(line);
                const ts = rawObj?.timestamp ? Date.parse(rawObj.timestamp) : NaN;
                if (Number.isFinite(ts) && ts < state.minTs) continue;
              } catch {}
            }
            for (const ev of mapGrokBuildLine(line, { captureText: this.captureText })) {
              this.emit({ ...ev, session: sessionDir });
            }
          }
          if (state.minTs) state.minTs = 0;
        } catch { /* 忽略瞬时读取错误 */ }
        finally { if (fd !== undefined) closeSync(fd); }
      }
    } finally {
      this._draining = false;
    }
  }
}
