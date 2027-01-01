/**
 * 跨月账本（热力图历史月份加载）回归测试
 * 覆盖：
 *   1) analyzeWindow / analyzeWindowAsync 与逐日独立冷扫描 analyze 的统计口径完全等价（全解析器混合夹具）
 *   2) 文件级跨天分桶缓存：一个文件跨月只解析一次、mtime/size 变更精确失效、>2000 个 (日期,文件) 组合不再触发缓存全清
 *   3) 真实 HTTP 路由 GET /stats/history?month=2026-12 与 POST /stats/analyze：返回 31 天完整账本与 codexHeatmap 对照值；
 *      冷扫描期间并发 /health 持续毫秒级响应，多个跨月并发请求不互相踩踏
 *   4) 前端账本请求超时与重试兜底接线
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";

import { createUsageAnalyzer, dayRange, localDayKey } from "../server/usage-analyzer.mjs";
import { createStore } from "../server/core/store.mjs";
import { createRouter } from "../server/core/http.mjs";
import { register as registerStats } from "../server/routes/stats.mjs";

const require = createRequire(import.meta.url);
let DatabaseSync = null;
try { DatabaseSync = require("node:sqlite").DatabaseSync; } catch {}

const NOW = new Date(2027, 0, 1, 12, 0, 0, 0).getTime(); // 2027-01-01 12:00 本地时间（跨年边界）
const decTs = (day, hour = 12, min = 0) => new Date(2026, 11, day, hour, min, 0, 0).getTime();

function stripVolatile(value) {
  if (Array.isArray(value)) return value.map(stripVolatile);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "analyzedAt" || k === "durationMs") continue;
    out[k] = stripVolatile(v);
  }
  return out;
}

function writeJsonl(file, rows) {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n");
}

function buildRichFixture(root) {
  const p = {
    "gemini-desktop": join(root, "ag-brain-unused"),
    antigravity: join(root, "ag"),
    "gemini-chat-store": join(root, "no-chat-store"),
    "gemini-tasks": join(root, "gemini-tasks"),
    "deepseek-harness": join(root, "dsh"),
    "kimi-wire": join(root, "kimi-wire"),
    "kimi-agent": join(root, "kimi-agent"),
    "codex-sessions": join(root, "codex-sessions"),
    "codex-archive": join(root, "codex-archive"),
    anthropic: [join(root, "claude")],
    "grok-desktop": join(root, "grok"),
    "mimo-desktop": [join(root, "mimo")],
    cline: [join(root, "cline")],
  };
  const bindings = {
    antigravity: { enabled: true },
    "gemini-desktop": { enabled: true },
    "deepseek-harness": { enabled: true },
    "kimi-desktop": { enabled: true },
    codex: { enabled: true },
    anthropic: { enabled: true },
    "grok-desktop": { enabled: true },
    "mimo-desktop": { enabled: true },
    cline: { enabled: true },
    "custom-bot": { enabled: true, custom: true, name: "MyCustomBot", path: join(root, "custom") },
    "chatgpt-desktop": { enabled: true },
  };
  const agents = { bindings };

  // Antigravity transcript
  writeJsonl(join(root, "ag", "c1", ".system_generated", "logs", "transcript.jsonl"), [
    { type: "USER_INPUT", created_at: new Date(decTs(2, 9)).toISOString(), content: "帮我实现一个功能" },
    { type: "PLANNER_RESPONSE", created_at: new Date(decTs(2, 9, 1)).toISOString(), input_tokens: 300, cache_read_tokens: 1200, output_tokens: 80, model: "gemini-3-pro" },
    { type: "PLANNER_RESPONSE", created_at: new Date(decTs(14, 15)).toISOString(), thinking: "思考", content: "回复内容", model: "gemini-3-pro" },
  ]);

  // DSH plain jsonl + zstd（若当前 Node 支持）
  writeJsonl(join(root, "dsh", "session-a.jsonl"), [
    { type: "request/context", data: { model: "deepseek-chat" }, time: decTs(3, 10) },
    { type: "user/message", data: { message: { content: "问题" } }, time: decTs(3, 10, 1) },
    { type: "assistant/message", time: decTs(3, 10, 2), data: { usage: { inputTokens: 500, cacheReadTokens: 2000, outputTokens: 150 } } },
    { type: "assistant/message", time: decTs(28, 11), data: { message: { content: "没有 usage 字段的输出估算文本，用于测试上下文追踪器跨天推进。" } } },
  ]);
  if (typeof zlibZstd === "function") {
    writeFileSyncZstd(join(root, "dsh", "session-b.jsonl.zstd"), [
      { type: "request/context", data: { model: "deepseek-reasoner" }, time: decTs(5, 8) },
      { type: "assistant/message", time: decTs(5, 8, 1), data: { usage: { inputTokens: 700, cacheReadTokens: 300, outputTokens: 200 } } },
      { type: "assistant/message", time: decTs(19, 8, 1), data: { usage: { inputTokens: 100, cacheReadTokens: 50, outputTokens: 20 } } },
    ]);
  }

  // Kimi wire 1：跨日 pending 估算 + usage.record 精确优先
  const kimiWire1 = join(root, "kimi-wire", "ws1", "conv1", "agents", "main", "wire.jsonl");
  writeJsonl(kimiWire1, [
    { type: "context.append_loop_event", time: decTs(4, 23, 58), event: { type: "content.part", part: { type: "think", think: "第一天的思考内容跨到第二天才结束" } } },
    { type: "context.append_loop_event", time: decTs(5, 0, 1), event: { type: "tool.result", result: "工具返回结果" } },
    { type: "usage.record", time: decTs(3, 12), model: "k3-pro", usage: { inputOther: 1000, inputCacheRead: 5000, inputCacheCreation: 100, output: 300 } },
    { type: "usage.record", time: decTs(15, 18), model: "k3-pro", usage: { inputOther: 2000, inputCacheRead: 8000, output: 600 } },
    { type: "usage.record", time: new Date(2027, 0, 1, 8).getTime(), model: "k3-pro", usage: { inputOther: 900, inputCacheRead: 1000, output: 100 } },
  ]);

  // Kimi wire 2：纯估算 + 部分日期触发 context-usage 兜底
  const kimiWire2 = join(root, "kimi-wire", "ws2", "conv2", "agents", "main", "wire.jsonl");
  writeJsonl(kimiWire2, [
    { type: "context.append_message", time: decTs(10, 9), message: { role: "user", content: "用户问题内容" } },
    { type: "context.append_message", time: decTs(10, 9, 1), message: { role: "assistant", content: "助手回复内容，字数足够估算一些输出 token。" } },
    { type: "context.append_message", time: decTs(11, 10, 1), message: { role: "assistant", content: "另一天的助手回复内容。" } },
  ]);
  fs.mkdirSync(join(root, "kimi-agent"), { recursive: true });
  fs.writeFileSync(join(root, "kimi-agent", "conversation-context-usage.json"), JSON.stringify({
    convA: { updatedAt: decTs(3, 13), contextTokens: 50000, model: "k3-pro" }, // Dec 3 wire 有 turns，兜底不应叠加
    convB: { updatedAt: decTs(20, 13), contextTokens: 80000, model: "k3-pro" }, // Dec 20 wire 无 turns，兜底应生效
  }));

  // Codex（活动目录 + 归档目录 UUID 去重）
  const uuid1 = "11111111-2222-3333-4444-555555555555";
  writeJsonl(join(root, "codex-sessions", "2026", "12", "rollout-" + uuid1 + ".jsonl"), [
    { type: "turn_context", timestamp: new Date(decTs(7, 9)).toISOString(), payload: { model: "gpt-5.2-codex" } },
    { type: "event_msg", timestamp: new Date(decTs(7, 9, 1)).toISOString(), payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 100 } } } },
    { type: "event_msg", timestamp: new Date(decTs(8, 9, 1)).toISOString(), payload: { type: "token_count", info: { last_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 200 } } } },
  ]);
  writeJsonl(join(root, "codex-archive", "rollout-" + uuid1 + ".jsonl"), [
    { type: "event_msg", timestamp: new Date(decTs(7, 9, 1)).toISOString(), payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 100 } } } },
  ]);
  writeJsonl(join(root, "codex-archive", "rollout-99999999-8888-7777-6666-555555555555.jsonl"), [
    { type: "turn_context", timestamp: new Date(decTs(9, 9)).toISOString(), payload: { model: "codex-auto-review" } },
    { type: "event_msg", timestamp: new Date(decTs(9, 9, 1)).toISOString(), payload: { type: "token_count", info: { last_token_usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 50 } } } },
  ]);

  // Claude Code（requestId 去重 + 跨天）
  writeJsonl(join(root, "claude", "proj", "a.jsonl"), [
    { type: "user", timestamp: new Date(decTs(12, 10)).toISOString(), message: { content: "提问" } },
    { type: "assistant", timestamp: new Date(decTs(12, 10, 1)).toISOString(), requestId: "req_1", message: { model: "claude-sonnet", usage: { input_tokens: 100, cache_read_input_tokens: 500, output_tokens: 10 } } },
    { type: "assistant", timestamp: new Date(decTs(12, 10, 2)).toISOString(), requestId: "req_1", message: { model: "claude-sonnet", usage: { input_tokens: 100, cache_read_input_tokens: 500, output_tokens: 50 } } },
    { type: "assistant", timestamp: new Date(decTs(13, 10, 2)).toISOString(), message: { model: "claude-sonnet", content: [{ type: "text", text: "纯文本回复估算" }] } },
  ]);

  // Grok（reasoning 累积 + summary.json）
  fs.mkdirSync(join(root, "grok", "cwd", "u1"), { recursive: true });
  fs.writeFileSync(join(root, "grok", "cwd", "u1", "summary.json"), JSON.stringify({ current_model_id: "grok-4", updated_at: decTs(16, 9) }));
  writeJsonl(join(root, "grok", "cwd", "u1", "chat_history.jsonl"), [
    { type: "reasoning", timestamp: decTs(16, 9), text: "推理过程草稿" },
    { type: "assistant", timestamp: decTs(16, 9, 1), content: "最终回复内容" },
    { type: "assistant", timestamp: decTs(17, 9, 1), usage: { input_tokens: 200, output_tokens: 60 } },
  ]);

  // Cline ui_messages.json
  fs.mkdirSync(join(root, "cline", "tasks", "task1"), { recursive: true });
  fs.writeFileSync(join(root, "cline", "tasks", "task1", "ui_messages.json"), JSON.stringify([
    { type: "say", say: "api_req_started", ts: decTs(18, 14), text: JSON.stringify({ tokensIn: 800, cacheReads: 200, tokensOut: 120 }) },
    { type: "say", say: "text", ts: decTs(19, 14), text: "Cline 文本输出用于估算" },
  ]));

  // MiMo 与自定义目录（含 jsonl 和非 jsonl 文件）
  writeJsonl(join(root, "mimo", "a.jsonl"), [
    { role: "assistant", time: decTs(21, 11), content: "MiMo 回复内容", usage: { prompt_tokens: 300, completion_tokens: 40 } },
  ]);
  writeJsonl(join(root, "custom", "run.jsonl"), [
    { role: "assistant", timestamp: decTs(22, 15), content: "自定义客户端输出", usage: { input_tokens: 120, output_tokens: 30 } },
    { role: "assistant", timestamp: decTs(23, 15), content: "自定义客户端第二天输出" },
  ]);
  fs.writeFileSync(join(root, "custom", "report.md"), "自定义报告输出内容\n".repeat(20));
  fs.utimesSync(join(root, "custom", "report.md"), new Date(decTs(24, 16)), new Date(decTs(24, 16)));

  // Gemini tasks 目录兜底（mtime/birthtime）
  const taskDir = join(root, "gemini-tasks", "c_task1");
  fs.mkdirSync(join(root, "gemini-tasks", "c_task1", "workspace"), { recursive: true });
  fs.utimesSync(taskDir, new Date(decTs(25, 10)), new Date(decTs(25, 10)));
  fs.utimesSync(join(taskDir, "workspace"), new Date(decTs(26, 10)), new Date(decTs(26, 10)));

  // Gemini ChatInfo2.store（若 node:sqlite 可用则真实建库，验证 1b 与 1c 按日互斥）
  if (DatabaseSync) {
    try {
      const storePath = join(root, "chatinfo", "ChatInfo2.store");
      fs.mkdirSync(dirname(storePath), { recursive: true });
      const db = new DatabaseSync(storePath);
      db.exec(`
        CREATE TABLE ZCHATINFOSTOREDMODEL (ZCHATUUID TEXT, ZROBINCONVERSATIONID TEXT, ZLASTUPDATEDTIME REAL);
        CREATE TABLE ZCHATMESSAGESTOREDMODEL (ZCHATUUID TEXT, ZMESSAGEINDEX INTEGER, ZISUSERTURN INTEGER, ZBYTESIZE INTEGER, ZHASTASKARTIFACTS INTEGER, ZCREATEDTIME REAL);
      `);
      const toApple = (ms) => ms / 1000 - 978307200;
      db.prepare("INSERT INTO ZCHATINFOSTOREDMODEL VALUES (?, ?, ?)").run("chat1", null, toApple(decTs(6, 12)));
      const ins = db.prepare("INSERT INTO ZCHATMESSAGESTOREDMODEL VALUES (?, ?, ?, ?, ?, ?)");
      ins.run("chat1", 1, 1, 800, 0, toApple(decTs(6, 11, 59)));
      ins.run("chat1", 2, 0, 2400, 0, toApple(decTs(6, 12)));
      db.close();
      p["gemini-chat-store"] = dirname(storePath);
    } catch { /* 保留非存在路径，走 1c 兜底 */ }
  }

  // 所有文件 mtime 统一到 2026-12-27，确保 mtime >= startMs 过滤对窗口内各日一致可预期
  const setMtime = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      const fp = join(dir, name);
      const st = fs.statSync(fp);
      if (st.isDirectory()) setMtime(fp);
      else {
        const mt = new Date(2027, 0, 1, 6, 0).getTime() / 1000;
        fs.utimesSync(fp, mt, mt);
      }
    }
  };
  setMtime(join(root, "kimi-wire"));
  setMtime(join(root, "claude"));
  setMtime(join(root, "codex-sessions"));
  setMtime(join(root, "codex-archive"));
  setMtime(join(root, "dsh"));

  return { p, agents };
}

