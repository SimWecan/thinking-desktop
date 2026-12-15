/**
 * Gemini Antigravity 会话连接器：增量尾随
 * `~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`。
 *
 * 行为约定：
 * - 启动时只跳到现有文件末尾（不回放历史），若文件 30s 内刚更新且尾行仍在活跃回合中则补发 running=1。
 * - 隐私边界：仅 `captureText: true` 时提取思考/回复文本（`thinking` / `content`）；
 *   未开启正文采集时仅发送结构化状态/工具/思考信号（`status` / `thought` / `tool_call` / `tool_result` / `error`），
 *   绝不读取或透出 `GENERIC` 工具原始输出内容。
 * - 按最后一个换行符推进字节偏移，UTF-8 与半行写入安全。
 */

import { existsSync, openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { Connector } from "./base.mjs";

const MAX_CHUNK = 2 * 1024 * 1024;

/**
 * 将单行 Antigravity transcript.jsonl 映射为 Thinking Desktop 标准事件列表
 * @param {string} line
 * @param {{ captureText?: boolean, sessionId?: string }} [opts]
 */
export function mapAntigravityLine(line, { captureText = false, sessionId = "" } = {}) {
  if (!line || !line.trim()) return [];
  let obj;
  try { obj = JSON.parse(line); } catch { return []; }
  if (!obj || typeof obj !== "object") return [];

  const type = String(obj.type || "").toUpperCase();
  const source = String(obj.source || "").toUpperCase();
  const status = String(obj.status || "").toUpperCase();
  const out = [];

  if (type === "CHECKPOINT") return out;

  if (type === "USER_INPUT" || source === "USER_EXPLICIT" || type === "SYSTEM_MESSAGE") {
    out.push({ type: "status", payload: { running: 1, sessionId } });
    return out;
  }

  if (type === "PLANNER_RESPONSE") {
    if (status === "ERROR") {
      out.push({ type: "error", payload: { message: String(obj.content || "planner error").slice(0, 200) } });
      out.push({ type: "status", payload: { running: 0, sessionId } });
      return out;
    }

    const thinking = typeof obj.thinking === "string" ? obj.thinking.trim() : "";
    const content = typeof obj.content === "string" ? obj.content.trim() : "";
    const tools = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];

    if (thinking.length >= 2) {
      if (captureText) {
        out.push({ type: "text", payload: { text: thinking.slice(0, 6000), kind: "think", stream: true } });
      } else {
        out.push({ type: "thought", payload: { note: "planner thinking" } });
      }
    }

    for (const tc of tools) {
      const name = String(tc?.name || tc?.function?.name || "tool").slice(0, 40);
      out.push({ type: "tool_call", payload: { name, sessionId } });
    }

    if (content.length >= 2) {
      if (captureText) {
        out.push({ type: "text", payload: { text: content.slice(0, 6000), kind: "output" } });
      } else {
        out.push({ type: "thought", payload: { note: "planner response" } });
      }
    }

    // 数值型 token 用量不含对话正文，始终安全上报供实时账本与上下文占用统计
    if (obj.input_tokens != null || obj.cache_read_tokens != null || obj.output_tokens != null) {
      const input = Math.max(0, Number(obj.input_tokens) || 0);
      const cacheRead = Math.max(0, Number(obj.cache_read_tokens) || 0);
      const output = Math.max(0, Number(obj.output_tokens) || 0);
      if (input + cacheRead + output > 0) {
        out.push({
          type: "token",
          payload: {
            model: obj.model || "gemini-antigravity",
            used: input + cacheRead,
            window: 1_000_000,
            estimatedWindow: true,
            input,
            cacheRead,
            output,
          },
        });
      }
    }

    // 无后续工具调用且状态为 DONE → 本轮回答结束，立即解除 busy 以便壁纸平滑进入静默
    if (tools.length === 0 && status === "DONE" && (content.length > 0 || thinking.length > 0)) {
      out.push({ type: "status", payload: { running: 0, sessionId } });
    }
    return out;
  }

  if (type === "GENERIC") {
    if (status === "ERROR") {
      out.push({ type: "error", payload: { message: "tool step error" } });
      out.push({ type: "tool_result", payload: { sessionId, ok: false } });
    } else if (status === "RUNNING") {
      out.push({ type: "thought", payload: { note: "tool running" } });
    } else if (status === "DONE") {
      out.push({ type: "tool_result", payload: { sessionId } });
    }
    return out;
  }

  return out;
}

