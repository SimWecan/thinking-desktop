/** 本机 MCP 与 Hook 共用客户端。常驻进程每次请求重新解析安装目录、端口和令牌。 */
import runtime from "./vscode-extension/runtime.cjs";

export function resolveBaseUrl() {
  return runtime.discover(process.env.THINKING_DESKTOP_URL).origin;
}

function tokenFor(target, preferIngest) {
  return String((preferIngest && process.env.TD_INGEST_TOKEN) || process.env.TD_TOKEN ||
    runtime.tokenFor(target, preferIngest)).trim();
}

export function resolveToken({ preferIngest = false } = {}) {
  return tokenFor(runtime.discover(), preferIngest);
}

export function createTdClient({ baseUrl, token = "", timeoutMs = 4000, preferIngest = false } = {}) {
  const override = () => baseUrl ?? process.env.THINKING_DESKTOP_URL;
  async function request(method, path, body, { timeout = timeoutMs } = {}) {
    if (!/^\/(?![\/\\])/.test(path)) throw new Error("Expected a local API path");
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return runtime.withEndpoint(override(), timeout, async (target, signal) => {
      const headers = {};
      const tok = token || tokenFor(target, preferIngest);
      if (tok) headers["X-TD-Token"] = tok;
      if (payload !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetch(target.origin + path, {
        method, headers, body: payload, signal, cache: "no-store", redirect: "error",
      });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      return { ok: res.ok, status: res.status, data };
    });
  }

  return {
    get baseUrl() { return runtime.discover(override()).origin; },
    get: (path, opts) => request("GET", path, undefined, opts),
    post: (path, body, opts) => request("POST", path, body, opts),
    pushEvent: (ev, opts) => request("POST", "/api/v1/events", ev, opts),
    pushBatch: (events, opts) => request("POST", "/api/v1/events", { events }, opts),
  };
}
