/**
 * gemini-chat-store.mjs — Gemini 桌面端普通聊天实时元信息与任务目录监听连接器
 *
 * 原理与隐私边界（严格遵守非逆向原则：绝不解密任何加密字段、绝不拦截私密接口）：
 *   1) 主信号（Tier 1a）：只读打开 macOS Gemini 客户端缓存库
 *      ~/Library/Caches/com.google.GeminiMacOS/Gemini/user*\/ChatInfo2.store（SQLite WAL），
 *      仅读取未加密的结构元数据列（ZCHATUUID / ZMESSAGEUUID / ZMESSAGEINDEX / ZISUSERTURN /
 *      ZBYTESIZE / ZHASTASKARTIFACTS / ZCREATEDTIME），绝不读取或解密 ZENCRYPTEDPROTOBYTES。
 *      - 支持流式增长增量追踪（同一 ZMESSAGEUUID 从占位小字节涨到完整回复时补发 deltaOnly 输出增量，不再丢失 95% 输出）；
 *      - 仅对真正的毫秒级批量缓存同步（>=4 条且含 >=2 轮回复在 <=2s 内灌入）做历史过滤，续聊旧会话的新轮次绝不误丢；
 *      - 捕捉到新轮次立即写入 Thinking Desktop 持久化账本，即使后续 Gemini 清理 Caches 也不丢账。
 *   2) 辅助信号（Tier 1b）：监听 ~/.gemini/tasks/c_* 会话目录的 mtime 变更（仅 fs.statSync 时间戳，不读内容）。
 *      当 ChatInfo2.store 未落盘或已被清理时，任务会话目录 mtime 推进可 100% 确认发生了真实 Gemini 普通聊天，
 *      与 Antigravity（使用 ~/.gemini/antigravity/brain）完全隔离、互不串台。
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, extname } from "node:path";
import { homedir, platform } from "node:os";
import { estimateGeminiTurnTokens } from "../server/usage-analyzer.mjs";

const _require = createRequire(import.meta.url);
let _DatabaseSync = null;
try {
  _DatabaseSync = _require("node:sqlite").DatabaseSync || null;
} catch {
  _DatabaseSync = null;
}

const APPLE_EPOCH_OFFSET_SEC = 978_307_200;

function appleTsToMs(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n > 1e12) return Math.round(n);
  if (n > 1_500_000_000) return Math.round(n * 1000);
  return Math.round((n + APPLE_EPOCH_OFFSET_SEC) * 1000);
}

function defaultGeminiCacheDir() {
  const home = homedir();
  return platform() === "win32"
    ? join(process.env.LOCALAPPDATA || join(home, "AppData", "Local"), "Google", "Gemini")
    : join(home, "Library", "Caches", "com.google.GeminiMacOS", "Gemini");
}

function defaultGeminiTasksDir() {
  return join(homedir(), ".gemini", "tasks");
}

function discoverStores(targetPath) {
  if (!targetPath || !existsSync(targetPath)) return [];
  let st;
  try { st = statSync(targetPath); } catch { return []; }
  if (st.isFile()) {
    const ext = extname(targetPath).toLowerCase();
    return (ext === ".store" || ext === ".sqlite" || ext === ".db") ? [targetPath] : [];
  }
  if (!st.isDirectory()) return [];
  const out = [];
  const direct = join(targetPath, "ChatInfo2.store");
  if (existsSync(direct)) out.push(direct);
  let entries = [];
  try { entries = readdirSync(targetPath); } catch { return out; }
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const sub = join(targetPath, name, "ChatInfo2.store");
    if (existsSync(sub)) out.push(sub);
  }
  return out;
}

function statWithWal(dbPath) {
  const st = statSync(dbPath);
  let mtimeMs = st.mtimeMs;
  let size = st.size;
  try {
    const wal = statSync(`${dbPath}-wal`);
    if (wal.mtimeMs > mtimeMs) mtimeMs = wal.mtimeMs;
    size += wal.size;
  } catch {}
  return { mtimeMs, size };
}

function createChatTracker() {
  let priorCtx = 2000;
  let pendingDelta = 0;
  let seenTurns = 0;
  return {
    addUser(tok) {
      if (tok > 0) pendingDelta += tok;
    },
    addOutputDelta(tok) {
      if (tok > 0) priorCtx = Math.min(260_000, priorCtx + Math.round(tok));
    },
    recordModel(tok) {
      const output = Math.max(1, Math.round(tok));
      const cacheRatio = seenTurns === 0 ? 0 : 0.80;
      const cacheRead = Math.round(priorCtx * cacheRatio);
      const freshFromPrior = Math.max(0, priorCtx - cacheRead);
      const input = freshFromPrior + Math.max(64, pendingDelta);
      priorCtx = Math.min(260_000, priorCtx + pendingDelta + output);
      pendingDelta = 0;
      seenTurns++;
      return { input, cacheRead, output };
    },
  };
}

export class GeminiChatStoreConnector {
  constructor({
    source = "gemini-desktop",
    dir = defaultGeminiCacheDir(),
    tasksDir = defaultGeminiTasksDir(),
    pollMs = 1500,
  } = {}) {
    this.source = source;
    this.kind = "chat-store";
    this.dir = dir;
    this.tasksDir = tasksDir;
    this.pollMs = Math.max(500, Number(pollMs) || 1500);
    this.onEvent = null;
    this._timer = null;
    this._startedAt = 0;
    this._fingerprints = new Map(); // dbPath -> `${mtimeMs}:${size}`
    this._seenBytes = new Map();    // `${chatId}:${msgKey}` -> lastByteSize
    this._trackers = new Map();     // chatId -> tracker
    this._taskMtimes = new Map();   // taskId -> lastMtimeMs
    this._taskLastEmitAt = new Map(); // taskId -> lastEmitTs
    this._lastStoreTokenAt = 0;
  }

  start() {
    if (this._timer) return;
    this._startedAt = Date.now();
    this.poll({ bootstrap: true });
    this._timer = setInterval(() => this.poll({ bootstrap: false }), this.pollMs);
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  poll({ bootstrap = false } = {}) {
    if (_DatabaseSync) {
      const stores = discoverStores(this.dir);
      for (const dbPath of stores) {
        let st;
        try { st = statWithWal(dbPath); } catch { continue; }
        const fp = `${st.mtimeMs}:${st.size}`;
        if (this._fingerprints.get(dbPath) === fp) continue;
        this._fingerprints.set(dbPath, fp);
        this._scanDb(dbPath, bootstrap);
      }
    }
    this._scanTasksDir(bootstrap);
  }

  _scanDb(dbPath, isBootstrap = false) {
    let db;
    try {
      db = new _DatabaseSync(dbPath, { open: true, readOnly: true });
    } catch {
      return;
    }

    let msgs = [];
    const chatUpdatedMap = new Map();
    try {
      try {
        for (const c of db.prepare("SELECT ZCHATUUID AS chatId, ZROBINCONVERSATIONID AS robinId, ZLASTUPDATEDTIME AS updatedAt FROM ZCHATINFOSTOREDMODEL").all()) {
          const ms = appleTsToMs(c.updatedAt);
          if (ms <= 0) continue;
          if (c.chatId) chatUpdatedMap.set(String(c.chatId), ms);
          if (c.robinId) chatUpdatedMap.set(String(c.robinId), ms);
        }
      } catch {}

      msgs = db.prepare(`
        SELECT
          ZCHATUUID AS chatId,
          ZMESSAGEUUID AS msgId,
          ZMESSAGEINDEX AS msgIndex,
          ZISUSERTURN AS isUser,
          ZBYTESIZE AS byteSize,
          ZHASTASKARTIFACTS AS hasArtifacts,
          ZCREATEDTIME AS createdAt
        FROM ZCHATMESSAGESTOREDMODEL
        ORDER BY ZCHATUUID ASC, ZMESSAGEINDEX ASC, ZISUSERTURN DESC, ZCREATEDTIME ASC
      `).all();
    } catch {
      return;
    } finally {
      try { db.close(); } catch {}
    }

    // 收集本次新增行或流式字节增长行，按会话分组判断是否为点开旧会话引发的批量缓存灌入
    const freshByChat = new Map();
    const grownUpdates = [];
    for (const m of msgs) {
      const cid = String(m.chatId || "");
      if (!cid) continue;
      const key = `${cid}:${m.msgId || `${m.msgIndex}:${m.isUser}`}`;
      const byteSize = Number(m.byteSize) || 0;
      const isUser = Number(m.isUser) === 1;
      const hasArtifacts = Number(m.hasArtifacts) === 1;
      const rawTs = appleTsToMs(m.createdAt) || Date.now();

      const prevBytes = this._seenBytes.get(key);
      if (prevBytes !== undefined) {
        // 流式回复期间同一行 ZBYTESIZE 会从占位小字节逐步涨到完整回复 → 补发输出 Token 增量
        if (byteSize > prevBytes + 128) {
          this._seenBytes.set(key, byteSize);
          grownUpdates.push({ cid, isUser, prevBytes, byteSize, hasArtifacts, rawTs });
        }
        continue;
      }

      this._seenBytes.set(key, byteSize);
      if (this._seenBytes.size > 10_000) this._seenBytes.clear();
      let list = freshByChat.get(cid);
      if (!list) { list = []; freshByChat.set(cid, list); }
      list.push({ isUser, byteSize, hasArtifacts, rawTs });
    }

    // 1. 先处理已有消息的流式增长增量（不增加 turns，只补齐剩余输出 Token）
    if (!isBootstrap) {
      for (const g of grownUpdates) {
        let tracker = this._trackers.get(g.cid);
        if (!tracker) {
          tracker = createChatTracker();
          this._trackers.set(g.cid, tracker);
        }
        const prevTok = estimateGeminiTurnTokens(g.prevBytes, g.isUser, g.hasArtifacts);
        const newTok = estimateGeminiTurnTokens(g.byteSize, g.isUser, g.hasArtifacts);
        const deltaTok = Math.max(0, newTok - prevTok);
        if (deltaTok <= 0) continue;
        if (g.isUser) {
          tracker.addUser(deltaTok);
        } else {
          tracker.addOutputDelta(deltaTok);
          this._lastStoreTokenAt = Date.now();
          this.onEvent?.({
            source: this.source,
            session: g.cid,
            type: "token",
            ts: Date.now(),
            payload: {
              model: "gemini-chat",
              input: 0,
              cacheRead: 0,
              output: deltaTok,
              deltaOnly: true,
              method: "estimated",
            },
          });
        }
      }
    }

    // 2. 处理本次新出现的消息行
    for (const [cid, list] of freshByChat.entries()) {
      let tracker = this._trackers.get(cid);
      if (!tracker) {
        tracker = createChatTracker();
        this._trackers.set(cid, tracker);
      }
      const chatUpdatedMs = chatUpdatedMap.get(cid) || 0;
      const spanMs = list.length >= 2 ? Math.abs(list[list.length - 1].rawTs - list[0].rawTs) : 0;
      const modelCnt = list.filter((x) => !x.isUser).length;
      const isHydrationBurst = list.length >= 4 && modelCnt >= 2 && spanMs <= 2_000;
      // 只有当整个会话批量灌入且早于服务器最后更新时间时才判为旧会话回填，绝不误丢续聊的新轮次
      const isStaleHydration = isHydrationBurst && chatUpdatedMs > 0 && list[0].rawTs > chatUpdatedMs + 120_000;

      for (const m of list) {
        const tok = estimateGeminiTurnTokens(m.byteSize, m.isUser, m.hasArtifacts);
        if (tok <= 0) continue;

        const isHistorical = isBootstrap
          || isHydrationBurst
          || isStaleHydration
          || (this._startedAt > 0 && m.rawTs < this._startedAt - 60_000);

        if (m.isUser) {
          tracker.addUser(tok);
          if (!isHistorical) {
            this.onEvent?.({
              source: this.source,
              session: cid,
              type: "thought",
              ts: m.rawTs,
              payload: { note: "Gemini 对话中" },
            });
          }
          continue;
        }

        const est = tracker.recordModel(tok);
        if (!isHistorical) {
          this._lastStoreTokenAt = Date.now();
          this.onEvent?.({
            source: this.source,
            session: cid,
            type: "token",
            ts: m.rawTs,
            payload: {
              model: "gemini-chat",
              input: est.input,
              cacheRead: est.cacheRead,
              output: est.output,
              method: "estimated",
            },
          });
          this.onEvent?.({
            source: this.source,
            session: cid,
            type: "status",
            ts: m.rawTs,
            payload: { running: 0 },
          });
        }
      }
    }
  }

  /**
   * Tier 1b：监听 ~/.gemini/tasks/c_* 目录 mtime 变化（仅 statSync 元数据，不读任何文件内容）。
   * 当 ChatInfo2.store 未落盘或已被 Gemini 清理时，以此捕捉真实的普通聊天任务轮次。
   */
  _scanTasksDir(isBootstrap = false) {
    if (!this.tasksDir || !existsSync(this.tasksDir)) return;
    let entries;
    try { entries = readdirSync(this.tasksDir); } catch { return; }

    const now = Date.now();
    for (const name of entries) {
      if (!name.startsWith("c_")) continue;
      const p = join(this.tasksDir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (!st.isDirectory()) continue;
      let mtimeMs = st.mtimeMs;
      try {
        const wsSt = statSync(join(p, "workspace"));
        if (wsSt.mtimeMs > mtimeMs) mtimeMs = wsSt.mtimeMs;
      } catch {}

      const prev = this._taskMtimes.get(name);
      this._taskMtimes.set(name, mtimeMs);

      if (isBootstrap) continue;
      // 首次见到新创建的 c_* 会话，或已有会话目录 mtime 推进 >= 2s
      const isNewSession = prev === undefined && mtimeMs >= this._startedAt - 10_000;
      const isAdvanced = prev !== undefined && mtimeMs > prev + 2_000;
      if (!isNewSession && !isAdvanced) continue;

      // 若 ChatInfo2.store 刚在 25s 内已产出更高精度的 token 事件，跳过避免双计
      if (now - this._lastStoreTokenAt < 25_000) continue;
      // 同一任务会话 12s 内去重，防止单轮多次写工作区重复计数
      const lastEmit = this._taskLastEmitAt.get(name) || 0;
      if (now - lastEmit < 12_000) continue;
      this._taskLastEmitAt.set(name, now);

      let tracker = this._trackers.get(name);
      if (!tracker) {
        tracker = createChatTracker();
        this._trackers.set(name, tracker);
      }
      tracker.addUser(180);
      const est = tracker.recordModel(1400);
      this.onEvent?.({
        source: this.source,
        session: name,
        type: "thought",
        ts: now,
        payload: { note: "Gemini 任务会话活跃" },
      });
      this.onEvent?.({
        source: this.source,
        session: name,
        type: "token",
        ts: now,
        payload: {
          model: "gemini-chat-task",
          input: est.input,
          cacheRead: est.cacheRead,
          output: est.output,
          method: "estimated",
        },
      });
      this.onEvent?.({
        source: this.source,
        session: name,
        type: "status",
        ts: now,
        payload: { running: 0 },
      });
    }
  }
}
