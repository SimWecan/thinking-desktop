import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";

const LOOPBACK = "127.0.0.1";
export const DEFAULT_PORT = 7799;

function publishRuntime(root, runtime) {
  const dir = join(root, "data");
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.runtime-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(runtime, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(tmp, join(dir, "runtime.json"));
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** 首次绑定直接使用实际监听结果，冲突时复用同一服务，避免重复初始化连接器。 */
export async function startWithPortGuard(start, { root, preferredPort = DEFAULT_PORT }) {
  const app = start({ root, port: { host: LOOPBACK, port: preferredPort } });
  const { server } = app;
  let fallbackReason = null;
  try {
    await once(server, "listening");
  } catch (err) {
    if (err.code !== "EADDRINUSE") throw err;
    fallbackReason = err.code;
    server.listen(0, LOOPBACK);
    await once(server, "listening");
  }
  const runtime = {
    pid: process.pid, activePort: server.address().port, preferredPort,
    fallbackReason, epoch: Date.now(),
  };
  try {
    publishRuntime(root, runtime);
    if (fallbackReason) {
      console.warn(
        `[port-guard] 首选端口 ${preferredPort} 不可用（reason=${fallbackReason}），已回退至 127.0.0.1:${runtime.activePort}`,
      );
    }
    app.onReady?.(runtime);
  } catch (err) {
    server.close();
    throw err;
  }
  return runtime;
}

// 每次新建 TCP 连接，不跟随重定向、不携带凭证。即使别的进程也返回 ok，
// 仍要核对本监听的标识，避免把被接管的端口判为健康。
async function healthy(listener, port, timeoutMs, signal) {
  try {
    const res = await new Promise((resolve, reject) => {
      get({
        host: LOOPBACK, port, path: "/health", agent: false,
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      }, resolve).on("error", reject);
    });
    if (res.statusCode !== 200 || res.headers["x-td-listener"] !== listener.id) {
      res.destroy();
      return false;
    }
    let body = "";
    res.setEncoding("utf8");
    for await (const chunk of res) {
      body += chunk;
      if (body.length > 1024 * 1024) return false;
    }
    return JSON.parse(body).ok === true;
  } catch {
    return false;
  }
}

/** 仅替换 HTTP 监听。所有监听复用应用层状态和 SSE 广播通道。 */
export function monitorPort({
  root, server, runtime, createListener, broadcast,
  intervalMs = 5000, timeoutMs = 2000, drainMs = 30_000,
}) {
  const shutdown = new AbortController();
  const draining = new Map();
  let current, pending;
  let failures = 0;

  function watch(http) {
    const entry = { server: http, id: randomUUID(), fault: null, streams: new Set() };
    http.prependListener("request", (req, res) => {
      if (req.url === "/health") res.setHeader("X-TD-Listener", entry.id);
      if (/^\/(stream|agents\/changes)(\?|$)/.test(req.url)) {
        entry.streams.add(res);
        res.once("close", () => entry.streams.delete(res));
      }
    });
    function fault(reason) {
      entry.fault = reason;
      if (current === entry && !shutdown.signal.aborted) scheduleCheck();
    }
    http.on("error", err => fault(err.code || "LISTENER_ERROR"));
    http.once("close", () => fault("LISTENER_CLOSED"));
    return entry;
  }

  function drain({ server: old, streams }) {
    // 只结束旧监听的 SSE，end 会先送完已写入的迁移帧。其他在途请求保留到截止时间。
    const deadline = setTimeout(() => old.closeAllConnections(), drainMs);
    deadline.unref();
    draining.set(old, deadline);
    old.close(() => {
      clearTimeout(deadline);
      draining.delete(old);
    });
    for (const res of streams) res.end();
  }

  async function inspect() {
    const old = current;
    if (!old.server.listening) old.fault ||= "LISTENER_CLOSED";
    if (!old.fault) {
      const ok = await healthy(old, runtime.activePort, timeoutMs, shutdown.signal);
      if (!old.fault && ok) { failures = 0; return; }
      // 单次拥塞或短暂卡顿不触发迁移；明确的监听异常不等待下一轮。
      if (!old.fault && ++failures < 2) return;
    }
    if (shutdown.signal.aborted) return;

    const candidate = watch(createListener());
    const next = candidate.server;
    try {
      next.listen(0, LOOPBACK);
      await once(next, "listening");
      const activePort = next.address().port;
      const ok = await healthy(candidate, activePort, timeoutMs, shutdown.signal);
      if (shutdown.signal.aborted) return;
      if (!ok || candidate.fault || !next.listening || activePort === runtime.activePort) {
        throw new Error("候选监听未通过 /health 自检");
      }
      const previousPort = runtime.activePort;
      const updated = {
        ...runtime, activePort, fallbackReason: old.fault || "HEALTH_CHECK_FAILED",
        epoch: Math.max(Date.now(), runtime.epoch + 1),
      };
      // 文件替换是切换点。在此之前的失败只撤销候选监听，保留旧端口供下一轮重试。
      publishRuntime(root, updated);
      console.warn(
        `[port-guard] 端口迁移 ${previousPort} -> ${activePort}（reason=${updated.fallbackReason}，preferred=${updated.preferredPort}，epoch=${updated.epoch}）`,
      );
      runtime = updated;
      current = candidate;
      failures = 0;
      try {
        broadcast({
          source: "thinking-desktop", type: "port_migrated", ts: Date.now(),
          payload: { previousPort, ...updated },
        });
      } finally {
        drain(old);
      }
    } finally {
      if (current !== candidate) {
        next.close();
        next.closeAllConnections();
      }
    }
  }

  // 周期巡检、error/close 即时通知共用一次操作，杜绝并发发布和重复广播。
  function check() {
    if (shutdown.signal.aborted) return Promise.resolve();
    pending ??= Promise.resolve().then(inspect).finally(() => { pending = null; });
    return pending;
  }
  function scheduleCheck() {
    if (!pending) check().catch(err => console.warn("[port-guard]", err.message));
  }
  current = watch(server);
  const timer = setInterval(scheduleCheck, intervalMs);

  function stop() {
    if (shutdown.signal.aborted) return;
    clearInterval(timer);
    shutdown.abort();
    for (const [old, deadline] of draining) {
      clearTimeout(deadline);
      old.closeAllConnections();
    }
    current.server.close();
    current.server.closeAllConnections();
    return pending;
  }
  return { check, stop, get server() { return current.server; }, get runtime() { return runtime; } };
}
