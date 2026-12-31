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
 *   - 文件级 (mtimeMs, size, date) 缓存：未变化文件 0ms 命中缓存，不重复读盘或解压 zstd。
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
export function parseAntigravityFile(filePath, range) {
  const b = emptyBucket();
  let raw = "";
  try {
    const st = statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return b;
    raw = readFileSync(filePath, "utf8");
  } catch { return b; }

  const tracker = createContextTracker(3500);
  let touched = false;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const type = String(o.type || "").toUpperCase();
    const ts = parseTs(o.created_at, 0);
    const inRange = ts >= range.startMs && ts < range.endMs;

    if (type === "USER_INPUT" || type === "SYSTEM_MESSAGE" || type === "GENERIC") {
      tracker.addInputText(o.content || "");
      continue;
    }
    if (type !== "PLANNER_RESPONSE") continue;

    const exact = extractExplicitUsage(o);
    if (exact) {
      tracker.syncFromExact(exact);
      if (inRange) {
        addExact(b, exact, o.model || "gemini-antigravity");
        touched = true;
      }
    } else {
      const outTxt = [o.thinking || "", o.content || "", o.tool_calls ? JSON.stringify(o.tool_calls) : ""].join("\n");
      const est = tracker.recordAssistantTurn(outTxt, inRange);
      if (est) {
        addEstimated(b, est, o.model || "gemini-antigravity");
        touched = true;
      }
    }
  }
  if (touched) b.filesScanned = 1;
  return b;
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
export function parseGeminiChatStore(dbPath, range) {
  const b = emptyBucket();
  if (!_DatabaseSync || !dbPath || !existsSync(dbPath)) return b;

  let db;
  try {
    db = new _DatabaseSync(dbPath, { open: true, readOnly: true });
  } catch {
    return b;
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
    return b;
  } finally {
    try { db.close(); } catch {}
  }

  if (!msgs.length) return b;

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

  let touched = false;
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

      const inRange = !hydratedContextOnly && effTs >= range.startMs && effTs < range.endMs;
      const est = tracker.recordAssistantTurnTokens(tok, inRange);
      if (est) {
        addEstimated(b, est, "gemini-chat");
        touched = true;
      }
    }
  }

  if (touched) b.filesScanned = 1;
  return b;
}

/**
 * Gemini 普通聊天任务目录兜底估算（仅读取 ~/.gemini/tasks/c_* 目录的 mtime/birthtime，绝不读取任何文件内容）：
 * 当 Caches 下的 ChatInfo2.store 被 Gemini.app 清理或尚未落盘时，至少为当日发生过活跃任务的会话保留保守底线估算。
 */
export function parseGeminiTasksDir(tasksDir, range) {
  const b = emptyBucket();
  if (!tasksDir || !existsSync(tasksDir)) return b;
  let entries = [];
  try { entries = readdirSync(tasksDir); } catch { return b; }
  let matchedDirs = 0;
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
export function parseDshFile(filePath, range, zstdBin = "zstd", opts = {}) {
  const b = emptyBucket();
  let raw = "";
  try {
    if (/\.zstd?$/i.test(filePath)) {
      raw = decompressZstdFile(filePath, zstdBin, opts).toString("utf8");
    } else {
      if (statSync(filePath).size > MAX_JSONL_BYTES) return b;
      raw = readFileSync(filePath, "utf8");
    }
  } catch { return b; }

  const tracker = createContextTracker(2400);
  let model = "deepseek";
  let touched = false;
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
    const inRange = ts >= range.startMs && ts < range.endMs;

    const exact = extractExplicitUsage(o);
    if (exact) {
      tracker.syncFromExact(exact);
      if (inRange) {
        addExact(b, exact, exact.model || model);
        touched = true;
      }
    } else {
      const blocks = o.data?.message?.content;
      const outTxt = contentToText(blocks);
      const est = tracker.recordAssistantTurn(outTxt, inRange);
      if (est) {
        addEstimated(b, est, model);
        touched = true;
      }
    }
  }
  if (touched) b.filesScanned = 1;
  return b;
}

