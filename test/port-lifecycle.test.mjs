import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer, request } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { webcrypto } from "node:crypto";
import vm from "node:vm";
import { setTimeout as wait } from "node:timers/promises";

const host = "127.0.0.1";
const origin = port => "http://" + host + ":" + port;
const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const runtime = root => JSON.parse(readFileSync(join(root, "data/runtime.json"), "utf8"));
const guardFile = new URL("../server/core/port-guard.mjs", import.meta.url);
const guard = existsSync(guardFile) ? await import(guardFile) : null;
// 可在尚未合入端口守卫的独立文档分支运行；入口已接入但模块丢失时必须报错。
const missingGuard = !guard && !read("server/index.mjs").includes("startWithPortGuard")
  ? "当前分支尚未合入 T1/T2 端口守卫" : false;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "td-port-chain-"));
  writeFileSync(join(root, "package.json"), read("package.json"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function listen(t, port, handler = (_, res) => res.end("occupied")) {
  const server = createServer(handler);
  t.after(() => {
    server.closeAllConnections();
    if (server.listening) server.close();
  });
  server.listen(port, host);
  await once(server, "listening");
  return server;
}

async function bind(t, preferredPort) {
  const root = fixture(t);
  let server;
  t.after(() => server?.close());
  const result = await guard.startWithPortGuard(({ port }) => {
    server = createServer((_, res) => res.end("test-instance")).listen(port);
    return { server };
  }, { root, preferredPort });
  const file = runtime(root);
  assert.deepEqual(file, result);
  assert.equal(file.pid, process.pid);
  assert.equal(file.preferredPort, preferredPort ?? 7799);
  assert.equal(file.activePort, server.address().port);
  assert.equal(server.address().address, host);
  assert.ok(Number.isSafeInteger(file.epoch) && file.epoch > 0);
  const response = await fetch(origin(file.activePort), { redirect: "error", signal: AbortSignal.timeout(2000) });
  assert.equal(await response.text(), "test-instance");
  return file;
}

test("首选端口空闲时原端口启动，默认值为 7799", { skip: missingGuard }, async t => {
  assert.equal(guard.DEFAULT_PORT, 7799);
  let reservation;
  try { reservation = await listen(t, 7799); }
  catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
    t.diagnostic("本机 7799 已被占用。模拟默认端口成功监听，另用真实空闲端口验证绑定");
    // 此时不能抢占用户的服务。用成功的 listening 通知验证未传覆盖值时的启动参数和真实公告写入。
    const root = fixture(t);
    const server = new EventEmitter();
    server.address = () => ({ address: host, port: 7799 });
    await guard.startWithPortGuard(({ port }) => {
      assert.equal(port.host, host);
      assert.equal(port.port, 7799);
      queueMicrotask(() => server.emit("listening"));
      return { server };
    }, { root });
    const published = runtime(root);
    assert.equal(published.activePort, 7799);
    assert.equal(published.preferredPort, 7799);
    assert.equal(published.fallbackReason, null);
    reservation = await listen(t, 0);
  }
  const preferred = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const file = await bind(t, preferred === 7799 ? undefined : preferred);
  assert.equal(file.activePort, preferred);
  assert.equal(file.fallbackReason, null);
});

test("默认 7799 被占用时避让并公告实际地址，不接触原服务", { skip: missingGuard }, async t => {
  let blocker;
  try { blocker = await listen(t, 7799); }
  catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
    t.diagnostic("保留本机已有的 7799 监听，不向其发送请求");
  }
  const file = await bind(t);
  assert.notEqual(file.activePort, 7799);
  assert.equal(file.fallbackReason, "EADDRINUSE");
  if (blocker) assert.equal(blocker.listening, true);
});

test("AI_SETUP 的地址发现示例只接受与公告一致的回环端口和版本", async t => {
  const guide = read("AI_SETUP.md");
  const code = guide.match(/node --input-type=module -e '([\s\S]+?)' "\$TD_ROOT\/data\/runtime\.json"/)?.[1];
  assert.ok(code);
  const file = join(fixture(t), "runtime.json");
  const run = () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, file], { timeout: 5000 });
  let epoch = 1;
  const server = await listen(t, 0, (req, res) => {
    assert.equal(req.url, "/health");
    assert.equal(req.headers["x-td-token"], undefined);
    res.end(JSON.stringify({ ok: true, activePort: server.address().port, migrationEpoch: epoch }));
  });
  const activePort = server.address().port;
  const publish = port => writeFileSync(file, JSON.stringify({ pid: process.pid, epoch: 1, activePort: port }));
  publish(activePort);
  assert.equal((await run()).stdout.trim(), origin(activePort));
  epoch++;
  await assert.rejects(run(), /Endpoint changed or unavailable/);
  publish("80@invalid.example");
  await assert.rejects(run(), /Invalid runtime.json/);
});

// 用真实的端点 API 和迁移帧驱动 Web 脚本。仅替代 Node 测试环境没有的 DOM 接口。
async function webClient(port) {
  const url = new URL("/wall?screen=2&role=secondary#panel", origin(port));
  const navigations = [];
  url.replace = href => navigations.push(href);
  let stream, initial;
  const page = vm.createContext({
    URL, location: url, AbortController, crypto: webcrypto, TextEncoder, atob, setTimeout, clearTimeout,
    fetch: (path, options) => initial = fetch(new URL(path, url), options),
    EventSource: class {
      constructor() { stream = this; }
      addEventListener(name, handler) { this[name] = handler; }
      close() { this.closed = true; }
    },
  });
  page.window = page;
  vm.runInContext(read("web/runtime.js"), page);
  page.TDRuntime.subscribe("/stream");
  await initial;
  return async (data, newPort) => {
    const type = "runtime.port_migrated";
    stream[type]({ type, data });
    for (let n = 0; !stream.closed && n < 200; n++) await wait(10);
    assert.equal(stream.closed, true);
    assert.deepEqual(navigations, [origin(newPort) + "/wall?screen=2&role=secondary#panel"]);
  };
}

