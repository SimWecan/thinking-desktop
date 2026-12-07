/**
 * Thinking Desktop Tools — 主流 AI 客户端配置安全合并与卸载器
 *
 * 支持：
 * - Antigravity (~/.gemini/antigravity/mcp_config.json)
 * - Claude Desktop (~/Library/Application Support/Claude/claude_desktop_config.json / %APPDATA%\Claude\...)
 * - Cursor (~/.cursor/mcp.json)
 * - Claude Code Hooks (~/.claude/settings.json)
 *
 * 安全原则：
 * - 严格白名单目标，绝不写任意路径；
 * - 写入前校验现有 JSON（损坏则拒绝覆盖），自动生成 `.td.bak` 备份；
 * - 原子写盘（tmp → rename），合并与卸载均幂等，绝不破坏用户原有 MCP/Hook 配置。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const SERVER_KEY = "thinking-desktop-tools";
const HOOK_EVENTS = [
  { name: "UserPromptSubmit", withMatcher: false },
  { name: "PreToolUse", withMatcher: true },
  { name: "PostToolUse", withMatcher: true },
  { name: "Stop", withMatcher: false },
];

export function resolveTargets({ home = homedir(), appData = process.env.APPDATA || "", plat = process.platform } = {}) {
  const claudeDesktopDir = plat === "win32"
    ? join(appData || join(home, "AppData", "Roaming"), "Claude")
    : join(home, "Library", "Application Support", "Claude");

  return [
    {
      id: "antigravity",
      name: "Gemini Antigravity",
      kind: "mcp",
      configPath: join(home, ".gemini", "antigravity", "mcp_config.json"),
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      kind: "mcp",
      configPath: join(claudeDesktopDir, "claude_desktop_config.json"),
    },
    {
      id: "cursor",
      name: "Cursor",
      kind: "mcp",
      configPath: join(home, ".cursor", "mcp.json"),
    },
    {
      id: "claude-code-hooks",
      name: "Claude Code Hooks",
      kind: "hooks",
      configPath: join(home, ".claude", "settings.json"),
    },
  ];
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return { exists: false, valid: true, data: {} };
  const raw = readFileSync(filePath, "utf8");
  if (!raw.trim()) return { exists: true, valid: true, data: {} };
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { exists: true, valid: false, data: null, error: "root JSON must be an object" };
    }
    return { exists: true, valid: true, data };
  } catch (err) {
    return { exists: true, valid: false, data: null, error: `invalid JSON: ${err.message}` };
  }
}

function isTdHookCommand(cmd) {
  const s = String(cmd || "");
  return s.includes("thinking-desktop-tools") && s.includes("hook.mjs");
}

function hasTdHooks(data) {
  const hooks = data?.hooks;
  if (!hooks || typeof hooks !== "object") return false;
  for (const { name } of HOOK_EVENTS) {
    const list = hooks[name];
    if (!Array.isArray(list)) continue;
    for (const group of list) {
      const inner = Array.isArray(group?.hooks) ? group.hooks : [];
      if (inner.some((h) => isTdHookCommand(h?.command))) return true;
    }
  }
  return false;
}

export function detectClientTargets({ home, appData, plat } = {}) {
  return resolveTargets({ home, appData, plat }).map((t) => {
    const dirExists = existsSync(dirname(t.configPath));
    const parsed = readJsonSafe(t.configPath);
    const installed = parsed.valid
      ? (t.kind === "mcp"
        ? !!(parsed.data?.mcpServers && parsed.data.mcpServers[SERVER_KEY])
        : hasTdHooks(parsed.data))
      : false;
    return {
      id: t.id,
      name: t.name,
      kind: t.kind,
      configPath: t.configPath,
      dirExists,
      fileExists: parsed.exists,
      validJson: parsed.valid,
      installed,
    };
  });
}

function atomicWriteJson(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.td-tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  renameSync(tmp, filePath);
}

/**
 * 将 thinking-desktop-tools 安全合并写入或卸载自指定客户端配置文件
 */
export function applyClientTarget({
  targetId,
  action = "install",
  home,
  appData,
  plat,
  nodeBin = process.execPath,
  mcpScript,
  hookScript,
}) {
  const targets = resolveTargets({ home, appData, plat });
  const target = targets.find((t) => t.id === targetId);
  if (!target) {
    return { ok: false, status: 400, error: `unknown target: ${targetId}` };
  }
  if (action !== "install" && action !== "uninstall") {
    return { ok: false, status: 400, error: `invalid action: ${action}` };
  }

  const parsed = readJsonSafe(target.configPath);
  if (!parsed.valid) {
    return { ok: false, status: 409, error: `配置文件 JSON 损坏，已中止写入以保护原文件：${parsed.error}` };
  }

  const data = parsed.data ? structuredClone(parsed.data) : {};
  let backupPath = null;
  if (parsed.exists) {
    backupPath = `${target.configPath}.td.bak`;
    copyFileSync(target.configPath, backupPath);
  }

  if (target.kind === "mcp") {
    if (action === "install") {
      if (!data.mcpServers || typeof data.mcpServers !== "object" || Array.isArray(data.mcpServers)) {
        data.mcpServers = {};
      }
      data.mcpServers[SERVER_KEY] = {
        command: nodeBin,
        args: [mcpScript],
      };
    } else if (data.mcpServers && typeof data.mcpServers === "object") {
      delete data.mcpServers[SERVER_KEY];
    }
  } else {
    // Claude Code Hooks：按事件组幂等合并 / 精准卸载，保留用户其它所有 Hook
    const hookCmd = `"${nodeBin}" "${hookScript}"`;
    if (action === "install") {
      if (!data.hooks || typeof data.hooks !== "object" || Array.isArray(data.hooks)) {
        data.hooks = {};
      }
      for (const { name, withMatcher } of HOOK_EVENTS) {
        const list = Array.isArray(data.hooks[name]) ? data.hooks[name] : [];
        const already = list.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => isTdHookCommand(h?.command)));
        if (!already) {
          const entry = withMatcher
            ? { matcher: "*", hooks: [{ type: "command", command: hookCmd }] }
            : { hooks: [{ type: "command", command: hookCmd }] };
          list.push(entry);
        }
        data.hooks[name] = list;
      }
    } else if (data.hooks && typeof data.hooks === "object") {
      for (const { name } of HOOK_EVENTS) {
        const list = data.hooks[name];
        if (!Array.isArray(list)) continue;
        const cleaned = [];
        for (const group of list) {
          if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) {
            cleaned.push(group);
            continue;
          }
          const keptHooks = group.hooks.filter((h) => !isTdHookCommand(h?.command));
          if (keptHooks.length > 0) cleaned.push({ ...group, hooks: keptHooks });
        }
        if (cleaned.length > 0) data.hooks[name] = cleaned;
        else delete data.hooks[name];
      }
    }
  }

  atomicWriteJson(target.configPath, data);
  return {
    ok: true,
    status: 200,
    target: target.id,
    action,
    configPath: target.configPath,
    backupPath,
    targets: detectClientTargets({ home, appData, plat }),
  };
}
