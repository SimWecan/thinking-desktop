/**
 * usage-analyzer.mjs — 今日 Token 用量逆向分析与多客户端账本引擎
 *
 * 定位：
 *   旧版仅统计「Thinking Desktop 运行期间收到的实时 token 事件」，导致：
 *   1) 服务启动前或重启前当天已产生的会话完全缺失；
 *   2) 未落盘结构化 usage 字段的客户端（或自定义输出目录）始终显示 0。
 *
 * 重构后的两级分析策略（纯本机只读、零第三方依赖、绝不留存或透出对话正文）：
 *   1) 精确解析（exact）：直接解析各客户端本地输出文件中的原生计量字段
 *      - Gemini Antigravity：`transcript.jsonl` → PLANNER_RESPONSE.{input_tokens, cache_read_tokens, output_tokens}
 *      - DeepSeek Harness：`session*.jsonl.zstd` → assistant/message.data.usage
 *      - Kimi Desktop：`wire.jsonl` → usage.record（inputOther/inputCacheRead/inputCacheCreation/output）
 *      - Codex：本机会话和独立归档的 token_count，按本地日聚合，独立于账号热力图。
 *      - Claude Code：`~/.claude/projects/**\/*.jsonl` → assistant.message.usage
 *      - Cline / Roo Code：`tasks/<id>/ui_messages.json` → api_req_started.{tokensIn, cacheReads, tokensOut}
 *   2) 逆向估算（estimated）：当客户端输出文件无显式 usage 字段（如旧版会话、纯输出日志、自定义目录）时，
 *      基于经过实测校准的中英代码混合分词启发式（estimateTokensFromText）+ 逐轮上下文累积模型，
 *      从输出文本、思考内容、工具调用及历史对话长度逆向还原每轮的 input / cacheRead / output 大致消耗。
 *
 * 性能与隔离：
 *   - 文件级跨天分桶 LRU 缓存（按文件路径缓存全时间分桶结果，mtimeMs/size 变化即失效，超容量逐条淘汰最旧项）。
 *   - 扫描结果短时缓存（15s），支持手动 refresh=true 立即重扫。
 *   - connectorsOff=true（演示/E2E 隔离模式）自动停用磁盘扫描，仅返回内存 liveUsage。
 */

import { existsSync, readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from "node:fs";
import * as zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join, extname } from "node:path";
import { homedir, platform } from "node:os";
import { summarizeUsage, loadCustomPricing } from "./pricing.mjs";

const _require = createRequire(import.meta.url);
let _DatabaseSync = null;
try {
  _DatabaseSync = _require("node:sqlite").DatabaseSync || null;
} catch {
  _DatabaseSync = null;
}

const APPLE_EPOCH_OFFSET_SEC = 978_307_200; // 2001-01-01T00:00:00Z
const GEMINI_USER_OVERHEAD_BYTES = 160;
const GEMINI_MODEL_OVERHEAD_BYTES = 240;
const GEMINI_BYTES_PER_TOKEN = 4.2;

const MAX_JSONL_BYTES = 48 * 1024 * 1024;
const MAX_ZSTD_OUT_BYTES = 64 * 1024 * 1024;
const MAX_GENERIC_FILE_BYTES = 8 * 1024 * 1024;
const MAX_GENERIC_FILES = 32;
const SYSTEM_PROMPT_OVERHEAD_TOKENS = 1800; // 多轮 Agent 会话常见系统提示 + 工具定义基础开销

const HOME = homedir();
const IS_WIN = platform() === "win32";
const APP_SUPPORT = IS_WIN
  ? (process.env.APPDATA || join(HOME, "AppData", "Roaming"))
  : join(HOME, "Library", "Application Support");

/** 本地时区日期键 YYYY-MM-DD */
export function localDayKey(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 本地时区本周一的日期键 YYYY-MM-DD（周一为一周起点） */
export function weekStartDayKey(ts = Date.now()) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  const offset = (d.getDay() + 6) % 7; // Mon=0, Tue=1, ..., Sun=6
  d.setDate(d.getDate() - offset);
  return localDayKey(d.getTime());
}

