/**
 * gemini-chat-store.mjs — Gemini 桌面端普通聊天实时元信息监听连接器
 *
 * 原理与隐私边界：
 *   - macOS Gemini 客户端普通聊天将加密会话缓存写入
 *     ~/Library/Caches/com.google.GeminiMacOS/Gemini/user*\/ChatInfo2.store（SQLite WAL）。
 *   - 该目录属于 Caches，Gemini.app 会在退出或刷新缓存时定期清理！
 *     因此不能只靠事后扫盘，需要通过本连接器在运行期间实时捕捉每一轮新完成的对话，
 *     立刻以 token 事件写入 Thinking Desktop 持久化账本（data/stats-YYYY-MM-DD.json），
 *     即使后续缓存被清理也不丢账。
 *   - 严格只读模式打开，仅查询未加密的结构列（ZCHATUUID / ZMESSAGEUUID / ZMESSAGEINDEX /
 *     ZISUSERTURN / ZBYTESIZE / ZHASTASKARTIFACTS / ZCREATEDTIME / ZLASTUPDATEDTIME），
 *     绝不读取或解密 ZENCRYPTEDPROTOBYTES 正文。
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
  constructor({ source = "gemini-desktop", dir = defaultGeminiCacheDir(), pollMs = 2500 } = {}) {
    this.source = source;
    this.kind = "chat-store";
    this.dir = dir;
    this.pollMs = Math.max(500, Number(pollMs) || 2500);
    this.onEvent = null;
    this._timer = null;
    this._startedAt = 0;
    this._fingerprints = new Map(); // dbPath -> `${mtimeMs}:${size}`
    this._seenKeys = new Set();     // `${chatId}:${msgKey}`
    this._trackers = new Map();     // chatId -> tracker
  }

  start() {
    if (this._timer || !_DatabaseSync) return;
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
    if (!_DatabaseSync) return;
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

    // 收集本次新增行，按会话分组判断是否为点开旧会话引发的批量缓存灌入
    const freshByChat = new Map();
    for (const m of msgs) {
      const cid = String(m.chatId || "");
      if (!cid) continue;
      const key = `${cid}:${m.msgId || `${m.msgIndex}:${m.isUser}`}`;
      if (this._seenKeys.has(key)) continue;
      this._seenKeys.add(key);
      if (this._seenKeys.size > 10_000) this._seenKeys.clear();
      let list = freshByChat.get(cid);
      if (!list) { list = []; freshByChat.set(cid, list); }
      list.push({
        isUser: Number(m.isUser) === 1,
        byteSize: Number(m.byteSize) || 0,
        hasArtifacts: Number(m.hasArtifacts) === 1,
        rawTs: appleTsToMs(m.createdAt) || Date.now(),
      });
    }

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

      for (const m of list) {
        const tok = estimateGeminiTurnTokens(m.byteSize, m.isUser, m.hasArtifacts);
        if (tok <= 0) continue;

        const isHistorical = isBootstrap
          || isHydrationBurst
          || (this._startedAt > 0 && m.rawTs < this._startedAt - 10_000)
          || (chatUpdatedMs > 0 && m.rawTs > chatUpdatedMs + 120_000);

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
}
