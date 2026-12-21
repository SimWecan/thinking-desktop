import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { generateKeyPairSync, sign, webcrypto } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createTdClient, resolveBaseUrl } from "../tools/thinking-desktop-tools/client.mjs";
import { createMcpHandler } from "../tools/thinking-desktop-tools/mcp-server.mjs";
import runtime from "../tools/thinking-desktop-tools/vscode-extension/runtime.cjs";

const script = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const record = (activePort, epoch) => ({ pid: 123, activePort, epoch });
const health = ({ activePort, epoch }) => Response.json({ ok: true, activePort, migrationEpoch: epoch });

function install(t) {
  const root = mkdtempSync(join(tmpdir(), "td-runtime-"));
  const saved = { ...process.env };
  t.after(() => {
    for (const key of ["THINKING_DESKTOP_ROOT", "THINKING_DESKTOP_URL", "TD_TOKEN", "TD_INGEST_TOKEN"]) {
      if (key in saved) process.env[key] = saved[key];
      else delete process.env[key];
    }
    rmSync(root, { recursive: true, force: true });
  });
  process.env.THINKING_DESKTOP_ROOT = root;
  delete process.env.THINKING_DESKTOP_URL;
  delete process.env.TD_TOKEN;
  delete process.env.TD_INGEST_TOKEN;
  const data = join(root, "data");
  mkdirSync(data);
  writeFileSync(join(data, ".token"), "admin-fixture");
  writeFileSync(join(data, ".ingest-token"), "ingest-fixture");
  return value => {
    writeFileSync(join(data, "next"), JSON.stringify(value));
    renameSync(join(data, "next"), join(data, "runtime.json"));
  };
}

test("常驻 MCP 和 Hook 读取同一安装的端口与对应令牌，失败后仅重试新公告", async t => {
  const publish = install(t);
  let current = record(41230, 1);
  publish(current);
  const client = createTdClient();
  const mcp = createMcpHandler(client);
  const read = () => mcp.handleMessage({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "thinking://state" } });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const { port, pathname } = new URL(url);
    requests.push([port, pathname, opts.headers?.["X-TD-Token"], opts.redirect]);
    if (pathname === "/health") return health(current);
    if (port === "41230") {
      current = record(41231, 2);
      publish(current);
      throw new Error("closed");
    }
    return Response.json({ port });
  });
  assert.equal(JSON.parse((await read()).result.contents[0].text).port, "41231");
  assert.equal(client.baseUrl, "http://127.0.0.1:41231");
  assert.deepEqual(requests, [
    ["41230", "/health", undefined, "error"], ["41230", "/state", "admin-fixture", "error"],
    ["41231", "/health", undefined, "error"], ["41231", "/state", "admin-fixture", "error"],
  ]);
  current = record(41232, 3);
  publish(current);
  assert.equal(JSON.parse((await read()).result.contents[0].text).port, "41232");
  await createTdClient({ preferIngest: true }).pushEvent({ type: "progress" });
  assert.deepEqual(requests.at(-1), ["41232", "/api/v1/events", "ingest-fixture", "error"]);
  assert.equal(runtime.tokenFor(runtime.discover(), true), "ingest-fixture");
});

test("VS Code 命令按最新公告打开控制台并在迁移后切换视图", async t => {
  const publish = install(t);
  let current = record(41300, 1);
  publish(current);
  const commands = {}, opened = [], writes = [];
  const vscode = {
    StatusBarAlignment: { Right: 1 },
    window: { createStatusBarItem: () => ({ show() {} }), showQuickPick: async items => items[0] },
    workspace: { getConfiguration: () => ({ get: (_, fallback) => fallback }) },
    env: { openExternal: url => opened.push(url) }, Uri: { parse: url => url },
    commands: { registerCommand: (name, fn) => { commands[name] = fn; } },
    tasks: { onDidStartTask() {}, onDidEndTask() {} },
    debug: { onDidStartDebugSession() {}, onDidTerminateDebugSession() {} },
  };
  const ctx = vm.createContext({ process, module: {}, fetch: (...args) => fetch(...args),
    require: name => name === "vscode" ? vscode : runtime });
  vm.runInContext(script("tools/thinking-desktop-tools/vscode-extension/extension.js"), ctx);
  ctx.module.exports.activate({ subscriptions: [] });
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (url.endsWith("/health")) return health(current);
    writes.push([url, opts.headers["X-TD-Token"]]);
    if (writes.length === 1) {
      current = record(41301, 2);
      publish(current);
      return new Response(null, { status: 503 });
    }
    return Response.json({ ok: true });
  });
  await commands["thinkingDesktopTools.switchView"]();
  await commands["thinkingDesktopTools.openConsole"]();
  assert.deepEqual(writes, [
    ["http://127.0.0.1:41300/view", "admin-fixture"],
    ["http://127.0.0.1:41301/view", "admin-fixture"],
  ]);
  assert.deepEqual(opened, ["http://127.0.0.1:41301/console"]);
});

