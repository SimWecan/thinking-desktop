/**
 * app.mjs — 组合根
 *
 * 分层：hosts → routes/* → core/* → 本文件。依赖只向下——core 不知 HTTP，
 * routes 不互相引用，组装逻辑只在这里发生一次。
 */
import { createServer } from "node:http";
import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";

import { createRouter, PayloadTooLargeError } from "./core/http.mjs";
import { createSecurity } from "./core/security.mjs";
import { createStore } from "./core/store.mjs";
import { createStreamHub } from "./core/stream-hub.mjs";
import { AgentRegistry } from "./agents.mjs";
import { loadUiConfig } from "./config.mjs";
import { assembleConnectors, detectZstd, resolveZstdBin } from "./connectors.mjs";
import { createUsageAnalyzer } from "./usage-analyzer.mjs";
import { setWallpaperRunning } from "./platform/index.mjs";
import { buildIcons } from "./icons.mjs";
import { setIdleBackoff } from "../connectors/ps-sample.mjs";
import { GeminiFallbackEstimator } from "../connectors/gemini-fallback-estimator.mjs";

import * as routeStream from "./routes/stream.mjs";
import * as routeDebug from "./routes/debug.mjs";
import * as routeAgents from "./routes/agents.mjs";
import * as routeState from "./routes/state.mjs";
import * as routeIngest from "./routes/ingest.mjs";
import * as routeEvents from "./routes/events.mjs";
import * as routeTexts from "./routes/texts.mjs";
import * as routeStats from "./routes/stats.mjs";
import * as routeTest from "./routes/test.mjs";
import * as routeSnapshot from "./routes/snapshot.mjs";
import * as routeSystem from "./routes/system.mjs";
import * as routeUi from "./routes/ui.mjs";
import * as routeIcons from "./routes/icons.mjs";
import * as routeUpdate from "./routes/update.mjs";
import * as routePages from "./routes/pages.mjs";

const ROUTES = [
  routeStream, routeDebug, routeAgents, routeState, routeIngest, routeEvents, routeTexts,
  routeStats, routeTest, routeSnapshot, routeSystem, routeUi, routeIcons, routeUpdate,
  routePages,   // 必须最后：静态回退的匹配器恒真，接住所有未被处理的 GET
];

// 日志轮转：launchd 重定向的 stdout/stderr 只增不减；超过 5MB 只读末尾 200KB 截断（不整文件读进内存）
function rotateLog(root) {
  const KEEP = 200 * 1024;
  try {
    const logFile = join(root, "logs", "server.log");
    const size = fs.statSync(logFile).size;
    if (size <= 5 * 1024 * 1024) return;
    const fd = fs.openSync(logFile, "r");
    let tail;
    try {
      const buf = Buffer.alloc(Math.min(size, KEEP));
      fs.readSync(fd, buf, 0, buf.length, Math.max(0, size - KEEP));
      tail = buf;
    } finally { fs.closeSync(fd); }
    fs.writeFileSync(logFile, tail);
    console.log("[log] server.log 超过 5MB，已截断保留末尾 200KB");
  } catch { /* 日志文件不存在等情况忽略 */ }
}

// 进程 CPU 占比：process.cpuUsage 差值 / 墙钟时间（/health 展示用）
function makeCpuPercent() {
  let last = process.cpuUsage();
  let lastAt = Date.now();
  return () => {
    const now = process.cpuUsage();
    const nowMs = Date.now();
    const dtMs = Math.max(1, nowMs - lastAt);
    const pct = ((now.user + now.system - last.user - last.system) / 1000) / dtMs * 100;
    last = now; lastAt = nowMs;
    return Math.max(0, Math.round(pct * 10) / 10);
  };
}

// 独立运行时可直接监听；由端口守护入口启动时，onReady 接收首次原子发布的状态。
const guardUrl = new URL("./core/port-guard.mjs", import.meta.url);
const { monitorPort } = fs.existsSync(guardUrl) ? await import(guardUrl) : {};

// 固定签名协议：UTF-8 JSON 数组，实例 ID 为本次启动的 Ed25519 公钥（SPKI/base64url）。
function endpointBytes(e) {
  return Buffer.from(JSON.stringify(["thinking-desktop/runtime/v1", e.instanceId, e.activePort,
    e.preferredPort, e.fallbackReason, e.migratedAt, e.migrationEpoch, e.previousPort]));
}

