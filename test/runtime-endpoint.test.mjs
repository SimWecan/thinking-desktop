import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { start, verifyRuntimeEndpoint } from "../server/app.mjs";

const host = "127.0.0.1";
const endpointPath = "/api/runtime/endpoint";
const request = (port, path, headers = {}) => new Promise((resolve, reject) => {
  get({ host, port, path, headers, agent: false, signal: AbortSignal.timeout(4000) }, resolve)
    .on("error", reject);
});

async function json(port, path = endpointPath, headers = {}, status = 200) {
  const res = await request(port, path, headers);
  let body = "";
  for await (const chunk of res) body += chunk;
  assert.equal(res.statusCode, status, body);
  assert.equal(res.headers["cache-control"], "no-store");
  return JSON.parse(body);
}

// 复现 T2 的监听工厂和切换回调契约。HTTP、路由、签名、两路 SSE 都走真实应用。
async function fixture(t) {
  const root = mkdtempSync(join(import.meta.dirname, ".td-endpoint-"));
  writeFileSync(join(root, "package.json"), '{"version":"test"}');
  const servers = new Set();
  let monitorOptions, app;
  const guard = {
    stop() {
      for (const server of servers) {
        server.close();
        server.closeAllConnections();
      }
    },
  };
  t.after(async () => {
    await app?.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const before = process.env.THINKING_DESKTOP_CONNECTORS;
  process.env.THINKING_DESKTOP_CONNECTORS = "off";
  try {
    app = start({
      root, port: 0, prepareIcons() {},
      monitor(opts) {
        monitorOptions = opts;
        guard.server = opts.server;
        servers.add(opts.server);
        return guard;
      },
    });
  } finally {
    if (before === undefined) delete process.env.THINKING_DESKTOP_CONNECTORS;
    else process.env.THINKING_DESKTOP_CONNECTORS = before;
  }
  await once(app.server, "listening");
  const port = app.server.address().port;
  function ready() {
    app.onReady({ pid: process.pid, activePort: port, preferredPort: 7799, epoch: Date.now(), fallbackReason: "EADDRINUSE" });
  }
  async function candidate() {
    const server = monitorOptions.createListener();
    servers.add(server);
    server.listen(0, host);
    await once(server, "listening");
    return server;
  }
  function commit(server, event) {
    guard.server = server;
    return monitorOptions.broadcast(event);
  }
  return { port, app, ready, candidate, commit };
}

async function subscribe(port, path) {
  const res = await request(port, path);
  const lines = createInterface({ input: res })[Symbol.asyncIterator]();
  async function next() {
    let name = "message", data;
    for (;;) {
      const { value, done } = await lines.next();
      if (done) assert.fail("SSE ended before the next frame");
      if (value.startsWith("event: ")) name = value.slice(7);
      if (value.startsWith("data: ")) data = JSON.parse(value.slice(6));
      if (!value && data) return { name, data };
    }
  }
  assert.equal((await next()).data.type, "hello");
  return next;
}

test("独立入口公布真实端口，两个 API 返回同一签名快照并保留现有健康指标", async t => {
  const { port } = await fixture(t);
  const endpoint = await json(port);
  assert.equal(endpoint.activePort, port);
  assert.equal(endpoint.preferredPort, 7799);
  assert.equal(endpoint.fallbackReason, null);
  assert.equal(endpoint.migratedAt, null);
  assert.ok(Number.isSafeInteger(endpoint.migrationEpoch));
  assert.ok(verifyRuntimeEndpoint(endpoint, endpoint.instanceId));
  const health = await json(port, "/health", {
    "X-TD-Instance-Id": endpoint.instanceId,
    "X-TD-Instance-Signature": endpoint.instanceSignature,
  });
  for (const [key, value] of Object.entries(endpoint)) assert.equal(health[key], value);
  assert.deepEqual(health.connectors, []);
  assert.equal(typeof health.uptimeMs, "number");
  assert.doesNotMatch(JSON.stringify(endpoint), /privateKey|token|cookie/i);
});

test("拒绝其他实例、公钥替换、字段篡改和错误签名", async t => {
  const a = await fixture(t), b = await fixture(t);
  const first = await json(a.port), foreign = await json(b.port);
  assert.notEqual(first.instanceId, foreign.instanceId);
  assert.equal(verifyRuntimeEndpoint(foreign, first.instanceId), false);
  const { fallbackReason, ...incomplete } = first;
  assert.equal(verifyRuntimeEndpoint(incomplete, first.instanceId), false);
  for (const key of ["activePort", "preferredPort", "migrationEpoch", "migratedAt", "fallbackReason", "previousPort"]) {
    assert.equal(verifyRuntimeEndpoint({ ...first, [key]: "changed" }, first.instanceId), false);
  }
  for (const path of [endpointPath, "/health"]) {
    for (const headers of [
      { "x-td-instance-id": foreign.instanceId },
      { "x-td-instance-signature": foreign.instanceSignature },
      { "x-td-instance-signature": "invalid" },
    ]) {
      assert.deepEqual(await json(a.port, path, headers, 409), { ok: false, error: "instance mismatch" });
    }
  }
});

test("本机热迁移后两路命名 SSE 与 API 一致，拒绝异实例监听、旧签名和重复世代", async t => {
  const a = await fixture(t), b = await fixture(t);
  a.ready();
  const first = await json(a.port);
  assert.equal(first.fallbackReason, "EADDRINUSE");
  assert.equal(first.migratedAt, null);
  const streams = await Promise.all(["/stream", "/agents/changes"].map(path => subscribe(a.port, path)));
  const next = await a.candidate();
  const activePort = next.address().port;
  assert.equal((await json(activePort, "/health")).activePort, a.port, "候选自检不得提前公告");
  const event = {
    type: "port_migrated", source: "thinking-desktop", ts: Date.now(),
    payload: {
      pid: process.pid, previousPort: a.port, activePort, preferredPort: 7799,
      fallbackReason: "LISTENER_CLOSED", epoch: first.migrationEpoch + 1,
    },
  };
  const rejected = (server, patch) => assert.equal(a.commit(server, {
    ...event, payload: { ...event.payload, ...patch },
  }), false);
  rejected(b.app.server, { activePort: b.port });
  rejected(next, { pid: process.pid + 1 });
  rejected(next, { activePort: b.port });
  rejected(next, { epoch: first.migrationEpoch });
  assert.deepEqual(await json(a.port), first);
  assert.equal(a.commit(next, event), true);
  assert.equal(a.commit(next, event), false);
  for (const read of streams) assert.deepEqual(await read(), { name: "message", data: event });
  const [wall, tray] = await Promise.all(streams.map(read => read()));
  assert.deepEqual(wall, tray);
  assert.equal(wall.name, "runtime.port_migrated");
  assert.equal(wall.data.type, wall.name);
  const snapshot = wall.data.payload;
  assert.equal(snapshot.previousPort, a.port);
  assert.equal(snapshot.activePort, activePort);
  assert.equal(snapshot.migrationEpoch, event.payload.epoch);
  assert.equal(snapshot.migratedAt, event.ts);
  assert.equal(snapshot.fallbackReason, "LISTENER_CLOSED");
  assert.ok(verifyRuntimeEndpoint(snapshot, first.instanceId));
  assert.deepEqual(await json(activePort), { ok: true, ...snapshot });
  assert.deepEqual(await json(a.port), { ok: true, ...snapshot });
  const health = await json(activePort, "/health", { "x-td-instance-id": first.instanceId });
  for (const [key, value] of Object.entries(snapshot)) assert.equal(health[key], value);
  await json(activePort, endpointPath, { "x-td-instance-signature": first.instanceSignature }, 409);
});
