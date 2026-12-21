import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, get } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, renameSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { start } from "../server/app.mjs";
import { monitorPort, startWithPortGuard } from "../server/core/port-guard.mjs";

const host = "127.0.0.1";
const tmpRoot = () => mkdtempSync(join(import.meta.dirname, ".td-migrate-"));
const readRuntime = root => JSON.parse(readFileSync(join(root, "data", "runtime.json"), "utf8"));
const request = (port, path) => new Promise((resolve, reject) => {
  get({ host, port, path, agent: false, signal: AbortSignal.timeout(5000) }, resolve).on("error", reject);
});

async function waitUntil(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail("等待端口状态变化超时");
}

async function fixture(t, { intervalMs = 60_000, drainMs = 1000, timeoutMs = 500 } = {}) {
  const root = tmpRoot();
  const events = [], servers = [];
  const controls = {
    health: (_server, res) => res.end('{"ok":true}'),
    request: (_req, res) => res.end("ok"),
  };
  function createListener() {
    const server = createServer((req, res) => {
      if (req.url === "/health") controls.health(server, res);
      else controls.request(req, res);
    });
    servers.push(server);
    return server;
  }
  const first = createListener();
  let guard;
  t.after(async () => {
    await guard?.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const runtime = await startWithPortGuard(({ port }) => ({ server: first.listen(port) }),
    { root, preferredPort: 0 });
  assert.equal(first.address().address, host);
  guard = monitorPort({
    root, server: first, runtime, createListener, intervalMs, drainMs, timeoutMs,
    broadcast(event) {
      events.push({ event, published: readRuntime(root), oldListening: first.listening });
    },
  });
  return { root, first, guard, events, servers, controls, runtime };
}

test("并发冲突只迁移一次，先自检、原子发布、广播，再排空旧请求", async t => {
  const { root, guard, first, controls, servers, runtime, events } = await fixture(t);
  let finish;
  controls.request = (_req, res) => {
    res.write("before");
    finish = () => res.end("after");
  };
  const response = await request(runtime.activePort, "/slow");
  let duringProbe;
  controls.health = (_server, res) => {
    duringProbe = { published: readRuntime(root), count: events.length };
    res.end('{"ok":true}');
  };
  first.emit("error", Object.assign(new Error("busy"), { code: "EADDRINUSE" }));
  first.emit("error", Object.assign(new Error("busy"), { code: "EADDRINUSE" }));
  await Promise.all([guard.check(), guard.check()]);
  assert.deepEqual(duringProbe, { published: runtime, count: 0 });
  assert.equal(servers.length, 2);
  assert.equal(events.length, 1);
  const [{ event, published, oldListening }] = events;
  assert.equal(oldListening, true);
  assert.equal(event.type, "port_migrated");
  assert.deepEqual(event.payload, { previousPort: runtime.activePort, ...published });
  assert.equal(published.fallbackReason, "EADDRINUSE");
  assert.ok(published.epoch > runtime.epoch);
  assert.equal(published.activePort, guard.server.address().port);
  assert.equal(guard.server.address().address, host);
  assert.notEqual(published.activePort, runtime.activePort);
  assert.equal(first.listening, false);
  finish();
  let body = "";
  for await (const chunk of response) body += chunk;
  assert.equal(body, "beforeafter");
  await guard.check();
  assert.equal(events.length, 1);
});

test("巡检忽略单次故障，对连续的监听身份不符自动迁移", async t => {
  const { guard, controls, first, events } = await fixture(t, { intervalMs: 40 });
  controls.health = (server, res) => {
    if (server === first) res.setHeader("X-TD-Listener", "another-instance");
    res.end('{"ok":true}');
  };
  await guard.check();
  assert.equal(events.length, 0);
  await waitUntil(() => events.length === 1);
  assert.equal(guard.runtime.fallbackReason, "HEALTH_CHECK_FAILED");
  assert.notEqual(first, guard.server);
});

test("候选健康检查失败或超时都保留旧入口，下次可重试", async t => {
  const { root, guard, controls, first, events, runtime, servers } = await fixture(t, { timeoutMs: 100 });
  controls.health = (_server, res) => res.end('{"ok":false}');
  first.emit("error", new Error("abnormal"));
  await assert.rejects(guard.check(), /自检/);
  controls.health = () => {};
  await assert.rejects(guard.check(), /自检/);
  assert.equal(servers[1].listening, false);
  assert.equal(servers[2].listening, false);
  assert.ok(first.listening);
  assert.deepEqual(readRuntime(root), runtime);
  assert.equal(events.length, 0);
  controls.health = (_server, res) => res.end('{"ok":true}');
  await guard.check();
  assert.equal(events.length, 1);
});

test("状态发布失败撤销候选监听，不广播、不遗留临时文件", async t => {
  const { root, first, guard, events, servers, runtime } = await fixture(t);
  renameSync(join(root, "data"), join(root, "saved"));
  writeFileSync(join(root, "data"), "blocked");
  first.emit("error", new Error("abnormal"));
  await assert.rejects(guard.check(), { code: "EEXIST" });
  assert.equal(first.listening, true);
  assert.equal(servers[1].listening, false);
  assert.equal(events.length, 0);
  rmSync(join(root, "data"));
  renameSync(join(root, "saved"), join(root, "data"));
  assert.deepEqual(readRuntime(root), runtime);
  assert.deepEqual(readdirSync(join(root, "data")), ["runtime.json"]);
});

test("监听意外关闭后立即恢复，停机时取消未完成的迁移", async t => {
  const { first, guard, events, controls, servers, root } = await fixture(t);
  first.close();
  await waitUntil(() => events.length === 1);
  const recovered = readRuntime(root);
  assert.equal(recovered.fallbackReason, "LISTENER_CLOSED");
  let probing = false;
  controls.health = () => { probing = true; };
  guard.server.emit("error", new Error("abnormal"));
  await waitUntil(() => probing);
  await guard.stop();
  assert.ok(servers.every(server => !server.listening));
  assert.equal(events.length, 1);
  assert.deepEqual(readRuntime(root), recovered);
});

test("旧长连接在宽限期后释放，不影响新监听", async t => {
  const { first, guard, controls, runtime } = await fixture(t, { drainMs: 100 });
  controls.request = (_req, res) => res.write("pending");
  const response = await request(runtime.activePort, "/slow");
  response.on("error", () => {}); // 截止时间触发后旧连接会被强制关闭
  response.resume();
  first.emit("error", new Error("abnormal"));
  await guard.check();
  assert.equal(response.destroyed, false);
  await waitUntil(() => response.destroyed);
  assert.ok(guard.server.listening);
});

test("真实应用从被占用的首选端口启动，两路 SSE 同步迁移且保持原视图", async t => {
  const root = tmpRoot();
  writeFileSync(join(root, "package.json"), '{"version":"test"}');
  const blocker = createServer().listen(0, host);
  await once(blocker, "listening");
  const preferredPort = blocker.address().port;
  let app;
  t.after(async () => {
    blocker.close();
    await app?.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const before = process.env.THINKING_DESKTOP_CONNECTORS;
  process.env.THINKING_DESKTOP_CONNECTORS = "off";
  let runtime;
  try {
    runtime = await startWithPortGuard(opts => {
      app = start({ ...opts, prepareIcons() {} });
      return app;
    }, { root, preferredPort });
  } finally {
    if (before === undefined) delete process.env.THINKING_DESKTOP_CONNECTORS;
    else process.env.THINKING_DESKTOP_CONNECTORS = before;
  }
  assert.equal(runtime.fallbackReason, "EADDRINUSE");
  assert.notEqual(runtime.activePort, preferredPort);
  app.agents.setView("codex");
  const streams = await Promise.all(["/stream", "/agents/changes"].map(async path => {
    const response = await request(runtime.activePort, path);
    const lines = createInterface({ input: response })[Symbol.asyncIterator]();
    const read = async () => {
      for (;;) {
        const { value, done } = await lines.next();
        if (done) assert.fail("未收到 SSE 消息");
        if (value.startsWith("data: ")) return JSON.parse(value.slice(6));
      }
    };
    assert.equal((await read()).type, "hello");
    return read;
  }));
  app.server.emit("error", Object.assign(new Error("busy"), { code: "EADDRINUSE" }));
  const [wall, tray] = await Promise.all(streams.map(read => read()));
  assert.deepEqual(wall, tray);
  assert.equal(wall.type, "port_migrated");
  const updated = readRuntime(root);
  assert.deepEqual(wall.payload, { previousPort: runtime.activePort, ...updated });
  assert.equal(updated.preferredPort, preferredPort);
  assert.equal(updated.activePort, app.server.address().port);
  const response = await request(updated.activePort, "/agents");
  let body = "";
  for await (const chunk of response) body += chunk;
  assert.equal(JSON.parse(body).view, "codex");
});
