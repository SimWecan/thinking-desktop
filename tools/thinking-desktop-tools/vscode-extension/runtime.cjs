"use strict";

// MCP、Hook 与独立打包的 VS Code 扩展共用此模块，不依赖编辑器 API。
const { readFileSync } = require("node:fs");
const { basename, join, resolve } = require("node:path");
const { homedir } = require("node:os");

function localOrigin(raw) {
  try {
    const u = new URL(raw);
    if (["http:", "https:"].includes(u.protocol) && !u.username && !u.password &&
        ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) return u.origin;
  } catch {}
  return "";
}

function roots() {
  if (process.env.THINKING_DESKTOP_ROOT) return [process.env.THINKING_DESKTOP_ROOT];
  return [
    basename(__dirname) === "vscode-extension" && resolve(__dirname, "../../.."),
    join(homedir(), "Applications", "Thinking Desktop"),
    "/Applications/Thinking Desktop",
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Thinking Desktop"),
  ].filter(Boolean);
}

function read(root, file) {
  try { return readFileSync(join(root, "data", file), "utf8").trim(); }
  catch (err) { return err.code === "ENOENT" ? undefined : ""; }
}

function discover(override) {
  const explicit = localOrigin(override);
  let legacy;
  for (const root of roots()) {
    const raw = read(root, "runtime.json");
    if (raw !== undefined) {
      try {
        const { activePort, epoch, pid } = JSON.parse(raw);
        if (Number.isInteger(activePort) && activePort > 0 && activePort <= 65535 &&
            Number.isSafeInteger(epoch) && epoch >= 0 && Number.isSafeInteger(pid) && pid > 0) {
          return { root, origin: explicit || "http://127.0.0.1:" + activePort, explicit, activePort, epoch, pid };
        }
      } catch {}
      // 公告损坏时不可把该安装的令牌发到默认端口。
      return { root, origin: explicit, explicit };
    }
    if (!legacy && (read(root, ".ingest-token") || read(root, ".token"))) legacy = root;
  }
  return { root: legacy, origin: explicit || "http://127.0.0.1:7799", explicit };
}

function tokenFor(target, preferIngest) {
  if (!target.root) return "";
  return (preferIngest && read(target.root, ".ingest-token")) || read(target.root, ".token") || "";
}

// 探测不携带令牌，旧版服务仅在能识别壁纸健康状态时兼容。
async function available(target, signal) {
  if (!target.origin) return false;
  if (target.explicit) return true;
  const res = await fetch(target.origin + "/health", { signal, redirect: "error", cache: "no-store" });
  if (!res.ok) return false;
  const h = await res.json();
  if (h?.ok !== true) return false;
  if (h.activePort == null && h.migrationEpoch == null) return typeof h.wallpaper?.enabled === "boolean";
  return target.activePort === h.activePort && target.epoch === h.migrationEpoch;
}

async function withEndpoint(override, timeout, send) {
  let target = discover(override);
  for (let attempt = 0; ; attempt++) {
    const signal = AbortSignal.timeout(timeout);
    let result;
    try {
      if (!(await available(target, signal))) throw new Error("No matching Thinking Desktop endpoint");
      result = await send(target, signal);
    } catch (err) {
      result = { ok: false, status: 0, offline: true, error: signal.aborted ? "timeout" : String(err.message || err) };
    }
    if (result.ok || attempt || (result.status && result.status < 500)) return result;
    // 只在公告变更时重试一次，不向相同实例重复写入事件。
    const next = discover();
    if (!next.activePort || (next.origin === target.origin && next.epoch === target.epoch && next.pid === target.pid)) return result;
    target = next;
  }
}

module.exports = { discover, tokenFor, withEndpoint };
