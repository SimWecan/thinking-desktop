/**
 * core/store.mjs — 应用状态的唯一持有者
 *
 * 事件入栈、速率/来源/工具/token 统计、思考文本 backlog、今日统计落盘、
 * 快照缓冲，以及给 /state 与 SSE hello 用的 state() 派生。
 * 本模块不知道 HTTP 存在：事件通过注入的 onEvent 监听器外发（由组合根接 stream-hub）。
 */

import { summarizeUsage, loadCustomPricing } from "../pricing.mjs";

const RATE_WINDOW_MS = 10_000;
const TEXTS_MAX = 40;
const dayKey = (ts = Date.now()) => {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

export function extractWorkspace(source, session) {
  if (!session || typeof session !== "string") return null;
  const s = session.trim();
  if (!s || s === "default") return null;
  const clipWs = (w) => {
    const clean = String(w || "").replace(/^[-_./\\]+|[-_./\\]+$/g, "").trim();
    if (!clean || /^(default|main|agents|sessions|logs?|tmp)$/i.test(clean)) return null;
    if (/^[0-9a-f]{32}$/i.test(clean)) return null;
    return clean.length > 24 ? clean.slice(-24) : clean;
  };
  const dshMatch = s.match(/\/\.dsh\/sessions\/([^/]+)\//);
  if (dshMatch) {
    let ws = dshMatch[1].replace(/^--?|--?$/g, "").replace(/^(?:Users|home)-[^-]+-/i, "");
    const anchor = ws.match(/(?:Documents|Projects|Repos?|workspace|code|dev|src)-(.+)$/i);
    if (anchor && anchor[1]) ws = anchor[1];
    const repoAnchor = ws.match(/(?:^|-)repo-(.+)$/i);
    if (repoAnchor && repoAnchor[1]) ws = repoAnchor[1];
    return clipWs(ws);
  }
  const ccMatch = s.match(/\/\.claude\/projects\/([^/]+)\//);
  if (ccMatch) {
    let ws = ccMatch[1].replace(/^-+|-+$/g, "").replace(/^(?:Users|home)-[^-]+-/i, "");
    const anchor = ws.match(/(?:Documents|Projects|Repos?|workspace|code|dev|src)-(.+)$/i);
    if (anchor && anchor[1]) ws = anchor[1];
    const repoAnchor = ws.match(/(?:^|-)repo-(.+)$/i);
    if (repoAnchor && repoAnchor[1]) ws = repoAnchor[1];
    return clipWs(ws);
  }
  const kimiMatch = s.match(/\/sessions\/([^/]+)\/conv-[^/]+\//);
  if (kimiMatch) return clipWs(kimiMatch[1]);
  if (s.includes("/") || s.includes("\\")) {
    const parts = s.split(/[/\\]+/).filter(Boolean);
    if (parts.length >= 2) return clipWs(parts[parts.length - 2]);
    return null;
  }
  return clipWs(s);
}

function seriesFrom(buckets, now, seconds = 60) {
  const base = Math.floor(now / 1000);
  const out = [];
  for (let i = seconds - 1; i >= 0; i--) out.push(buckets.get(base - i) || 0);
  return out;
}

export function createStore({ root, fs: fsp }) {
  const { readFileSync, writeFileSync, mkdirSync, appendFileSync, readdirSync, unlinkSync, renameSync } = fsp;
  const fsPromises = fsp.promises || null;
  let dataDirReady = false;
  const ensureDataDir = () => {
    if (dataDirReady) return;
    mkdirSync(`${root}/data`, { recursive: true });
    dataDirReady = true;
  };

  // ---- 环形缓冲与统计（v1 语义逐行保留） ----
  let events = [], nextSweep = 0;   // 速率窗口只记来源、类型和时间，不按固定条数截断高峰
  const lastQuietAt = new Map();   // 来源 → 最近一条 status/token 的时间（限流用）
  const sourceStats = new Map();
  const secBuckets = new Map();    // 每秒事件数（速率曲线）
  const srcBuckets = new Map();    // source -> Map(sec -> count)：每个 agent 的 60s 曲线
  const tokenBySource = new Map(); // source -> 最近一次上下文计量
  const usageBySource = new Map(); // source -> 今日累计 { input, cacheRead, output, turns, model }
  let customPricing = loadCustomPricing(root);
  const reloadPricing = () => { customPricing = loadCustomPricing(root); return customPricing; };
  const toolCounts = new Map();    // 工具调用分布（key 小写合并，value 保留首次写法）
  let totalEvents = 0;
  let hasTestData = false;
  let lastEventAt = 0;

  // ---- 回合/工具进行中（含多 Agent 协同元数据与 waiting_input 待确认态） ----
  // 「还在跑」不等于「刚有事件」：长构建/长思考期间会话文件不追加新行，只看 lastWorkAt
  // 会把正在干活的 agent 误判成收工（壁纸转 30s 就停住）。这里跟住回合、工具与等待确认生命周期。
  const live = new Map();          // source -> Map(session -> liveEntry)
  const structuredAt = new Map();  // source -> { kind, at }：近期活跃的结构化/主动推送通道（用于降级去重被动 CPU 探测）
  const WORK_HOLD_MS = 20_000;     // 与 agents.thinking 的窗口一致
  const LIVE_MAX_SILENCE_MS = 20 * 60_000;   // 回合/工具完全静默的容忍上限，超时视为残留状态

  function markStructuredChannel(source, kind = "tools-push", ts = Date.now()) {
    if (!source) return;
    structuredAt.set(source, { kind, at: ts });
  }

  function hasRecentStructuredChannel(source, windowMs = 90_000, now = Date.now()) {
    const rec = structuredAt.get(source);
    return !!rec && now - rec.at <= windowMs;
  }

  function getStructuredChannels(windowMs = 90_000, now = Date.now()) {
    const out = {};
    for (const [src, rec] of structuredAt.entries()) {
      if (now - rec.at <= windowMs) out[src] = { kind: rec.kind, agoMs: now - rec.at };
    }
    return out;
  }

  // ---- 思考文本落盘：服务重启后 /texts 仍能回填 ----
  const TEXT_FILE = `${root}/data/texts.json`;
  let textBacklog = [];
  try { const arr = JSON.parse(readFileSync(TEXT_FILE, "utf8")); if (Array.isArray(arr)) textBacklog = arr.slice(-TEXTS_MAX); } catch {}
  let textSaveTimer = 0;

  // ---- 历史思考流异步批量写盘（避免每条 text 事件在热路径上同步 appendFileSync） ----
  const historyQueue = new Map();  // dayKey -> string[]
  let historyFlushTimer = 0;
  function flushHistoryAsync() {
    historyFlushTimer = 0;
    if (!historyQueue.size) return;
    const batches = [...historyQueue.entries()];
    historyQueue.clear();
    if (fsPromises?.appendFile) {
      try { ensureDataDir(); } catch {}
      for (const [d, lines] of batches) {
        fsPromises.appendFile(`${root}/data/history-${d}.jsonl`, lines.join("")).catch(() => {});
      }
    } else if (appendFileSync) {
      try { ensureDataDir(); } catch {}
      for (const [d, lines] of batches) {
        try { appendFileSync(`${root}/data/history-${d}.jsonl`, lines.join("")); } catch {}
      }
    }
  }
  function flushHistorySync() {
    if (historyFlushTimer) { clearTimeout(historyFlushTimer); historyFlushTimer = 0; }
    if (!historyQueue.size || !appendFileSync) return;
    const batches = [...historyQueue.entries()];
    historyQueue.clear();
    try { ensureDataDir(); } catch {}
    for (const [d, lines] of batches) {
      try { appendFileSync(`${root}/data/history-${d}.jsonl`, lines.join("")); } catch {}
    }
  }
  function queueHistory(day, line) {
    let arr = historyQueue.get(day);
    if (!arr) historyQueue.set(day, (arr = []));
    arr.push(line);
    if (!historyFlushTimer) {
      historyFlushTimer = setTimeout(flushHistoryAsync, 1000);
      historyFlushTimer.unref?.();
    }
  }

  // ---- 今日统计落盘（跨天自动换文件） ----
  const statsFile = () => `${root}/data/stats-${dayKey()}.json`;
  let statsSaveTimer = 0;
  let statsDay = dayKey();

  // ---- 自检/测试标志与快照缓冲（routes 经 store.flags / store.shot 访问） ----
  const flags = { shotAt: 0, testClickAt: 0, testPausedAt: 0, testPopupAt: 0 };
  const shot = {
    png: null, slot: null, lights: null, chart: null,
    panel: null, tray: null, ripple: null, savedAt: 0,
  };
  const clientsDebug = new Map();  // client key -> 最近一次页面遥测

  let onEvent = null;              // 组合根注入：接 stream-hub.broadcast
  let getUi = null;                // 组合根注入：读取实时 UI 配置（如 notifyMinSec）
  const lastErrorNotifyAt = new Map();

  function pruneHistory() {
    if (!readdirSync || !unlinkSync) return;
    const keepDays = Math.max(0, Number(getUi?.()?.historyDays ?? 7));
    if (keepDays <= 0) return;
    const cutoff = dayKey(Date.now() - keepDays * 86_400_000);
    try {
      for (const name of readdirSync(`${root}/data`)) {
        const m = name.match(/^history-(\d{4}-\d{2}-\d{2})\.jsonl$/);
        if (m && m[1] < cutoff) { try { unlinkSync(`${root}/data/${name}`); } catch {} }
      }
    } catch {}
  }

  function rolloverDay() {
    const d = dayKey();
    if (d === statsDay) return;
    if (statsSaveTimer) {
      clearTimeout(statsSaveTimer);
      statsSaveTimer = 0;
      writeStats();
    }
    statsDay = d;
    hasTestData = false;
    totalEvents = 0;
    toolCounts.clear();
    sourceStats.clear();
    tokenBySource.clear();
    usageBySource.clear();
    pruneHistory();
  }

  function blankLive(source, session = "default") {
    let bySession = live.get(source);
    if (!bySession) live.set(source, (bySession = new Map()));
    let L = bySession.get(session);
    if (!L) {
      bySession.set(session, (L = {
        turn: false, turnAt: 0, turnStartAt: 0, openTools: 0, toolAt: 0,
        waiting: false, waitingTitle: "", waitingMessage: "", waitingAt: 0,
        parentSessionId: "", role: "", phase: "", percent: null, workspace: "", updatedAt: 0,
      }));
    }
    return L;
  }

  function syncSessionMeta(L, p, ts) {
    if (p.parentSessionId) L.parentSessionId = String(p.parentSessionId).slice(0, 120);
    if (p.role) L.role = String(p.role).slice(0, 40);
    if (p.phase) L.phase = String(p.phase).slice(0, 80);
    if (p.percent != null && p.percent !== "" && Number.isFinite(Number(p.percent))) L.percent = Math.max(0, Math.min(100, Math.round(Number(p.percent))));
    if (p.workspace) L.workspace = String(p.workspace).slice(0, 80);
    L.updatedAt = ts;
  }

  /**
   * 事件 → 回合/工具/待确认生命周期。必须在 status 限流之前调用，
   * 否则快速 turn/start→turn/end（间隔 <1s）会把收尾那条丢掉，回合永远挂在「进行中」。
   */
  function trackLive(event) {
    const p = event.payload || {};
    const session = event.session || "default";
    if (event.type === "error") {
      const prev = lastErrorNotifyAt.get(event.source) || 0;
      if (event.ts - prev >= 5000) {
        lastErrorNotifyAt.set(event.source, event.ts);
        return { kind: "error", message: String(p.message || "error").slice(0, 140) };
      }
      return null;
    }
    if (event.type === "thought" || event.type === "text") {
      if (p.note === "waiting_input") return null;
      const hasMeta = !!(p.parentSessionId || p.role || p.phase || (p.percent != null && p.percent !== "" && Number.isFinite(Number(p.percent))));
      const existing = live.get(event.source)?.get(session);
      if (existing || hasMeta) {
        const L = existing || blankLive(event.source, session);
        syncSessionMeta(L, p, event.ts);
        L.waiting = false;
      }
      return null;
    }
    if (event.type === "tool_call") {
      const L = blankLive(event.source, session);
      syncSessionMeta(L, p, event.ts);
      L.waiting = false;
      L.openTools += 1;
      L.toolAt = event.ts;
      return null;
    }
    if (event.type === "tool_result") {
      const bySession = live.get(event.source);
      const L = bySession?.get(session);
      if (!L) return null;
      syncSessionMeta(L, p, event.ts);
      L.waiting = false;
      L.openTools = Math.max(0, L.openTools - 1);
      if (!L.openTools) L.toolAt = 0;
      if (!L.turn && !L.openTools && !L.waiting) bySession.delete(session);
      return null;
    }
    if (event.type !== "status") return null;

    // 待人工确认态（waiting_input）：独立于高速工作态与零 rAF 待机态
    if (p.waiting === true) {
      const L = blankLive(event.source, session);
      syncSessionMeta(L, p, event.ts);
      L.waiting = true;
      L.waitingTitle = String(p.title || "等待人工确认").slice(0, 80);
      L.waitingMessage = String(p.message || "").slice(0, 300);
      L.waitingAt = event.ts;
      return null;
    }

    // 回合/会话状态：数字 running 且不带 note（DSH turn/start·turn/end、Kimi/Antigravity/Tools 会话状态）
    if (typeof p.running === "number" && p.note === undefined) {
      const L = blankLive(event.source, session);
      if (p.running > 0) {
        syncSessionMeta(L, p, event.ts);
        if (!L.turn) L.turnStartAt = event.ts;
        L.turn = true;
        L.waiting = false;
        L.turnAt = event.ts;
        return null;
      }
      const durationMs = L.turn && L.turnStartAt ? Math.max(0, event.ts - L.turnStartAt) : 0;
      L.turn = false;
      L.waiting = false;
      L.turnAt = event.ts;
      L.turnStartAt = 0;
      L.openTools = 0; L.toolAt = 0;   // 收工：只清当前会话的未闭合工具并移除已完成会话条目防泄漏
      live.get(event.source)?.delete(session);
      const minMs = Math.max(5, Number(getUi?.()?.notifyMinSec ?? 30)) * 1000;
      if (durationMs >= minMs) return { kind: "done", durationMs };
      return null;
    }
    // 进程守护报「已退出」：清掉该来源下所有会话可能残留的回合/工具（崩溃时不会有 turn/end）
    if (p.running === false) {
      live.delete(event.source);
    }
    return null;
  }

  // 待确认可能是首个信号。只按本会话续期，避免同客户端其他会话延长已失效的状态。
  const lastSignalAt = (L) => Math.max(L.turnAt, L.toolAt, L.waitingAt, L.updatedAt);

  /** 该来源现在是否仍在工作（含「回合进行中 / 工具未返回」这类没有新事件的状态） */
  function isBusy(source, now = Date.now()) {
    const st = sourceStats.get(source);
    if (st && now - (st.lastWorkAt || 0) < WORK_HOLD_MS) return true;
    const bySession = live.get(source);
    if (!bySession) return false;
    for (const [sessKey, L] of bySession.entries()) {
      const lastSignal = lastSignalAt(L);
      if (now - lastSignal > LIVE_MAX_SILENCE_MS) {
        bySession.delete(sessKey);   // 清理超时残留会话，防 live Map 长期膨胀
        continue;
      }
      if (L.turn || (L.openTools || 0) > 0) return true;
    }
    if (!bySession.size) live.delete(source);
    return false;
  }

  function usageTotalOf(u) {
    if (!u || typeof u !== "object") return 0;
    return (Math.max(0, Number(u.input) || 0))
      + (Math.max(0, Number(u.cacheRead) || 0))
      + (Math.max(0, Number(u.output) || 0));
  }

  function normalizeUsageRecord(u, prev = null) {
    return {
      input: Math.max(0, Number(u.input) || 0),
      cacheRead: Math.max(0, Number(u.cacheRead) || 0),
      output: Math.max(0, Number(u.output) || 0),
      turns: Math.max(0, Number(u.turns) || 0),
      model: u.model || prev?.model || null,
      ...(u.method ? { method: u.method } : (prev?.method ? { method: prev.method } : {})),
      ...(u.exactTurns != null ? { exactTurns: Math.max(0, Number(u.exactTurns) || 0) } : {}),
      ...(u.estimatedTurns != null ? { estimatedTurns: Math.max(0, Number(u.estimatedTurns) || 0) } : {}),
      ...(u.filesScanned != null ? { filesScanned: Math.max(0, Number(u.filesScanned) || 0) } : {}),
    };
  }

  /**
   * 非破坏性回填当日用量到内存 usageBySource：
   * 供 POST /stats/analyze (sync:true) 写盘后同步回填内存，防止后续 saveStats() 空内存覆盖冲空当日账本。
   */
  function mergeUsage(date, incomingUsage) {
    rolloverDay();
    if (!incomingUsage || typeof incomingUsage !== "object") return false;
    if (date && date !== statsDay) return false;
    let changed = false;
    // 清理独立 antigravity 通道下遗留的 gemini-desktop/gemini-antigravity 重复项
    if (incomingUsage.antigravity && !incomingUsage["gemini-desktop"] && usageBySource.get("gemini-desktop")?.model === "gemini-antigravity") {
      usageBySource.delete("gemini-desktop");
      changed = true;
    }
    for (const [src, u] of Object.entries(incomingUsage)) {
      if (!u || typeof u !== "object") continue;
      const prev = usageBySource.get(src);
      const prevTot = usageTotalOf(prev);
      const newTot = usageTotalOf(u);
      const shouldTake = newTot > prevTot
        || (newTot > 0 && newTot === prevTot && !prev?.method && !!u.method);
      if (shouldTake) {
        usageBySource.set(src, normalizeUsageRecord(u, prev));
        changed = true;
      }
    }
    return changed;
  }

  function writeStats() {
    try {
      ensureDataDir();
      const target = `${root}/data/stats-${statsDay}.json`;
      // 非破坏性写盘：若磁盘上已存在同日且更大口径的 usage（如 /stats/analyze 刚回写），先合并保留再落盘
      try {
        const disk = JSON.parse(readFileSync(target, "utf8"));
        if (disk && disk.date === statsDay && disk.usage && typeof disk.usage === "object") {
          mergeUsage(statsDay, disk.usage);
        }
      } catch { /* 首次写盘或坏文件忽略 */ }
      const payload = JSON.stringify(statsSnapshotForDay());
      if (typeof renameSync === "function") {
        const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
        try {
          writeFileSync(tmp, payload);
          renameSync(tmp, target);
          return;
        } catch {
          try { unlinkSync?.(tmp); } catch {}
        }
      }
      writeFileSync(target, payload);
    } catch { /* 落盘失败不影响运行 */ }
  }

  function saveStats() {
    rolloverDay();
    if (statsSaveTimer) return;
    statsSaveTimer = setTimeout(() => {
      statsSaveTimer = 0;
      writeStats();
    }, 4000);
  }

  function restoreStats(d) {
    rolloverDay();
    if (hasTestData) {
      events = [];
      secBuckets.clear();
      srcBuckets.clear();
      lastQuietAt.clear();
    }
    hasTestData = !!d.hasTestData;
    totalEvents = Number(d.totalEvents) || 0;
    toolCounts.clear();
    for (const [k, v] of Object.entries(d.tools || {})) {
      const key = k.toLowerCase();
      const item = v && typeof v === "object"
        ? { name: String(v.name || k), count: Number(v.count) || 0 }
        : { name: k, count: Number(v) || 0 };
      const entry = toolCounts.get(key) || { name: item.name, count: 0, bySource: Object.create(null) };
      entry.count += item.count;
      for (const [src, count] of Object.entries(v?.bySource || {})) {
        if (Number.isSafeInteger(count) && count > 0) entry.bySource[src] = (entry.bySource[src] || 0) + count;
      }
      toolCounts.set(key, entry);
    }
    sourceStats.clear();
    for (const [k, v] of Object.entries(d.sources || {})) {
      sourceStats.set(k, { events: Number(v.events) || 0, lastEventAt: Number(v.lastEventAt) || 0, lastType: "restored", lastWorkAt: Number(v.lastWorkAt) || 0 });
    }
    tokenBySource.clear();
    for (const [k, v] of Object.entries(d.tokens || {})) {
      // 旧快照未记录窗口是否由默认值补齐，保守标注推算。
      if (v) tokenBySource.set(k, { ...v, estimated: v.estimated ?? !!v.window });
    }
    usageBySource.clear();
    for (const [k, v] of Object.entries(d.usage || {})) {
      if (v && typeof v === "object") {
        usageBySource.set(k, {
          input: Number(v.input) || 0,
          cacheRead: Number(v.cacheRead) || 0,
          output: Number(v.output) || 0,
          turns: Number(v.turns) || 0,
          model: v.model || null,
          ...(v.method ? { method: v.method } : {}),
          ...(v.exactTurns != null ? { exactTurns: Number(v.exactTurns) || 0 } : {}),
          ...(v.estimatedTurns != null ? { estimatedTurns: Number(v.estimatedTurns) || 0 } : {}),
        });
      }
    }
    lastEventAt = Math.max(0, ...[...sourceStats.values()].map((s) => s.lastEventAt));
    live.clear();
  }

  function loadStats() {
    try {
      const d = JSON.parse(readFileSync(statsFile(), "utf8"));
      if (d.date !== dayKey()) return;                    // 跨天：新的一天从 0 开始
      restoreStats(d);
      console.log(`[stats] 载入今日统计：${totalEvents} 事件 / ${toolCounts.size} 种工具`);
    } catch { /* 首日或坏文件 */ }
  }

  function saveTextBacklog() {
    if (textSaveTimer) return;
    textSaveTimer = setTimeout(() => {
      textSaveTimer = 0;
      try {
        mkdirSync(`${root}/data`, { recursive: true });
        writeFileSync(TEXT_FILE, JSON.stringify(textBacklog.slice(-TEXTS_MAX)));
      } catch { /* 落盘失败不影响运行 */ }
    }, 1200);
  }

  /** 序列化用：导出今日统计（/stats GET 与 SIGTERM 落盘共用同一形状） */
  function statsSnapshot() {
    rolloverDay();
    return statsSnapshotForDay();
  }

  function statsSnapshotForDay() {
    return {
      date: statsDay,
      hasTestData,
      totalEvents,
      tools: Object.fromEntries(toolCounts),
      sources: Object.fromEntries([...sourceStats].map(([k, v]) => [k, { events: v.events, lastEventAt: v.lastEventAt, lastWorkAt: v.lastWorkAt }])),
      tokens: Object.fromEntries(tokenBySource),
      usage: Object.fromEntries(usageBySource),
    };
  }

  const pausedQueue = [];            // 测试暂停期间缓冲的真实事件（resume 后回放，不丢数据）
  const PAUSED_QUEUE_MAX = 500;      // 上限防长时间暂停导致内存膨胀（超出丢最旧）

  function pushEvent(event) {
    if (flags.testPausedAt && !event.__test) {
      // 测试隔离：真实 agent 的活动不干扰测试画面，但事件不丢弃——缓冲待 resume 回放
      if (pausedQueue.length >= PAUSED_QUEUE_MAX) pausedQueue.shift();
      pausedQueue.push(event);
      return;
    }
    rolloverDay();
    const notify = trackLive(event);   // 先记回合/工具生命周期：status 限流不能让 turn/end 丢失
    const isUsageToken = event.type === "token"
      && !event.payload?.snapshot
      && (event.payload?.input != null || event.payload?.cacheRead != null || event.payload?.output != null);
    if (!event.__test && (event.type === "status" || (event.type === "token" && !isUsageToken))) {
      const prev = lastQuietAt.get(event.source) || 0;
      if (event.ts - prev < 1000) {
        if (notify) onEvent?.({ source: event.source, session: event.session, type: "notify", ts: event.ts, payload: notify });
        return;              // 状态/快照类事件 1s 内合并，避免刷屏；真实 usage 计量永不丢弃
      }
      lastQuietAt.set(event.source, event.ts);
    }
    console.log(`[event] ${event.source} · ${event.type}`, JSON.stringify(event.payload).slice(0, 120));
    if (event.__test) hasTestData = true;
    const now = Date.now();
    if (now >= nextSweep) {
      events = events.filter((e) => e.ts > now - RATE_WINDOW_MS && e.ts <= now);
      nextSweep = now + 1000;
    }
    events.push({ source: event.source, type: event.type, ts: event.ts });
    lastEventAt = event.ts;
    const st = sourceStats.get(event.source) ?? { events: 0, lastEventAt: 0, lastType: "", lastWorkAt: 0 };
    st.events += 1;
    st.lastEventAt = event.ts;
    st.lastType = event.type;
    if (event.type !== "status" && !event.payload?.snapshot) st.lastWorkAt = event.ts;
    sourceStats.set(event.source, st);
    totalEvents += 1;
    const sec = Math.floor(event.ts / 1000);
    secBuckets.set(sec, (secBuckets.get(sec) || 0) + 1);
    if (secBuckets.size > 240) for (const k of secBuckets.keys()) if (k < sec - 180) secBuckets.delete(k);
    let sb = srcBuckets.get(event.source);
    if (!sb) srcBuckets.set(event.source, (sb = new Map()));
    sb.set(sec, (sb.get(sec) || 0) + 1);
    if (sb.size > 240) for (const k of sb.keys()) if (k < sec - 180) sb.delete(k);
    if (event.type === "tool_call") {
      const raw = String(event.payload?.name || "tool");
      const key = raw.toLowerCase();   // bash / Bash 合并计数，显示首次出现的写法
      const entry = toolCounts.get(key) || { name: raw, count: 0, bySource: Object.create(null) };
      entry.count++;
      entry.bySource[event.source] = (entry.bySource[event.source] || 0) + 1;
      toolCounts.set(key, entry);
    }
    let outEvent = event;
    if (event.type === "text" && event.payload?.text) {
      const workspace = (event.payload.workspace ? String(event.payload.workspace).slice(0, 24) : null)
        || extractWorkspace(event.source, event.session)
        || undefined;
      const item = { source: event.source, ts: event.ts, ...(event.__test ? { test: true } : {}), text: event.payload.text, kind: event.payload.kind, ...(workspace ? { workspace } : {}) };
      textBacklog.push(item);
      if (textBacklog.length > TEXTS_MAX) textBacklog.shift();
      saveTextBacklog();
      if (workspace && !event.payload.workspace) {
        outEvent = { ...event, payload: { ...event.payload, workspace } };
      }
      const ui = getUi?.();
      if (!event.__test && (fsPromises?.appendFile || appendFileSync) && ui?.saveHistory !== false && (ui?.historyDays ?? 7) > 0) {
        queueHistory(dayKey(event.ts), JSON.stringify({ ...item, text: String(item.text).slice(0, 2000) }) + "\n");
      }
    }
    if (event.type === "token") {
      const p = event.payload || {};
      // 同一次上报才可配对。模型容量、累计用量或上一会话的 used 都不能替代当前占用。
      const used = Number.isFinite(p.used) && p.used >= 0 ? p.used : null;
      const window = Number.isFinite(p.window) && p.window > 0 ? p.window : null;
      const ratio = p.pct ?? p.maxUsage ?? (window && used != null ? used / window : null);
      const pct = Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : null;
      if (used != null || pct != null || window || p.snapshot) {
        tokenBySource.set(event.source, {
          model: p.model ?? null, used, window, pct,
          estimated: !!p.estimatedWindow || p.method === "estimated",
          conversations: p.conversations ?? null,
          at: event.ts,
        });
      }
      if (!p.snapshot && (p.input != null || p.cacheRead != null || p.output != null)) {
        const u = usageBySource.get(event.source) ?? { input: 0, cacheRead: 0, output: 0, turns: 0, model: null };
        u.input += Math.max(0, Number(p.input) || 0);
        u.cacheRead += Math.max(0, Number(p.cacheRead) || 0);
        u.output += Math.max(0, Number(p.output) || 0);
        if (!p.deltaOnly) {
          u.turns += 1;
          if (p.method === "estimated") {
            u.estimatedTurns = (Number(u.estimatedTurns) || 0) + 1;
            u.method = (Number(u.exactTurns) || 0) > 0 ? "hybrid" : "estimated";
          } else if (p.method === "exact" || u.method === "estimated" || u.method === "hybrid") {
            u.exactTurns = (Number(u.exactTurns) || 0) + 1;
            u.method = (Number(u.estimatedTurns) || 0) > 0 ? "hybrid" : "exact";
          }
        } else if (p.method === "estimated" && !u.method) {
          u.method = "estimated";
        }
        if (p.model) u.model = p.model;
        usageBySource.set(event.source, u);
      }
    }
    saveStats();
    onEvent?.(outEvent);
    if (notify) {
      onEvent?.({ source: event.source, session: event.session, type: "notify", ts: event.ts, payload: notify, ...(event.__test ? { __test: true } : {}) });
    }
  }

  /** /state 与 SSE hello 的完整快照（deps：agent 注册表与 UI 配置，由调用方注入） */
  function state({ agents, ui, presence, panel = false }) {
    const now = Date.now();
    rolloverDay();
    const window = events.filter((e) => e.ts <= now && now - e.ts < RATE_WINDOW_MS);
    const rate = (window.length / RATE_WINDOW_MS) * 1000; // 事件/秒
    const byType = Object.create(null);
    for (const e of window) byType[e.type] = (byType[e.type] || 0) + 1;
    const bySource = Object.create(null);
    for (const e of window) bySource[e.source] = (bySource[e.source] || 0) + 1;
    return {
      now,
      date: statsDay,
      hasTestData,
      rateWindowSec: RATE_WINDOW_MS / 1000,
      lastEventAt,
      idleMs: now - lastEventAt,
      rate: Math.round(rate * 100) / 100,
      byType,
      bySource,
      shot: Date.now() - flags.shotAt < 3000,
      shotFull: Date.now() - (flags.shotFullAt || 0) < 3000,   // 本次快照要全分辨率
      testClick: Date.now() - flags.testClickAt < 3000,
      testPopup: Date.now() - flags.testPopupAt < 6000,
      testPaused: !!flags.testPausedAt,
      sources: [...sourceStats.entries()].map(([source, s]) => {
        const bySession = live.get(source);
        let turn = false;
        let openTools = 0;
        if (bySession) {
          for (const L of bySession.values()) {
            const lastSignal = lastSignalAt(L);
            if (now - lastSignal > LIVE_MAX_SILENCE_MS) continue;
            if (L.turn) turn = true;
            openTools += L.openTools || 0;
          }
        }
        return {
          source,
          events: s.events,
          lastType: s.lastType,
          agoMs: now - s.lastEventAt,
          workAgoMs: s.lastWorkAt ? now - s.lastWorkAt : null,
          // busy = 仍在工作：刚有事件，或回合/工具还没结束（长构建期间也保持亮着）
          busy: isBusy(source, now),
          turn,
          openTools,
        };
      }),
      series: seriesFrom(secBuckets, now, 60),
      agentSeries: Object.fromEntries([...srcBuckets].map(([src, b]) => [src, seriesFrom(b, now, 60)])),
      tokens: Object.fromEntries(tokenBySource),
      usage: summarizeUsage(usageBySource, customPricing),
      toolCalls: [...toolCounts.values()].reduce((sum, t) => sum + t.count, 0),
      tools: [...toolCounts.values()].sort((a, b) => b.count - a.count).slice(0, 8).map((t) => ({ name: t.name, count: t.count })),
      totalEvents,
      agents: agents.agents(sourceStats, now, presence, isBusy),
      waitingInputs: (() => {
        const list = [];
        for (const [source, bySession] of live.entries()) {
          for (const [sessionId, L] of bySession.entries()) {
            if (!L.waiting) continue;
            if (now - (L.waitingAt || L.updatedAt || 0) > LIVE_MAX_SILENCE_MS) continue;
            list.push({
              source,
              sessionId,
              title: L.waitingTitle || "等待人工确认",
              message: L.waitingMessage || "",
              role: L.role || "",
              parentSessionId: L.parentSessionId || "",
              agoMs: now - (L.waitingAt || L.updatedAt || now),
            });
          }
        }
        return list;
      })(),
      activeSessions: (() => {
        const list = [];
        for (const [source, bySession] of live.entries()) {
          for (const [sessionId, L] of bySession.entries()) {
            const lastSig = lastSignalAt(L);
            if (!lastSig || now - lastSig > LIVE_MAX_SILENCE_MS) continue;
            if (!L.turn && !L.openTools && !L.waiting && now - lastSig > WORK_HOLD_MS) continue;
            list.push({
              source,
              sessionId,
              parentSessionId: L.parentSessionId || "",
              role: L.role || "",
              phase: L.phase || "",
              percent: L.percent,
              workspace: L.workspace || "",
              turn: !!L.turn,
              openTools: L.openTools || 0,
              waiting: !!L.waiting,
              agoMs: now - lastSig,
            });
          }
        }
        // 父会话优先，子会话紧跟其后，方便看板展示多 Agent 协同树
        list.sort((a, b) => (a.parentSessionId ? 1 : 0) - (b.parentSessionId ? 1 : 0) || a.agoMs - b.agoMs);
        // 看板先按客户端过滤，再截取展示条数。普通快照保持原有上限。
        return panel ? list : list.slice(0, 16);
      })(),
      structuredChannels: getStructuredChannels(90_000, now),
      view: agents.view,
      ui,
    };
  }

  function dismissWaiting({ source = "", sessionId = "" } = {}) {
    let dismissed = 0;
    for (const [src, bySession] of live.entries()) {
      if (source && src !== source) continue;
      for (const [sess, L] of bySession.entries()) {
        if (sessionId && sess !== sessionId) continue;
        if (!L.waiting) continue;
        L.waiting = false;
        L.waitingTitle = "";
        L.waitingMessage = "";
        L.waitingAt = 0;
        dismissed++;
        if (!L.turn && !L.openTools) bySession.delete(sess);
      }
      if (!bySession.size) live.delete(src);
    }
    return { dismissed };
  }

  return {
    pushEvent,
    state,
    dismissWaiting,
    get lastEventAt() { return lastEventAt; },
    markStructuredChannel,
    hasRecentStructuredChannel,
    getStructuredChannels,
    statsSnapshot,
    loadStats,
    saveStats,
    mergeUsage,
    rolloverDay,
    reloadPricing,
    /** 恢复真实事件流：回放暂停期间缓冲的事件（须先清 testPausedAt 再调用） */
    flushPaused() {
      const q = pausedQueue.splice(0);
      for (const e of q) pushEvent(e);
      return q.length;
    },
    get pausedCount() { return pausedQueue.length; },
    /** 组合根注入：事件外发通道（接 stream-hub.broadcast） */
    setOnEvent(fn) { onEvent = fn; },
    setUiGetter(fn) { getUi = fn; },
    flushOnExit() {   // SIGTERM/SIGINT：未落盘的统计、文本墙与历史队列立刻写一次
      if (statsSaveTimer) { clearTimeout(statsSaveTimer); statsSaveTimer = 0; }
      if (textSaveTimer) {
        clearTimeout(textSaveTimer); textSaveTimer = 0;
        try { ensureDataDir(); writeFileSync(TEXT_FILE, JSON.stringify(textBacklog.slice(-TEXTS_MAX))); } catch {}
      }
      flushHistorySync();
      writeStats();
    },
    flags,
    shot,
    clientsDebug,
    sourceStats,
    toolCounts,
    tokenBySource,
    isBusy,   // 路由层（/agents 等）要按同一口径判断「仍在工作」
    get textBacklog() { return textBacklog; },
    queryHistory({ date, source, q, limit = 100 } = {}) {
      flushHistorySync();   // 查询前先刷出缓冲中的最新记录，保证读写一致
      const dates = [];
      try {
        for (const name of (readdirSync ? readdirSync(`${root}/data`) : [])) {
          const m = name.match(/^history-(\d{4}-\d{2}-\d{2})\.jsonl$/);
          if (m) dates.push(m[1]);
        }
      } catch {}
      dates.sort((a, b) => (a < b ? 1 : -1));
      const targetDate = date && date !== "all" ? (/^\d{4}-\d{2}-\d{2}$/.test(date) ? date : dayKey()) : (date === "all" ? "all" : dayKey());
      const targetFiles = targetDate === "all" ? dates : (dates.includes(targetDate) ? [targetDate] : []);
      const needle = q ? String(q).trim().toLowerCase() : "";
      const srcFilter = source ? String(source).trim() : "";
      const matched = [];
      for (const d of targetFiles) {
        let raw = "";
        try { raw = readFileSync(`${root}/data/history-${d}.jsonl`, "utf8"); } catch { continue; }
        for (const line of raw.split("\n")) {
          if (!line.trim()) continue;
          let item;
          try { item = JSON.parse(line); } catch { continue; }
          if (srcFilter && item.source !== srcFilter) continue;
          if (needle) {
            const hay = `${item.text || ""} ${item.workspace || ""} ${item.source || ""}`.toLowerCase();
            if (!hay.includes(needle)) continue;
          }
          matched.push(item);
        }
      }
      matched.sort((a, b) => (b.ts || 0) - (a.ts || 0));
      const cap = Math.max(1, Math.min(500, Number(limit) || 100));
      return { date: targetDate, dates, total: matched.length, items: matched.slice(0, cap) };
    },
    replaceTexts(arr) {   // /texts POST：原子替换（取消待写定时器并立即落盘）
      if (textSaveTimer) { clearTimeout(textSaveTimer); textSaveTimer = 0; }
      textBacklog = arr;
      try { ensureDataDir(); writeFileSync(TEXT_FILE, JSON.stringify(textBacklog)); } catch {}
    },
    restoreStats,
  };
}
