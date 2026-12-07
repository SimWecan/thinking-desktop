/**
 * Thinking Desktop Tools — 本地 HTTP 客户端
 *
 * 自动定位本机运行中的 Thinking Desktop（默认 http://127.0.0.1:7799）与鉴权令牌，
 * 供 MCP Server 与 Hook CLI 复用。零第三方依赖。
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const TOOL_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(dirname(TOOL_DIR));

export function resolveBaseUrl() {
  const raw = String(process.env.THINKING_DESKTOP_URL || "http://127.0.0.1:7799").trim().replace(/\/+$/, "");
  try {
    const u = new URL(raw);
    const h = u.hostname.toLowerCase();
    if (h !== "127.0.0.1" && h !== "localhost" && h !== "::1" && h !== "[::1]") {
      return "http://127.0.0.1:7799";
    }
    return u.origin;
  } catch {
    return "http://127.0.0.1:7799";
  }
}

export function resolveToken({ preferIngest = false } = {}) {
  if (preferIngest && process.env.TD_INGEST_TOKEN) return String(process.env.TD_INGEST_TOKEN).trim();
  if (process.env.TD_TOKEN) return String(process.env.TD_TOKEN).trim();

  const roots = [
    process.env.THINKING_DESKTOP_ROOT || "",
    join(homedir(), "Applications", "Thinking Desktop"),
    "/Applications/Thinking Desktop",
    REPO_ROOT,
  ].filter(Boolean);

  const fileOrder = preferIngest ? [".ingest-token", ".token"] : [".token", ".ingest-token"];
  for (const r of roots) {
    for (const f of fileOrder) {
      try {
        const v = readFileSync(join(r, "data", f), "utf8").trim();
        if (v) return v;
      } catch { /* ignore */ }
    }
  }
  return "";
}

export function createTdClient({ baseUrl = resolveBaseUrl(), token = "", timeoutMs = 4000, preferIngest = false } = {}) {
  let cachedToken = token;

  const getToken = () => {
    if (!cachedToken) cachedToken = resolveToken({ preferIngest });
    return cachedToken;
  };

  async function request(method, path, body = undefined, { timeout = timeoutMs } = {}) {
    const headers = {};
    const tok = getToken();
    if (tok) headers["X-TD-Token"] = tok;
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: payload,
        signal: controller.signal,
        cache: "no-store",
      });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        offline: true,
        error: err?.name === "AbortError" ? "timeout" : String(err?.message || err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    baseUrl,
    get: (path, opts) => request("GET", path, undefined, opts),
    post: (path, body, opts) => request("POST", path, body, opts),
    pushEvent: (ev, opts) => request("POST", "/api/v1/events", ev, opts),
    pushBatch: (events, opts) => request("POST", "/api/v1/events", { events }, opts),
  };
}
