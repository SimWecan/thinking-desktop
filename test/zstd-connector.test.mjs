/**
 * Zstd 会话轮询连接器：多层目录发现、增量消费、多会话并行、原生 node:zlib 解压与旧版 CLI 回退。
 * 运行：node --test test/zstd-connector.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, appendFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import zlib from "node:zlib";
import { ZstdJsonlPollConnector, hasNativeZstd } from "../connectors/zstd-jsonl-poll.mjs";
import { resolveZstdBin, detectZstd } from "../server/connectors.mjs";

const nativeZstd = hasNativeZstd();
const hasCliZstd = spawnSync("zstd", ["--version"], { encoding: "utf8" }).status === 0;
const opts = { skip: (nativeZstd || hasCliZstd) ? false : "当前 Node 无原生 zstd 且系统未安装 zstd" };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function compressZstd(text) {
  if (typeof zlib.zstdCompressSync === "function") {
    return zlib.zstdCompressSync(Buffer.from(text, "utf8"));
  }
  return execFileSync("zstd", ["-q", "-c"], { input: text });
}

/** 模拟 DSH：每行一个独立 zstd frame 追加到同一文件 */
function appendFrame(file, obj) {
  appendFileSync(file, compressZstd(JSON.stringify(obj) + "\n"));
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "td-zstd-"));
  const dir = join(root, "--Users-sim-demo--", "session-abc");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "session.v4.jsonl.zstd");
  return { root, file };
}

function connector(root, extra = {}) {
  const got = [];
  const c = new ZstdJsonlPollConnector({
    source: "test",
    dir: root,
    intervalMs: 80,
    summarize: (o) => (o && o.type ? { type: "thought", payload: { t: o.type } } : null),
    ...extra,
  });
  c.onEvent = (e) => got.push(e);
  c.start();
  return { c, got };
}

test("多层目录里的会话能被发现，启动时不回放历史", opts, async (t) => {
  const { root, file } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  appendFrame(file, { type: "old-1" });
  appendFrame(file, { type: "old-2" });
  const { c, got } = connector(root);
  await wait(250);
  assert.equal(got.length, 0, "启动前的历史内容不应回放");
  assert.equal([...c._states.values()][0].seen, 2);

  appendFrame(file, { type: "new-1" });
  await wait(300);
  assert.equal(got.length, 1);
  assert.equal(got[0].payload.t, "new-1");
  c.stop();
});

test("文件没变化时不重复上报", opts, async (t) => {
  const { root, file } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  appendFrame(file, { type: "a" });
  const { c, got } = connector(root);
  await wait(200);
  appendFrame(file, { type: "b" });
  await wait(250);
  await wait(250);
  assert.equal(got.length, 1);
  c.stop();
});

test("新出现的会话：先登记偏移，之后追加的事件照常上报", opts, async (t) => {
  const { root, file } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  appendFrame(file, { type: "first-session" });
  const { c, got } = connector(root);
  await wait(150);

  const dir2 = join(root, "--Users-sim-other--", "session-def");
  mkdirSync(dir2, { recursive: true });
  const f2 = join(dir2, "session.v4.jsonl.zstd");
  appendFrame(f2, { type: "history" });
  await wait(250);
  assert.equal(got.length, 0);

  appendFrame(f2, { type: "live" });
  await wait(300);
  assert.equal(got.length, 1);
  assert.equal(got[0].payload.t, "live");
  assert.equal(c._states.size, 2, "两个活跃会话应同时被跟踪");
  c.stop();
});

test("窗口外的老会话不参与轮询", opts, async (t) => {
  const { root, file } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  appendFrame(file, { type: "a" });
  const got = [];
  const c = new ZstdJsonlPollConnector({
    source: "test", dir: root, intervalMs: 80, activeWindowMs: -1,
    summarize: () => ({ type: "thought" }),
  });
  c.onEvent = (e) => got.push(e);
  c.start();
  await wait(250);
  assert.equal(c._states.size, 0);
  c.stop();
});

test("文件被重写回滚时不刷屏", opts, async (t) => {
  const { root, file } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 5; i++) appendFrame(file, { type: `old-${i}` });
  const { c, got } = connector(root);
  await wait(200);
  writeFileSync(file, compressZstd(JSON.stringify({ type: "rewritten" }) + "\n"));
  await wait(300);
  assert.equal(got.length, 0, "重写/回滚不应回放整段历史");
  c.stop();
});