/** 本地时区本月 1 号的日期键 YYYY-MM-01 */
export function monthStartDayKey(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-01`;
}

/** 生成指定自然月（YYYY-MM，默认当前月）的完整本地日期数组（升序） */
export function monthDateKeys(ym = "", now = Date.now()) {
  const base = new Date(now);
  let year = base.getFullYear();
  let month = base.getMonth() + 1;
  const m = String(ym || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    if (y >= 2000 && y <= 2100 && mo >= 1 && mo <= 12) {
      year = y;
      month = mo;
    }
  }
  const p = (n) => String(n).padStart(2, "0");
  const daysInMonth = new Date(year, month, 0).getDate();
  const monthKey = `${year}-${p(month)}`;
  const dates = [];
  for (let day = 1; day <= daysInMonth; day++) {
    dates.push(`${monthKey}-${p(day)}`);
  }
  return { monthKey, dates };
}

/** 生成截至今天的连续 N 天本地日期数组（升序） */
export function recentDateKeys(days = 7, now = Date.now()) {
  const n = Math.min(31, Math.max(1, Number(days) || 7));
  const base = new Date(now);
  base.setHours(12, 0, 0, 0); // 用正午避免夏令时 23h/25h 偏移
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(base.getTime() - i * 86_400_000);
    out.push(localDayKey(d.getTime()));
  }
  return out;
}

/** 将多日摘要合并为一个汇总对象（本周 / 近 7 日复用） */
export function aggregateDaySummaries(dayItems = [], customPricing = {}) {
  const merged = {};
  let totalFilesScanned = 0;
  let durationMs = 0;
  let latestAnalyzedAt = 0;
  for (const item of dayItems) {
    if (!item || typeof item !== "object") continue;
    totalFilesScanned += Number(item.totalFilesScanned) || 0;
    durationMs += Number(item.durationMs) || 0;
    if ((Number(item.analyzedAt) || 0) > latestAnalyzedAt) latestAnalyzedAt = Number(item.analyzedAt) || 0;
    for (const [src, u] of Object.entries(item.bySource || {})) {
      if (!u || typeof u !== "object") continue;
      let acc = merged[src];
      if (!acc) {
        acc = {
          input: 0, cacheRead: 0, output: 0, turns: 0,
          exactTurns: 0, estimatedTurns: 0, filesScanned: 0,
          model: null, origin: u.origin || "file",
          _hasLive: false,
        };
        merged[src] = acc;
      }
      acc.input += Math.max(0, Number(u.input) || 0);
      acc.cacheRead += Math.max(0, Number(u.cacheRead) || 0);
      acc.output += Math.max(0, Number(u.output) || 0);
      acc.turns += Math.max(0, Number(u.turns) || 0);
      acc.exactTurns += Math.max(0, Number(u.exactTurns) || 0);
      acc.estimatedTurns += Math.max(0, Number(u.estimatedTurns) || 0);
      acc.filesScanned += Math.max(0, Number(u.filesScanned) || 0);
      if (u.model) acc.model = src === "codex" ? codexModel(acc.model, u.model) : u.model;
      if (u.method === "live") acc._hasLive = true;
    }
  }
  for (const acc of Object.values(merged)) {
    if (acc.exactTurns > 0 && acc.estimatedTurns > 0) acc.method = "hybrid";
    else if (acc.exactTurns > 0) acc.method = "exact";
    else if (acc.estimatedTurns > 0) acc.method = "estimated";
    else acc.method = acc._hasLive ? "live" : "exact";
    delete acc._hasLive;
  }
  const summary = summarizeUsage(merged, customPricing, { date: dayItems[dayItems.length - 1]?.date || "" });
  // 跨日汇总费用必须等于各自然日费用之和，避免跨调价生效日时整周/整月被套用同一单价
  let sumCost = 0;
  let sumCostUsd = 0;
  const srcCost = {}, srcCostUsd = {};
  for (const item of dayItems) {
    if (!item || typeof item !== "object") continue;
    sumCost += Number(item.estCost) || 0;
    sumCostUsd += Number(item.estCostUsd) || 0;
    for (const [src, u] of Object.entries(item.bySource || {})) {
      srcCost[src] = (srcCost[src] || 0) + (Number(u?.estCost) || 0);
      srcCostUsd[src] = (srcCostUsd[src] || 0) + (Number(u?.estCostUsd) || 0);
    }
  }
  summary.estCost = Math.round(sumCost * 10000) / 10000;
  summary.estCostUsd = Math.round(sumCostUsd * 10000) / 10000;
  for (const src of Object.keys(summary.bySource)) {
    if (srcCost[src] !== undefined) {
      summary.bySource[src].estCost = Math.round(srcCost[src] * 10000) / 10000;
      summary.bySource[src].estCostUsd = Math.round(srcCostUsd[src] * 10000) / 10000;
    }
  }
  return {
    startDate: dayItems[0]?.date || "",
    endDate: dayItems[dayItems.length - 1]?.date || "",
    daysCount: dayItems.length,
    ...(dayItems.some((day) => day?.chatgptUnmetered) && !summary.bySource["chatgpt-desktop"]
      ? { chatgptUnmetered: true } : {}),
    analyzedAt: latestAnalyzedAt || Date.now(),
    durationMs,
    totalFilesScanned,
    ...summary,
  };
}

/** 获取指定本地日期 [startMs, endMs) 毫秒时间戳区间 */
export function dayRange(dateStr = "") {
  const clean = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || "")) ? String(dateStr) : localDayKey();
  const [y, m, d] = clean.split("-").map(Number);
  const start = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
  const end = new Date(y, m - 1, d + 1, 0, 0, 0, 0).getTime();
  return { date: clean, startMs: start, endMs: end };
}

/**
 * 零依赖中英代码混合 Token 估算器（基于真实多轮 Agent 输出校准，误差通常在 ±15% 以内）：
 * - 中日韩/全角字符：~1.05 tok/char
 * - 代码/JSON 标点符号：~0.62 tok/char
 * - 英文/数字/空白字符：~0.34 tok/char
 */
export function estimateTokensFromText(input) {
  if (!input) return 0;
  const s = typeof input === "string" ? input : JSON.stringify(input);
  if (!s) return 0;
  let cjk = 0;
  let punct = 0;
  let other = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 0x3000 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xff00 && c <= 0xffef)) {
      cjk++;
    } else if (
      (c >= 33 && c <= 47) ||
      (c >= 58 && c <= 64) ||
      (c >= 91 && c <= 96) ||
      (c >= 123 && c <= 126)
    ) {
      punct++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk * 1.05 + punct * 0.62 + other * 0.34);
}

/** 解析任意时间戳字段（epoch ms / epoch sec / ISO 字符串） */
export function parseTs(val, fallback = 0) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val < 1e12 ? Math.round(val * 1000) : val;
  }
  if (typeof val === "string" && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) return num < 1e12 ? Math.round(num * 1000) : num;
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return ms;
  }
  return fallback;
}

/**
 * 通用显式 usage 字段提取器（兼容 OpenAI / Anthropic / Gemini / DSH / Kimi / Cline 等常见结构）
 * @returns {{ input: number, cacheRead: number, output: number, model?: string } | null}
 */
export function extractExplicitUsage(obj) {
  if (!obj || typeof obj !== "object") return null;
  const u = (obj.usage && typeof obj.usage === "object") ? obj.usage
    : (obj.message?.usage && typeof obj.message.usage === "object") ? obj.message.usage
    : (obj.data?.usage && typeof obj.data.usage === "object") ? obj.data.usage
    : obj;

  const model = obj.model || obj.message?.model || obj.data?.model || u.model || null;

  // Kimi wire.jsonl usage.record
  if (u.inputOther != null || u.inputCacheRead != null || u.inputCacheCreation != null) {
    const input = Math.max(0, (Number(u.inputOther) || 0) + (Number(u.inputCacheCreation) || 0));
    const cacheRead = Math.max(0, Number(u.inputCacheRead) || 0);
    const output = Math.max(0, Number(u.output) || 0);
    if (input + cacheRead + output > 0) return { input, cacheRead, output, model };
  }

  // DSH camelCase
  if (u.inputTokens != null || u.outputTokens != null || u.cacheReadTokens != null) {
    const input = Math.max(0, (Number(u.inputTokens) || 0) + (Number(u.cacheWriteTokens) || 0));
    const cacheRead = Math.max(0, Number(u.cacheReadTokens) || 0);
    const output = Math.max(0, Number(u.outputTokens) || 0);
    if (input + cacheRead + output > 0) return { input, cacheRead, output, model };
  }

  // Anthropic / Antigravity snake_case
  if (u.input_tokens != null || u.output_tokens != null || u.cache_read_tokens != null || u.cache_read_input_tokens != null) {
    const cacheRead = Math.max(0, Number(u.cache_read_input_tokens ?? u.cache_read_tokens ?? u.cached_input_tokens) || 0);
    const cacheCreate = Math.max(0, Number(u.cache_creation_input_tokens ?? u.cache_write_input_tokens) || 0);
    let rawIn = Math.max(0, Number(u.input_tokens) || 0);
    // Codex/OpenAI 的 input_tokens 若已包含 cached_input_tokens（且 total_tokens ≈ input_tokens + output_tokens），扣除重复计数
    const output = Math.max(0, Number(u.output_tokens) || 0);
    if (u.cached_input_tokens != null && rawIn >= cacheRead) {
      rawIn = Math.max(0, rawIn - cacheRead);
    }
    const input = rawIn + cacheCreate;
    if (input + cacheRead + output > 0) return { input, cacheRead, output, model };
  }

  // OpenAI prompt_tokens / completion_tokens
  if (u.prompt_tokens != null || u.completion_tokens != null) {
    const cached = Math.max(0, Number(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens) || 0);
    const rawPrompt = Math.max(0, Number(u.prompt_tokens) || 0);
    const input = Math.max(0, rawPrompt - cached);
    const output = Math.max(0, Number(u.completion_tokens) || 0);
    if (input + cached + output > 0) return { input, cacheRead: cached, output, model };
  }

  // Cline tokensIn / tokensOut / cacheReads
  if (u.tokensIn != null || u.tokensOut != null || u.cacheReads != null) {
    const input = Math.max(0, (Number(u.tokensIn) || 0) + (Number(u.cacheWrites) || 0));
    const cacheRead = Math.max(0, Number(u.cacheReads) || 0);
    const output = Math.max(0, Number(u.tokensOut) || 0);
    if (input + cacheRead + output > 0) return { input, cacheRead, output, model };
  }

  return null;
}

/** 根据对话上下文追踪器，在缺少显式 usage 字段时逆向推算单轮 input / cacheRead / output */
function createContextTracker(baseOverhead = SYSTEM_PROMPT_OVERHEAD_TOKENS) {
  let priorCtx = baseOverhead;
  let pendingDelta = 0;
  let seenTurns = 0;
  return {
    addInputTokens(tok) {
      const n = Math.max(0, Math.round(Number(tok) || 0));
      if (n > 0) pendingDelta += n;
    },
    addInputText(text) {
      const tok = estimateTokensFromText(text);
      if (tok > 0) pendingDelta += tok;
    },
    /** 按已知估算输出 token 数记录一轮模型输出，返回逆向推算的 { input, cacheRead, output } */
    recordAssistantTurnTokens(outputTok, countThisTurn = true) {
      const output = Math.max(1, Math.round(Number(outputTok) || 0));
      // 首轮无历史缓存，后续轮次约 80% 历史上下文命中 KV Cache，新增输入（用户消息/工具返回）记为新 input
      const cacheRatio = seenTurns === 0 ? 0 : 0.80;
      const cacheRead = Math.round(priorCtx * cacheRatio);
      const freshFromPrior = Math.max(0, priorCtx - cacheRead);
      const input = freshFromPrior + Math.max(64, pendingDelta);
      priorCtx = Math.min(260_000, priorCtx + pendingDelta + output);
      pendingDelta = 0;
      seenTurns++;
      return countThisTurn ? { input, cacheRead, output } : null;
    },
    /** 记录一轮模型输出，返回逆向推算的 { input, cacheRead, output } */
    recordAssistantTurn(outputText, countThisTurn = true) {
      return this.recordAssistantTurnTokens(estimateTokensFromText(outputText), countThisTurn);
    },
    /** 遇到精确账单行时同步上下文长度，防止后续回退估算偏离过大 */
    syncFromExact(u) {
      if (!u) return;
      const ctx = (u.input || 0) + (u.cacheRead || 0) + (u.output || 0);
      if (ctx > 0) priorCtx = Math.min(260_000, ctx);
      pendingDelta = 0;
      seenTurns++;
    },
  };
}

function emptyBucket() {
  return {
    input: 0,
    cacheRead: 0,
    output: 0,
    turns: 0,
    exactTurns: 0,
    estimatedTurns: 0,
    filesScanned: 0,
    model: null,
    origin: "file",
  };
}

function bucketForDay(days, ts) {
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const key = localDayKey(ts);
  let b = days.get(key);
  if (!b) { b = emptyBucket(); days.set(key, b); }
  return b;
}

function addExact(b, u, model = null) {
  b.input += Math.max(0, Math.round(Number(u.input) || 0));
  b.cacheRead += Math.max(0, Math.round(Number(u.cacheRead) || 0));
  b.output += Math.max(0, Math.round(Number(u.output) || 0));
  b.turns += 1;
  b.exactTurns += 1;
  if (model || u.model) b.model = model || u.model;
}

function addEstimated(b, u, model = null) {
  b.input += Math.max(0, Math.round(Number(u.input) || 0));
  b.cacheRead += Math.max(0, Math.round(Number(u.cacheRead) || 0));
  b.output += Math.max(0, Math.round(Number(u.output) || 0));
  b.turns += 1;
  b.estimatedTurns += 1;
  if (model && !b.model) b.model = model;
}

function mergeBucket(target, part) {
  if (!part) return;
  target.input += part.input || 0;
  target.cacheRead += part.cacheRead || 0;
  target.output += part.output || 0;
  target.turns += part.turns || 0;
  target.exactTurns += part.exactTurns || 0;
  target.estimatedTurns += part.estimatedTurns || 0;
  if (part.turns > 0 || part.filesScanned > 0) target.filesScanned += part.filesScanned || 0;
  if (part.model) target.model = part.model;
}

function deriveMethod(b) {
  if (b.origin === "live") return "live";
  if (b.exactTurns > 0 && b.estimatedTurns > 0) return "hybrid";
  if (b.exactTurns > 0) return "exact";
  if (b.estimatedTurns > 0) return "estimated";
  return b.origin === "merged" ? "hybrid" : "live";
}

function walkFiles(dir, { maxDepth = 4, filter = null } = {}) {
  const out = [];
  if (!dir || !existsSync(dir)) return out;
  const walk = (d, depth) => {
    if (depth > maxDepth) return;
    let names;
    try { names = readdirSync(d); } catch { return; }
    for (const n of names) {
      const p = join(d, n);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) {
        walk(p, depth + 1);
      } else if (st.isFile()) {
        if (!filter || filter(p, n, st)) out.push({ path: p, name: n, mtimeMs: st.mtimeMs, size: st.size });
      }
    }
  };
  walk(dir, 0);
  return out;
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c) => {
      if (typeof c === "string") return c;
      if (!c || typeof c !== "object") return "";
      return c.thinking || c.text || c.output || (c.input ? JSON.stringify(c.input) : "") || "";
    }).filter(Boolean).join("\n");
  }
  return "";
}

// ==================== 1. Gemini Antigravity ====================
function antigravityDays(filePath) {
  const days = new Map();
  let raw = "";
  try {
    const st = statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return days;
    raw = readFileSync(filePath, "utf8");
  } catch { return days; }

  const tracker = createContextTracker(3500);
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const type = String(o.type || "").toUpperCase();
    const ts = parseTs(o.created_at, 0);

    if (type === "USER_INPUT" || type === "SYSTEM_MESSAGE" || type === "GENERIC") {
      tracker.addInputText(o.content || "");
      continue;
    }
    if (type !== "PLANNER_RESPONSE") continue;

    const b = ts > 0 ? bucketForDay(days, ts) : null;
    const exact = extractExplicitUsage(o);
    if (exact) {
      tracker.syncFromExact(exact);
      if (b) {
        addExact(b, exact, o.model || "gemini-antigravity");
        b.filesScanned = 1;
      }
    } else {
      const outTxt = [o.thinking || "", o.content || "", o.tool_calls ? JSON.stringify(o.tool_calls) : ""].join("\n");
      const est = tracker.recordAssistantTurn(outTxt, !!b);
      if (est && b) {
        addEstimated(b, est, o.model || "gemini-antigravity");
        b.filesScanned = 1;
      }
    }
  }
  return days;
}

export function parseAntigravityFile(filePath, range) {
  return antigravityDays(filePath).get(range.date) || emptyBucket();
}

function discoverAntigravityFiles(dir) {
  if (!dir || !existsSync(dir)) return [];
  const files = [];
  const direct1 = join(dir, "transcript.jsonl");
  const direct2 = join(dir, ".system_generated", "logs", "transcript.jsonl");
  if (existsSync(direct1)) files.push(direct1);
  else if (existsSync(direct2)) files.push(direct2);
  let entries = [];
  try { entries = readdirSync(dir); } catch { return files; }
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const p = join(dir, name, ".system_generated", "logs", "transcript.jsonl");
    if (existsSync(p)) files.push(p);
  }
  return files;
}

// ==================== 1b. Gemini 普通聊天（ChatInfo2.store 元数据逆向估算） ====================
function appleTsToMs(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n > 1e12) return Math.round(n);
  if (n > 1_500_000_000) return Math.round(n * 1000);
  return Math.round((n + APPLE_EPOCH_OFFSET_SEC) * 1000);
}

/** 根据 Gemini 加密 Protobuf 字节大小估算单条消息的近似 Token 数（不解密任何正文） */
export function estimateGeminiTurnTokens(byteSize, isUser = false, hasArtifacts = false) {
  const raw = Math.max(0, Number(byteSize) || 0);
  if (raw <= 0) return 0;
  const overhead = isUser ? GEMINI_USER_OVERHEAD_BYTES : GEMINI_MODEL_OVERHEAD_BYTES;
  const payloadBytes = Math.max(0, raw - overhead);
  const baseTok = Math.round(payloadBytes / GEMINI_BYTES_PER_TOKEN);
  const artifactBonus = (!isUser && hasArtifacts) ? 250 : 0;
  return Math.max(isUser ? 8 : 16, baseTok + artifactBonus);
}

/**
 * 解析 macOS Gemini 桌面客户端普通聊天本地数据库（ChatInfo2.store）：
 *   - 严格只读模式打开，仅读取未加密的结构元数据列（ZCHATUUID / ZMESSAGEINDEX / ZISUSERTURN / ZBYTESIZE / ZCREATEDTIME / ZLASTUPDATEDTIME），
 *     绝不读取或解密 ZENCRYPTEDPROTOBYTES 正文。
 *   - 自动识别「点开旧会话触发的本地毫秒级批量同步缓存」（例如 ZCREATEDTIME 晚于 ZLASTUPDATEDTIME 或 <2s 内批量灌入多轮），
 *     将其归属回原会话的 ZLASTUPDATEDTIME 或仅作为上下文种子，杜绝历史聊天被误算进今日账本。
 */
function geminiChatStoreDays(dbPath) {
  const days = new Map();
  if (!_DatabaseSync || !dbPath || !existsSync(dbPath)) return days;

  let db;
  try {
    db = new _DatabaseSync(dbPath, { open: true, readOnly: true });
  } catch {
    return days;
  }

  let msgs = [];
  const chatUpdatedMap = new Map();
  try {
    try {
      const chatRows = db.prepare(`
        SELECT ZCHATUUID AS chatId, ZROBINCONVERSATIONID AS robinId, ZLASTUPDATEDTIME AS updatedAt
        FROM ZCHATINFOSTOREDMODEL
      `).all();
      for (const c of chatRows) {
        const ms = appleTsToMs(c.updatedAt);
        if (ms <= 0) continue;
        if (c.chatId) chatUpdatedMap.set(String(c.chatId), ms);
        if (c.robinId) chatUpdatedMap.set(String(c.robinId), ms);
      }
    } catch { /* 可选表不存在时降级仅用消息时间 */ }

    msgs = db.prepare(`
      SELECT
        ZCHATUUID AS chatId,
        ZMESSAGEINDEX AS msgIndex,
        ZISUSERTURN AS isUser,
        ZBYTESIZE AS byteSize,
        ZHASTASKARTIFACTS AS hasArtifacts,
        ZCREATEDTIME AS createdAt
      FROM ZCHATMESSAGESTOREDMODEL
      ORDER BY ZCHATUUID ASC, ZMESSAGEINDEX ASC, ZISUSERTURN DESC, ZCREATEDTIME ASC
    `).all();
  } catch {
    return days;
  } finally {
    try { db.close(); } catch {}
  }

  if (!msgs.length) return days;

  // 按会话分组
  const byChat = new Map();
  for (const m of msgs) {
    const cid = String(m.chatId || "");
    if (!cid) continue;
    let list = byChat.get(cid);
    if (!list) {
      list = [];
      byChat.set(cid, list);
    }
    list.push({
      isUser: Number(m.isUser) === 1,
      byteSize: Number(m.byteSize) || 0,
      hasArtifacts: Number(m.hasArtifacts) === 1,
      rawTs: appleTsToMs(m.createdAt),
    });
  }

  for (const [cid, list] of byChat.entries()) {
    const chatUpdatedMs = chatUpdatedMap.get(cid) || 0;

    // 识别 <2s 内批量灌入的本地缓存同步段（至少 4 条消息且含 >=2 轮模型回复）
    const isBurst = new Array(list.length).fill(false);
    let i = 0;
    while (i < list.length) {
      let j = i + 1;
      let modelCnt = list[i].isUser ? 0 : 1;
      while (j < list.length && Math.abs(list[j].rawTs - list[i].rawTs) <= 2_000) {
        if (!list[j].isUser) modelCnt++;
        j++;
      }
      if ((j - i) >= 4 && modelCnt >= 2) {
        for (let k = i; k < j; k++) isBurst[k] = true;
      }
      i = j;
    }

    const tracker = createContextTracker(2000);
    for (let idx = 0; idx < list.length; idx++) {
      const m = list[idx];
      const tok = estimateGeminiTurnTokens(m.byteSize, m.isUser, m.hasArtifacts);
      if (tok <= 0) continue;

      if (m.isUser) {
        tracker.addInputTokens(tok);
        continue;
      }

      // 判定该轮模型回复的有效时间戳与是否为“历史缓存种子”
      let effTs = m.rawTs;
      let hydratedContextOnly = false;
      if (isBurst[idx]) {
        if (chatUpdatedMs > 0 && m.rawTs > chatUpdatedMs + 120_000) {
          // 毫秒级批量灌入且写入时间晚于会话服务器最后更新时间 > 2 分钟：归属回原更新日
          effTs = chatUpdatedMs;
        } else {
          // 打开旧会话并立即续聊导致 chatUpdatedMs 被刷到今日：批量灌入的前置旧消息只作为上下文种子，不计入今日轮次
          hydratedContextOnly = true;
        }
      }

      const b = (!hydratedContextOnly && effTs > 0) ? bucketForDay(days, effTs) : null;
      const est = tracker.recordAssistantTurnTokens(tok, !!b);
      if (est && b) {
        addEstimated(b, est, "gemini-chat");
        b.filesScanned = 1;
      }
    }
  }

  return days;
}

export function parseGeminiChatStore(dbPath, range) {
  return geminiChatStoreDays(dbPath).get(range.date) || emptyBucket();
}

function geminiTaskDirTimes(tasksDir) {
  const out = [];
  if (!tasksDir || !existsSync(tasksDir)) return out;
  let entries = [];
  try { entries = readdirSync(tasksDir); } catch { return out; }
  for (const name of entries) {
    if (!name.startsWith("c_")) continue;
    const p = join(tasksDir, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (!st.isDirectory()) continue;
    let latestMs = st.mtimeMs;
    try {
      const ws = statSync(join(p, "workspace"));
      if (ws.mtimeMs > latestMs) latestMs = ws.mtimeMs;
    } catch {}
    const birthMs = Number.isFinite(st.birthtimeMs) ? st.birthtimeMs : 0;
    out.push({ latestMs, birthMs });
  }
  return out;
}

/**
 * Gemini 普通聊天任务目录兜底估算（仅读取 ~/.gemini/tasks/c_* 目录的 mtime/birthtime，绝不读取任何文件内容）：
 * 当 Caches 下的 ChatInfo2.store 被 Gemini.app 清理或尚未落盘时，至少为当日发生过活跃任务的会话保留保守底线估算。
 */
export function parseGeminiTasksDir(tasksDir, range) {
  const b = emptyBucket();
  let matchedDirs = 0;
  for (const { latestMs, birthMs } of geminiTaskDirTimes(tasksDir)) {
    const inRange = (latestMs >= range.startMs && latestMs < range.endMs)
      || (birthMs >= range.startMs && birthMs < range.endMs);
    if (!inRange) continue;
    matchedDirs++;
    addEstimated(b, { input: 4500, cacheRead: 9000, output: 1400 }, "gemini-chat-task");
  }
  if (matchedDirs > 0) b.filesScanned = matchedDirs;
  return b;
}

function discoverGeminiChatStores(targetPath) {
  if (!targetPath || !existsSync(targetPath)) return [];
  let st;
  try { st = statSync(targetPath); } catch { return []; }
  if (st.isFile()) {
    const ext = extname(targetPath).toLowerCase();
    return (ext === ".store" || ext === ".sqlite" || ext === ".db") ? [targetPath] : [];
  }
  if (!st.isDirectory()) return [];
  const files = [];
  const direct = join(targetPath, "ChatInfo2.store");
  if (existsSync(direct)) files.push(direct);
  let entries = [];
  try { entries = readdirSync(targetPath); } catch { return files; }
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const sub = join(targetPath, name, "ChatInfo2.store");
    if (existsSync(sub)) files.push(sub);
  }
  return files;
}

/**
 * 统一 zstd 解压入口：优先使用 Node 22.15+/24 标准库 node:zlib 原生 zstdDecompressSync，
 * 仅在旧版 Node（或显式关闭原生模式）时回退外部 zstd CLI，实现 Windows 免装 zstd.exe。
 */
export function decompressZstdFile(filePath, zstdBin = "zstd", { zlibMod = zlib, useNative = true } = {}) {
  if (useNative && typeof zlibMod?.zstdDecompressSync === "function") {
    if (statSync(filePath).size > MAX_JSONL_BYTES) {
      throw new Error("zstd file exceeds size limit");
    }
    return zlibMod.zstdDecompressSync(readFileSync(filePath), { maxOutputLength: MAX_ZSTD_OUT_BYTES });
  }
  const cli = (zstdBin && zstdBin !== "node:zlib") ? zstdBin : "zstd";
  return execFileSync(cli, ["-q", "-d", "-c", "--", filePath], {
    maxBuffer: MAX_ZSTD_OUT_BYTES,
    timeout: 15_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

// ==================== 2. DeepSeek Harness ====================
function dshDays(filePath, zstdBin = "zstd", opts = {}) {
  const days = new Map();
  let raw = "";
  try {
    if (/\.zstd?$/i.test(filePath)) {
      raw = decompressZstdFile(filePath, zstdBin, opts).toString("utf8");
    } else {
      if (statSync(filePath).size > MAX_JSONL_BYTES) return days;
      raw = readFileSync(filePath, "utf8");
    }
  } catch { return days; }

  const tracker = createContextTracker(2400);
  let model = "deepseek";
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const type = String(o.type || "");
    if (type === "request/context") {
      if (o.data?.model) model = o.data.model;
      continue;
    }
    if (type === "user/message" || type === "tool/result") {
      tracker.addInputText(contentToText(o.data?.message?.content) || o.data?.output || o.data?.result || "");
      continue;
    }
    if (type !== "assistant/message") continue;
    const ts = parseTs(o.time ?? o.timestamp, 0);
    const b = ts > 0 ? bucketForDay(days, ts) : null;

    const exact = extractExplicitUsage(o);
    if (exact) {
      tracker.syncFromExact(exact);
      if (b) {
        addExact(b, exact, exact.model || model);
        b.filesScanned = 1;
      }
    } else {
      const blocks = o.data?.message?.content;
      const outTxt = contentToText(blocks);
      const est = tracker.recordAssistantTurn(outTxt, !!b);
      if (est && b) {
        addEstimated(b, est, model);
        b.filesScanned = 1;
      }
    }
  }
  return days;
}

export function parseDshFile(filePath, range, zstdBin = "zstd", opts = {}) {
  return dshDays(filePath, zstdBin, opts).get(range.date) || emptyBucket();
}

// ==================== 3. Kimi Desktop ====================
function kimiWireData(filePath) {
  const days = new Map();
  const tailEvents = [];
  let raw = "";
  let fileMtime = 0;
  let legacyTailStart = Infinity;
  try {
    const st = statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return { days, tailEvents };
    fileMtime = st.mtimeMs;
    const bytes = readFileSync(filePath);
    // 旧连接器只过滤最初 2 MiB 的完整行，后续块可能把过去几天的 usage 当成今日新增。
    const chunk = 2 * 1024 * 1024;
    if (bytes.length > chunk) {
      const cut = bytes.subarray(0, chunk).lastIndexOf(10) + 1;
      if (cut > 0) legacyTailStart = bytes.toString("utf8", 0, cut).length;
    }
    raw = bytes.toString("utf8");
  } catch { return { days, tailEvents }; }

  const states = new Map(); // dayKey -> { exact, est }
  const stateAt = (ts) => {
    if (!Number.isFinite(ts) || ts <= 0) return null;
    const key = localDayKey(ts);
    let st = states.get(key);
    if (!st) { st = { exact: emptyBucket(), est: emptyBucket() }; states.set(key, st); }
    return st;
  };

  const tracker = createContextTracker(2400);
  let model = "kimi";
  let pendingAssistant = [];
  let pendingTs = 0;

  const flushEstTurn = () => {
    if (!pendingAssistant.length) return;
    const txt = pendingAssistant.join("\n");
    pendingAssistant = [];
    const est = tracker.recordAssistantTurn(txt, true);
    const st = stateAt(pendingTs);
    if (est && st) addEstimated(st.est, est, model);
    pendingTs = 0;
  };

  let offset = 0;
  for (const line of raw.split("\n")) {
    const inTail = offset >= legacyTailStart;
    offset += line.length + 1;
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const ts = parseTs(o.time ?? o.timestamp, fileMtime);
    if (o.model) model = o.model;

    if (o.type === "usage.record") {
      const exact = extractExplicitUsage(o);
      if (exact) {
        const rawTs = parseTs(o.time ?? o.timestamp, Infinity);
        if (inTail && Number.isFinite(rawTs)) {
          tailEvents.push({ dayKey: localDayKey(rawTs), u: exact, model: exact.model || model });
        }
        tracker.syncFromExact(exact);
        const st = stateAt(ts);
        if (st) addExact(st.exact, exact, exact.model || model);
      }
      pendingAssistant = [];
      pendingTs = 0;
      continue;
    }

    if (o.type === "agent.message.appended") {
      const m = o.message?.message;
      const txt = contentToText(m?.content);
      if (m?.role === "user" || m?.role === "tool") {
        flushEstTurn();
        tracker.addInputText(txt);
      } else if (m?.role === "assistant" && txt) {
        const est = tracker.recordAssistantTurn(txt, true);
        const st = stateAt(ts);
        if (est && st) addEstimated(st.est, est, model);
      }
    } else if (o.type === "context.append_message") {
      const m = o.message;
      const txt = contentToText(m?.content);
      if (m?.role === "user" || m?.role === "tool") {
        flushEstTurn();
        tracker.addInputText(txt);
      } else if (m?.role === "assistant" && txt) {
        const est = tracker.recordAssistantTurn(txt, true);
        const st = stateAt(ts);
        if (est && st) addEstimated(st.est, est, model);
      }
    } else if (o.type === "context.append_loop_event") {
      const ev = o.event;
      if (ev?.type === "content.part") {
        const pt = ev.part;
        const t = pt?.type === "think" ? pt.think : pt?.type === "text" ? pt.text : "";
        if (t) { pendingAssistant.push(t); pendingTs = ts; }
      } else if (ev?.type === "tool.call") {
        pendingAssistant.push(JSON.stringify({ name: ev.name, args: ev.arguments || ev.input || "" }));
        pendingTs = ts;
      } else if (ev?.type === "tool.result") {
        flushEstTurn();
        tracker.addInputText(typeof ev.result === "string" ? ev.result : JSON.stringify(ev.result || ""));
      }
    } else if (o.type === "turn.ended" || o.type === "prompt.completed") {
      flushEstTurn();
    }
  }
  flushEstTurn();

  // 同一文件若有精确 usage.record，则按日优先采用精确计量；否则采用文本逆向估算结果
  for (const [key, st] of states) {
    const chosen = st.exact.exactTurns > 0 ? st.exact : st.est;
    if (chosen.turns > 0) chosen.filesScanned = 1;
    days.set(key, chosen);
  }
  return { days, tailEvents };
}

function kimiLegacyTailBefore(tailEvents, date) {
  if (!Array.isArray(tailEvents) || !tailEvents.length) return null;
  const legacyTail = emptyBucket();
  let found = false;
  for (const ev of tailEvents) {
    if (ev.dayKey < date) {
      addExact(legacyTail, ev.u, ev.model);
      found = true;
    }
  }
  return found ? legacyTail : null;
}

export function parseKimiWireFile(filePath, range) {
  const { days, tailEvents } = kimiWireData(filePath);
  const chosen = days.get(range.date) || emptyBucket();
  if (chosen.turns === 0) {
    const legacyTail = kimiLegacyTailBefore(tailEvents, range.date);
    if (legacyTail) chosen.legacyTail = legacyTail;
  }
  return chosen;
}

function kimiContextFallbackDays(filePath) {
  const days = new Map();
  if (!existsSync(filePath)) return days;
  let data;
  try { data = JSON.parse(readFileSync(filePath, "utf8")); } catch { return days; }
  if (!data || typeof data !== "object") return days;
  for (const v of Object.values(data)) {
    if (!v || typeof v !== "object") continue;
    const ts = parseTs(v.updatedAt, 0);
    if (ts <= 0) continue;
    const b = bucketForDay(days, ts);
    if (!b) continue;
    const ctxTok = Number(v.contextTokens) || Math.round((Number(v.contextUsage) || 0) * (Number(v.maxContextTokens) || 262144));
    if (ctxTok <= 0) continue;
    // 保守底线估算：活跃上下文快照按 25% 新输入 / 70% 缓存 / 5% 输出拆分
    addEstimated(b, {
      input: Math.round(ctxTok * 0.25),
      cacheRead: Math.round(ctxTok * 0.70),
      output: Math.round(ctxTok * 0.05),
    }, v.model || "kimi");
    b.filesScanned = 1;
  }
  return days;
}

export function parseKimiContextUsageFallback(filePath, range) {
  return kimiContextFallbackDays(filePath).get(range.date) || emptyBucket();
}

// ==================== 4. Codex ====================
// 同一日可能包含主模型和自动审查，不能把整日用量都标给最后一个模型。
function codexModel(previous, next) {
  return previous && next && previous !== next ? "codex-multiple" : next || previous;
}
// 顺序读取，避免大文件整份解码或被 48 MiB 上限静默跳过。只缓存单行，
// 超长的附件行跨块丢弃，下一行仍可正常读取。
function* codexLines(filePath, size, zstdBin) {
  if (/\.zstd?$/.test(filePath)) {
    if (size > MAX_JSONL_BYTES) return;
    const raw = decompressZstdFile(filePath, zstdBin);
    let start = 0;
    while (start < raw.length) {
      const end = raw.indexOf(10, start);
      yield raw.toString("utf8", start, end < 0 ? raw.length : end);
      if (end < 0) break;
      start = end + 1;
    }
    return;
  }
  const block = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(filePath, "r");
  try {
    let pending = [], bytes = 0;
    for (let offset = 0; offset < size;) {
      const n = readSync(fd, block, 0, Math.min(block.length, size - offset), offset);
      if (!n) break;
      offset += n;
      const data = block.subarray(0, n);
      for (let start = 0; start < n;) {
        const end = data.indexOf(10, start);
        const part = data.subarray(start, end < 0 ? n : end);
        bytes += part.length;
        const done = end >= 0 || offset === size;
        if (bytes <= MAX_GENERIC_FILE_BYTES) {
          if (!done) pending.push(Buffer.from(part));
          else yield (pending.length ? Buffer.concat([...pending, part]) : part).toString("utf8");
        }
        if (done) { pending = []; bytes = 0; }
        if (end < 0) break;
        start = end + 1;
      }
    }
  } finally { closeSync(fd); }
}

// 只有相邻的完整累计快照才能差分。缺少基线、计数器回退时不能把会话累计归到当日。
function codexDelta(previous, total) {
  if (!previous || !total) return null;
  const diff = {};
  for (const key of ["input_tokens", "cached_input_tokens", "output_tokens"]) {
    if (!Number.isSafeInteger(previous[key]) || !Number.isSafeInteger(total[key])) return null;
    diff[key] = total[key] - previous[key];
    if (diff[key] < 0) return null;
  }
  if (diff.cached_input_tokens > diff.input_tokens) return null;
  return extractExplicitUsage(diff);
}

function codexDays(filePath, zstdBin, archived = false, range = null) {
  const days = new Map();
  try {
    const st = statSync(filePath);
    collectCodexUsage(codexLines(filePath, st.size, zstdBin), st.mtimeMs, days, archived, range);
  } catch { days.clear(); }
  return days;
}

function collectCodexUsage(lines, fileMtime, days, archived, range) {
  const tracker = createContextTracker(2400);
  let model = "codex";
  let previous = null;
  const seenTotals = new Set();

  for (const line of lines) {
    if (!line || (archived && !/"(?:token_count|turn_context|session_meta)"/.test(line))) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== "object") continue;
    const ts = parseTs(o.timestamp ?? o.time, fileMtime);

    if (o.type === "turn_context" && o.payload?.model) model = o.payload.model;
    if (o.type === "session_meta" && o.payload?.model) model = o.payload.model;
    if (o.type !== "response_item" && !(o.type === "event_msg" && o.payload?.type === "token_count")) continue;
    const date = range ? (ts >= range.startMs && ts < range.endMs ? "selected" : "outside") : localDayKey(ts);
    if (!days.has(date)) days.set(date, { exactBucket: emptyBucket(), estBucket: emptyBucket() });
    const { exactBucket, estBucket } = days.get(date);

    if (o.type === "event_msg" && o.payload?.info) {
      const info = o.payload.info;
      const tot = info.total_token_usage;
      const key = tot?.total_tokens != null || tot?.input_tokens != null ? `${tot.total_tokens}:${tot.input_tokens}:${tot.output_tokens}` : "";
      if (key && seenTotals.has(key)) continue; // 去重重复广播的 token_count 快照
      if (key) seenTotals.add(key);
      const exact = extractExplicitUsage(info.last_token_usage) || codexDelta(previous, tot);
      previous = tot;
      if (exact) {
        tracker.syncFromExact(exact);
        addExact(exactBucket, exact, codexModel(exactBucket.model, model));
        if (model === "codex-auto-review") {
          exactBucket.reviewTokens = (exactBucket.reviewTokens || 0) + exact.input + exact.cacheRead + exact.output;
        }
      }
      continue;
    }

    if (!archived && o.type === "response_item") {
      const p = o.payload || {};
      if (p.type === "message") {
        const txt = contentToText(p.content);
        if (p.role === "user") tracker.addInputText(txt);
        else if (p.role === "assistant" && txt) {
          const est = tracker.recordAssistantTurn(txt);
          if (est) addEstimated(estBucket, est, model);
        }
      } else if (p.type === "reasoning") {
        const txt = contentToText(p.summary || p.content) || p.text || "";
        if (txt) {
          const est = tracker.recordAssistantTurn(txt);
          if (est) addEstimated(estBucket, est, model);
        }
      } else if (p.type === "custom_tool_call" || p.type === "function_call") {
        const est = tracker.recordAssistantTurn(JSON.stringify(p));
        if (est) addEstimated(estBucket, est, model);
      } else if (p.type === "custom_tool_call_output" || p.type === "function_call_output") {
        tracker.addInputText(typeof p.output === "string" ? p.output : JSON.stringify(p.output || ""));
      }
    }
  }

  for (const [date, { exactBucket, estBucket }] of days) {
    const chosen = exactBucket.exactTurns > 0 ? exactBucket : estBucket;
    if (chosen.turns > 0) chosen.filesScanned = 1;
    days.set(date, chosen);
  }
}

export function parseCodexSessionFile(filePath, range, zstdBin = "zstd") {
  return codexDays(filePath, zstdBin, false, range).get("selected") || emptyBucket();
}

// ==================== 5. Claude Code ====================
function claudeCodeDays(filePath) {
  const days = new Map();
  const states = new Map(); // dayKey -> { b, exactByReq }
  const stateAt = (ts) => {
    if (!Number.isFinite(ts) || ts <= 0) return null;
    const key = localDayKey(ts);
    let st = states.get(key);
    if (!st) { st = { b: emptyBucket(), exactByReq: new Map() }; states.set(key, st); }
    return st;
  };
  let raw = "";
  let fileMtime = 0;
  try {
    const st = statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return days;
    fileMtime = st.mtimeMs;
    raw = readFileSync(filePath, "utf8");
  } catch { return days; }

  const tracker = createContextTracker(2800);
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const ts = parseTs(o.timestamp ?? o.time, fileMtime);

    if (o.type === "user") {
      tracker.addInputText(contentToText(o.message?.content));
      continue;
    }
    if (o.type !== "assistant") continue;

    const st = stateAt(ts);
    const exact = extractExplicitUsage(o);
    if (exact) {
      tracker.syncFromExact(exact);
      if (st) {
        const rid = o.requestId ? String(o.requestId) : "";
        if (rid) {
          const prev = st.exactByReq.get(rid);
          const tot = (exact.input || 0) + (exact.cacheRead || 0) + (exact.output || 0);
          const prevTot = prev ? ((prev.u.input || 0) + (prev.u.cacheRead || 0) + (prev.u.output || 0)) : -1;
          if (tot >= prevTot) st.exactByReq.set(rid, { u: exact, model: exact.model || "claude" });
        } else {
          addExact(st.b, exact, exact.model || "claude");
        }
        st.b.filesScanned = 1;
      }
    } else {
      const txt = contentToText(o.message?.content);
      const est = tracker.recordAssistantTurn(txt, !!st);
      if (est && st) {
        addEstimated(st.b, est, o.message?.model || "claude");
        st.b.filesScanned = 1;
      }
    }
  }
  for (const [key, st] of states) {
    for (const item of st.exactByReq.values()) {
      addExact(st.b, item.u, item.model);
    }
    days.set(key, st.b);
  }
  return days;
}

export function parseClaudeCodeFile(filePath, range) {
  return claudeCodeDays(filePath).get(range.date) || emptyBucket();
}

// ==================== 5b. Grok Build (xAI CLI / Desktop) ====================
function grokSessionDays(filePath) {
  const days = new Map();
  let raw = "";
  let fileMtime = 0;
  try {
    const st = statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return days;
    fileMtime = st.mtimeMs;
    raw = readFileSync(filePath, "utf8");
  } catch { return days; }

  // 读取同目录 summary.json 获取模型名与会话更新时间兜底
  let model = "grok-build";
  let fallbackTs = fileMtime;
  try {
    const summaryPath = join(filePath, "..", "summary.json");
    if (existsSync(summaryPath)) {
      const meta = JSON.parse(readFileSync(summaryPath, "utf8"));
      if (meta?.current_model_id) model = String(meta.current_model_id);
      const upd = parseTs(meta?.updated_at ?? meta?.last_active_at, 0);
      if (upd > 0) fallbackTs = upd;
    }
  } catch {}

  const tracker = createContextTracker(2400);
  let pendingReasoning = [];

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const type = String(o.type || "").toLowerCase();
    const ts = parseTs(o.timestamp ?? o.created_at ?? o.time, fallbackTs);
    if (o.model || o.model_fingerprint) model = String(o.model || o.model_fingerprint);

    if (type === "user" || type === "tool_result") {
      tracker.addInputText(contentToText(o.content) || o.text || o.output || "");
      continue;
    }
    if (type === "reasoning") {
      const txt = contentToText(o.content) || o.text || o.reasoning || "";
      if (txt) pendingReasoning.push(txt);
      continue;
    }
    if (type !== "assistant") continue;

    const b = ts > 0 ? bucketForDay(days, ts) : null;
    const exact = extractExplicitUsage(o);
    if (exact) {
      tracker.syncFromExact(exact);
      pendingReasoning = [];
      if (b) {
        addExact(b, exact, exact.model || model);
        b.filesScanned = 1;
      }
    } else {
      const outParts = [...pendingReasoning];
      pendingReasoning = [];
      const txt = contentToText(o.content) || o.text || "";
      if (txt) outParts.push(txt);
      if (Array.isArray(o.tool_calls) && o.tool_calls.length > 0) outParts.push(JSON.stringify(o.tool_calls));
      const joined = outParts.join("\n");
      if (joined) {
        const est = tracker.recordAssistantTurn(joined, !!b);
        if (est && b) {
          addEstimated(b, est, model);
          b.filesScanned = 1;
        }
      }
    }
  }
  return days;
}

export function parseGrokSessionFile(filePath, range) {
  return grokSessionDays(filePath).get(range.date) || emptyBucket();
}

// ==================== 6. Cline / Roo Code ====================
function clineTaskDays(filePath) {
  const days = new Map();
  let arr;
  let fileMtime = 0;
  try {
    const st = statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return days;
    fileMtime = st.mtimeMs;
    arr = JSON.parse(readFileSync(filePath, "utf8"));
  } catch { return days; }
  if (!Array.isArray(arr)) return days;

  const states = new Map(); // dayKey -> { exactBucket, estBucket }
  const stateAt = (ts) => {
    if (!Number.isFinite(ts) || ts <= 0) return null;
    const key = localDayKey(ts);
    let st = states.get(key);
    if (!st) { st = { exactBucket: emptyBucket(), estBucket: emptyBucket() }; states.set(key, st); }
    return st;
  };
  const tracker = createContextTracker(2400);

  for (const msg of arr) {
    if (!msg || typeof msg !== "object") continue;
    const ts = parseTs(msg.ts, fileMtime);
    const st = stateAt(ts);
    const text = typeof msg.text === "string" ? msg.text : "";

    if (msg.type === "say" && msg.say === "api_req_started" && text.startsWith("{")) {
      try {
        const info = JSON.parse(text);
        const exact = extractExplicitUsage(info);
        if (exact) {
          tracker.syncFromExact(exact);
          if (st) addExact(st.exactBucket, exact, exact.model || "cline");
        }
      } catch {}
    } else if (msg.type === "say" && (msg.say === "text" || msg.say === "reasoning") && text) {
      const est = tracker.recordAssistantTurn(text, !!st);
      if (est && st) addEstimated(st.estBucket, est, "cline");
    } else if (msg.type === "say" && msg.say === "user_feedback" && text) {
      tracker.addInputText(text);
    }
  }

  for (const [key, st] of states) {
    const chosen = st.exactBucket.exactTurns > 0 ? st.exactBucket : st.estBucket;
    if (chosen.turns > 0) chosen.filesScanned = 1;
    days.set(key, chosen);
  }
  return days;
}

export function parseClineTaskFile(filePath, range) {
  return clineTaskDays(filePath).get(range.date) || emptyBucket();
}

// ==================== 7. 通用自定义客户端文件夹逆向估算 ====================
function genericOutputDays(filePath, defaultModel = "custom") {
  const days = new Map();
  let st;
  try { st = statSync(filePath); } catch { return days; }
  if (st.size === 0 || st.size > MAX_GENERIC_FILE_BYTES) return days;

  let raw = "";
  try { raw = readFileSync(filePath, "utf8"); } catch { return days; }
  const ext = extname(filePath).toLowerCase();

  if (ext === ".jsonl" || ext === ".ndjson") {
    const tracker = createContextTracker(1600);
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const ts = parseTs(o.timestamp ?? o.time ?? o.created_at ?? o.ts, st.mtimeMs);
      const b = ts > 0 ? bucketForDay(days, ts) : null;
      const exact = extractExplicitUsage(o);
      if (exact) {
        tracker.syncFromExact(exact);
        if (b) { addExact(b, exact, exact.model || defaultModel); b.filesScanned = 1; }
        continue;
      }
      const role = String(o.role || o.message?.role || o.type || "").toLowerCase();
      const txt = contentToText(o.content ?? o.message?.content) || o.thinking || o.text || o.output || "";
      if (!txt) continue;
      if (role.includes("user") || role.includes("tool_result")) {
        tracker.addInputText(txt);
      } else if (role.includes("assistant") || role.includes("model") || role.includes("thought") || role.includes("output") || role.includes("response")) {
        const est = tracker.recordAssistantTurn(txt, !!b);
        if (est && b) { addEstimated(b, est, o.model || defaultModel); b.filesScanned = 1; }
      }
    }
    return days;
  }

  // 普通日志/Markdown/JSON 输出：仅在文件修改时间落于对应日期内时，按文本量逆向推算大致输出与上下文消耗
  if (st.mtimeMs > 0) {
    const b = bucketForDay(days, st.mtimeMs);
    const outTok = estimateTokensFromText(raw);
    if (b && outTok > 0) {
      addEstimated(b, {
        input: Math.max(256, Math.round(outTok * 1.4)),
        cacheRead: Math.round(outTok * 0.8),
        output: outTok,
      }, defaultModel);
      b.filesScanned = 1;
    }
  }
  return days;
}

export function parseGenericOutputFile(filePath, range, defaultModel = "custom") {
  try {
    if (statSync(filePath).mtimeMs < range.startMs) return emptyBucket();
  } catch { return emptyBucket(); }
  return genericOutputDays(filePath, defaultModel).get(range.date) || emptyBucket();
}

// ==================== 组合分析器（文件级跨天分桶 LRU 缓存 + 时间片异步扫描 + 融合去重） ====================

export function createUsageAnalyzer({ root, agents, zstdBin = "zstd", connectorsOff = false, paths = null } = {}) {
  const FILE_DAYS_CACHE_MAX = 1500;  // 缓存文件个数上限：超限时仅淘汰最久未用的一项，绝不整表 clear
  const SCAN_CACHE_MAX = 512;        // 单日扫描聚合缓存上限（仅缓存 scanned 结果，liveUsage 每次实时融合）
  const SCAN_TTL_MS = 15_000;        // 单日 scanned 结果复用窗口（与历史行为一致）
  const MAX_SLICE_MS = 20;           // 异步扫描主线程单次连续占用上限（ms），超出即 setImmediate 让出事件循环

  const fileDaysCache = new Map();   // cacheKey -> { mtimeMs, size, data: Map<dayKey, bucket>|object }
  const scanCache = new Map();       // `${date}|${scope}` -> { at, bySource, kimiLegacyTails, durationMs }
  const inflightWindows = new Map(); // 相同窗口异步请求单飞去重
  let scanQueue = Promise.resolve(); // 异步扫描串行队列，避免多个跨月请求并发抢占主线程
  let fileParseCount = 0;            // 实际触发文件内容解析的次数（缓存命中不计数）

  function statWithWal(filePath) {
    const st = statSync(filePath);
    let mtimeMs = st.mtimeMs;
    let size = st.size;
    const ext = extname(filePath).toLowerCase();
    if (ext === ".store" || ext === ".sqlite" || ext === ".db") {
      try {
        const wal = statSync(`${filePath}-wal`);
        if (wal.mtimeMs > mtimeMs) mtimeMs = wal.mtimeMs;
        size += wal.size;
      } catch {}
    }
    return { mtimeMs, size };
  }

  /** 按文件路径（而非日期）缓存跨天分桶结果：一个文件解析一次即可服务所有历史月份查询 */
  function cachedDays(cacheKey, filePath, parserFn) {
    let st;
    try { st = statWithWal(filePath); } catch { return null; }
    const hit = fileDaysCache.get(cacheKey);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      // 触碰刷新 LRU 顺序
      fileDaysCache.delete(cacheKey);
      fileDaysCache.set(cacheKey, hit);
      return hit.data;
    }
    const data = parserFn(filePath);
    fileParseCount++;
    fileDaysCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, data });
    while (fileDaysCache.size > FILE_DAYS_CACHE_MAX) {
      const oldestKey = fileDaysCache.keys().next().value;
      fileDaysCache.delete(oldestKey);
    }
    return data;
  }

  function pruneScanCache() {
    while (scanCache.size > SCAN_CACHE_MAX) {
      const oldestKey = scanCache.keys().next().value;
      scanCache.delete(oldestKey);
    }
  }

  function resolveClientPaths(bindings = {}) {
    if (paths) return paths;
    const defaultChatStoreDir = IS_WIN
      ? join(process.env.LOCALAPPDATA || join(HOME, "AppData", "Local"), "Google", "Gemini")
      : join(HOME, "Library", "Caches", "com.google.GeminiMacOS", "Gemini");
    const customGeminiPath = String(bindings?.["gemini-desktop"]?.path || "").trim();
    const customIsStore = customGeminiPath && discoverGeminiChatStores(customGeminiPath).length > 0;
    return {
      antigravity: String(bindings?.antigravity?.path || "").trim() || join(HOME, ".gemini", "antigravity", "brain"),
      "gemini-desktop": customGeminiPath || join(HOME, ".gemini", "antigravity", "brain"),
      "gemini-chat-store": customIsStore ? customGeminiPath : defaultChatStoreDir,
      "gemini-tasks": join(HOME, ".gemini", "tasks"),
      "deepseek-harness": String(bindings?.["deepseek-harness"]?.path || "").trim() || join(HOME, ".dsh", "sessions"),
      "kimi-wire": String(bindings?.["kimi-desktop"]?.path || "").trim() || join(
        APP_SUPPORT, "kimi-desktop", "daimon-share", "daimon", "runtime", "kimi-code", "home", "sessions",
      ),
      "kimi-agent": join(APP_SUPPORT, "kimi-desktop", "kimi-agent"),
      ...(() => {
        const custom = String(bindings?.codex?.path || "").trim();
        if (custom && existsSync(custom)) {
          try { if (statSync(custom).isDirectory()) return { "codex-sessions": custom }; } catch {}
        }
        return { "codex-sessions": join(HOME, ".codex", "sessions"),
          "codex-archive": join(HOME, ".codex", "archived_sessions") };
      })(),
      anthropic: (() => {
        const custom = String(bindings?.anthropic?.path || "").trim();
        return custom ? [custom] : [
          join(HOME, ".claude", "projects"),
          join(HOME, ".config", "claude", "projects"),
        ];
      })(),
      "grok-desktop": String(bindings?.["grok-desktop"]?.path || "").trim() || join(HOME, ".grok", "sessions"),
      "mimo-desktop": (() => {
        const custom = String(bindings?.["mimo-desktop"]?.path || "").trim();
        return custom ? [custom] : [
          join(APP_SUPPORT, "mimocode"),
          join(HOME, ".mimocode"),
        ];
      })(),
      cline: (() => {
        const custom = String(bindings?.cline?.path || "").trim();
        return custom ? [custom] : [
          join(APP_SUPPORT, "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks"),
          join(APP_SUPPORT, "Cursor", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks"),
          join(APP_SUPPORT, "Code", "User", "globalStorage", "rooveterinaryinc.roo-cline", "tasks"),
        ];
      })(),
    };
  }

  /**
   * 构建一次跨段扫描计划：所有目录 walk 只做一遍，每个文件只生成一个解析任务；
   * tasks（读盘/解压/JSON.parse）与 flushers（纯内存分桶合并）分离，便于在 tasks 之间按时间片让出事件循环。
   */
  function buildScanPlan({ startMs, dateKeys, scope = "bound" }) {
    const t0 = Date.now();
    const uniqueDates = [...new Set(dateKeys)].sort();
    const dateSet = new Set(uniqueDates);
    const bindings = agents?.bindings || {};
    const want = (src) => scope === "all" || bindings?.[src]?.enabled === true;
    const p = resolveClientPaths(bindings);
    const perDay = new Map();
    for (const d of uniqueDates) perDay.set(d, { out: {}, kimiLegacyTails: [] });

    const tasks = [];
    const flushers = [];

    const recordForDay = (source, d, bucket) => {
      const entry = perDay.get(d);
      if (!entry || !bucket || (bucket.input + bucket.cacheRead + bucket.output) <= 0) return;
      const out = entry.out;
      if (out[source]) {
        mergeBucket(out[source], bucket);
        out[source].method = deriveMethod(out[source]);
      } else {
        bucket.method = deriveMethod(bucket);
        out[source] = bucket;
      }
    };

    // 每个来源独立维护「日期 -> 当日累加桶」，保证 mergeBucket / deriveMethod / model 覆盖顺序与单日扫描一致
    const makeSourceAgg = () => {
      const aggs = new Map();
      return {
        at(d) {
          let b = aggs.get(d);
          if (!b) { b = emptyBucket(); aggs.set(d, b); }
          return b;
        },
        flush(source, filter = null) {
          for (const [d, agg] of aggs) {
            if (filter && !filter(d, agg)) continue;
            recordForDay(source, d, agg);
          }
        },
      };
    };

    // 1a. Gemini Antigravity
    const useDedicatedAg = bindings?.antigravity?.enabled === true
      || !!(paths && paths.antigravity)
      || (scope === "all" && !paths && bindings?.["gemini-desktop"]?.enabled !== true);
    const agSource = useDedicatedAg ? "antigravity" : "gemini-desktop";
    const agDir = (useDedicatedAg ? (p.antigravity || p["gemini-desktop"]) : p["gemini-desktop"]);
    if (want(agSource) && agDir && existsSync(agDir)) {
      const sa = makeSourceAgg();
      for (const f of discoverAntigravityFiles(agDir)) {
        let st;
        try { st = statSync(f); } catch { continue; }
        if (st.mtimeMs < startMs) continue;
        tasks.push(() => {
          const days = cachedDays("ag|" + f, f, (fp) => antigravityDays(fp));
          if (!days) return;
          for (const [d, part] of days) if (dateSet.has(d)) mergeBucket(sa.at(d), part);
        });
      }
      flushers.push(() => sa.flush(agSource));
    }

    // 1b. Gemini 普通聊天 ChatInfo2.store
    const chatStoreTarget = p["gemini-chat-store"]
      || (paths && p["gemini-desktop"] && discoverGeminiChatStores(p["gemini-desktop"]).length > 0 ? p["gemini-desktop"] : null);
    const geminiChatTurns = new Map(); // d -> 1b 合并后的 turns（>0 则该日跳过 1c 目录兜底，与单日语义一致）
    if (want("gemini-desktop") && chatStoreTarget && existsSync(chatStoreTarget)) {
      const sa = makeSourceAgg();
      for (const f of discoverGeminiChatStores(chatStoreTarget)) {
        let st;
        try { st = statWithWal(f); } catch { continue; }
        if (st.mtimeMs < startMs) continue;
        tasks.push(() => {
          const days = cachedDays("gemini-store|" + f, f, (fp) => geminiChatStoreDays(fp));
          if (!days) return;
          for (const [d, part] of days) if (dateSet.has(d)) mergeBucket(sa.at(d), part);
        });
      }
      flushers.push(() => {
        for (const d of uniqueDates) {
          const b = sa.at(d);
          if (b.turns > 0) geminiChatTurns.set(d, b.turns);
          recordForDay("gemini-desktop", d, b);
        }
      });
    }

    // 1c. Gemini 普通聊天兜底（~/.gemini/tasks/c_* 目录 mtime/birthtime）
    if (want("gemini-desktop") && p["gemini-tasks"] && existsSync(p["gemini-tasks"])) {
      let times = [];
      tasks.push(() => { times = geminiTaskDirTimes(p["gemini-tasks"]); });
      flushers.push(() => {
        for (const d of uniqueDates) {
          if ((geminiChatTurns.get(d) || 0) > 0) continue;
          const r = dayRange(d);
          const taskAgg = emptyBucket();
          let matchedDirs = 0;
          for (const { latestMs, birthMs } of times) {
            if ((latestMs >= r.startMs && latestMs < r.endMs) || (birthMs >= r.startMs && birthMs < r.endMs)) {
              matchedDirs++;
              addEstimated(taskAgg, { input: 4500, cacheRead: 9000, output: 1400 }, "gemini-chat-task");
            }
          }
          if (matchedDirs > 0) taskAgg.filesScanned = matchedDirs;
          recordForDay("gemini-desktop", d, taskAgg);
        }
      });
    }

    // 2. DeepSeek Harness
    if (want("deepseek-harness") && p["deepseek-harness"] && existsSync(p["deepseek-harness"])) {
      const sa = makeSourceAgg();
      const files = walkFiles(p["deepseek-harness"], {
        maxDepth: 4,
        filter: (_fp, name, st) =>
          st.mtimeMs >= startMs && (name.endsWith(".jsonl.zstd") || name.endsWith(".jsonl")),
      });
      for (const f of files) {
        tasks.push(() => {
          const days = cachedDays("dsh|" + f.path, f.path, (fp) => dshDays(fp, zstdBin || "zstd"));
          if (!days) return;
          for (const [d, part] of days) if (dateSet.has(d)) mergeBucket(sa.at(d), part);
        });
      }
      flushers.push(() => sa.flush("deepseek-harness"));
    }

    // 3. Kimi Desktop（wire.jsonl 按文件一次解析全部日期桶；fallback 仅在该日 wire turns===0 时合并）
    if (want("kimi-desktop")) {
      const sa = makeSourceAgg();
      const legacyByDate = new Map();
      if (p["kimi-wire"] && existsSync(p["kimi-wire"])) {
        const files = walkFiles(p["kimi-wire"], {
          maxDepth: 4,
          filter: (_fp, name, st) => name === "wire.jsonl" && st.mtimeMs >= startMs,
        });
        for (const f of files) {
          tasks.push(() => {
            const kd = cachedDays("kimi-wire|" + f.path, f.path, (fp) => kimiWireData(fp));
            if (!kd) return;
            for (const d of uniqueDates) {
              const part = kd.days.get(d);
              if (part) mergeBucket(sa.at(d), part);
              if (!part || !part.turns) {
                const tail = kimiLegacyTailBefore(kd.tailEvents, d);
                if (tail) {
                  if (!legacyByDate.has(d)) legacyByDate.set(d, []);
                  legacyByDate.get(d).push(tail);
                }
              }
            }
          });
        }
      }
      let cuDays = null;
      if (p["kimi-agent"]) {
        const cu = join(p["kimi-agent"], "conversation-context-usage.json");
        if (existsSync(cu)) {
          tasks.push(() => { cuDays = cachedDays("kimi-ctx|" + cu, cu, (fp) => kimiContextFallbackDays(fp)); });
        }
      }
      flushers.push(() => {
        for (const d of uniqueDates) {
          const agg = sa.at(d);
          if (agg.turns === 0 && cuDays) {
            mergeBucket(agg, cuDays.get(d));
          }
          recordForDay("kimi-desktop", d, agg);
        }
        for (const [d, tails] of legacyByDate) {
          if (perDay.has(d)) perDay.get(d).kimiLegacyTails = tails;
        }
      });
    }

    // 4. Codex（按 rollout UUID 去重，活动目录优先于归档目录）
    if (want("codex") && (p["codex-sessions"] || p["codex-archive"])) {
      const sa = makeSourceAgg();
      const sessions = new Map();
      for (const archived of [false, true]) {
        const dir = p[archived ? "codex-archive" : "codex-sessions"];
        const files = walkFiles(dir, {
          maxDepth: 5,
          filter: (_fp, name, st) => /\.jsonl(?:\.zstd?)?$/.test(name) && st.mtimeMs >= startMs,
        });
        for (const f of files) {
          const name = f.name.replace(/\.zstd?$/, "");
          const key = name.match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i)?.[1] || f.path.replace(/\.zstd?$/, "");
          const prior = sessions.get(key);
          if (!prior || (archived === prior.archived && f.name === name)) sessions.set(key, { ...f, archived });
        }
      }
      for (const f of sessions.values()) {
        tasks.push(() => {
          const days = cachedDays("codex|" + (f.archived ? "1" : "0") + "|" + f.path, f.path, (fp) => codexDays(fp, zstdBin, f.archived));
          if (!days) return;
          for (const [d, part] of days) {
            if (!dateSet.has(d) || !part?.turns) continue;
            const agg = sa.at(d);
            if (f.archived) agg.archivedTokens = (agg.archivedTokens || 0) + part.input + part.cacheRead + part.output;
            if (part.reviewTokens) agg.reviewTokens = (agg.reviewTokens || 0) + part.reviewTokens;
            const model = codexModel(agg.model, part.model);
            mergeBucket(agg, part);
            agg.model = model;
          }
        });
      }
      flushers.push(() => sa.flush("codex"));
    }

    // 5. Claude Code
    const claudeDirs = Array.isArray(p.anthropic) ? p.anthropic : (p.anthropic ? [p.anthropic] : []);
    if (want("anthropic") && claudeDirs.length > 0) {
      const sa = makeSourceAgg();
      for (const dir of claudeDirs) {
        if (!dir || !existsSync(dir)) continue;
        const files = walkFiles(dir, {
          maxDepth: 5,
          filter: (_fp, name, st) => name.endsWith(".jsonl") && st.mtimeMs >= startMs,
        });
        for (const f of files) {
          tasks.push(() => {
            const days = cachedDays("claude|" + f.path, f.path, (fp) => claudeCodeDays(fp));
            if (!days) return;
            for (const [d, part] of days) if (dateSet.has(d)) mergeBucket(sa.at(d), part);
          });
        }
      }
      flushers.push(() => sa.flush("anthropic"));
    }

    // 5b. Grok Build
    if (want("grok-desktop") && p["grok-desktop"] && existsSync(p["grok-desktop"])) {
      const sa = makeSourceAgg();
      const files = walkFiles(p["grok-desktop"], {
        maxDepth: 4,
        filter: (_fp, name, st) => name === "chat_history.jsonl" && st.mtimeMs >= startMs,
      });
      for (const f of files) {
        tasks.push(() => {
          const days = cachedDays("grok|" + f.path, f.path, (fp) => grokSessionDays(fp));
          if (!days) return;
          for (const [d, part] of days) if (dateSet.has(d)) mergeBucket(sa.at(d), part);
        });
      }
      flushers.push(() => sa.flush("grok-desktop"));
    }

    // 5c. Xiaomi MiMo Desktop / MiMo Code（每个目录按各日 startMs 分别取 mtime 最新前 MAX_GENERIC_FILES 个文件）
    const mimoDirs = Array.isArray(p["mimo-desktop"]) ? p["mimo-desktop"] : (p["mimo-desktop"] ? [p["mimo-desktop"]] : []);
    if (want("mimo-desktop") && mimoDirs.length > 0) {
      const sa = makeSourceAgg();
      for (const dir of mimoDirs) {
        if (!dir || !existsSync(dir)) continue;
        const files = walkFiles(dir, {
          maxDepth: 4,
          filter: (_fp, name, st) => {
            if (st.mtimeMs < startMs) return false;
            const ext = extname(name).toLowerCase();
            return ext === ".jsonl" || ext === ".ndjson" || ext === ".json";
          },
        }).sort((a, c) => c.mtimeMs - a.mtimeMs);
        const fileDates = new Map(); // path -> { f, dates: [] }
        for (const d of uniqueDates) {
          const ds = dayRange(d).startMs;
          const dayFiles = files.filter((f) => f.mtimeMs >= ds).slice(0, MAX_GENERIC_FILES);
          for (const f of dayFiles) {
            let entry = fileDates.get(f.path);
            if (!entry) { entry = { f, dates: [] }; fileDates.set(f.path, entry); }
            entry.dates.push(d);
          }
        }
        for (const { f, dates } of fileDates.values()) {
          tasks.push(() => {
            const days = cachedDays("mimo|" + f.path, f.path, (fp) => genericOutputDays(fp, "mimo-v2.6"));
            if (!days) return;
            for (const d of dates) mergeBucket(sa.at(d), days.get(d));
          });
        }
      }
      flushers.push(() => sa.flush("mimo-desktop"));
    }

    // 6. Cline / Roo Code
    if (want("cline") && Array.isArray(p.cline)) {
      const sa = makeSourceAgg();
      for (const dir of p.cline) {
        if (!dir || !existsSync(dir)) continue;
        const files = walkFiles(dir, {
          maxDepth: 2,
          filter: (_fp, name, st) => name === "ui_messages.json" && st.mtimeMs >= startMs,
        });
        for (const f of files) {
          tasks.push(() => {
            const days = cachedDays("cline|" + f.path, f.path, (fp) => clineTaskDays(fp));
            if (!days) return;
            for (const [d, part] of days) if (dateSet.has(d)) mergeBucket(sa.at(d), part);
          });
        }
      }
      flushers.push(() => sa.flush("cline"));
    }

    // 7. 自定义绑定客户端（同样按各日分别取前 MAX_GENERIC_FILES 个最新文件，每个文件跨日只解析一次）
    const dedicatedSources = new Set([
      "antigravity", "gemini-desktop", "deepseek-harness", "kimi-desktop",
      "codex", "anthropic", "grok-desktop", "mimo-desktop", "cline",
    ]);
    for (const [source, b] of Object.entries(bindings)) {
      if (!b || !b.path || !existsSync(b.path)) continue;
      if (!b.custom && dedicatedSources.has(source)) continue;
      if (scope !== "all" && b.enabled !== true) continue;
      const sa = makeSourceAgg();
      const files = walkFiles(b.path, {
        maxDepth: 3,
        filter: (_fp, name, st) => {
          if (st.mtimeMs < startMs) return false;
          const ext = extname(name).toLowerCase();
          return ext === ".jsonl" || ext === ".ndjson" || ext === ".json" || ext === ".md" || ext === ".log" || ext === ".txt";
        },
      }).sort((a, c) => c.mtimeMs - a.mtimeMs);
      const fileDates = new Map();
      for (const d of uniqueDates) {
        const ds = dayRange(d).startMs;
        const dayFiles = files.filter((f) => f.mtimeMs >= ds).slice(0, MAX_GENERIC_FILES);
        for (const f of dayFiles) {
          let entry = fileDates.get(f.path);
          if (!entry) { entry = { f, dates: [] }; fileDates.set(f.path, entry); }
          entry.dates.push(d);
        }
      }
      for (const { f, dates } of fileDates.values()) {
        tasks.push(() => {
          const days = cachedDays("generic|" + source + "|" + f.path, f.path, (fp) => genericOutputDays(fp, b.name || source));
          if (!days) return;
          for (const d of dates) mergeBucket(sa.at(d), days.get(d));
        });
      }
      flushers.push(() => sa.flush(source));
    }

    return { tasks, flushers, perDay, t0, durationMs: 0 };
  }

  function runPlanSync(plan) {
    for (const task of plan.tasks) task();
    for (const flush of plan.flushers) flush();
    plan.durationMs = Date.now() - plan.t0;
  }

  async function runPlanAsync(plan) {
    let sliceStart = Date.now();
    for (const task of plan.tasks) {
      task();
      if (Date.now() - sliceStart >= MAX_SLICE_MS) {
        await new Promise((resolve) => setImmediate(resolve));
        sliceStart = Date.now();
      }
    }
    for (const flush of plan.flushers) flush();
    plan.durationMs = Date.now() - plan.t0;
  }

  function storePlanIntoScanCache(plan, dates, scope) {
    const stamp = Date.now();
    for (const d of dates) {
      const entry = plan.perDay.get(d);
      if (!entry) continue;
      const key = `${d}|${scope}`;
      scanCache.delete(key);
      scanCache.set(key, {
        at: stamp,
        bySource: entry.out,
        kimiLegacyTails: entry.kimiLegacyTails,
        durationMs: plan.durationMs,
      });
    }
    pruneScanCache();
  }

  function missingDates(allDates, scope, refresh) {
    if (refresh) return [...allDates];
    const now = Date.now();
    return allDates.filter((d) => {
      const hit = scanCache.get(`${d}|${scope}`);
      return !(hit && now - hit.at < SCAN_TTL_MS);
    });
  }

  function ensureScannedSync(allDates, scope, refresh) {
    const toScan = [...new Set(missingDates(allDates, scope, refresh))].sort();
    if (!toScan.length) return;
    const plan = buildScanPlan({ startMs: dayRange(toScan[0]).startMs, dateKeys: toScan, scope });
    runPlanSync(plan);
    storePlanIntoScanCache(plan, toScan, scope);
  }

  function ensureScannedAsync(allDates, scope, refresh) {
    const run = async () => {
      // 进入队列后重新检查缓存：排在前面的扫描若已覆盖这些日期则直接复用，避免重复扫描
      const toScan = [...new Set(missingDates(allDates, scope, refresh))].sort();
      if (!toScan.length) return;
      const plan = buildScanPlan({ startMs: dayRange(toScan[0]).startMs, dateKeys: toScan, scope });
      await runPlanAsync(plan);
      storePlanIntoScanCache(plan, toScan, scope);
    };
    const next = scanQueue.then(run, run);
    scanQueue = next.then(() => {}, () => {});
    return next;
  }

  /**
   * 融合「客户端输出文件逆向分析」与「服务端实时采集 usage」，避免同一客户端重复累加。
   * 纯内存计算：scanned 可来自缓存，liveUsage 始终使用调用方最新快照。
   */
  function summarizeScanned({ date, normScope, liveUsage = {}, scanned, customPricing = null }) {
    const merged = {};
    const hasDedicatedAg = !!scanned.bySource.antigravity;
    let kimiReplayExcluded = 0;
    const allSources = new Set([...Object.keys(scanned.bySource), ...Object.keys(liveUsage || {})]);
    for (const src of allSources) {
      const f = scanned.bySource[src];
      const l = liveUsage?.[src];
      // 若已启用独立 antigravity 通道且扫描到当日文件，跳过历史遗留归在 gemini-desktop 下的 gemini-antigravity 条目防双计
      if (src === "gemini-desktop" && !f && hasDedicatedAg && l?.model === "gemini-antigravity") {
        continue;
      }
      const fTot = f ? (f.input + f.cacheRead + f.output) : 0;
      const lTot = l ? ((Number(l.input) || 0) + (Number(l.cacheRead) || 0) + (Number(l.output) || 0)) : 0;
      if (fTot <= 0 && lTot <= 0) continue;

      // 仅排除已证实的整笔旧版重放。当天有文件计量、来源已标注或任一字段不符时保留原有融合规则。
      if (src === "kimi-desktop" && !f && l && !l.method && scanned.kimiLegacyTails?.some((tail) =>
        ["input", "cacheRead", "output", "turns", "model"].every((key) => tail[key] === l[key]))) {
        kimiReplayExcluded = lTot;
        continue;
      }

      const isGeminiChatFile = src === "gemini-desktop" && /^gemini-chat/i.test(String(f?.model || ""));
      const isGeminiChatLive = src === "gemini-desktop" && /^gemini-chat/i.test(String(l?.model || ""));
      const isEphemeralCacheShrunk = isGeminiChatFile && isGeminiChatLive && (
        lTot > fTot || (f?.model === "gemini-chat-task" && lTot > 0)
      );
      if (f && fTot > 0 && !isEphemeralCacheShrunk) {
        merged[src] = { ...f, origin: lTot > 0 ? "merged" : "file" };
      } else if (l) {
        merged[src] = {
          input: Math.max(0, Number(l.input) || 0),
          cacheRead: Math.max(0, Number(l.cacheRead) || 0),
          output: Math.max(0, Number(l.output) || 0),
          turns: Math.max(0, Number(l.turns) || 0),
          model: l.model || f?.model || null,
          method: l.method || "live",
          exactTurns: Number(l.exactTurns) || (l.method ? 0 : Math.max(0, Number(l.turns) || 0)),
          estimatedTurns: Number(l.estimatedTurns) || 0,
          filesScanned: f?.filesScanned || 0,
          origin: fTot > 0 ? "merged" : "live",
        };
      }
    }

    const pricing = customPricing || loadCustomPricing(root);
    const summary = summarizeUsage(merged, pricing, { date });
    const totalFilesScanned = Object.values(summary.bySource).reduce((s, x) => s + (Number(x.filesScanned) || 0), 0);

    return {
      date,
      scope: normScope,
      analyzedAt: scanned.at || Date.now(),
      durationMs: scanned.durationMs || 0,
      totalFilesScanned,
      ...(merged.codex?.origin && merged.codex.origin !== "live" ? { codexLocal: {
        archivedTokens: merged.codex.archivedTokens || 0, reviewTokens: merged.codex.reviewTokens || 0,
      } } : {}),
      ...(kimiReplayExcluded ? { kimiReplayExcluded } : {}),
      ...(agents?.bindings?.["chatgpt-desktop"]?.enabled && !summary.bySource["chatgpt-desktop"]
        ? { chatgptUnmetered: true } : {}),
      ...summary,
    };
  }

  const EMPTY_SCANNED = { bySource: {}, kimiLegacyTails: [], durationMs: 0 };

  /**
   * 融合「客户端输出文件逆向分析」与「服务端实时采集 usage」，避免同一客户端重复累加。
   * @param {{ date?: string, scope?: "bound"|"all", refresh?: boolean, liveUsage?: Record<string, any> }} [opts]
   */
  function analyze({ date = "", scope = "bound", refresh = false, liveUsage = {} } = {}) {
    const range = dayRange(date);
    const normScope = scope === "all" ? "all" : "bound";
    const cacheKey = `${range.date}|${normScope}`;

    let scanned = EMPTY_SCANNED;
    if (!connectorsOff) {
      ensureScannedSync([range.date], normScope, refresh);
      scanned = scanCache.get(cacheKey) || EMPTY_SCANNED;
    }
    return summarizeScanned({ date: range.date, normScope, liveUsage, scanned });
  }

  function prepareWindow({ days = 7, scope = "bound", now = Date.now(), includeMonth = false, month = "" } = {}) {
    const normScope = scope === "all" ? "all" : "bound";
    const dates = recentDateKeys(days, now);
    const todayKey = localDayKey(now);
    const weekStart = weekStartDayKey(now);
    const wantMonth = !!includeMonth || /^\d{4}-\d{2}$/.test(String(month || "").trim());
    const monthInfo = wantMonth ? monthDateKeys(month, now) : null;

    const neededSet = new Set([weekStart, ...dates]);
    if (monthInfo) {
      for (const d of monthInfo.dates) {
        if (d <= todayKey) neededSet.add(d);
      }
    }
    const allDates = [...neededSet].sort();
    return { normScope, dates, todayKey, weekStart, monthInfo, allDates };
  }

  function assembleWindow(prep, liveUsageByDate, now) {
    const { normScope, dates, todayKey, weekStart, monthInfo, allDates } = prep;
    const customPricing = loadCustomPricing(root);
    const byDate = new Map();
    for (const date of allDates) {
      const scanned = connectorsOff
        ? EMPTY_SCANNED
        : (scanCache.get(`${date}|${normScope}`) || EMPTY_SCANNED);
      byDate.set(date, summarizeScanned({
        date,
        normScope,
        liveUsage: liveUsageByDate[date] || {},
        scanned,
        customPricing,
      }));
    }
    const dayItems = dates.map((d) => byDate.get(d));
    const weekItems = allDates.filter((d) => d >= weekStart && d <= todayKey).map((d) => byDate.get(d));

    const out = {
      scope: normScope,
      days: dayItems,
      today: dayItems[dayItems.length - 1],
      week: aggregateDaySummaries(weekItems, customPricing),
      summary7d: aggregateDaySummaries(dayItems, customPricing),
    };

    if (monthInfo) {
      const emptySummary = summarizeUsage({}, customPricing);
      const monthDays = monthInfo.dates.map((d) => {
        if (d <= todayKey && byDate.has(d)) return byDate.get(d);
        return {
          date: d,
          scope: normScope,
          future: d > todayKey,
          analyzedAt: now,
          durationMs: 0,
          totalFilesScanned: 0,
          ...emptySummary,
        };
      });
      const activeMonthItems = monthDays.filter((x) => !x.future);
      const monthAgg = aggregateDaySummaries(activeMonthItems, customPricing);
      out.monthKey = monthInfo.monthKey;
      out.month = {
        ...monthAgg,
        monthKey: monthInfo.monthKey,
        startDate: monthAgg.startDate || monthInfo.dates[0] || "",
        endDate: monthAgg.endDate || monthInfo.dates[monthInfo.dates.length - 1] || "",
      };
      out.monthDays = monthDays;
    }

    return out;
  }

  function analyzeWindow({ days = 7, scope = "bound", refresh = false, liveUsageByDate = {}, now = Date.now(), includeMonth = false, month = "" } = {}) {
    const prep = prepareWindow({ days, scope, now, includeMonth, month });
    if (!connectorsOff) ensureScannedSync(prep.allDates, prep.normScope, refresh);
    return assembleWindow(prep, liveUsageByDate, now);
  }

  /**
   * 异步窗口分析：多个月度请求串行执行、相同请求单飞去重、扫描每 20ms 让出一次事件循环，
   * 确保跨月冷扫描期间 /health、SSE 心跳、/state 等接口照常毫秒级响应。
   */
  async function analyzeWindowAsync({ days = 7, scope = "bound", refresh = false, liveUsageByDate = {}, now = Date.now(), includeMonth = false, month = "" } = {}) {
    const prep = prepareWindow({ days, scope, now, includeMonth, month });
    if (!connectorsOff) {
      const flightKey = `${prep.normScope}|${refresh ? 1 : 0}|${prep.allDates.join(",")}`;
      let flight = inflightWindows.get(flightKey);
      if (!flight) {
        flight = ensureScannedAsync(prep.allDates, prep.normScope, refresh)
          .finally(() => { inflightWindows.delete(flightKey); });
        inflightWindows.set(flightKey, flight);
      }
      await flight;
    }
    return assembleWindow(prep, liveUsageByDate, now);
  }

  return {
    analyze,
    analyzeWindow,
    analyzeWindowAsync,
    get connectorsOff() { return !!connectorsOff; },
    clearCache() {
      fileDaysCache.clear();
      scanCache.clear();
    },
    cacheStats() {
      return {
        fileDaysSize: fileDaysCache.size,
        fileDaysMax: FILE_DAYS_CACHE_MAX,
        scanDaysSize: scanCache.size,
        fileParseCount,
      };
    },
  };
}
