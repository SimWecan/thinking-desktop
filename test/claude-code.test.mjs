/**
 * Claude Code JSONL 连接器单元测试
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mapClaudeCodeLine, ClaudeCodeConnector } from "../connectors/claude-code.mjs";

test("mapClaudeCodeLine：解析 thinking / text / tool_use / tool_result", () => {
  const a = mapClaudeCodeLine(JSON.stringify({
    type: "assistant",
    message: {
      content: [
        { type: "thinking", thinking: "先分析代码结构" },
        { type: "text", text: "准备开始重构" },
        { type: "tool_use", name: "Bash" },
      ],
    },
  }));
  assert.equal(a.length, 3);
  assert.deepEqual(a[0], { type: "text", payload: { text: "先分析代码结构", kind: "think" } });
  assert.deepEqual(a[1], { type: "text", payload: { text: "准备开始重构", kind: "output" } });
  assert.deepEqual(a[2], { type: "tool_call", payload: { name: "Bash" } });

  const u = mapClaudeCodeLine(JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "1" }] },
  }));
  assert.equal(u.length, 1);
  assert.equal(u[0].type, "tool_result");
});

test("ClaudeCodeConnector：从 EOF 开始增量读取新行", () => {
  const root = mkdtempSync(join(tmpdir(), "td-claude-"));
  const proj = join(root, "demo-project");
  mkdirSync(proj, { recursive: true });
  const file = join(proj, "session.jsonl");
  writeFileSync(file, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "历史消息" }] } }) + "\n");

  const got = [];
  const c = new ClaudeCodeConnector({ dir: root });
  c.onEvent = (e) => got.push(e);
  c.start();
  c._drain();
  assert.equal(got.length, 0, "启动前历史不应回放");

  appendFileSync(file, JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "实时推理中" }] } }) + "\n");
  c._drain();

  // 运行期新建会话文件应从 offset=0 完整读取，不丢前 0-20s 内容
  const file2 = join(proj, "session-new.jsonl");
  writeFileSync(file2, JSON.stringify({
    type: "assistant",
    message: {
      model: "claude-sonnet-4",
      content: [{ type: "thinking", thinking: "新会话首段思考" }],
      usage: { input_tokens: 100, cache_creation_input_tokens: 400, cache_read_input_tokens: 500, output_tokens: 50 },
    },
  }) + "\n");
  c._scan(false);
  c._drain();
  c.stop();
  assert.equal(got.length, 3);
  assert.equal(got[0].payload.text, "实时推理中");
  assert.equal(got[0].payload.kind, "think");
  assert.equal(got[1].payload.text, "新会话首段思考");
  assert.equal(got[2].type, "token");
  assert.equal(got[2].payload.input, 500);
  assert.equal(got[2].payload.used, 1000);
});