test("首次见到会话时可按尾部恢复进行中的回合（onFirstSight）", opts, async (t) => {
  const { root, file } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  appendFrame(file, { type: "turn/start" });
  appendFrame(file, { type: "tool/call" });
  const got = [];
  const c = new ZstdJsonlPollConnector({
    source: "test", dir: root, intervalMs: 80,
    summarize: () => null,
    onFirstSight: (lines) =>
      lines.some((l) => l.includes('"turn/start"')) ? { type: "status", payload: { running: 1 } } : null,
  });
  c.onEvent = (e) => got.push(e);
  c.start();
  await wait(300);
  assert.equal(got.length, 1, "首次见到应补报一次回合进行中");
  assert.equal(got[0].type, "status");
  assert.equal(got[0].payload.running, 1);
  c.stop();
});

test("首次解码会扫描整文件的回合标记（尾巴里没有 turn/start 也能恢复）", opts, async (t) => {
  const { root, file } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  appendFrame(file, { type: "turn/start" });
  // 追加 200 行噪声：尾巴只留 160 行，turn/start 已经不在 lines 里
  const noise = Array.from({ length: 200 }, (_, i) => JSON.stringify({ type: "noise", i })).join("\n") + "\n";
  appendFileSync(file, compressZstd(noise));
  let marker = null;
  const c = new ZstdJsonlPollConnector({
    source: "test", dir: root, intervalMs: 80,
    summarize: () => null,
    firstSightMarker: /"type":"turn\/(?:start|end)"/,
    onFirstSight: (_lines, _f, m) => { marker = m; return null; },
  });
  c.onEvent = () => {};
  c.start();
  await wait(500);
  assert.ok(marker && marker.includes('"turn/start"'), "应记住整文件最后一条回合标记");
  c.stop();
});

test("运行期续聊旧会话或新建带时间戳会话：只发射启动后的新行，不吞首轮思考也不回放旧历史", opts, async (t) => {
  const { root } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { c, got } = connector(root);
  await wait(160);

  const dir2 = join(root, "--Users-sim-resume--", "session-resumed");
  mkdirSync(dir2, { recursive: true });
  const f2 = join(dir2, "session.v4.jsonl.zstd");
  appendFrame(f2, { type: "old-turn", time: Date.now() - 86_400_000 });
  appendFrame(f2, { type: "fresh-turn", time: Date.now() + 50 });
  await wait(300);

  assert.equal(got.length, 1, "应立即发射启动后的新行，忽略旧历史行");
  assert.equal(got[0].payload.t, "fresh-turn");
  c.stop();
});

test("TD-WIN8：原生 node:zlib zstdDecompressSync 免装外部 zstd CLI，且旧版 Node 可平滑回退 CLI", { skip: !nativeZstd }, async (t) => {
  // 1) resolveZstdBin / detectZstd 在支持原生 zstd 时返回 "node:zlib" 与 true
  assert.equal(resolveZstdBin(), "node:zlib", "Node 22.15+/24 优先返回 node:zlib");
  assert.equal(detectZstd(), true);
  assert.equal(hasNativeZstd({}), false, "旧版 Node 模拟对象应识别为无原生 zstd");

  // 2) 传入故意不存在的 zstdBin 路径，证明完全不依赖外部 zstd.exe/zstd CLI
  const { root, file } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  appendFrame(file, { type: "init" });
  const { c, got } = connector(root, { zstdBin: "/nonexistent/zstd-must-not-be-called" });
  assert.equal(c.useNativeZstd, true);
  await wait(200);
  appendFrame(file, { type: "native-live" });
  await wait(260);
  assert.equal(got.length, 1);
  assert.equal(got[0].payload.t, "native-live");
  c.stop();

  // 3) 模拟旧版 Node（无 zstdDecompressSync）：回退到外部 CLI；若 CLI 不存在则优雅返回 error 不崩溃
  const fallbackNoCli = new ZstdJsonlPollConnector({
    source: "test",
    dir: root,
    zlibMod: {},
    zstdBin: "/nonexistent/zstd-cli",
  });
  assert.equal(fallbackNoCli.useNativeZstd, false);
  const bad = await fallbackNoCli._decodeTail(file, 10);
  assert.ok(bad.error, "无原生 zstd 且 CLI 缺失时应返回错误对象而非未捕获异常");

  if (hasCliZstd) {
    const fallbackWithCli = new ZstdJsonlPollConnector({
      source: "test",
      dir: root,
      zlibMod: {},
      zstdBin: "zstd",
    });
    const ok = await fallbackWithCli._decodeTail(file, 10);
    assert.equal(ok.error, null, "旧版 Node 回退外部 zstd CLI 时应正常解码");
    assert.equal(ok.total, 2);
  }
});
