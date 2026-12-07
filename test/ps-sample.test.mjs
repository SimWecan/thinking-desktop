/**
 * 共享进程快照的纯函数：CPU 汇总与进程名匹配。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { sumByMatch, hasProcess } from "../connectors/ps-sample.mjs";
import { computeWindowsCpuDelta } from "../server/platform/index.mjs";

const LIST = [
  { pid: 1, cpu: 2.5, comm: "/Applications/Gemini.app/Contents/MacOS/Gemini" },
  { pid: 2, cpu: 1.5, comm: "/Applications/Gemini.app/Contents/Frameworks/Helper" },
  { pid: 3, cpu: 9, comm: "/usr/bin/sleep" },
];

test("按子串汇总 CPU", () => {
  assert.deepEqual(sumByMatch(LIST, "/Gemini.app/"), { cpu: 4, procs: 2 });
  assert.deepEqual(sumByMatch(LIST, "/Nope/"), { cpu: 0, procs: 0 });
});

test("按正则汇总 CPU", () => {
  assert.deepEqual(sumByMatch(LIST, /Gemini\.app\/Contents\/MacOS/), { cpu: 2.5, procs: 1 });
});

test("进程名精确匹配（basename，含 Windows 反斜杠与 .exe）", () => {
  assert.equal(hasProcess(LIST, "Gemini"), true);
  assert.equal(hasProcess(LIST, "sleep"), true);
  assert.equal(hasProcess(LIST, "Gem"), false);
  assert.equal(hasProcess(null, "Gemini"), false);

  const WIN = [{ pid: 10, cpu: 0, comm: "C:\\Users\\demo\\AppData\\Local\\ChatGPT\\ChatGPT.exe" }];
  assert.equal(hasProcess(WIN, "ChatGPT"), true);
  assert.equal(hasProcess(WIN, "ChatGPT.exe"), true);
  assert.equal(hasProcess(WIN, "chatgpt"), true);
  assert.equal(hasProcess(WIN, "Chat"), false);
});

test("Windows 累计 CPU 秒按采样间隔换算为瞬时 %CPU", () => {
  const s1 = computeWindowsCpuDelta([{ pid: 100, cpu: 50.0, comm: "C:\\ChatGPT.exe" }], new Map(), 0);
  assert.equal(s1.list[0].cpu, 0, "首次采样无基线，返回 0 避免把累计秒误判为高占用");

  const s2 = computeWindowsCpuDelta([{ pid: 100, cpu: 50.6, comm: "C:\\ChatGPT.exe" }], s1.nextMap, 2.0);
  assert.equal(s2.list[0].cpu, 30, "2 秒内增长 0.6 CPU 秒应换算为 30%");
});
