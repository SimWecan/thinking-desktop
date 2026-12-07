/**
 * Token 用量与成本账本单元测试
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { summarizeUsage, rateFor } from "../server/pricing.mjs";
import { createStore } from "../server/core/store.mjs";
import { AgentRegistry } from "../server/agents.mjs";

test("summarizeUsage：正确计算总 Token、缓存命中率与估算成本", () => {
  const custom = { "deepseek-flash": { input: 0.2, cacheRead: 0.05, output: 1.0 } };
  const s = summarizeUsage({
    "deepseek-harness": { input: 500_000, cacheRead: 1_500_000, output: 100_000, turns: 4, model: "deepseek-flash" },
  }, custom);

  assert.equal(s.totalInput, 500_000);
  assert.equal(s.totalCacheRead, 1_500_000);
  assert.equal(s.totalOutput, 100_000);
  assert.equal(s.totalTokens, 2_100_000);
  assert.equal(s.cacheHitRate, 0.75);
  // 0.5*0.2 + 1.5*0.05 + 0.1*1.0 = 0.1 + 0.075 + 0.1 = 0.275
  assert.ok(Math.abs(s.estCostUsd - 0.275) < 1e-6);
  assert.equal(rateFor("unknown", "kimi-desktop").input, 0.6);
  assert.equal(rateFor("qwen2.5:14b", "ollama").input, 0);
  assert.equal(rateFor("claude-3-5-haiku", "anthropic").input, 0.8);
});

test("store 累计 token 明细并忽略 snapshot 快照事件", () => {
  const root = mkdtempSync(join(tmpdir(), "td-usage-"));
  const store = createStore({ root, fs });
  const agents = new AgentRegistry(root);
  try {
    const now = Date.now();
    store.pushEvent({
      source: "deepseek-harness",
      type: "token",
      ts: now,
      payload: { model: "deepseek-chat", input: 1000, cacheRead: 3000, output: 500, used: 4000, window: 100000 },
    });
    // Kimi snapshot 不应计入累计总量
    store.pushEvent({
      source: "kimi-desktop",
      type: "token",
      ts: now + 1,
      payload: { model: "kimi-k2", maxUsage: 0.4, snapshot: true },
    });
    const st = store.state({ agents, ui: {}, presence: {} });
    assert.equal(st.usage.totalTokens, 4500);
    assert.equal(st.usage.cacheHitRate, 0.75);
    assert.equal(st.usage.bySource["kimi-desktop"], undefined);

    const snap = store.statsSnapshot();
    assert.equal(snap.usage["deepseek-harness"].input, 1000);
    store.restoreStats(snap);
    assert.equal(store.state({ agents, ui: {}, presence: {} }).usage.totalTokens, 4500);
  } finally {
    store.flushOnExit();
    rmSync(root, { recursive: true, force: true });
  }
});