test("拒绝无效端口、外部地址和不匹配的健康响应，不泄露令牌或重放写请求", async t => {
  const publish = install(t);
  const calls = [];
  const client = createTdClient();
  let valid = false;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    calls.push([url, opts.headers?.["X-TD-Token"]]);
    if (url.endsWith("/health")) return health(record(41240, valid ? 1 : 2));
    throw new Error("offline");
  });
  for (const port of [-1, 0, 65536, "41240", "80@remote.test"]) {
    publish(record(port, 1));
    assert.equal((await client.pushEvent({})).ok, false);
  }
  assert.equal(calls.length, 0);
  publish(record(41240, 1));
  process.env.THINKING_DESKTOP_URL = "https://remote.test";
  assert.equal(resolveBaseUrl(), "http://127.0.0.1:41240");
  assert.equal((await client.pushEvent({})).ok, false);
  assert.deepEqual(calls, [["http://127.0.0.1:41240/health", undefined]]);
  valid = true;
  assert.equal((await client.pushEvent({})).offline, true);
  assert.equal(calls.length, 3);
});

test("浏览器扩展重新读取已授权文件，旧端口失效后按新公告发送，撤销权限后停止", async () => {
  let current = record(41250, 1), granted = true;
  const log = [];
  const ctx = vm.createContext({
    AbortSignal, URL,
    async fetch(url, opts) {
      log.push([url, opts.headers?.["X-TD-Token"], opts.credentials, opts.redirect]);
      if (url.endsWith("/health")) return health(current);
      if (url.includes(":41250/")) {
        current = record(41251, 2);
        throw new Error("closed");
      }
      return Response.json({ ok: true });
    },
  });
  vm.runInContext(script("tools/thinking-desktop-tools/browser-extension/runtime.js"), ctx);
  ctx.runtimeHandle = async () => ({
    name: "runtime.json",
    queryPermission: async () => granted ? "granted" : "denied",
    getFile: async () => new Blob([JSON.stringify(current)]),
  });
  const send = () => ctx.postToRuntime({ ingestToken: "paired" }, "{}", true);
  assert.equal((await send()).ok, true);
  assert.deepEqual(log, [41250, 41251].flatMap(port => [
    ["http://127.0.0.1:" + port + "/health", undefined, "omit", "error"],
    ["http://127.0.0.1:" + port + "/api/v1/events?test=1", "paired", "omit", "error"],
  ]));
  granted = false;
  await assert.rejects(send(), /授权/);
  assert.equal(log.length, 4);
});

function signer() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const instanceId = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  return (activePort, migrationEpoch, previousPort = null) => {
    const obj = { instanceId, activePort, preferredPort: 41260, fallbackReason: null,
      migratedAt: previousPort ? 123 : null, migrationEpoch, previousPort };
    const msg = JSON.stringify(["thinking-desktop/runtime/v1", ...Object.values(obj)]);
    return { ...obj, instanceSignature: sign(null, Buffer.from(msg), privateKey).toString("base64url") };
  };
}

test("Web SSE 退避重连，验签拒绝伪造、异实例与旧公告，迁移保留路径、查询和锚点", async () => {
  const signed = signer();
  const streams = [], navigations = [], timers = [], events = [];
  const url = new URL("http://127.0.0.1:41260/wall?screen=2&role=secondary#panel");
  url.replace = value => navigations.push(value);
  const ctx = vm.createContext({
    URL, location: url, AbortController, crypto: webcrypto, TextEncoder, atob,
    fetch: async () => Response.json(signed(41260, 4)),
    EventSource: class {
      constructor(path) { this.path = path; streams.push(this); }
      addEventListener(type, cb) { this[type] = cb; }
      close() { this.closed = true; }
    },
    setTimeout(fn, ms) { timers.push({ fn, ms }); }, clearTimeout() {},
  });
  ctx.window = ctx;
  vm.runInContext(script("web/runtime.js"), ctx);
  ctx.TDRuntime.subscribe("/stream", e => events.push(e.type));
  streams[0].onerror();
  streams[0].onerror();
  assert.equal(streams[0].closed, true);
  assert.equal(timers.filter(t => t.ms === 500).length, 1);
  timers.find(t => t.ms === 500).fn();
  const s = streams[1];
  s.onopen();
  s.onmessage({ data: JSON.stringify({ type: "hello" }) });
  const migrate = payload => s.onmessage({ data: JSON.stringify({ type: "runtime.port_migrated", payload }) });
  migrate({ ...signed(41261, 5, 41260), activePort: 41262 });
  migrate(signer()(41263, 6, 41260));
  migrate(signed(41264, 3, 41260));
  // 若无效事件被接受，会提前关闭流或阻止合法的下一代公告。
  const event = { type: "runtime.port_migrated", data: JSON.stringify(signed(41261, 5, 41260)) };
  s[event.type](event);
  for (let i = 0; i < 100 && !navigations.length; i++) await wait(5);
  assert.deepEqual(events, ["hello"]);
  assert.equal(s.closed, true);
  assert.deepEqual(navigations, ["http://127.0.0.1:41261/wall?screen=2&role=secondary#panel"]);
});