import * as nodeZlib from "node:zlib";
const zlibZstd = typeof nodeZlib.zstdCompressSync === "function" ? nodeZlib.zstdCompressSync : null;
function writeFileSyncZstd(file, rows) {
  const raw = Buffer.from(rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  fs.writeFileSync(file, zlibZstd(raw));
}

test("跨月窗口 analyzeWindow / analyzeWindowAsync 与 31 天逐日独立冷扫描结果完全等价（2026-12）", async () => {
  const root = mkdtempSync(join(tmpdir(), "td-month-eq-"));
  try {
    const { p, agents } = buildRichFixture(root);
    const liveUsageByDate = {
      "2026-12-03": { "mcp-agent": { input: 100, cacheRead: 50, output: 20, turns: 1, model: "mcp-model" } },
      "2026-12-10": { "gemini-desktop": { input: 10, cacheRead: 10, output: 10, turns: 1, model: "gemini-chat" } },
    };
    const opts = { days: 7, scope: "bound", refresh: true, now: NOW, includeMonth: true, month: "2026-12", liveUsageByDate };

    const aSync = createUsageAnalyzer({ root, agents, paths: p, connectorsOff: false });
    const aAsync = createUsageAnalyzer({ root, agents, paths: p, connectorsOff: false });
    const winSync = aSync.analyzeWindow(opts);
    const winAsync = await aAsync.analyzeWindowAsync(opts);

    assert.equal(winSync.monthKey, "2026-12");
    assert.equal(winSync.monthDays.length, 31);
    assert.equal(winSync.monthDays[0].date, "2026-12-01");
    assert.equal(winSync.monthDays[30].date, "2026-12-31");
    assert.deepEqual(stripVolatile(winAsync), stripVolatile(winSync), "异步与同步窗口结果应完全一致");

    // 另建干净 analyzer，每天 clearCache + refresh:true 强制独立全量扫描该日
    const aPerDay = createUsageAnalyzer({ root, agents, paths: p, connectorsOff: false });
    for (const md of winSync.monthDays) {
      aPerDay.clearCache();
      const single = aPerDay.analyze({
        date: md.date,
        scope: "bound",
        refresh: true,
        liveUsage: liveUsageByDate[md.date] || {},
      });
      assert.deepEqual(stripVolatile(md), stripVolatile(single), `${md.date} 窗口结果必须等于该日独立冷扫描结果`);
    }

    // 交叉验证几个关键口径确实被覆盖且非空
    const byDate = Object.fromEntries(winSync.monthDays.map((d) => [d.date, d]));
    assert.ok(byDate["2026-12-03"].bySource["kimi-desktop"].total > 0, "Kimi 精确计量生效");
    assert.ok(byDate["2026-12-07"].bySource.codex.total > 0, "Codex 跨日分桶生效");
    assert.deepEqual(byDate["2026-12-07"].codexLocal, { archivedTokens: 0, reviewTokens: 0 });
    assert.equal(byDate["2026-12-09"].codexLocal.reviewTokens, 450, "Codex 自动审查 token 单独标记（扣除 cached_input 后 300+100+50）");
    assert.ok(byDate["2026-12-12"].bySource.anthropic.total > 0, "Claude requestId 去重生效");
    assert.ok(byDate["2026-12-20"].bySource["kimi-desktop"].model === "k3-pro", "Kimi 无 wire 日期触发上下文兜底");
    assert.ok(byDate["2026-12-22"].bySource["custom-bot"]?.total > 0, "自定义绑定目录按日入账");
    // 7 天预览与本周/近 7 日汇总形状保持兼容
    assert.equal(winSync.days.length, 7);
    assert.equal(winSync.today.date, "2027-01-01");
    assert.ok(winSync.week && typeof winSync.week.totalTokens === "number");
    assert.ok(winSync.summary7d && typeof winSync.summary7d.totalTokens === "number");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("文件级跨天分桶缓存：同文件跨窗口复用零重解析、mtime 变更只重解析变更文件、>2000 日期文件对不抖动", async () => {
  const root = mkdtempSync(join(tmpdir(), "td-month-cache-"));
  try {
    // 70 个 Kimi wire 文件 × 31 天 = 2170 个旧版缓存键组合（旧代码 >2000 直接 clear() 全清导致反复重解析）
    const fileCount = 70;
    const kimiRoot = join(root, "kimi-wire");
    for (let i = 0; i < fileCount; i++) {
      writeJsonl(join(kimiRoot, `s${i}`, `c${i}`, "wire.jsonl"), [
        { type: "usage.record", time: decTs(1, 10), model: "k3", usage: { inputOther: 10 + i, inputCacheRead: 20, output: 5 } },
        { type: "usage.record", time: decTs(20, 10), model: "k3", usage: { inputOther: 30, inputCacheRead: 40, output: 6 } },
        { type: "usage.record", time: new Date(2027, 0, 1, 9).getTime(), model: "k3", usage: { inputOther: 7, inputCacheRead: 8, output: 2 } },
      ]);
      const fp = join(kimiRoot, `s${i}`, `c${i}`, "wire.jsonl");
      const mt = new Date(2026, 11, 28, 12).getTime() / 1000;
      fs.utimesSync(fp, mt, mt);
    }
    const p = { "kimi-wire": kimiRoot, "kimi-agent": join(root, "none") };
    const agents = { bindings: { "kimi-desktop": { enabled: true } } };
    const a = createUsageAnalyzer({ root, agents, paths: p, connectorsOff: false });

    await a.analyzeWindowAsync({ month: "2026-12", includeMonth: true, refresh: true, now: NOW });
    const s1 = a.cacheStats();
    assert.equal(s1.fileParseCount, fileCount, "每个文件在整月扫描中只解析一次");
    assert.equal(s1.fileDaysSize, fileCount);

    // 切到 2027-01（与 12 月共享同一批跨月会话文件）：0 次重解析
    await a.analyzeWindowAsync({ month: "2027-01", includeMonth: true, refresh: false, now: NOW });
    assert.equal(a.cacheStats().fileParseCount, fileCount, "切月复用同一文件缓存，不重复解析");

    // 修改其中一个文件（追加 12-10 的用量），只有这一个文件被重解析，其它日期结果不变
    const target = join(kimiRoot, "s0", "c0", "wire.jsonl");
    fs.appendFileSync(target, JSON.stringify({ type: "usage.record", time: decTs(10, 10), model: "k3", usage: { inputOther: 999, inputCacheRead: 0, output: 1 } }) + "\n");
    // 保证 mtime 发生变化（部分文件系统 mtime 精度为秒）
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(target, future, future);

    const r10 = a.analyze({ date: "2026-12-10", refresh: true });
    assert.equal(r10.bySource["kimi-desktop"].input, 999, "12-10 仅包含新追加的记录");
    assert.equal(a.cacheStats().fileParseCount, fileCount + 1, "只有修改过的那个文件重解析一次");
    const r1 = a.analyze({ date: "2026-12-01", refresh: true });
    const expectedDec1 = Array.from({ length: fileCount }, (_, i) => 10 + i).reduce((sum, x) => sum + x, 0);
    assert.equal(r1.bySource["kimi-desktop"].input, expectedDec1, "12-01 全部 70 个文件汇总不受修改影响");
    assert.equal(a.cacheStats().fileDaysSize <= a.cacheStats().fileDaysMax, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("HTTP 路由：2026-12 跨月账本加载、codexHeatmap 对照、冷扫描期间 /health 毫秒级响应与并发跨月请求", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "td-month-http-"));
  let server = null;
  try {
    fs.mkdirSync(join(root, "data"), { recursive: true });
    fs.writeFileSync(join(root, "data", "codex-heatmap.json"), JSON.stringify({ "2026-12-27": 80316000 }));

    // 构造较大夹具使旧版逐日全量扫描需数十秒，而新版单遍分桶扫描 ~百毫秒级且主动让出
    const kimiRoot = join(root, "kimi-wire");
    const rowsPerFile = 5000;
    for (let f = 0; f < 50; f++) {
      const rows = [];
      for (let i = 0; i < rowsPerFile; i++) {
        const day = 1 + ((f + i) % 31);
        rows.push({
          type: "usage.record",
          time: decTs(day, 8 + (i % 10)),
          model: "k3",
          usage: { inputOther: 50, inputCacheRead: 100, output: 20 },
        });
      }
      writeJsonl(join(kimiRoot, `s${f}`, "wire.jsonl"), rows);
      const fp = join(kimiRoot, `s${f}`, "wire.jsonl");
      const mt = new Date(2026, 11, 31, 23).getTime() / 1000;
      fs.utimesSync(fp, mt, mt);
    }
    // 12-27 一条 Codex 精确计量
    const codexFile = join(root, "codex", "rollout-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl");
    writeJsonl(codexFile, [
      { type: "event_msg", timestamp: new Date(decTs(27, 10)).toISOString(), payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 200 } } } },
    ]);
    const cmt = new Date(2026, 11, 31, 23).getTime() / 1000;
    fs.utimesSync(codexFile, cmt, cmt);

    const paths = {
      "kimi-wire": kimiRoot,
      "kimi-agent": join(root, "none"),
      "codex-sessions": join(root, "codex"),
      "codex-archive": join(root, "none"),
      "gemini-chat-store": join(root, "none"),
      "gemini-tasks": join(root, "none"),
      "gemini-desktop": join(root, "none"),
      antigravity: join(root, "none"),
      "deepseek-harness": join(root, "none"),
      anthropic: [join(root, "none")],
      "grok-desktop": join(root, "none"),
      "mimo-desktop": [],
      cline: [],
    };
    const agents = { bindings: { "kimi-desktop": { enabled: true }, codex: { enabled: true } } };
    const usageAnalyzer = createUsageAnalyzer({ root, agents, paths, connectorsOff: false });
    const store = createStore({ root, fs });
    const router = createRouter({ maxBody: 1024 * 1024 });
    registerStats(router, { store, root, usageAnalyzer, agents });

    server = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/health") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        const handled = await router.dispatch(req, res);
        if (!handled) { res.writeHead(404); res.end(); }
      } catch (e) {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(e?.message || e) }));
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    let historyDone = false;
    const healthLatencies = [];
    const historyPromise = fetch(`${base}/stats/history?days=7&scope=bound&includeMonth=1&month=2026-12`)
      .then(async (r) => ({ status: r.status, body: await r.json() }))
      .finally(() => { historyDone = true; });

    // 事件循环滞后探针：记录每次定时器实际触发间隔
    let maxTickGap = 0;
    let lastTick = performance.now();
    const lagTimer = setInterval(() => {
      const nowT = performance.now();
      maxTickGap = Math.max(maxTickGap, nowT - lastTick);
      lastTick = nowT;
    }, 15);

    // 在账本请求进行期间持续请求 /health，直到账本返回
    while (!historyDone) {
      const h0 = performance.now();
      const hr = await fetch(`${base}/health`);
      assert.equal(hr.status, 200);
      await hr.json();
      healthLatencies.push(performance.now() - h0);
      await new Promise((r) => setTimeout(r, 10));
      if (healthLatencies.length > 500) break;
    }
    clearInterval(lagTimer);
    const hist = await historyPromise;

    assert.ok(healthLatencies.length >= 1, "跨月冷扫描期间 /health 能正常响应");
    assert.ok(Math.max(...healthLatencies) < 500, `/health 最大延迟应 <500ms，实测最大 ${Math.max(...healthLatencies).toFixed(1)}ms`);
    assert.ok(maxTickGap < 500, `扫描期间事件循环最大单次停滞应 <500ms，实测 ${maxTickGap.toFixed(1)}ms`);
    assert.equal(hist.status, 200);
    assert.equal(hist.body.monthKey, "2026-12");
    assert.equal(hist.body.monthDays.length, 31);
    assert.equal(hist.body.monthDays[0].date, "2026-12-01");
    assert.equal(hist.body.monthDays[30].date, "2026-12-31");
    assert.equal(hist.body.codexHeatmap["2026-12-27"], 80316000);
    const d27 = hist.body.monthDays.find((d) => d.date === "2026-12-27");
    assert.equal(d27.bySource.codex.total, 1200);
    assert.ok(hist.body.month.totalTokens > 0);

    // 并发跨月切换 + 强制重扫 POST /stats/analyze
    const [hNov, hDec2, hJan, pAnalyze] = await Promise.all([
      fetch(`${base}/stats/history?days=7&scope=bound&includeMonth=1&month=2026-11`).then((r) => r.json()),
      fetch(`${base}/stats/history?days=7&scope=bound&includeMonth=1&month=2026-12`).then((r) => r.json()),
      fetch(`${base}/stats/history?days=7&scope=bound&includeMonth=1&month=2027-01`).then((r) => r.json()),
      fetch(`${base}/stats/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "bound", days: 7, sync: false, includeMonth: true, month: "2026-12" }),
      }).then((r) => r.json()),
    ]);
    assert.equal(hNov.monthKey, "2026-11");
    assert.equal(hNov.monthDays.length, 30);
    assert.equal(hDec2.monthKey, "2026-12");
    assert.equal(hDec2.month.totalTokens, hist.body.month.totalTokens);
    assert.equal(hJan.monthKey, "2027-01");
    assert.equal(hJan.monthDays.length, 31);
    assert.equal(pAnalyze.ok, true);
    assert.equal(pAnalyze.monthKey, "2026-12");
    assert.equal(pAnalyze.monthDays.length, 31);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test("前端账本跨月加载具备请求超时、超时错误提示与重试按钮接线", () => {
  const mainSrc = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
  assert.ok(mainSrc.includes("function ledgerTimeoutSignal("), "提供 AbortSignal.timeout 兼容封装");
  assert.ok(mainSrc.includes("e.name === \"TimeoutError\""), "超时错误转换为可读提示");
  assert.ok(mainSrc.includes("signal: ledgerTimeoutSignal("), "账本请求传入超时 signal");
  assert.ok(mainSrc.includes('loadLedgerMonth(shiftMonthKey(ledgerMonthKey || currentLocalMonthKey(), -1), false)'), "上一月按钮仍按自然月前移加载");
});
