/**
 * P1-7（主流 AI 客户端配置安全合并与卸载器）单元测试：
 * - 全部在临时 home 目录隔离执行，绝不触碰本机真实配置
 * - 覆盖：全新写入、保留已有 mcpServers + 自动 .td.bak 备份、Claude Code Hooks 幂等合并与精准卸载、损坏 JSON 保护、作用域令牌拦截
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { detectClientTargets, applyClientTarget } from "../tools/thinking-desktop-tools/installer.mjs";
import { createSecurity } from "../server/core/security.mjs";

test("installer.mjs：MCP 配置安全合并、自动备份 .td.bak 与精准卸载", () => {
  const home = mkdtempSync(join(tmpdir(), "td-inst-"));
  try {
    const agyDir = join(home, ".gemini", "antigravity");
    mkdirSync(agyDir, { recursive: true });
    const agyFile = join(agyDir, "mcp_config.json");
    writeFileSync(agyFile, JSON.stringify({
      mcpServers: {
        "existing-server": { command: "/usr/bin/foo", args: ["--bar"] },
      },
    }, null, 2));

    // 安装前状态检测
    const before = detectClientTargets({ home, plat: "darwin" });
    const agyBefore = before.find((t) => t.id === "antigravity");
    assert.equal(agyBefore.installed, false);
    assert.equal(agyBefore.fileExists, true);

    // 合并安装
    const res = applyClientTarget({
      targetId: "antigravity",
      action: "install",
      home,
      plat: "darwin",
      nodeBin: "/opt/homebrew/bin/node",
      mcpScript: "/app/mcp-server.mjs",
      hookScript: "/app/hook.mjs",
    });
    assert.equal(res.ok, true);
    assert.ok(res.backupPath && existsSync(res.backupPath), "必须生成 .td.bak 备份");

    const merged = JSON.parse(readFileSync(agyFile, "utf8"));
    assert.deepEqual(merged.mcpServers["existing-server"], { command: "/usr/bin/foo", args: ["--bar"] }, "必须保留用户原有 MCP 配置");
    assert.deepEqual(merged.mcpServers["thinking-desktop-tools"], { command: "/opt/homebrew/bin/node", args: ["/app/mcp-server.mjs"] });
    assert.equal(res.targets.find((t) => t.id === "antigravity").installed, true);

    // 卸载：只移除 thinking-desktop-tools，保留 existing-server
    const un = applyClientTarget({ targetId: "antigravity", action: "uninstall", home, plat: "darwin" });
    assert.equal(un.ok, true);
    const afterUn = JSON.parse(readFileSync(agyFile, "utf8"));
    assert.equal(afterUn.mcpServers["thinking-desktop-tools"], undefined);
    assert.deepEqual(afterUn.mcpServers["existing-server"], { command: "/usr/bin/foo", args: ["--bar"] });
    assert.equal(un.targets.find((t) => t.id === "antigravity").installed, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("installer.mjs：Claude Code Hooks 幂等合并、保留用户自定义 Hook 与精准卸载", () => {
  const home = mkdtempSync(join(tmpdir(), "td-hooks-"));
  try {
    const ccDir = join(home, ".claude");
    mkdirSync(ccDir, { recursive: true });
    const ccFile = join(ccDir, "settings.json");
    writeFileSync(ccFile, JSON.stringify({
      theme: "dark",
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo custom" }] }],
      },
    }, null, 2));

    // 连续安装两次：验证幂等不重复追加
    const r1 = applyClientTarget({ targetId: "claude-code-hooks", action: "install", home, plat: "darwin", nodeBin: "/bin/node", hookScript: "/td/tools/thinking-desktop-tools/hook.mjs" });
    const r2 = applyClientTarget({ targetId: "claude-code-hooks", action: "install", home, plat: "darwin", nodeBin: "/bin/node", hookScript: "/td/tools/thinking-desktop-tools/hook.mjs" });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);

    const cfg = JSON.parse(readFileSync(ccFile, "utf8"));
    assert.equal(cfg.theme, "dark");
    assert.equal(cfg.hooks.PreToolUse.length, 2, "原有 1 条 + TD 1 条，重复安装不应变成 3 条");
    assert.equal(cfg.hooks.UserPromptSubmit.length, 1);
    assert.equal(cfg.hooks.Stop.length, 1);

    // 卸载：只清 TD Hook，保留用户的 echo custom
    const u = applyClientTarget({ targetId: "claude-code-hooks", action: "uninstall", home, plat: "darwin" });
    assert.equal(u.ok, true);
    const cleaned = JSON.parse(readFileSync(ccFile, "utf8"));
    assert.equal(cleaned.hooks.PreToolUse.length, 1);
    assert.equal(cleaned.hooks.PreToolUse[0].hooks[0].command, "echo custom");
    assert.equal(cleaned.hooks.UserPromptSubmit, undefined);
    assert.equal(u.targets.find((t) => t.id === "claude-code-hooks").installed, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("installer.mjs：损坏 JSON 拒绝覆盖 + 未知目标拒绝 + .ingest-token 禁止调用 /tools/install", () => {
  const home = mkdtempSync(join(tmpdir(), "td-badjson-"));
  try {
    const curDir = join(home, ".cursor");
    mkdirSync(curDir, { recursive: true });
    const curFile = join(curDir, "mcp.json");
    writeFileSync(curFile, "{ broken json");

    const r = applyClientTarget({ targetId: "cursor", action: "install", home, plat: "darwin", mcpScript: "/a.mjs" });
    assert.equal(r.ok, false);
    assert.equal(r.status, 409);
    assert.equal(readFileSync(curFile, "utf8"), "{ broken json", "损坏的原文件不得被改动");

    const badTarget = applyClientTarget({ targetId: "../../etc/passwd", action: "install", home });
    assert.equal(badTarget.ok, false);
    assert.equal(badTarget.status, 400);

    const sec = createSecurity({ root: home });
    const ingestTok = readFileSync(join(home, "data", ".ingest-token"), "utf8").trim();
    const res = { status: 0, writeHead(c) { this.status = c; return this; }, end() {} };
    const blocked = sec.guard(
      { headers: { host: "127.0.0.1:7799", "x-td-token": ingestTok } },
      res,
      { method: "POST", pathname: "/tools/install", searchParams: new URLSearchParams() },
    );
    assert.ok(blocked);
    blocked();
    assert.equal(res.status, 403);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
