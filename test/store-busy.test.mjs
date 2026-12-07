/**
 * store 的「仍在工作」判定（busy）单测。
 *
 * 背景：长构建/长思考期间 DSH 会话文件不追加新行，只看 lastWorkAt（20s 窗口）
 * 会把还在跑回合的 agent 误判成收工 → 壁纸 30s 后停转。busy 要把
 * 「回合进行中 / 工具未返回」也算进来，同时不能被残留状态永久挂住。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStore, extractWorkspace } from "../server/core/store.mjs";
import { AgentRegistry } from "../server/agents.mjs";

const MIN = 60_000;

function harness() {
  const root = mkdtempSync(join(tmpdir(), "td-store-busy-"));
  const store = createStore({ root, fs });
  const agents = new AgentRegistry(root);
  const state = () => store.state({ agents, ui: {}, presence: {} });
  const push = (type, payload = {}, ts = Date.now(), source = "deepseek-harness") =>
    store.pushEvent({ source, type, ts, payload });
  const src = (source = "deepseek-harness") => state().sources.find((x) => x.source === source);
  const agent = (source = "deepseek-harness") => state().agents.find((x) => x.source === source);
  const dispose = () => { store.flushOnExit(); rmSync(root, { recursive: true, force: true }); };
  return { root, store, state, push, src, agent, dispose };
}

test("回合进行中：60s 没有新事件仍然 busy（长构建不误判收工）", () => {
  const h = harness();
  try {
    h.push("status", { running: 1 }, Date.now() - 60_000);
    const s = h.src();
    assert.equal(s.busy, true);
    assert.equal(s.turn, true);
    assert.equal(h.agent().thinking, true);   // /agents 与托盘/看板同一口径
  } finally { h.dispose(); }
});

test("回合结束：turn/end 立即解除 busy", () => {
  const h = harness();
  try {
    h.push("status", { running: 1 }, Date.now() - 120_000);
    assert.equal(h.src().busy, true);
    h.push("status", { running: 0 }, Date.now() - 60_000);
    const s = h.src();
    assert.equal(s.busy, false);
    assert.equal(s.turn, false);
    assert.equal(h.agent().thinking, false);
  } finally { h.dispose(); }
});

test("工具未返回：tool_call 之后保持 busy，tool_result 收尾后按事件窗口回落", () => {
  const h = harness();
  try {
    h.push("tool_call", { name: "bash" }, Date.now() - 90_000);
    assert.equal(h.src().openTools, 1);
    assert.equal(h.src().busy, true);
    h.push("tool_result", {}, Date.now() - 60_000);
    assert.equal(h.src().openTools, 0);
    assert.equal(h.src().busy, false);        // 60s 前的结果，超出 WORK_HOLD
  } finally { h.dispose(); }
});

test("进程退出（无 turn/end）会清掉残留的回合/工具", () => {
  const h = harness();
  try {
    h.push("status", { running: 1 }, Date.now() - 60_000);
    h.push("tool_call", { name: "bash" }, Date.now() - 60_000);
    assert.equal(h.src().busy, true);
    h.push("status", { running: false, note: "app quit" }, Date.now());
    const s = h.src();
    assert.equal(s.busy, false);
    assert.equal(s.turn, false);
    assert.equal(s.openTools, 0);
  } finally { h.dispose(); }
});

test("残留回合不会永久挂住：完全静默超过 20 分钟自动失效", () => {
  const h = harness();
  try {
    h.push("status", { running: 1 }, Date.now() - 30 * MIN);
    assert.equal(h.src().busy, false);
  } finally { h.dispose(); }
});

test("进程守护的 boolean running 不会被当成回合（避免一开 App 就永久 busy）", () => {
  const h = harness();
  try {
    h.push("status", { running: true, note: "initial" }, Date.now() - 60_000);
    const s = h.src();
    assert.equal(s.turn, false);
    assert.equal(s.busy, false);
  } finally { h.dispose(); }
});

test("多并行会话：Session A turn/end 不会清零仍在运行的 Session B", () => {
  const h = harness();
  try {
    const now = Date.now();
    h.store.pushEvent({ source: "deepseek-harness", session: "sA", type: "status", ts: now - 60_000, payload: { running: 1 } });
    h.store.pushEvent({ source: "deepseek-harness", session: "sB", type: "status", ts: now - 60_000, payload: { running: 1 } });
    h.store.pushEvent({ source: "deepseek-harness", session: "sA", type: "status", ts: now - 30_000, payload: { running: 0 } });
    assert.equal(h.src().busy, true);
    assert.equal(h.src().turn, true);
    h.store.pushEvent({ source: "deepseek-harness", session: "sB", type: "status", ts: now - 25_000, payload: { running: 0 } });
    assert.equal(h.src().busy, false);
    assert.equal(h.src().turn, false);
  } finally { h.dispose(); }
});

test("长任务完成与报错：触发 notify 合成提醒事件（短回合不触发）", () => {
  const h = harness();
  try {
    const emitted = [];
    h.store.setOnEvent((ev) => emitted.push(ev));
    h.store.setUiGetter(() => ({ notifyMinSec: 30 }));
    const now = Date.now();

    // 短回合（10s < 30s）：不触发 notify
    h.store.pushEvent({ source: "kimi-desktop", session: "s1", type: "status", ts: now - 80_000, payload: { running: 1 } });
    h.store.pushEvent({ source: "kimi-desktop", session: "s1", type: "status", ts: now - 70_000, payload: { running: 0 } });
    assert.equal(emitted.filter((e) => e.type === "notify").length, 0);

    // 长回合（45s >= 30s）：触发 done notify
    h.store.pushEvent({ source: "deepseek-harness", session: "s2", type: "status", ts: now - 50_000, payload: { running: 1 } });
    h.store.pushEvent({ source: "deepseek-harness", session: "s2", type: "status", ts: now - 5_000, payload: { running: 0 } });
    const done = emitted.find((e) => e.type === "notify" && e.payload.kind === "done");
    assert.ok(done, "长回合结束应触发 done 提醒");
    assert.equal(done.source, "deepseek-harness");
    assert.equal(done.payload.durationMs, 45_000);

    // 报错事件：立即触发 error notify（5s 内同源节流）
    h.store.pushEvent({ source: "codex", type: "error", ts: now - 1_000, payload: { message: "boom" } });
    h.store.pushEvent({ source: "codex", type: "error", ts: now - 500, payload: { message: "boom2" } });
    const errs = emitted.filter((e) => e.type === "notify" && e.payload.kind === "error");
    assert.equal(errs.length, 1);
    assert.equal(errs[0].payload.message, "boom");
  } finally { h.dispose(); }
});

test("工作区标签提取与本地思考流历史回溯", () => {
  assert.equal(
    extractWorkspace("deepseek-harness", "/Users/sim/.dsh/sessions/--Users-sim-Documents-MCPServer-repo-Thinking-Desktop--/session-1/session.v4.jsonl.zstd"),
    "Thinking-Desktop",
  );
  assert.equal(
    extractWorkspace("anthropic", "/Users/sim/.claude/projects/-Users-sim-my-app/abc.jsonl"),
    "my-app",
  );
  assert.equal(
    extractWorkspace("kimi-desktop", "/Users/sim/.kimi/sessions/8f3a1234567890abcdef1234567890ab/conv-1/agents/main/wire.jsonl"),
    null,
  );
  assert.equal(
    extractWorkspace("custom-log", "/Users/sim/work/billing-svc/agent.log"),
    "billing-svc",
  );

  const h = harness();
  try {
    const emitted = [];
    h.store.setOnEvent((ev) => emitted.push(ev));
    h.store.setUiGetter(() => ({ saveHistory: true, historyDays: 7 }));
    const now = Date.now();

    h.store.pushEvent({
      source: "deepseek-harness",
      session: "/Users/sim/.dsh/sessions/--Users-sim-Documents-MCPServer-repo-Thinking-Desktop--/session-1/session.v4.jsonl.zstd",
      type: "text",
      ts: now - 2000,
      payload: { text: "分析 store.mjs 中的工作区标签", kind: "think" },
    });
    h.store.pushEvent({
      source: "anthropic",
      session: "/Users/sim/.claude/projects/-Users-sim-billing-api/s1.jsonl",
      type: "text",
      ts: now - 1000,
      payload: { text: "修复计费接口幂等性", kind: "output" },
    });
    h.store.pushEvent({
      source: "kimi-desktop",
      __test: true,
      type: "text",
      ts: now,
      payload: { text: "测试注入文本不应落盘", kind: "think" },
    });

    assert.equal(h.store.textBacklog[0].workspace, "Thinking-Desktop");
    assert.equal(emitted[0].payload.workspace, "Thinking-Desktop");

    const all = h.store.queryHistory({});
    assert.equal(all.total, 2);
    assert.equal(all.items[0].workspace, "billing-api");

    const filtered = h.store.queryHistory({ q: "Thinking-Desktop" });
    assert.equal(filtered.total, 1);
    assert.equal(filtered.items[0].source, "deepseek-harness");

    // flushOnExit 应把待写文本墙与历史队列完整落盘
    h.store.flushOnExit();
    const savedTexts = JSON.parse(fs.readFileSync(join(h.root, "data", "texts.json"), "utf8"));
    assert.equal(savedTexts.length, 3);
  } finally { h.dispose(); }
});
