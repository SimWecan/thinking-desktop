/**
 * Cline / Roo Code IDE 扩展连接器：增量轮询 `tasks/<taskId>/ui_messages.json`。
 *
 * 隐私边界：
 * - `captureText: false` 时仅发射工具调用、精确 Token 用量（api_req_started）、报错与非正文思考信号，不透出正文。
 * - 首次扫描只登记现有消息条数，不回放历史；后续只发射新追加事件。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Connector } from "./base.mjs";

/**
 * 纯函数：将单条 Cline ui_messages.json 项映射为统一事件数组。
 * @param {any} msg
 * @param {{ captureText?: boolean }} [opts]
 * @returns {Array<{type: string, payload: object}>}
 */
export function mapClineMessage(msg, { captureText = true } = {}) {
  if (!msg || typeof msg !== "object") return [];
  const out = [];
  const text = typeof msg.text === "string" ? msg.text.trim() : "";

  if (msg.type === "say") {
    if (msg.say === "reasoning" && text.length >= 2) {
      if (captureText) out.push({ type: "text", payload: { text: text.slice(0, 6000), kind: "think" } });
      else out.push({ type: "thought", payload: { note: "cline reasoning" } });
    } else if (msg.say === "text" && text.length >= 2) {
      if (captureText) out.push({ type: "text", payload: { text: text.slice(0, 6000), kind: "output" } });
      else out.push({ type: "thought", payload: { note: "cline response" } });
    } else if (msg.say === "api_req_started" && text.startsWith("{")) {
      try {
        const info = JSON.parse(text);
        const input = Number(info.tokensIn) || 0;
        const cacheRead = Number(info.cacheReads) || 0;
        const output = Number(info.tokensOut) || 0;
        if (input + cacheRead + output > 0) {
          out.push({
            type: "token",
            payload: {
              model: info.model || "cline",
              used: input + cacheRead,
              input,
              cacheRead,
              output,
            },
          });
        }
      } catch {}
    } else if (msg.say === "error" && text) {
      out.push({ type: "error", payload: { message: text.slice(0, 140) } });
    }
  } else if (msg.type === "ask" && msg.ask === "tool" && text.startsWith("{")) {
    try {
      const info = JSON.parse(text);
      out.push({ type: "tool_call", payload: { name: String(info.tool || "tool").slice(0, 40) } });
    } catch {
      out.push({ type: "tool_call", payload: { name: "tool" } });
    }
  }
  return out;
}

export class ClineConnector extends Connector {
  constructor({ dirs, source = "cline", captureText = true, intervalMs = 2000, activeWindowMs = 30 * 60_000 }) {
    super(source, "ide");
    this.dirs = (Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean);
    this.captureText = !!captureText;
    this.intervalMs = intervalMs;
    this.activeWindowMs = activeWindowMs;
    /** @type {Map<string, {mtimeMs:number, size:number, count:number}>} */
    this._seen = new Map();
    this._timer = null;
  }

  start() {
    this._poll(true);
    this._timer = setInterval(() => this._poll(false), this.intervalMs);
    this._timer.unref?.();
    console.log(`[${this.source}] watching ${this._seen.size} Cline task(s)`);
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._seen.clear();
  }

  _poll(initial = false) {
    const now = Date.now();
    const alive = new Set();
    for (const root of this.dirs) {
      if (!existsSync(root)) continue;
      let tasks;
      try { tasks = readdirSync(root); } catch { continue; }
      for (const taskId of tasks) {
        const f = join(root, taskId, "ui_messages.json");
        let st;
        try { st = statSync(f); } catch { continue; }
        if (now - st.mtimeMs > this.activeWindowMs) continue;
        alive.add(f);
        const prev = this._seen.get(f);
        // mtime 与 size 未变时直接跳过读盘与 JSON.parse，避免大文件每 2s 重复解析
        if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) continue;
        let arr;
        try { arr = JSON.parse(readFileSync(f, "utf8")); } catch { continue; }
        if (!Array.isArray(arr)) continue;
        if (initial) {
          this._seen.set(f, { mtimeMs: st.mtimeMs, size: st.size, count: arr.length });
          continue;
        }
        const prevCount = prev ? prev.count : 0;   // 运行期新建任务从 0 开始消费，不丢首轮消息
        if (arr.length < prevCount) {
          this._seen.set(f, { mtimeMs: st.mtimeMs, size: st.size, count: arr.length });
          continue;
        }
        this._seen.set(f, { mtimeMs: st.mtimeMs, size: st.size, count: arr.length });
        if (arr.length === prevCount) continue;
        const fresh = arr.slice(prevCount);
        for (const msg of fresh) {
          for (const ev of mapClineMessage(msg, { captureText: this.captureText })) {
            this.emit({ ...ev, session: `cline-${taskId}` });
          }
        }
      }
    }
    // 清理窗口外过期任务缓存，防止长期运行内存泄漏
    for (const f of [...this._seen.keys()]) if (!alive.has(f)) this._seen.delete(f);
  }
}
