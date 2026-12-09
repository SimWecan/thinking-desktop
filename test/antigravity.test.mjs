/**
 * Gemini Antigravity 连接器 & 外链白名单单元测试：
 * - mapAntigravityLine：USER_INPUT / PLANNER_RESPONSE / GENERIC / CHECKPOINT / ERROR 映射
 * - 隐私边界：captureText=false 不透出思考与回复文本，GENERIC 原始工具输出永不上墙
 * - AntigravityConnector：启动跳过历史、实时增量尾随、运行期新会话不丢首条
 * - validateExternalOpenUrl：仅允许白名单 https 域名
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { mapAntigravityLine, AntigravityConnector } from "../connectors/antigravity.mjs";
import { validateExternalOpenUrl } from "../server/platform/index.mjs";
import { assembleConnectors } from "../server/connectors.mjs";
import { createUsageAnalyzer, localDayKey, dayRange } from "../server/usage-analyzer.mjs";

test("mapAntigravityLine：覆盖用户输入、思考、工具调用、工具返回、回复收尾与隐私开关", () => {
  // 1. 用户输入触发 running=1
  const u = mapAntigravityLine(JSON.stringify({
    source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "优化控制台",
  }), { captureText: true, sessionId: "conv-1" });
  assert.deepEqual(u, [{ type: "status", payload: { running: 1, sessionId: "conv-1" } }]);

  // 2. PLANNER_RESPONSE（含思考与工具调用，captureText=false 不透出文本）
  const pNoText = mapAntigravityLine(JSON.stringify({
    source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE",
    thinking: "先检查连接器代码",
    tool_calls: [{ name: "read_file" }, { name: "run_command" }],
  }), { captureText: false, sessionId: "conv-1" });
  assert.equal(pNoText.some((e) => e.type === "text"), false);
  assert.equal(pNoText.filter((e) => e.type === "thought").length, 1);
  assert.deepEqual(pNoText.filter((e) => e.type === "tool_call").map((e) => e.payload.name), ["read_file", "run_command"]);
  assert.equal(pNoText.some((e) => e.type === "status" && e.payload.running === 0), false);

  // 3. PLANNER_RESPONSE（captureText=true 透出思考，且无工具调用 DONE 时发送 running=0 结束回合）
  const pFinal = mapAntigravityLine(JSON.stringify({
    source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE",
    thinking: "已经全部验证通过",
    content: "修复已完成并实装测试通过。",
    tool_calls: [],
  }), { captureText: true, sessionId: "conv-1" });
  assert.equal(pFinal[0].type, "text");
  assert.equal(pFinal[0].payload.kind, "think");
  assert.equal(pFinal[1].type, "text");
  assert.equal(pFinal[1].payload.kind, "output");
  assert.deepEqual(pFinal[2], { type: "status", payload: { running: 0, sessionId: "conv-1" } });

  // 4. GENERIC（工具结果永不把原始输出当作 text 上墙）
  const gDone = mapAntigravityLine(JSON.stringify({
    source: "MODEL", type: "GENERIC", status: "DONE", content: "secret stdout payload",
  }), { captureText: true, sessionId: "conv-1" });
  assert.deepEqual(gDone, [{ type: "tool_result", payload: { sessionId: "conv-1" } }]);

  const gRun = mapAntigravityLine(JSON.stringify({
    source: "MODEL", type: "GENERIC", status: "RUNNING", content: "running...",
  }), { captureText: true, sessionId: "conv-1" });
  assert.deepEqual(gRun, [{ type: "thought", payload: { note: "tool running" } }]);

  // 5. CHECKPOINT 忽略
  const cp = mapAntigravityLine(JSON.stringify({
    source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "summary",
  }), { captureText: true, sessionId: "conv-1" });
  assert.deepEqual(cp, []);
});

test("AntigravityConnector：启动跳过历史、增量尾随实时写入与新会话", async () => {
  const dir = mkdtempSync(join(tmpdir(), "td-agy-"));
  try {
    const conv1 = join(dir, "conv-old", ".system_generated", "logs");
    mkdirSync(conv1, { recursive: true });
    const f1 = join(conv1, "transcript.jsonl");
    writeFileSync(f1, JSON.stringify({
      source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "历史消息不应回放", tool_calls: [],
    }) + "\n");

    const conn = new AntigravityConnector({ dir, captureText: true, rescanMs: 120, drainMs: 80 });
    const events = [];
    conn.onEvent = (e) => events.push(e);
    conn.start();
    try {
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(events.length, 0, "启动时已完成的旧历史不应回放");

      // 追加实时思考与工具调用
      appendFileSync(f1, JSON.stringify({
        source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "新问题",
      }) + "\n" + JSON.stringify({
        source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE",
        thinking: "实时思考内容", tool_calls: [{ name: "edit_file" }],
      }) + "\n");

      await new Promise((r) => setTimeout(r, 220));
      assert.ok(events.some((e) => e.type === "status" && e.payload.running === 1));
      assert.ok(events.some((e) => e.type === "text" && e.payload.text === "实时思考内容"));
      assert.ok(events.some((e) => e.type === "tool_call" && e.payload.name === "edit_file"));

      // 运行期新创建第二个会话：从 0 开始读，不丢第一条
      const conv2 = join(dir, "conv-new", ".system_generated", "logs");
      mkdirSync(conv2, { recursive: true });
      writeFileSync(join(conv2, "transcript.jsonl"), JSON.stringify({
        source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE",
        thinking: "新会话首条思考", content: "完成", tool_calls: [],
      }) + "\n");

      await new Promise((r) => setTimeout(r, 280));
      assert.ok(events.some((e) => e.type === "text" && e.payload.text === "新会话首条思考"));
      assert.ok(events.some((e) => e.type === "status" && e.payload.running === 0 && e.session === "conv-new"));
    } finally {
      conn.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateExternalOpenUrl：仅允许官网、B站与项目 GitHub 白名单", () => {
  assert.ok(validateExternalOpenUrl("https://software.terrafin.top/thinkingwallpaperdownload.html"));
  assert.ok(validateExternalOpenUrl("https://space.bilibili.com/3747576937451015?spm_id_from=333.1007.0.0"));
  assert.ok(validateExternalOpenUrl("https://github.com/SimWecan/thinking-desktop/releases"));
  assert.equal(validateExternalOpenUrl("http://software.terrafin.top/thinkingwallpaperdownload.html"), null);
  assert.equal(validateExternalOpenUrl("https://evil.example/phish"), null);
  assert.equal(validateExternalOpenUrl("https://github.com/other/repo"), null);
  assert.equal(validateExternalOpenUrl("file:///etc/passwd"), null);
});

test("双通道解耦：gemini-desktop 与 antigravity 各自独立装配且不双计账本", () => {
  const dir = mkdtempSync(join(tmpdir(), "td-dual-gem-"));
  const today = localDayKey();
  const tsToday = dayRange(today).startMs + 3600_000;
  try {
    const conns = assembleConnectors({
      root: dir,
      zstdAvailable: true,
      connectorsOff: false,
      bindings: {
        "gemini-desktop": { enabled: true },
        antigravity: { enabled: true, captureText: true, path: dir },
      },
    });
    const gemConns = conns.filter((c) => c.source === "gemini-desktop");
    const agConns = conns.filter((c) => c.source === "antigravity");

    assert.deepEqual(gemConns.map((c) => c.kind).sort(), ["activity", "chat-store", "process"]);
    assert.deepEqual(agConns.map((c) => c.kind).sort(), ["activity", "antigravity", "process"]);

    const gemAct = gemConns.find((c) => c.kind === "activity");
    assert.equal(gemAct.holdSamples, 1, "Gemini 聊天模式应单采样快速触发");
    assert.equal(gemAct.baseDeltaEnter, 3.5);
    assert.ok(!gemAct.match.test("/Applications/Gemini.app/Contents/Helpers/agy"), "Gemini 主进程活动不应匹配 agy");

    const agDir = join(dir, "conv-dual", ".system_generated", "logs");
    mkdirSync(agDir, { recursive: true });
    writeFileSync(join(agDir, "transcript.jsonl"), JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: new Date(tsToday).toISOString(),
      input_tokens: 4000,
      cache_read_tokens: 16000,
      output_tokens: 500,
    }) + "\n");

    const analyzer = createUsageAnalyzer({
      root: dir,
      agents: { bindings: { "gemini-desktop": { enabled: true }, antigravity: { enabled: true } } },
      paths: { antigravity: dir, "gemini-desktop": dir },
      connectorsOff: false,
    });
    const res = analyzer.analyze({
      date: today,
      scope: "bound",
      liveUsage: {
        "gemini-desktop": { input: 4000, cacheRead: 16000, output: 500, turns: 1, model: "gemini-antigravity" },
      },
    });
    assert.equal(res.bySource.antigravity.total, 20500);
    assert.equal(res.bySource["gemini-desktop"], undefined, "旧归属在 gemini-desktop 下的 gemini-antigravity 应自动去重");
    assert.equal(res.totalTokens, 20500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