/** trustedId 必须取自此前可信的本机实例，不能直接信任待校验消息附带的公钥。 */
export function verifyRuntimeEndpoint(endpoint, trustedId) {
  if (!trustedId || endpoint?.instanceId !== trustedId || typeof endpoint.instanceSignature !== "string") return false;
  // JSON 数组会把缺失值编码成 null，故须先检查可空字段确实存在。
  if (endpoint.fallbackReason === undefined || endpoint.migratedAt === undefined || endpoint.previousPort === undefined) return false;
  try {
    const key = createPublicKey({ key: Buffer.from(trustedId, "base64url"), format: "der", type: "spki" });
    const signature = Buffer.from(endpoint.instanceSignature, "base64url");
    return key.asymmetricKeyType === "ed25519" && signature.toString("base64url") === endpoint.instanceSignature
      && verify(null, endpointBytes(endpoint), key, signature);
  } catch { return false; }
}

function createRuntimeAnnouncements() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const instanceId = publicKey.export({ type: "spki", format: "der" }).toString("base64url");
  let snapshot;
  const subscribers = new Set();

  function publish(runtime, migratedAt = null) {
    const endpoint = {
      instanceId, activePort: runtime.activePort, preferredPort: runtime.preferredPort,
      fallbackReason: runtime.fallbackReason ?? null, migratedAt,
      migrationEpoch: runtime.epoch, previousPort: runtime.previousPort ?? null,
    };
    endpoint.instanceSignature = sign(null, endpointBytes(endpoint), privateKey).toString("base64url");
    snapshot = Object.freeze(endpoint);
  }

  // 保留普通消息的 onmessage 协议，迁移使用独立的 EventSource 命名事件。
  function streamHub() {
    const hub = createStreamHub();
    const subscribe = hub.subscribe;
    hub.subscribe = (req, res, state) => {
      subscribe(req, res, state);
      subscribers.add(res);
      res.once("close", () => subscribers.delete(res));
    };
    return hub;
  }

  function migrate(event, listener) {
    const next = event?.payload;
    const address = listener?.address();
    if (event?.type !== "port_migrated" || event.source !== "thinking-desktop" ||
        !next || next.pid !== process.pid || next.previousPort !== snapshot.activePort ||
        next.preferredPort !== snapshot.preferredPort || next.activePort === next.previousPort ||
        !Number.isSafeInteger(next.epoch) || next.epoch <= snapshot.migrationEpoch ||
        address?.address !== "127.0.0.1" || address.port !== next.activePort) return false;
    const ts = event.ts ?? Date.now();
    if (!Number.isSafeInteger(ts) || ts <= 0 ||
        (next.fallbackReason !== null && typeof next.fallbackReason !== "string")) return false;
    publish(next, ts);
    const type = "runtime.port_migrated";
    const message = { source: "thinking-desktop", type, ts: snapshot.migratedAt, payload: snapshot };
    // 保留 T2 普通 message 帧；按白名单重建，避免把回调中的内部属性带到客户端。
    const { previousPort, activePort, preferredPort, fallbackReason, epoch, pid } = next;
    const legacy = { source: message.source, type: event.type, ts, payload: {
      previousPort, activePort, preferredPort, fallbackReason, epoch, pid,
    } };
    const frame = `data: ${JSON.stringify(legacy)}\n\nevent: ${type}\ndata: ${JSON.stringify(message)}\n\n`;
    for (const res of subscribers) {
      try { res.write(frame); } catch { subscribers.delete(res); }
    }
    return true;
  }
  function read(expectedId, expectedSignature) {
    if (expectedId !== undefined && expectedId !== instanceId) return null;
    if (expectedSignature !== undefined &&
        !verifyRuntimeEndpoint({ ...snapshot, instanceSignature: expectedSignature }, instanceId)) return null;
    return snapshot;
  }
  return { publish, streamHub, migrate, read };
}