/** 从文件末尾最多读取 tailBytes 字节，判断重启时该会话是否仍在活跃回合中 */
function tailLooksActive(filePath, size) {
  let fd;
  try {
    fd = openSync(filePath, "r");
    const len = Math.min(size, 16 * 1024);
    const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, len, Math.max(0, size - len));
    if (n <= 0) return false;
    const lines = buf.subarray(0, n).toString("utf8").trim().split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      let obj;
      try { obj = JSON.parse(lines[i]); } catch { continue; }
      const type = String(obj.type || "").toUpperCase();
      const status = String(obj.status || "").toUpperCase();
      if (type === "USER_INPUT" || type === "SYSTEM_MESSAGE") return true;
      if (type === "GENERIC") return status === "RUNNING" || status === "DONE";
      if (type === "PLANNER_RESPONSE") {
        const tools = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
        return tools.length > 0 || status === "RUNNING";
      }
      return false;
    }
  } catch { /* ignore */ }
  finally { if (fd !== undefined) closeSync(fd); }
  return false;
}

export class AntigravityConnector extends Connector {
  constructor({
    dir,
    source = "gemini-desktop",
    captureText = false,
    rescanMs = 5000,
    drainMs = 1000,
    activeWindowMs = 60 * 60_000,
  }) {
    super(source, "antigravity");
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
      console.log(`[${this.source}] antigravity dir not found yet, waiting: ${this.dir}`);
    }
    this._scan(true);
    this._timer = setInterval(() => this._scan(false), this.rescanMs);
    this._drainTimer = setInterval(() => this._drain(), this.drainMs);
    this._timer.unref?.();
    this._drainTimer.unref?.();
    console.log(`[${this.source}] tailing ${this._files.size} Antigravity session(s)`);
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    if (this._drainTimer) clearInterval(this._drainTimer);
    this._timer = null;
    this._drainTimer = null;
    this._files.clear();
  }

  _discoverFiles() {
    const candidates = [];
    if (!existsSync(this.dir)) return candidates;

    // 情况 1：dir 本身就是 logs 目录或直接包含 .system_generated/logs/transcript.jsonl
    const direct1 = join(this.dir, "transcript.jsonl");
    const direct2 = join(this.dir, ".system_generated", "logs", "transcript.jsonl");
    if (existsSync(direct1)) candidates.push({ file: direct1, sessionId: basename(this.dir) });
    else if (existsSync(direct2)) candidates.push({ file: direct2, sessionId: basename(this.dir) });

    // 情况 2：标准 brain 根目录，每个子目录为一个 conversation-id
    let entries = [];
    try { entries = readdirSync(this.dir); } catch { return candidates; }
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const p = join(this.dir, name, ".system_generated", "logs", "transcript.jsonl");
      if (existsSync(p)) candidates.push({ file: p, sessionId: name });
    }
    return candidates;
  }

  _scan(initial = false) {
    const now = Date.now();
    const found = new Set();
    for (const { file, sessionId } of this._discoverFiles()) {
      let st;
      try { st = statSync(file); } catch { continue; }
      if (!st.isFile() || now - st.mtimeMs > this.activeWindowMs) continue;
      found.add(file);
      if (!this._files.has(file)) {
        // 启动时跳到 EOF 避免回放历史；运行期新出现或被续聊的会话从 0 读但过滤旧时间戳，防止续聊跨天旧会话刷爆当日统计
        this._files.set(file, { offset: initial ? st.size : 0, sessionId, mtimeMs: st.mtimeMs, minTs: initial ? 0 : (this._startedAt - 60_000) });
        if (initial && now - st.mtimeMs < 30_000 && st.size > 0 && tailLooksActive(file, st.size)) {
          this.emit({ type: "status", payload: { running: 1, sessionId }, session: sessionId });
        }
      }
    }
    for (const f of [...this._files.keys()]) {
      if (!found.has(f)) this._files.delete(f);
    }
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
          for (const line of slice.subarray(0, lastNl).toString("utf8").split("\n")) {
            if (state.minTs && line.trim()) {
              try {
                const rawObj = JSON.parse(line);
                const ts = rawObj?.created_at ? Date.parse(rawObj.created_at) : NaN;
                if (Number.isFinite(ts) && ts < state.minTs) continue;
              } catch {}
            }
            for (const ev of mapAntigravityLine(line, { captureText: this.captureText, sessionId: state.sessionId })) {
              this.emit({ ...ev, session: state.sessionId });
            }
          }
          if (state.minTs) state.minTs = 0; // 首轮追平后解除过滤，后续均为实时增量行
        } catch { /* 忽略瞬时读取错误 */ }
        finally { if (fd !== undefined) closeSync(fd); }
      }
    } finally {
      this._draining = false;
    }
  }
}
