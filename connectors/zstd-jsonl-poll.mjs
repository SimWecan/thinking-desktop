/**
 * Zstd 压缩 JSONL 轮询连接器：面向 DeepSeek Harness (~/.dsh/sessions) 这类
 * 会话以 zstd 多帧追加写入的软件。
 *
 * 关键点：
 * - 会话文件位于 `dir/<workspace>/session-<id>/session.v4.jsonl.zstd`（多层目录），
 *   递归扫描而不是只看一层；
 * - 同时跟踪窗口期内**所有**活跃会话，不止最新一个（多个工作区可并行思考）；
 * - 按文件维护已消费行数，只用 size/mtime 变化触发解码，避免空转与重复上报；
 * - 服务启动时不回放历史内容，只消费之后新追加的行；
 * - 优先使用 Node 22.15+/24 标准库 `node:zlib` 原生 `zstdDecompressSync`（Windows 免装 zstd.exe），
 *   仅在旧版 Node 回退外部 `zstd` CLI。
 */

import { readdirSync, statSync, existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import zlib from "node:zlib";
import { Connector } from "./base.mjs";

export const DEFAULT_MAX_ZSTD_OUT_BYTES = 64 * 1024 * 1024;

/** 当前 Node 运行时是否内置原生 node:zlib zstdDecompressSync（Node 22.15+ / 24+） */
export function hasNativeZstd(zlibMod = zlib) {
  return typeof zlibMod?.zstdDecompressSync === "function";
}

function scanDecodedBufferTail(raw, keepLines, markerRe = null) {
  const tail = [];
  let total = 0;
  let lastMarker = null;
  const take = (line) => {
    total++;
    if (markerRe && markerRe.test(line)) lastMarker = line;
    tail.push(line);
    if (tail.length > keepLines) tail.shift();
  };
  let start = 0;
  while (start < raw.length) {
    const end = raw.indexOf(10, start);
    if (end < 0) {
      const rest = raw.toString("utf8", start, raw.length).replace(/\r$/, "");
      if (rest.trim()) take(rest);
      break;
    }
    const lineEnd = end > start && raw[end - 1] === 13 ? end - 1 : end;
    take(raw.toString("utf8", start, lineEnd));
    start = end + 1;
  }
  return { lines: tail, total, lastMarker };
}

export class ZstdJsonlPollConnector extends Connector {
  /**
   * @param {object} opts
   * @param {string} opts.source   来源标识
   * @param {string} opts.dir      会话根目录（递归查找 *.jsonl.zstd）
   * @param {number} [opts.intervalMs] 默认 2000
   * @param {number} [opts.maxDepth] 递归深度上限，默认 4
   * @param {number} [opts.activeWindowMs] 只看这么久之内写过的会话，默认 2 小时
   * @param {number} [opts.maxBurst] 单次轮询单文件最多上报的行数，默认 40
   * @param {(obj: any, raw: string) => ({ type: string, payload?: object }|null)} [opts.summarize]
   * @param {(lines: string[], file: {path:string,size:number,mtimeMs:number}, lastMarker: string|null) => ({ type: string, payload?: object }|null)} [opts.onFirstSight]
   *        首次见到某个会话文件时调用（历史不回放）；DSH 用它补报「重启时回合还没结束」
   * @param {RegExp} [opts.firstSightMarker] 首次解码时顺带记住最后一条匹配的行（只扫一次，不增加常态开销）
   */
  constructor({
    source,
    dir,
    intervalMs = 2000,
    maxDepth = 4,
    activeWindowMs = 2 * 60 * 60_000,
    maxBurst = 40,
    minDecodeIntervalMs = intervalMs < 500 ? 0 : 2500,
    maxFilesPerPoll = 4,
    maxOutputBytes = DEFAULT_MAX_ZSTD_OUT_BYTES,
    summarize,
    onFirstSight = null,
    firstSightMarker = null,
    onEvict = null,
    zstdBin = null,
    useNativeZstd = true,
    zlibMod = zlib,
  }) {
    super(source, "session");
    this.dir = dir;
    this._zlib = zlibMod;
    this.useNativeZstd = useNativeZstd !== false && hasNativeZstd(zlibMod);
    const fallbackBin = existsSync("/opt/homebrew/bin/zstd")
      ? "/opt/homebrew/bin/zstd"
      : existsSync("/usr/local/bin/zstd") ? "/usr/local/bin/zstd" : "zstd";
    this.zstdBin = (zstdBin && zstdBin !== "node:zlib") ? zstdBin : fallbackBin;
    this.maxOutputBytes = maxOutputBytes;
    this.intervalMs = intervalMs;
    this.maxDepth = maxDepth;
    this.activeWindowMs = activeWindowMs;
    this.maxBurst = maxBurst;
    this.minDecodeIntervalMs = minDecodeIntervalMs;
    this.maxFilesPerPoll = maxFilesPerPoll;
    this.summarize = summarize ?? defaultSummarize;
    this.onFirstSight = onFirstSight;
    this.firstSightMarker = firstSightMarker;
    this.onEvict = onEvict;
    this._warned = false;
    /** @type {Map<string, {seen: number, size: number, mtimeMs: number, lastDecodeAt: number}>} */
    this._states = new Map();
    this._timer = null;
    this._busy = false;
    this._initialized = false;
    this._startedAt = Date.now();
  }

  start() {
    this._startedAt = Date.now();
    this._initialized = false;
    if (!existsSync(this.dir)) {
      console.warn(`[${this.source}] dir not found yet, waiting: ${this.dir}`);
    }
    this._poll(); // 首次轮询只登记偏移量，不回放历史（见 _decodeTail）
    this._timer = setInterval(() => this._poll(), this.intervalMs);
    this._timer.unref?.();
    console.log(`[${this.source}] watching ${this.dir} (depth≤${this.maxDepth})`);
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  /** 递归扫描窗口期内有写入的会话文件（按 mtime 升序） */
  _scan() {
    const out = [];
    const now = Date.now();
    const walk = (d, depth) => {
      if (depth > this.maxDepth) return;
      let names;
      try { names = readdirSync(d); } catch { return; }
      for (const n of names) {
        const p = join(d, n);
        let st;
        try { st = statSync(p); } catch { continue; }
        if (st.isDirectory()) { walk(p, depth + 1); continue; }
        if (!n.endsWith(".jsonl.zstd") || st.size === 0) continue;
        if (now - st.mtimeMs > this.activeWindowMs) continue;
        out.push({ path: p, size: st.size, mtimeMs: st.mtimeMs });
      }
    };
    walk(this.dir, 0);
    return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
  }

  /**
   * 仅保留最后 keepLines 行 + 总行数：
   * - Node 22.15+/24 优先走标准库 `node:zlib` 原生 `zstdDecompressSync`（零子进程，Windows 免装 zstd.exe），
   *   并按换行字节偏移顺序扫描，不构造整文件字符串数组；
   * - 旧版 Node 自动回退外部 `zstd` CLI 流式解码。
   */
  _decodeTail(path, keepLines, markerRe = null) {
    if (this.useNativeZstd && hasNativeZstd(this._zlib)) {
      try {
        const compressed = readFileSync(path);
        const raw = this._zlib.zstdDecompressSync(compressed, { maxOutputLength: this.maxOutputBytes });
        const { lines, total, lastMarker } = scanDecodedBufferTail(raw, keepLines, markerRe);
        return Promise.resolve({ lines, total, error: null, lastMarker });
      } catch (e) {
        return Promise.resolve({ lines: [], total: 0, error: e, lastMarker: null });
      }
    }

    return new Promise((resolve) => {
      let proc;
      try { proc = spawn(this.zstdBin, ["-q", "-d", "-c", path]); } catch (e) {
        resolve({ lines: [], total: 0, error: e });
        return;
      }
      const tail = [];
      let total = 0, buf = "", failed = false, stderr = "", lastMarker = null;
      const take = (line) => {
        total++;
        if (markerRe && markerRe.test(line)) lastMarker = line;
        tail.push(line);
        if (tail.length > keepLines) tail.shift();
      };
      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          take(line);
        }
      });
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (d) => { stderr += d; });
      proc.on("error", (e) => { failed = true; resolve({ lines: [], total: 0, error: e }); });
      proc.on("close", (code) => {
        if (failed) return;
        if (buf.trim()) take(buf.replace(/\r$/, ""));
        resolve({ lines: tail, total, error: code === 0 ? null : new Error(stderr.trim() || `exit ${code}`), lastMarker });
      });
    });
  }

  async _poll() {
    if (this._busy) return;   // 解码未完成就跳过这一轮，避免堆积
    this._busy = true;
    try {
      const files = this._scan();
      const alive = new Set(files.map((f) => f.path));
      for (const p of this._states.keys()) {
        if (!alive.has(p)) {
          this._states.delete(p);
          try { this.onEvict?.(p); } catch {}
        }
      }

      const now = Date.now();
      // 优先处理最近写入的会话，并限制单轮并发/连续解码文件数
      const pending = [];
      for (const f of files) {
        const st = this._states.get(f.path);
        if (st && st.size === f.size && st.mtimeMs === f.mtimeMs) continue; // 未变化，免解码
        if (st && this.minDecodeIntervalMs > 0 && now - (st.lastDecodeAt || 0) < this.minDecodeIntervalMs) continue;
        pending.push(f);
      }
      pending.sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (const f of pending.slice(0, this.maxFilesPerPoll)) {
        const st = this._states.get(f.path);
        const isFirst = !st;
        const { lines, total, error, lastMarker } = await this._decodeTail(
          f.path, this.maxBurst * 4, isFirst ? this.firstSightMarker : null);
        if (error) {
          if (!this._warned) {
            this._warned = true;
            const hint = this.useNativeZstd
              ? "检查会话文件是否完整"
              : "请升级至 Node 22.15+（原生 zstd）或安装 zstd 命令";
            console.warn(`[${this.source}] zstd 解码失败（${error.message}），${hint}`);
          }
          continue;
        }
        const decodedAt = Date.now();
        if (!st) {
          this._states.set(f.path, { seen: total, size: f.size, mtimeMs: f.mtimeMs, lastDecodeAt: decodedAt });
          // 启动后的运行期：若有新会话创建或超过 2h 未活跃的旧会话被续聊，
          // 仅发射「时间戳 >= 服务启动时间」的新行（不回放旧历史，也不吞掉首轮思考）。
          let emittedLive = false;
          if (this._initialized) {
            for (const line of lines.slice(-this.maxBurst)) {
              let obj = null;
              try { obj = JSON.parse(line); } catch { continue; }
              const ts = Number(obj?.time);
              if (!Number.isFinite(ts) || ts < this._startedAt) continue;
              let summary = null;
              try { summary = this.summarize(obj, line, { file: f.path }); } catch { summary = null; }
              if (Array.isArray(summary)) {
                for (const s of summary) if (s) { this.emit({ session: f.path, ...s }); emittedLive = true; }
              } else if (summary) {
                this.emit({ session: f.path, ...summary });
                emittedLive = true;
              }
            }
          }
          if (!emittedLive && this.onFirstSight) {
            try {
              const ev = this.onFirstSight(lines, f, lastMarker);
              if (ev) this.emit({ session: f.path, ...ev });
            } catch { /* 恢复失败不影响正常轮询 */ }
          }
          continue;
        }
        st.size = f.size;
        st.mtimeMs = f.mtimeMs;
        st.lastDecodeAt = decodedAt;
        if (total < st.seen) { st.seen = total; continue; }          // 文件被重写/回滚
        const skip = Math.max(0, st.seen - (total - lines.length));   // 尾巴里的偏移
        const fresh = lines.slice(skip);
        st.seen = total;
        for (const line of fresh.slice(-this.maxBurst)) {
          let obj = null;
          try { obj = JSON.parse(line); } catch { /* 半行/坏行 */ }
          let summary = null;
          try { summary = this.summarize(obj, line, { file: f.path }); } catch { summary = null; }
          if (Array.isArray(summary)) {
            for (const s of summary) if (s) this.emit({ session: f.path, ...s });
          } else if (summary) {
            this.emit({ session: f.path, ...summary });
          }
        }
      }
    } finally {
      this._initialized = true;
      this._busy = false;
    }
  }
}

/** 默认行摘要：按文本特征推断事件类型 */
export function defaultSummarize(obj, raw) {
  const text = raw.toLowerCase();
  let type = "thought";
  if (text.includes('"error"') || text.includes("exception")) type = "error";
  else if (text.includes("tool_use") || text.includes("tool_call")) type = "tool_call";
  const payload = { preview: raw.slice(0, 120) };
  if (obj && typeof obj === "object") payload.keys = Object.keys(obj).slice(0, 6);
  return { type, payload };
}