test("后台发现旧端口被接管，排空在途请求并让 Web、常驻 MCP 和 API 客户端继续工作", {
  skip: missingGuard, timeout: 15000,
}, async t => {
  const { start, verifyRuntimeEndpoint } = await import("../server/app.mjs");
  const { createTdClient } = await import("../tools/thinking-desktop-tools/client.mjs");
  const { createMcpHandler } = await import("../tools/thinking-desktop-tools/mcp-server.mjs");
  const root = fixture(t);
  const previous = { ...process.env };
  const keys = ["THINKING_DESKTOP_ROOT", "THINKING_DESKTOP_CONNECTORS", "THINKING_DESKTOP_URL", "TD_TOKEN", "TD_INGEST_TOKEN"];
  for (const key of keys) delete process.env[key];
  process.env.THINKING_DESKTOP_ROOT = root;
  process.env.THINKING_DESKTOP_CONNECTORS = "off";
  const abort = new AbortController();
  let app, pending;
  try {
    // 占住一个随机首选端口，使本次迁移与真实桌面服务隔离。
    const blocker = await listen(t, 0);
    const first = await guard.startWithPortGuard(options => {
      app = start({
        ...options, prepareIcons() {},
        monitor: args => guard.monitorPort({ ...args, intervalMs: 80, drainMs: 8000 }),
      });
      return app;
    }, { root, preferredPort: blocker.address().port });
    const old = app.server;
    const base = origin(first.activePort);
    const client = createTdClient();
    const mcp = createMcpHandler(client);
    const state = async () => {
      const reply = await mcp.handleMessage({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "thinking://state" } });
      assert.equal(reply.error, undefined);
      return JSON.parse(reply.result.contents[0].text);
    };
    const initial = (await client.get("/api/runtime/endpoint")).data;
    assert.equal(initial.migrationEpoch, first.epoch);
    assert.equal(initial.activePort, first.activePort);
    assert.equal(initial.fallbackReason, "EADDRINUSE");
    assert.equal((await state()).ui.ringText, "headline");
    const navigate = await webClient(first.activePort);
    const sse = await fetch(base + "/stream", { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(6000)]) });
    assert.equal(sse.status, 200);

    // 半包 POST 令旧监听保持在途连接，确保迁移由巡检发现，而非 close 回调或直接调用迁移函数。
    const started = new Promise(resolve => {
      function onRequest(req) {
        if (req.method !== "POST" || req.url !== "/ui") return;
        old.off("request", onRequest);
        resolve();
      }
      old.on("request", onRequest);
    });
    pending = request(base + "/ui", {
      method: "POST", agent: false, signal: abort.signal,
      headers: { "X-TD-Token": readFileSync(join(root, "data/.token"), "utf8").trim() },
    });
    const completed = once(pending, "response");
    completed.catch(() => {}); // 断言提前失败时，finally 会主动终止在途请求。
    pending.write('{"ringText":');
    await started;
    old.close();
    let foreignHits = 0;
    await listen(t, first.activePort, (_, res) => { foreignHits++; res.end("other service"); });

    const frames = (await sse.text()).split(/\r?\n\r?\n/);
    const events = frames.filter(frame => frame.startsWith("event: runtime.port_migrated"));
    assert.equal(events.length, 1);
    const data = events[0].match(/^data: (.+)$/m)[1];
    const event = JSON.parse(data).payload;
    const next = runtime(root);
    assert.equal(next.pid, first.pid);
    assert.equal(next.preferredPort, first.preferredPort);
    assert.equal(next.fallbackReason, "LISTENER_CLOSED");
    assert.ok(next.epoch > first.epoch);
    assert.notEqual(next.activePort, first.activePort);
    assert.equal(app.server.address().port, next.activePort);
    assert.equal(event.previousPort, first.activePort);
    assert.equal(event.activePort, next.activePort);
    assert.equal(event.migrationEpoch, next.epoch);
    assert.equal(verifyRuntimeEndpoint(event, initial.instanceId), true);

    const health = (await client.get("/health")).data;
    assert.equal(health.instanceId, initial.instanceId);
    assert.equal(health.migrationEpoch, next.epoch);
    assert.equal(health.activePort, next.activePort);
    assert.equal(health.instanceSignature, event.instanceSignature);
    const endpoint = (await client.get("/api/runtime/endpoint")).data;
    assert.deepEqual(endpoint, { ok: true, ...event });
    pending.end('"full"}');
    const [response] = await completed;
    response.resume();
    assert.equal(response.statusCode, 200);
    assert.equal((await state()).ui.ringText, "full");
    assert.equal(client.baseUrl, origin(next.activePort));
    await navigate(data, next.activePort);
    const reconnected = await fetch(client.baseUrl + "/stream", { signal: abort.signal });
    const reader = reconnected.body.getReader();
    const hello = await reader.read();
    assert.match(new TextDecoder().decode(hello.value), /^data: \{"type":"hello"/);
    await reader.cancel();
    assert.equal(foreignHits, 0);
  } finally {
    abort.abort();
    pending?.destroy();
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await app?.stop();
  }
});
