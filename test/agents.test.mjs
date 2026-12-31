/**
 * AgentRegistry / 厂商预设 单元测试
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentRegistry,
  VENDOR_PRESETS,
  resolveAppSupportDir,
  buildWindowsCandidatePaths,
  detectInstalledFromProcesses,
  detectInstalled,
  detectInstalledCached,
} from "../server/agents.mjs";

function tmpRoot() {
  return mkdtempSync(join(tmpdir(), "td-agents-"));
}

test("厂商预设字段完整：名称/简称/颜色/动画缺一不可", () => {
  for (const [source, p] of Object.entries(VENDOR_PRESETS)) {
    assert.ok(p.name, `${source} 缺 name`);
    assert.ok(p.short, `${source} 缺 short`);
    assert.match(p.color, /^#[0-9a-fA-F]{6}$/, `${source} 颜色必须是 #RRGGBB`);
    assert.ok(p.anim, `${source} 缺 anim`);
  }
});

test("安装探测返回布尔映射，覆盖全部预设厂商，且缓存命中共用同一对象", () => {
  const installed = detectInstalled();
  for (const source of Object.keys(VENDOR_PRESETS)) {
    assert.equal(typeof installed[source], "boolean", `${source} 探测结果必须是布尔`);
  }
  const c1 = detectInstalledCached(true);
  const c2 = detectInstalledCached(false);
  assert.equal(c1, c2, "TTL 内应命中同一缓存对象避免反复 existsSync");
});

test("默认不绑定：安装探测不构成数据读取许可", () => {
  const reg = new AgentRegistry(tmpRoot());
  const installed = detectInstalled();
  for (const a of reg.agents(new Map())) {
    assert.equal(a.enabled, false, `${a.source} 未经明确许可不应启动连接器`);
    assert.equal(a.color, VENDOR_PRESETS[a.source].color, "未配置时应回落到预设色");
  }
});

test("改色/解绑持久化到 config/agents.json，重开注册表后仍生效", () => {
  const root = tmpRoot();
  const reg = new AgentRegistry(root);
  reg.update("kimi-desktop", { color: "#FF5252", enabled: false });

  const file = join(root, "config", "agents.json");
  assert.ok(existsSync(file), "配置应落盘");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved["kimi-desktop"].color, "#FF5252");
  assert.equal(saved["kimi-desktop"].enabled, false);

  const reg2 = new AgentRegistry(root);
  const kimi = reg2.agents(new Map()).find((a) => a.source === "kimi-desktop");
  assert.equal(kimi.color, "#FF5252", "重开后改色仍生效");
  assert.equal(kimi.enabled, false, "重开后解绑仍生效");
});

test("thinking 只看真实工作事件（lastWorkAt），status 不算", () => {
  const reg = new AgentRegistry(tmpRoot());
  const now = Date.now();
  const stats = new Map([
    ["kimi-desktop", { events: 5, lastEventAt: now, lastType: "status", lastWorkAt: now - 60_000 }],
  ]);
  const kimi = reg.agents(stats, now).find((a) => a.source === "kimi-desktop");
  assert.equal(kimi.thinking, false, "60s 前的工作事件不应算思考中");

  stats.set("kimi-desktop", { events: 6, lastEventAt: now, lastType: "text", lastWorkAt: now - 3_000 });
  const kimi2 = reg.agents(stats, now).find((a) => a.source === "kimi-desktop");
  assert.equal(kimi2.thinking, true, "3s 前的工作事件应算思考中");
});

test("视图切换：默认 all，可设单一 agent，空值回落 all", () => {
  const reg = new AgentRegistry(tmpRoot());
  assert.equal(reg.view, "all");
  assert.equal(reg.setView("kimi-desktop"), "kimi-desktop");
  assert.equal(reg.setView(), "all");
  assert.equal(reg.setView(""), "all");
});

test("resolveAppSupportDir：Windows 使用 APPDATA（缺省回退 AppData\\Roaming），不再硬编码 macOS 路径", () => {
  assert.equal(
    resolveAppSupportDir({ plat: "win32", home: "C:\\Users\\Alice", env: { APPDATA: "D:\\Users\\Alice\\Roaming" } }),
    "D:\\Users\\Alice\\Roaming",
  );
  assert.equal(
    resolveAppSupportDir({ plat: "win32", home: "C:\\Users\\Alice", env: {} }),
    "C:\\Users\\Alice\\AppData\\Roaming",
  );
  assert.equal(
    resolveAppSupportDir({ plat: "darwin", home: "/Users/alice", env: {} }),
    "/Users/alice/Library/Application Support",
  );
});

test("Windows 探测：支持自定义盘符（E:\\kimi、E:\\KimiData）、进程路径辅助发现与有效 bindings.path 视为已安装", (t) => {
  // 1) 自定义盘符探测（E:\kimi 与 E:\KimiData）
  const kimiCands = buildWindowsCandidatePaths("kimi-desktop", {
    home: "C:\\Users\\Alice",
    env: { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local", APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" },
    drives: ["C:\\", "E:\\"],
  });
  assert.ok(kimiCands.includes("E:\\kimi\\Kimi.exe"), "应包含自定义盘符 E:\\kimi\\Kimi.exe");
  assert.ok(kimiCands.includes("E:\\KimiData"), "应包含自定义盘符 E:\\KimiData");
  assert.ok(kimiCands.includes("C:\\Users\\Alice\\AppData\\Roaming\\kimi-desktop\\kimi-agent"), "应包含 APPDATA\\kimi-desktop\\kimi-agent");

  const existing = new Set([
    "E:\\",
    "E:\\kimi\\Kimi.exe",
    "D:\\",
    "D:\\Cursor\\Cursor.exe",
    "F:\\MyClaudeData",
  ]);
  const res = detectInstalled({
    plat: "win32",
    home: "C:\\Users\\Alice",
    env: { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local", APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" },
    drives: ["C:\\", "D:\\", "E:\\"],
    existsSyncFn: (p) => existing.has(p),
    processList: [{ pid: 4001, cpu: 2.3, comm: "G:\\PortableApps\\Gemini\\Gemini.exe" }],
    bindings: {
      "claude-desktop": { path: "F:\\MyClaudeData" },
      "glm-desktop": { path: "Z:\\NotExist" },
    },
  });
  assert.equal(res["kimi-desktop"], true, "E:\\kimi\\Kimi.exe 应判为已安装");
  assert.equal(res["cursor"], true, "D:\\Cursor\\Cursor.exe 应判为已安装");
  assert.equal(res["gemini-desktop"], true, "运行中进程路径应辅助发现已安装");
  assert.equal(res["claude-desktop"], true, "有效的 bindings[src].path 应视为已安装");
  assert.equal(res["glm-desktop"], false, "不存在的 bindings[src].path 不得误判为已安装");

  // 2) detectInstalledFromProcesses 返回匹配路径提示
  const procRes = detectInstalledFromProcesses([
    { pid: 101, cpu: 0.5, comm: "E:\\kimi\\Kimi.exe" },
    { pid: 102, cpu: 1.0, comm: "C:\\Windows\\System32\\svchost.exe" },
  ]);
  assert.equal(procRes.installed["kimi-desktop"], true);
  assert.equal(procRes.hints["kimi-desktop"], "E:\\kimi\\Kimi.exe");

  // 3) AgentRegistry.agents() 将有效自定义 path 与运行中 presence 视为 installed=true
  const root = tmpRoot();
  const customKimiDir = join(root, "E_KimiData");
  mkdirSync(customKimiDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const reg = new AgentRegistry(root);
  reg.update("kimi-desktop", { path: customKimiDir });
  const list = reg.agents(new Map(), Date.now(), { "glm-desktop": true });
  assert.equal(list.find((a) => a.source === "kimi-desktop").installed, true, "有效 bindings.path 在注册表列表中应标记 installed=true");
  assert.equal(list.find((a) => a.source === "glm-desktop").installed, true, "running presence=true 应标记 installed=true");
});