export function start({ root, port, prepareIcons = buildIcons, monitor = monitorPort }) {
  const version = JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8")).version;
  const connectorsOff = process.env.THINKING_DESKTOP_CONNECTORS === "off";

  const security = createSecurity({ root });
  const store = createStore({ root, fs });
  const announcements = createRuntimeAnnouncements();
  const hub = announcements.streamHub();
  const agentChanges = announcements.streamHub(); // 托盘只订阅外观变动和端口公告
  const agents = new AgentRegistry(root);
  const zstdBin = resolveZstdBin();
  const zstdAvailable = !!zstdBin;
  const usageAnalyzer = createUsageAnalyzer({ root, agents, zstdBin: zstdBin || "zstd", connectorsOff });
  const geminiFallback = new GeminiFallbackEstimator({
    source: "gemini-desktop",
    onEmit: (ev) => {
      if (connectorsOff) return;
      if (agents.bindings["gemini-desktop"]?.enabled !== true) return;
      store.pushEvent(ev);
    },
  });
  const geminiTick = setInterval(() => {
    if (!connectorsOff) geminiFallback.tick(Date.now());
  }, 2500);
  geminiTick.unref?.();

  const connectors = [];
  const startConnectors = () => {
    usageAnalyzer.clearCache();
    for (const c of connectors) { try { c.stop?.(); } catch {} }
    connectors.splice(0, connectors.length, ...assembleConnectors({ root, zstdAvailable, connectorsOff, bindings: agents.bindings }));
    agents.setConnectedSources(connectors.map((c) => c.source));
    if (!connectorsOff) for (const c of connectors) {
      c.onEvent = (ev) => {
        const nowTs = ev?.ts || Date.now();
        // 主动推送插件 / 结构化会话连接器活跃时，自动降级去重同来源的被动 CPU 启发式活动度探测
        if (c.kind === "activity" && store.hasRecentStructuredChannel?.(c.source, 90_000)) {
          return;
        }
        if (c.source === "gemini-desktop" && c.kind === "activity") {
          // 双通道隔离：Antigravity 正在工作时，Gemini.app 主壳仅在渲染 Antigravity 界面（~4-11% CPU），
          // 抑制被动 CPU 活动噪声，避免误判为普通聊天并在日志刷屏
          if (agents.bindings.antigravity?.enabled === true) {
            const agActive = store.isBusy("antigravity", nowTs) || (nowTs - geminiFallback._lastAgWorkAt < 8_000);
            if (agActive && ev?.type === "thought") return;
          }
          if (ev?.type === "thought" && ev?.payload?.cpu != null) {
            geminiFallback.onGeminiCpuThought(ev.payload.cpu, nowTs);
          } else if (ev?.type === "status" && ev?.payload?.running === 0) {
            geminiFallback.onGeminiIdle(nowTs);
          }
        }
        if (c.kind === "antigravity" || c.kind === "session" || c.kind === "wire") {
          store.markStructuredChannel?.(c.source, c.kind, nowTs);
        }
        store.pushEvent(ev);
      };
      try { c.start(); } catch (err) { console.error(`[${c.source}]`, err.message); }
    }
  };

  // UI 配置：GET 读、POST 归一化合并后落盘 config/ui.json，内存态立即生效
  let uiConfig = loadUiConfig(root);
  const ui = {
    get: () => uiConfig,
    set(next) {
      uiConfig = next;
      try {
        fs.mkdirSync(join(root, "config"), { recursive: true });
        fs.writeFileSync(join(root, "config", "ui.json"), JSON.stringify(next, null, 2));
      } catch (err) { console.error("[ui] save failed:", err.message); }
    },
  };
  store.setUiGetter?.(() => uiConfig);

  // 事件出口：store 落库/统计后广播给所有 SSE 客户端；有活跃事件时立即解除 ps 待机退避
  store.setOnEvent((ev) => {
    if (ev && !ev.__test) {
      const ts = ev.ts || Date.now();
      if (ev.source === "antigravity" && ev.type !== "status") {
        geminiFallback.noteAntigravityWork(ts);
      } else if (ev.source === "gemini-desktop") {
        if (ev.type === "token" && !ev.payload?.snapshot) {
          const m = String(ev.payload?.model || "");
          if (m !== "gemini-chat-text" && m !== "gemini-chat-activity") {
            geminiFallback.noteDirectToken(ts);
          }
        } else if (ev.type === "text" && ev.payload?.text) {
          geminiFallback.onGeminiText(ev.payload.text, ts);
        }
      }
    }
    if (ev && ev.type !== "status") setIdleBackoff(false);
    hub.broadcast(ev);
  });

  // 全员静默超过 60s 且无活跃回合时开启 ps 待机退避（8.5s 采样），大幅减少空闲子进程创建
  const backoffTimer = setInterval(() => {
    const now = Date.now();
    const idleMs = store.lastEventAt ? now - store.lastEventAt : 60_001;
    const anyBusy = [...store.sourceStats.keys()].some((src) => store.isBusy(src, now));
    setIdleBackoff(!anyBusy && idleMs > 60_000);
  }, 15_000);
  backoffTimer.unref?.();

  // 演示/测试模式：不载入今日统计——否则刚重启后 restored 来源的 lastEventAt
  // 还热乎（<12s），会被误当成「正在点亮」，污染测试断言
  if (connectorsOff) {
    console.log("[server] THINKING_DESKTOP_CONNECTORS=off：真实连接器全部停用（演示/测试模式）");
  } else {
    store.loadStats();
    startConnectors();
    // 启动时若 Caches 中已有今日 Gemini 普通聊天记录，立即固化进持久化账本，防止后续被 Gemini.app 清理丢失
    if (agents.bindings["gemini-desktop"]?.enabled === true) {
      try {
        const snap = store.statsSnapshot();
        const cur = snap.usage?.["gemini-desktop"];
        const curTot = cur ? ((Number(cur.input) || 0) + (Number(cur.cacheRead) || 0) + (Number(cur.output) || 0)) : 0;
        const scanned = usageAnalyzer.analyze({ date: snap.date, scope: "bound", refresh: true, liveUsage: snap.usage || {} });
        const gd = scanned.bySource?.["gemini-desktop"];
        const gdTot = gd ? ((Number(gd.input) || 0) + (Number(gd.cacheRead) || 0) + (Number(gd.output) || 0)) : 0;
        if (gd && gd.model === "gemini-chat" && gdTot > curTot) {
          store.restoreStats({
            ...snap,
            usage: {
              ...(snap.usage || {}),
              "gemini-desktop": {
                input: gd.input,
                cacheRead: gd.cacheRead,
                output: gd.output,
                turns: gd.turns,
                model: gd.model,
                method: gd.method || "estimated",
                exactTurns: gd.exactTurns || 0,
                estimatedTurns: gd.estimatedTurns || gd.turns || 0,
              },
            },
          });
          store.saveStats();
        }
      } catch {}
    }
    // 启动时若用户已关闭壁纸（省电模式），确保旧残留的壁纸宿主保持关闭
    if (uiConfig.wallpaperEnabled === false) {
      setWallpaperRunning(false, { root });
      console.log("[wallpaper] 已按配置保持壁纸关闭（省电模式：仅运行文本采集与 Token 账本）");
    }
  }

  const router = createRouter({ maxBody: security.MAX_BODY });
  const ctx = {
    root, fs, cookie: security.COOKIE, ingestToken: security.INGEST_TOKEN, version,
    store, hub, agentChanges, agents, ui, connectors, zstdAvailable, connectorsOff, usageAnalyzer, refreshConnectors: startConnectors,
    cpuPercent: makeCpuPercent(),
    runtimeEndpoint: announcements.read,
  };
  for (const r of ROUTES) r.register(router, ctx);

  const handleRequest = async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const blocked = security.guard(req, res, {
        method: req.method, pathname: url.pathname, searchParams: url.searchParams,
      });
      if (blocked) { blocked(); return; }
      if (!(await router.dispatch(req, res))) {
        res.writeHead(404).end("not found");
      }
    } catch (err) {
      if (!res.headersSent) {
        if (err instanceof PayloadTooLargeError || err?.statusCode === 413) {
          res.writeHead(413, { "Content-Type": "text/plain" }).end("payload too large");
        } else if (err instanceof URIError || err?.statusCode === 400) {
          res.writeHead(400, { "Content-Type": "text/plain" }).end("bad request");
        } else {
          console.error("[http] unhandled error:", err?.message || err);
          res.writeHead(500, { "Content-Type": "text/plain" }).end("internal error");
        }
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };
  const listeners = new WeakSet();
  function createListener() {
    const listener = createServer(handleRequest);
    listeners.add(listener);
    return listener;
  }
  const server = createListener();
  let guard;
  function onReady(runtime) {
    if (runtime.pid !== process.pid || runtime.activePort !== server.address()?.port || guard) {
      throw new Error("运行端点与本机监听不匹配");
    }
    announcements.publish(runtime);
    guard = monitor?.({
      root, server, runtime, createListener,
      broadcast(event) {
        // T2 切换成功后同步调用，拒绝其他应用实例的监听与旧世代通知。
        return listeners.has(guard.server) && announcements.migrate(event, guard.server);
      },
    });
  }

  // 优雅退出（launchd 发 SIGTERM / 开发终端 Ctrl-C 发 SIGINT）：停连接器 + 落盘统计/文本/历史
  let shuttingDown = false;
  const stop = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
    clearInterval(geminiTick);
    clearInterval(backoffTimer);
    clearInterval(logRotateTimer);
    for (const c of connectors) { try { c.stop?.(); } catch {} }
    store.flushOnExit();
    hub.close();
    agentChanges.close();
    if (guard) return guard.stop();
    server.close();
  };
  const shutdown = () => {
    stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  rotateLog(root);
  const logRotateTimer = setInterval(() => rotateLog(root), 60 * 60_000);
  logRotateTimer.unref?.();
  prepareIcons(root, (m) => console.log(m));

  const preferredPort = (port?.port ?? port) || 7799;
  server.listen(port?.port ?? port, "127.0.0.1", () => {
    const activePort = server.address().port;
    announcements.publish({ activePort, preferredPort, fallbackReason: null, epoch: Date.now() });
    console.log(`Thinking Desktop → http://127.0.0.1:${activePort}`);
    console.log(`  /       预览（加 ?debug=1 显示状态面板）`);
    console.log(`  /wall   壁纸地址（Lively / Wallpaper Engine 使用）`);
    console.log(`  /stream SSE 事件流 · /state JSON 状态 · /health 自检`);
    console.log(`已注册 connector: ${connectors.map((c) => `${c.source}(${c.kind})`).join(", ") || "（无）"}`);
    console.log(`zstd: ${zstdAvailable ? "ok" : "缺失（DSH 会话截流不可用）"}`);
  });

  return { get server() { return guard?.server ?? server; }, onReady, stop, store, hub, agents };
}