// ==================== 3. Kimi Desktop ====================
export function parseKimiWireFile(filePath, range) {
  const b = emptyBucket();
  let raw = "";
  let fileMtime = 0;
  let legacyTailStart = Infinity;
  try {
    const st = statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return b;
    fileMtime = st.mtimeMs;
    const bytes = readFileSync(filePath);
    // 旧连接器只过滤最初 2 MiB 的完整行，后续块可能把过去几天的 usage 当成今日新增。
    const chunk = 2 * 1024 * 1024;
    if (bytes.length > chunk) {
      const cut = bytes.subarray(0, chunk).lastIndexOf(10) + 1;
      if (cut > 0) legacyTailStart = bytes.toString("utf8", 0, cut).length;
    }
    raw = bytes.toString("utf8");
  } catch { return b; }

  const exactBucket = emptyBucket();
  const estBucket = emptyBucket();
  const tracker = createContextTracker(2400);
  let model = "kimi";
  let pendingAssistant = [];
  let pendingTs = 0;

  const flushEstTurn = () => {
    if (!pendingAssistant.length) return;
    const txt = pendingAssistant.join("\n");
    pendingAssistant = [];
    const inRange = pendingTs >= range.startMs && pendingTs < range.endMs;
    const est = tracker.recordAssistantTurn(txt, inRange);
    if (est) addEstimated(estBucket, est, model);
    pendingTs = 0;
  };

  const legacyTail = emptyBucket();
  let offset = 0;
  for (const line of raw.split("\n")) {
    const inTail = offset >= legacyTailStart;
    offset += line.length + 1;
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const ts = parseTs(o.time ?? o.timestamp, fileMtime);
    const inRange = ts >= range.startMs && ts < range.endMs;
    if (o.model) model = o.model;

    if (o.type === "usage.record") {
      const exact = extractExplicitUsage(o);
      if (exact) {
        if (inTail && parseTs(o.time ?? o.timestamp, Infinity) < range.startMs) {
          addExact(legacyTail, exact, exact.model || model);
        }
        tracker.syncFromExact(exact);
        if (inRange) addExact(exactBucket, exact, exact.model || model);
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
        const est = tracker.recordAssistantTurn(txt, inRange);
        if (est) addEstimated(estBucket, est, model);
      }
    } else if (o.type === "context.append_message") {
      const m = o.message;
      const txt = contentToText(m?.content);
      if (m?.role === "user" || m?.role === "tool") {
        flushEstTurn();
        tracker.addInputText(txt);
      } else if (m?.role === "assistant" && txt) {
        const est = tracker.recordAssistantTurn(txt, inRange);
        if (est) addEstimated(estBucket, est, model);
      }
    } else if (o.type === "context.append_loop_event") {
      const ev = o.event;
      if (ev?.type === "content.part") {
        const p = ev.part;
        const t = p?.type === "think" ? p.think : p?.type === "text" ? p.text : "";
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

  // 同一文件若有精确 usage.record，则优先采用精确计量；否则采用文本逆向估算结果
  const chosen = exactBucket.exactTurns > 0 ? exactBucket : estBucket;
  if (chosen.turns > 0) chosen.filesScanned = 1;
  else if (legacyTail.turns) chosen.legacyTail = legacyTail;
  return chosen;
}

export function parseKimiContextUsageFallback(filePath, range) {
  const b = emptyBucket();
  if (!existsSync(filePath)) return b;
  let data;
  try { data = JSON.parse(readFileSync(filePath, "utf8")); } catch { return b; }
  if (!data || typeof data !== "object") return b;
  let touched = false;
  for (const v of Object.values(data)) {
    if (!v || typeof v !== "object") continue;
    const ts = parseTs(v.updatedAt, 0);
    if (ts < range.startMs || ts >= range.endMs) continue;
    const ctxTok = Number(v.contextTokens) || Math.round((Number(v.contextUsage) || 0) * (Number(v.maxContextTokens) || 262144));
    if (ctxTok <= 0) continue;
    // 保守底线估算：活跃上下文快照按 25% 新输入 / 70% 缓存 / 5% 输出拆分
    addEstimated(b, {
      input: Math.round(ctxTok * 0.25),
      cacheRead: Math.round(ctxTok * 0.70),
      output: Math.round(ctxTok * 0.05),
    }, v.model || "kimi");
    touched = true;
  }
  if (touched) b.filesScanned = 1;
  return b;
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
export function parseClaudeCodeFile(filePath, range) {
  const b = emptyBucket();
  let raw = "";
  let fileMtime = 0;
  try {
    const st = statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return b;
    fileMtime = st.mtimeMs;
    raw = readFileSync(filePath, "utf8");
  } catch { return b; }

  const tracker = createContextTracker(2800);
  const exactByReq = new Map(); // 按 requestId 去重流式分片 usage，保留同请求最终/最大计量
  let touched = false;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const ts = parseTs(o.timestamp ?? o.time, fileMtime);
    const inRange = ts >= range.startMs && ts < range.endMs;

    if (o.type === "user") {
      tracker.addInputText(contentToText(o.message?.content));
      continue;
    }
    if (o.type !== "assistant") continue;

    const exact = extractExplicitUsage(o);
    if (exact) {
      tracker.syncFromExact(exact);
      if (inRange) {
        const rid = o.requestId ? String(o.requestId) : "";
        if (rid) {
          const prev = exactByReq.get(rid);
          const tot = (exact.input || 0) + (exact.cacheRead || 0) + (exact.output || 0);
          const prevTot = prev ? ((prev.u.input || 0) + (prev.u.cacheRead || 0) + (prev.u.output || 0)) : -1;
          if (tot >= prevTot) exactByReq.set(rid, { u: exact, model: exact.model || "claude" });
        } else {
          addExact(b, exact, exact.model || "claude");
        }
        touched = true;
      }
    } else {
      const txt = contentToText(o.message?.content);
      const est = tracker.recordAssistantTurn(txt, inRange);
      if (est) {
        addEstimated(b, est, o.message?.model || "claude");
        touched = true;
      }
    }
  }
  for (const item of exactByReq.values()) {
    addExact(b, item.u, item.model);
  }
  if (touched) b.filesScanned = 1;
  return b;
}

// ==================== 5b. Grok Build (xAI CLI / Desktop) ====================
export function parseGrokSessionFile(filePath, range) {
  const b = emptyBucket();
  let raw = "";
  let fileMtime = 0;
  try {
    const st = statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return b;
    fileMtime = st.mtimeMs;
    raw = readFileSync(filePath, "utf8");
  } catch { return b; }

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
  let touched = false;

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const type = String(o.type || "").toLowerCase();
    const ts = parseTs(o.timestamp ?? o.created_at ?? o.time, fallbackTs);
    const inRange = ts >= range.startMs && ts < range.endMs;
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

    const exact = extractExplicitUsage(o);
    if (exact) {
      tracker.syncFromExact(exact);
      pendingReasoning = [];
      if (inRange) {
        addExact(b, exact, exact.model || model);
        touched = true;
      }
    } else {
      const outParts = [...pendingReasoning];
      pendingReasoning = [];
      const txt = contentToText(o.content) || o.text || "";
      if (txt) outParts.push(txt);
      if (Array.isArray(o.tool_calls) && o.tool_calls.length > 0) outParts.push(JSON.stringify(o.tool_calls));
      const joined = outParts.join("\n");
      if (joined) {
        const est = tracker.recordAssistantTurn(joined, inRange);
        if (est) {
          addEstimated(b, est, model);
          touched = true;
        }
      }
    }
  }
  if (touched) b.filesScanned = 1;
  return b;
}

// ==================== 6. Cline / Roo Code ====================
export function parseClineTaskFile(filePath, range) {
  const b = emptyBucket();
  let arr;
  let fileMtime = 0;
  try {
    const st = statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return b;
    fileMtime = st.mtimeMs;
    arr = JSON.parse(readFileSync(filePath, "utf8"));
  } catch { return b; }
  if (!Array.isArray(arr)) return b;

  const exactBucket = emptyBucket();
  const estBucket = emptyBucket();
  const tracker = createContextTracker(2400);

  for (const msg of arr) {
    if (!msg || typeof msg !== "object") continue;
    const ts = parseTs(msg.ts, fileMtime);
    const inRange = ts >= range.startMs && ts < range.endMs;
    const text = typeof msg.text === "string" ? msg.text : "";

    if (msg.type === "say" && msg.say === "api_req_started" && text.startsWith("{")) {
      try {
        const info = JSON.parse(text);
        const exact = extractExplicitUsage(info);
        if (exact) {
          tracker.syncFromExact(exact);
          if (inRange) addExact(exactBucket, exact, exact.model || "cline");
        }
      } catch {}
    } else if (msg.type === "say" && (msg.say === "text" || msg.say === "reasoning") && text) {
      const est = tracker.recordAssistantTurn(text, inRange);
      if (est) addEstimated(estBucket, est, "cline");
    } else if (msg.type === "say" && msg.say === "user_feedback" && text) {
      tracker.addInputText(text);
    }
  }

  const chosen = exactBucket.exactTurns > 0 ? exactBucket : estBucket;
  if (chosen.turns > 0) chosen.filesScanned = 1;
  return chosen;
}

// ==================== 7. 通用自定义客户端文件夹逆向估算 ====================
export function parseGenericOutputFile(filePath, range, defaultModel = "custom") {
  const b = emptyBucket();
  let st;
  try { st = statSync(filePath); } catch { return b; }
  if (st.size === 0 || st.size > MAX_GENERIC_FILE_BYTES) return b;
  if (st.mtimeMs < range.startMs) return b;

  let raw = "";
  try { raw = readFileSync(filePath, "utf8"); } catch { return b; }
  const ext = extname(filePath).toLowerCase();

  if (ext === ".jsonl" || ext === ".ndjson") {
    const tracker = createContextTracker(1600);
    let touched = false;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const ts = parseTs(o.timestamp ?? o.time ?? o.created_at ?? o.ts, st.mtimeMs);
      const inRange = ts >= range.startMs && ts < range.endMs;
      const exact = extractExplicitUsage(o);
      if (exact) {
        tracker.syncFromExact(exact);
        if (inRange) { addExact(b, exact, exact.model || defaultModel); touched = true; }
        continue;
      }
      const role = String(o.role || o.message?.role || o.type || "").toLowerCase();
      const txt = contentToText(o.content ?? o.message?.content) || o.thinking || o.text || o.output || "";
      if (!txt) continue;
      if (role.includes("user") || role.includes("tool_result")) {
        tracker.addInputText(txt);
      } else if (role.includes("assistant") || role.includes("model") || role.includes("thought") || role.includes("output") || role.includes("response")) {
        const est = tracker.recordAssistantTurn(txt, inRange);
        if (est) { addEstimated(b, est, o.model || defaultModel); touched = true; }
      }
    }
    if (touched) b.filesScanned = 1;
    return b;
  }

  // 普通日志/Markdown/JSON 输出：仅在文件修改时间落于目标日期内时，按文本量逆向推算大致输出与上下文消耗
  if (st.mtimeMs >= range.startMs && st.mtimeMs < range.endMs) {
    const outTok = estimateTokensFromText(raw);
    if (outTok > 0) {
      addEstimated(b, {
        input: Math.max(256, Math.round(outTok * 1.4)),
        cacheRead: Math.round(outTok * 0.8),
        output: outTok,
      }, defaultModel);
      b.filesScanned = 1;
    }
  }
  return b;
}

// ==================== 组合分析器（带文件级缓存与融合去重） ====================

export function createUsageAnalyzer({ root, agents, zstdBin = "zstd", connectorsOff = false, paths = null } = {}) {
  const fileCache = new Map(); // `${date}|${filePath}` -> { mtimeMs, size, bucket }
  const scanCache = new Map(); // `${date}|${scope}` -> { at, bySource, durationMs }
  const SCAN_TTL_MS = 15_000;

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

  function cachedParse(date, filePath, parserFn) {
    let st;
    try { st = statWithWal(filePath); } catch { return null; }
    const key = `${date}|${filePath}`;
    const hit = fileCache.get(key);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      return hit.bucket;
    }
    const bucket = parserFn(filePath);
    // 控制缓存规模防止跨月长期堆积（支持月度热力图快速切换命中缓存）
    if (fileCache.size > 2000) fileCache.clear();
    fileCache.set(key, { mtimeMs: st.mtimeMs, size: st.size, bucket });
    return bucket;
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

  function scanSourceFiles(range, scope = "bound") {
    const t0 = Date.now();
    const bindings = agents?.bindings || {};
    const want = (src) => scope === "all" || bindings?.[src]?.enabled === true;
    const p = resolveClientPaths(bindings);
    const out = {};

    const record = (source, bucket) => {
      if (!bucket || (bucket.input + bucket.cacheRead + bucket.output) <= 0) return;
      if (out[source]) {
        mergeBucket(out[source], bucket);
        out[source].method = deriveMethod(out[source]);
      } else {
        bucket.method = deriveMethod(bucket);
        out[source] = bucket;
      }
    };

    // 1a. Gemini Antigravity：若已独立启用 antigravity 通道（或显式提供 paths.antigravity），归入 antigravity；
    //     若仍使用旧版单通道仅启用 gemini-desktop，则向后兼容归入 gemini-desktop，绝不双计。
    const useDedicatedAg = bindings?.antigravity?.enabled === true
      || !!(paths && paths.antigravity)
      || (scope === "all" && !paths && bindings?.["gemini-desktop"]?.enabled !== true);
    const agSource = useDedicatedAg ? "antigravity" : "gemini-desktop";
    const agDir = (useDedicatedAg ? (p.antigravity || p["gemini-desktop"]) : p["gemini-desktop"]);
    if (want(agSource) && agDir && existsSync(agDir)) {
      const agg = emptyBucket();
      for (const f of discoverAntigravityFiles(agDir)) {
        let st;
        try { st = statSync(f); } catch { continue; }
        if (st.mtimeMs < range.startMs) continue;
        mergeBucket(agg, cachedParse(range.date, f, (fp) => parseAntigravityFile(fp, range)));
      }
      record(agSource, agg);
    }

    // 1b. Gemini 普通聊天（macOS ChatInfo2.store 加密元信息逆向估算，归入 gemini-desktop，与 antigravity 独立）
    const chatStoreTarget = p["gemini-chat-store"]
      || (paths && p["gemini-desktop"] && discoverGeminiChatStores(p["gemini-desktop"]).length > 0 ? p["gemini-desktop"] : null);
    let geminiChatFound = false;
    if (want("gemini-desktop") && chatStoreTarget && existsSync(chatStoreTarget)) {
      const agg = emptyBucket();
      for (const f of discoverGeminiChatStores(chatStoreTarget)) {
        let st;
        try { st = statWithWal(f); } catch { continue; }
        if (st.mtimeMs < range.startMs) continue;
        mergeBucket(agg, cachedParse(range.date, f, (fp) => parseGeminiChatStore(fp, range)));
      }
      if (agg.turns > 0) geminiChatFound = true;
      record("gemini-desktop", agg);
    }

    // 1c. Gemini 普通聊天兜底（~/.gemini/tasks/c_* 目录 mtime）：当 Caches 中 ChatInfo2.store 被清理或尚未落盘时保留保守底线估算
    if (want("gemini-desktop") && !geminiChatFound && p["gemini-tasks"] && existsSync(p["gemini-tasks"])) {
      const taskAgg = parseGeminiTasksDir(p["gemini-tasks"], range);
      record("gemini-desktop", taskAgg);
    }

    // 2. DeepSeek Harness
    if (want("deepseek-harness") && p["deepseek-harness"] && existsSync(p["deepseek-harness"])) {
      const agg = emptyBucket();
      const files = walkFiles(p["deepseek-harness"], {
        maxDepth: 4,
        filter: (_fp, name, st) =>
          st.mtimeMs >= range.startMs && (name.endsWith(".jsonl.zstd") || name.endsWith(".jsonl")),
      });
      for (const f of files) {
        mergeBucket(agg, cachedParse(range.date, f.path, (fp) => parseDshFile(fp, range, zstdBin || "zstd")));
      }
      record("deepseek-harness", agg);
    }

    const kimiLegacyTails = [];
    // 3. Kimi Desktop
    if (want("kimi-desktop")) {
      const agg = emptyBucket();
      if (p["kimi-wire"] && existsSync(p["kimi-wire"])) {
        const files = walkFiles(p["kimi-wire"], {
          maxDepth: 4,
          filter: (_fp, name, st) => name === "wire.jsonl" && st.mtimeMs >= range.startMs,
        });
        for (const f of files) {
          const part = cachedParse(range.date, f.path, (fp) => parseKimiWireFile(fp, range));
          if (part?.legacyTail) kimiLegacyTails.push(part.legacyTail);
          mergeBucket(agg, part);
        }
      }
      if (agg.turns === 0 && p["kimi-agent"]) {
        const cu = join(p["kimi-agent"], "conversation-context-usage.json");
        if (existsSync(cu)) {
          mergeBucket(agg, cachedParse(range.date, cu, (fp) => parseKimiContextUsageFallback(fp, range)));
        }
      }
      record("kimi-desktop", agg);
    }

    // 4. Codex
    if (want("codex") && (p["codex-sessions"] || p["codex-archive"])) {
      const agg = emptyBucket();
      // 归档移动、压缩期间，按 rollout UUID 去重，优先选择活动目录中的原件。
      const sessions = new Map();
      for (const archived of [false, true]) {
        const dir = p[archived ? "codex-archive" : "codex-sessions"];
        const files = walkFiles(dir, {
          maxDepth: 5,
          filter: (_fp, name, st) => /\.jsonl(?:\.zstd?)?$/.test(name) && st.mtimeMs >= range.startMs,
        });
        for (const f of files) {
          const name = f.name.replace(/\.zstd?$/, "");
          const key = name.match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i)?.[1] || f.path.replace(/\.zstd?$/, "");
          const prior = sessions.get(key);
          if (!prior || (archived === prior.archived && f.name === name)) sessions.set(key, { ...f, archived });
        }
      }
      for (const f of sessions.values()) {
        const part = cachedParse("codex-days", f.path, (fp) => codexDays(fp, zstdBin, f.archived))?.get(range.date);
        if (!part?.turns) continue;
        if (f.archived) agg.archivedTokens = (agg.archivedTokens || 0) + part.input + part.cacheRead + part.output;
        if (part.reviewTokens) agg.reviewTokens = (agg.reviewTokens || 0) + part.reviewTokens;
        const model = codexModel(agg.model, part?.model);
        mergeBucket(agg, part);
        agg.model = model;
      }
      record("codex", agg);
    }

    // 5. Claude Code（兼容 ~/.claude/projects 与 ~/.config/claude/projects，含子代理/工作流嵌套日志）
    const claudeDirs = Array.isArray(p.anthropic) ? p.anthropic : (p.anthropic ? [p.anthropic] : []);
    if (want("anthropic") && claudeDirs.length > 0) {
      const agg = emptyBucket();
      for (const dir of claudeDirs) {
        if (!dir || !existsSync(dir)) continue;
        const files = walkFiles(dir, {
          maxDepth: 5,
          filter: (_fp, name, st) => name.endsWith(".jsonl") && st.mtimeMs >= range.startMs,
        });
        for (const f of files) {
          mergeBucket(agg, cachedParse(range.date, f.path, (fp) => parseClaudeCodeFile(fp, range)));
        }
      }
      record("anthropic", agg);
    }

    // 5b. Grok Build (~/.grok/sessions/<cwd>/<uuid>/chat_history.jsonl)
    if (want("grok-desktop") && p["grok-desktop"] && existsSync(p["grok-desktop"])) {
      const agg = emptyBucket();
      const files = walkFiles(p["grok-desktop"], {
        maxDepth: 4,
        filter: (_fp, name, st) => name === "chat_history.jsonl" && st.mtimeMs >= range.startMs,
      });
      for (const f of files) {
        mergeBucket(agg, cachedParse(range.date, f.path, (fp) => parseGrokSessionFile(fp, range)));
      }
      record("grok-desktop", agg);
    }

    // 5c. Xiaomi MiMo Desktop / MiMo Code（XDG 数据目录结构化/估算回退）
    const mimoDirs = Array.isArray(p["mimo-desktop"]) ? p["mimo-desktop"] : (p["mimo-desktop"] ? [p["mimo-desktop"]] : []);
    if (want("mimo-desktop") && mimoDirs.length > 0) {
      const agg = emptyBucket();
      for (const dir of mimoDirs) {
        if (!dir || !existsSync(dir)) continue;
        const files = walkFiles(dir, {
          maxDepth: 4,
          filter: (_fp, name, st) => {
            if (st.mtimeMs < range.startMs) return false;
            const ext = extname(name).toLowerCase();
            return ext === ".jsonl" || ext === ".ndjson" || ext === ".json";
          },
        }).sort((a, c) => c.mtimeMs - a.mtimeMs).slice(0, MAX_GENERIC_FILES);
        for (const f of files) {
          mergeBucket(agg, cachedParse(range.date, f.path, (fp) => parseGenericOutputFile(fp, range, "mimo-v2.6")));
        }
      }
      record("mimo-desktop", agg);
    }

    // 6. Cline / Roo Code
    if (want("cline") && Array.isArray(p.cline)) {
      const agg = emptyBucket();
      for (const dir of p.cline) {
        if (!dir || !existsSync(dir)) continue;
        const files = walkFiles(dir, {
          maxDepth: 2,
          filter: (_fp, name, st) => name === "ui_messages.json" && st.mtimeMs >= range.startMs,
        });
        for (const f of files) {
          mergeBucket(agg, cachedParse(range.date, f.path, (fp) => parseClineTaskFile(fp, range)));
        }
      }
      record("cline", agg);
    }

    // 7. 自定义绑定客户端或用户手动指定了本地目录的其他预设客户端（通用输出文件逆向估算）
    const dedicatedSources = new Set([
      "antigravity", "gemini-desktop", "deepseek-harness", "kimi-desktop",
      "codex", "anthropic", "grok-desktop", "mimo-desktop", "cline",
    ]);
    for (const [source, b] of Object.entries(bindings)) {
      if (!b || !b.path || !existsSync(b.path)) continue;
      if (!b.custom && dedicatedSources.has(source)) continue;
      if (scope !== "all" && b.enabled !== true) continue;
      const agg = emptyBucket();
      const files = walkFiles(b.path, {
        maxDepth: 3,
        filter: (_fp, name, st) => {
          if (st.mtimeMs < range.startMs) return false;
          const ext = extname(name).toLowerCase();
          return ext === ".jsonl" || ext === ".ndjson" || ext === ".json" || ext === ".md" || ext === ".log" || ext === ".txt";
        },
      })
        .sort((a, c) => c.mtimeMs - a.mtimeMs)
        .slice(0, MAX_GENERIC_FILES);
      for (const f of files) {
        mergeBucket(agg, cachedParse(range.date, f.path, (fp) => parseGenericOutputFile(fp, range, b.name || source)));
      }
      record(source, agg);
    }

    return { bySource: out, kimiLegacyTails, durationMs: Date.now() - t0 };
  }

  /**
   * 融合「客户端输出文件逆向分析」与「服务端实时采集 usage」，避免同一客户端重复累加。
   * @param {{ date?: string, scope?: "bound"|"all", refresh?: boolean, liveUsage?: Record<string, any> }} [opts]
   */
  function analyze({ date = "", scope = "bound", refresh = false, liveUsage = {} } = {}) {
    const range = dayRange(date);
    const normScope = scope === "all" ? "all" : "bound";
    const cacheKey = `${range.date}|${normScope}`;

    let scanned = { bySource: {}, durationMs: 0 };
    if (!connectorsOff) {
      const hit = scanCache.get(cacheKey);
      if (!refresh && hit && Date.now() - hit.at < SCAN_TTL_MS) {
        scanned = hit;
      } else {
        const res = scanSourceFiles(range, normScope);
        scanned = { at: Date.now(), ...res };
        scanCache.set(cacheKey, scanned);
      }
    }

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
        // 文件分析按目标日期 [00:00, 24:00) 精确切分每一条记录，作为有落盘文件客户端的权威口径，
        // 避免历史跨天会话续聊误入实时 store 导致当日数据虚高；
        // 但 Gemini 普通聊天 ChatInfo2.store 位于易被清理的 Caches 目录，若当日已持久化的实时账本大于重建后的缓存
        // （或磁盘仅剩 tasks 目录底线兜底），保留实时采集的较大/更精细账本。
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

    const customPricing = loadCustomPricing(root);
    const summary = summarizeUsage(merged, customPricing, { date: range.date });
    const totalFilesScanned = Object.values(summary.bySource).reduce((s, x) => s + (Number(x.filesScanned) || 0), 0);

    return {
      date: range.date,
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

  /**
   * 连续多日分析（默认近 7 日，自动汇总自然周 Mon→今日、近 N 日总量，并按需返回指定自然月汇总与逐日热力图数据）。
   * 利用文件级 (date, filePath) 缓存：历史未变文件二次命中 0ms。
   */
  function analyzeWindow({ days = 7, scope = "bound", refresh = false, liveUsageByDate = {}, now = Date.now(), includeMonth = false, month = "" } = {}) {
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
    const byDate = new Map();
    for (const date of allDates) {
      byDate.set(date, analyze({
        date,
        scope: normScope,
        refresh,
        liveUsage: liveUsageByDate[date] || {},
      }));
    }
    const dayItems = dates.map((d) => byDate.get(d));
    const weekItems = allDates.filter((d) => d >= weekStart && d <= todayKey).map((d) => byDate.get(d));
    const customPricing = loadCustomPricing(root);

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

  return {
    analyze,
    analyzeWindow,
    get connectorsOff() { return !!connectorsOff; },
    clearCache() {
      fileCache.clear();
      scanCache.clear();
    },
  };
}
