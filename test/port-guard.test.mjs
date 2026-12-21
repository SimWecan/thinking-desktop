import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startWithPortGuard } from "../server/core/port-guard.mjs";

const host = "127.0.0.1";

async function listen(port) {
  const server = createServer();
  server.listen(port, host);
  await once(server, "listening");
  return server;
}

// 使用独立入口副本，避免与正在运行的桌面服务共用令牌、配置及 runtime.json。
async function launch(t, port) {
  const root = mkdtempSync(join(import.meta.dirname, ".td-port-"));
  let child;
  t.after(async () => {
    if (child?.exitCode === null && !child.signalCode) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    // 图标提取是异步子任务，可能在进程退出后仍有短暂写入；清理时重试避免 ENOTEMPTY。
    for (let attempt = 0; ; attempt++) {
      try {
        rmSync(root, { recursive: true, force: true });
        return;
      } catch (err) {
        if (err.code !== "ENOTEMPTY" || attempt >= 20) throw err;
        await delay(100);
      }
    }
  });
  for (const name of ["server", "connectors", "tools/thinking-desktop-tools", "package.json"]) {
    cpSync(join(import.meta.dirname, "..", name), join(root, name), { recursive: true });
  }
  const file = join(root, "data", "runtime.json");
  mkdirSync(join(root, "data"));
  writeFileSync(file, '{"pid":-1}');
  const env = { ...process.env, THINKING_DESKTOP_CONNECTORS: "off" };
  if (port === undefined) delete env.THINKING_DESKTOP_PORT;
  else env.THINKING_DESKTOP_PORT = String(port);
  const before = Date.now();
  child = spawn(process.execPath, ["server/index.mjs"], { cwd: root, env });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  for (let i = 0; i < 250 && child.exitCode === null; i++) {
    const state = JSON.parse(readFileSync(file, "utf8"));
    if (state.pid === child.pid) {
      assert.ok(Number.isSafeInteger(state.epoch) && state.epoch >= before && state.epoch <= Date.now());
      const url = `http://${host}:${state.activePort}`;
      const res = await fetch(url + "/health", { signal: AbortSignal.timeout(3000) });
      assert.equal(res.status, 200);
      assert.deepEqual((await res.json()).connectors, []);
      assert.ok(output.includes(url), output);
      return state;
    }
    await delay(20);
  }
  assert.fail(`服务未发布运行端口，退出码 ${child.exitCode}\n${output}`);
}

test("首选端口空闲时原端口启动，兼容 THINKING_DESKTOP_PORT", async t => {
  const probe = await listen(0);
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const state = await launch(t, port);
  assert.equal(state.preferredPort, port);
  assert.equal(state.activePort, port);
  assert.equal(state.fallbackReason, null);
});

test("默认首选 7799 且只监听回环地址，首次发布的端口与实际监听一致", async t => {
  const root = mkdtempSync(join(import.meta.dirname, ".td-port-"));
  const server = createServer();
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const start = ({ port }) => ({ server: server.listen(port) });
  const state = await startWithPortGuard(start, { root });
  t.diagnostic(`默认启动实测：${state.activePort}（${state.fallbackReason ?? "首选端口可用"}）`);
  assert.equal(server.address().address, host);
  assert.equal(state.preferredPort, 7799);
  assert.equal(state.activePort, server.address().port);
  assert.equal(state.fallbackReason, state.activePort === 7799 ? null : "EADDRINUSE");
  assert.deepEqual(JSON.parse(readFileSync(join(root, "data", "runtime.json"), "utf8")), state);
});

test("默认 7799 被占用时自动避让，原监听不受影响", async t => {
  let blocker;
  try {
    blocker = await listen(7799);
    t.after(() => blocker.close());
  } catch (err) {
    // 本机可能已经运行桌面服务，不能关闭或调用该服务。
    if (err.code !== "EADDRINUSE") throw err;
  }
  const state = await launch(t);
  assert.equal(state.preferredPort, 7799);
  assert.equal(state.fallbackReason, "EADDRINUSE");
  assert.notEqual(state.activePort, 7799);
  if (blocker) assert.equal(blocker.listening, true);
});

test("权限错误直接上报，不触发端口避让", async () => {
  const server = new EventEmitter();
  const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const start = () => {
    queueMicrotask(() => server.emit("error", denied));
    return { server };
  };
  await assert.rejects(startWithPortGuard(start, { root: import.meta.dirname }), denied);
});

test("原子替换失败时释放监听并清理临时文件", async t => {
  const root = mkdtempSync(join(import.meta.dirname, ".td-port-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "data", "runtime.json"), { recursive: true });
  const server = createServer();
  t.after(() => server.close());
  const start = ({ port }) => ({ server: server.listen(port) });
  await assert.rejects(startWithPortGuard(start, { root, preferredPort: 0 }), { syscall: "rename" });
  assert.equal(server.listening, false);
  assert.deepEqual(readdirSync(join(root, "data")), ["runtime.json"]);
});
