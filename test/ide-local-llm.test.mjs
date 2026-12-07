import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { summarizeOllamaPs, normalizeOllamaBaseUrl } from "../connectors/ollama.mjs";
import { mapClineMessage, ClineConnector } from "../connectors/cline.mjs";

test("summarizeOllamaPs：模型上下线触发 status 与上下文窗口 token 事件", () => {
  const r1 = summarizeOllamaPs({
    models: [{ name: "qwen2.5-coder:14b", context_length: 32768 }],
  });
  assert.equal(r1.events.length, 2);
  assert.deepEqual(r1.events[0], { type: "status", session: "qwen2.5-coder:14b", payload: { running: 1 } });
  assert.equal(r1.events[1].type, "token");
  assert.equal(r1.events[1].payload.window, 32768);
  assert.equal(r1.events[1].payload.snapshot, true);

  // 同一模型仍在运行：不再重复发射 running: 1
  const r2 = summarizeOllamaPs({
    models: [{ name: "qwen2.5-coder:14b", context_length: 32768 }],
  }, { activeModels: r1.activeModels });
  assert.equal(r2.events.filter((e) => e.type === "status").length, 0);

  // 模型卸载：发射 running: 0
  const r3 = summarizeOllamaPs({ models: [] }, { activeModels: r2.activeModels });
  assert.deepEqual(r3.events, [{ type: "status", session: "qwen2.5-coder:14b", payload: { running: 0 } }]);
});

test("mapClineMessage：解析 reasoning / text / tool / api_req_started", () => {
  assert.deepEqual(mapClineMessage({ type: "say", say: "reasoning", text: "分析代码结构" }), [
    { type: "text", payload: { text: "分析代码结构", kind: "think" } },
  ]);
  assert.deepEqual(mapClineMessage({ type: "ask", ask: "tool", text: JSON.stringify({ tool: "read_file" }) }), [
    { type: "tool_call", payload: { name: "read_file" } },
  ]);
  const tok = mapClineMessage({
    type: "say",
    say: "api_req_started",
    text: JSON.stringify({ model: "claude-sonnet-4", tokensIn: 1200, cacheReads: 800, tokensOut: 300 }),
  });
  assert.equal(tok[0].type, "token");
  assert.equal(tok[0].payload.input, 1200);
  assert.equal(tok[0].payload.cacheRead, 800);
  assert.equal(tok[0].payload.output, 300);
});

test("ClineConnector：首次扫描不回放历史，仅增量发射新消息", () => {
  const dir = mkdtempSync(join(tmpdir(), "td-cline-"));
  const taskDir = join(dir, "task-1");
  mkdirSync(taskDir, { recursive: true });
  const msgFile = join(taskDir, "ui_messages.json");
  writeFileSync(msgFile, JSON.stringify([{ type: "say", say: "text", text: "old history" }]));

  const conn = new ClineConnector({ dirs: [dir] });
  const events = [];
  conn.onEvent = (e) => events.push(e);
  conn._poll(true);
  assert.equal(events.length, 0);

  writeFileSync(msgFile, JSON.stringify([
    { type: "say", say: "text", text: "old history" },
    { type: "say", say: "reasoning", text: "new reasoning step" },
  ]));
  conn._poll(false);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "text");
  assert.equal(events[0].payload.kind, "think");
  assert.equal(events[0].session, "cline-task-1");

  // 运行期新建任务应从 0 开始发射首轮消息，不跳过
  const task2Dir = join(dir, "task-2");
  mkdirSync(task2Dir, { recursive: true });
  writeFileSync(join(task2Dir, "ui_messages.json"), JSON.stringify([{ type: "say", say: "reasoning", text: "first step in new task" }]));
  conn._poll(false);
  assert.equal(events.length, 2);
  assert.equal(events[1].session, "cline-task-2");
  assert.equal(events[1].payload.text, "first step in new task");
  rmSync(dir, { recursive: true, force: true });
});

test("normalizeOllamaBaseUrl：仅允许本机回环地址，拒绝文件夹或外网 URL", () => {
  assert.equal(normalizeOllamaBaseUrl("http://127.0.0.1:11434/"), "http://127.0.0.1:11434");
  assert.equal(normalizeOllamaBaseUrl("http://localhost:11435"), "http://localhost:11435");
  assert.equal(normalizeOllamaBaseUrl("/Users/demo/.ollama"), "http://127.0.0.1:11434");
  assert.equal(normalizeOllamaBaseUrl("https://evil.example/api"), "http://127.0.0.1:11434");
});
