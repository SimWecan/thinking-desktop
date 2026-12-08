/**
 * Claude Code 会话连接器：增量尾随 `~/.claude/projects/<project>/*.jsonl`。
 *
 * 仅在用户显式启用 anthropic 且设置 captureText: true 时启用。
 * 只从文件末尾开始读取，不回放历史；按最后一个换行符推进偏移，防止半行截断。
 */

import { existsSync, openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { join, extname } from "node:path";
import { Connector } from "./base.mjs";

export function mapClaudeCodeLine(line) {
  if (!line || !line.trim()) return [];
  let obj;
  try { obj = JSON.parse(line); } catch { return []; }
  const out = [];
  const blocks = obj?.message?.content;
  if (!Array.isArray(blocks)) return out;

  if (obj.type === "assistant") {
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "thinking" && b.thinking) {
        const text = String(b.thinking).trim();
        if (text.length >= 2) out.push({ type: "text", payload: { text: text.slice(0, 6000), kind: "think" } });
      } else if (b.type === "text" && b.text) {
        const text = String(b.text).trim();
        if (text.length >= 2) out.push({ type: "text", payload: { text: text.slice(0, 6000), kind: "output" } });
      } else if (b.type === "tool_use") {
        out.push({ type: "tool_call", payload: { name: String(b.name || "tool").slice(0, 40) } });
      }
    }
    const u = obj.message?.usage;
    if (u && typeof u === "object") {
      const input = (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
      const cacheRead = Number(u.cache_read_input_tokens) || 0;
      const output = Number(u.output_tokens) || 0;
      if (input + cacheRead + output > 0) {
        out.push({
          type: "token",
          payload: {
            model: obj.message?.model || "claude",
            used: input + cacheRead,
            input,
            cacheRead,
            output,
          },
        });
      }
    }
  } else if (obj.type === "user") {
    for (const b of blocks) {
      if (b && typeof b === "object" && b.type === "tool_result") {
        out.push({ type: "tool_result", payload: {} });
      }
    }
  }
  return out;
}

const MAX_CHUNK = 2 * 1024 * 1024;

export class ClaudeCodeConnector extends Connector {
  constructor({ dir, source = "anthropic", rescanMs = 20000, drainMs = 1500, activeWindowMs = 15 * 60_000 }) {
    super(source, "session");
    this.dir = dir;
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
      console.warn(`[${this.source}] dir not found, waiting: ${this.dir}`);
    }
    this._scan(true);
    this._timer = setInterval(() => this._scan(false), this.rescanMs);
    this._drainTimer = setInterval(() => this._drain(), this.drainMs);
    this._timer.unref?.();
    this._drainTimer.unref?.();
    console.log(`[${this.source}] tailing ${this._files.size} Claude Code session(s)`);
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
      if (depth > 2) return;
      let entries;
      try { entries = readdirSync(d); } catch { return; }
      for (const n of entries) {
        if (n.startsWith(".")) continue;
        const p = join(d, n);
        let st;
        try { st = statSync(p); } catch { continue; }
        if (st.isDirectory()) walk(p, depth + 1);
        else if (extname(n).toLowerCase() === ".jsonl" && now - st.mtimeMs <= this.activeWindowMs) {
          found.add(p);
          // 首次启动跳到 EOF 不回放历史；运行期新出现或续聊会话从 0 读但过滤启动前旧时间戳，防跨天旧会话刷爆当日统计
          if (!this._files.has(p)) this._files.set(p, { offset: initial ? st.size : 0, mtimeMs: st.mtimeMs, minTs: initial ? 0 : (this._startedAt - 60_000) });
        }
      }
    };
    walk(this.dir, 0);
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
            if (n >= MAX_CHUNK) state.offset += n;   // 防止单行超 2MB 永久卡死偏移
            continue;
          }
          state.offset += lastNl + 1;
          for (const line of slice.subarray(0, lastNl).toString("utf8").split("\n")) {
            if (state.minTs && line.trim()) {
              try {
                const rawObj = JSON.parse(line);
                const ts = rawObj?.timestamp ? Date.parse(rawObj.timestamp) : NaN;
                if (Number.isFinite(ts) && ts < state.minTs) continue;
              } catch {}
            }
            for (const ev of mapClaudeCodeLine(line)) {
              this.emit({ ...ev, session: file });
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
