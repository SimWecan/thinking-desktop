/**
 * core/security.mjs — 本机服务的边界：令牌、Host、Origin
 *
 * 服务只监听 127.0.0.1，但浏览器里的任意网页都能向它发请求——
 * 写接口必须带令牌，Host 必须回环（挡 DNS rebinding），Origin 带了就必须是本机。
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// 带副作用的只读路径（其余非 GET/HEAD/OPTIONS 请求默认一律视为写操作，需令牌与同源校验）
const SIDE_EFFECT_GET_PATHS = new Set(["/selftest"]);
// 仅允许「只写事件上报」作用域令牌访问的路径（防止外部插件越权改配置/重启服务）
const INGEST_ONLY_PATHS = new Set(["/api/v1/events", "/ingest"]);
const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
// 浏览器扩展后台脚本发起的 Origin（仅允许配合有效令牌访问 INGEST_ONLY_PATHS，绝不放行管理接口）
const EXTENSION_ORIGIN = /^(?:chrome-extension|moz-extension):\/\/[a-z0-9-]+$/i;
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
export const MAX_BODY = 16 * 1024 * 1024;   // POST 体上限：8MB 图标的 base64 约 11MB，canvas 快照也够用

function safeEq(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export function createSecurity({ root, fs: fsp = { readFileSync, writeFileSync, mkdirSync } }) {
  // 本机主令牌：写状态的接口要求带 token（页面用 Cookie 自动携带，脚本读 data/.token）
  const TOKEN_FILE = join(root, "data", ".token");
  let TOKEN = "";
  try { TOKEN = fsp.readFileSync(TOKEN_FILE, "utf8").trim(); } catch { /* 首次启动 */ }
  if (!TOKEN) {
    TOKEN = randomBytes(16).toString("hex");
    try { fsp.mkdirSync(join(root, "data"), { recursive: true }); fsp.writeFileSync(TOKEN_FILE, TOKEN, { mode: 0o600 }); } catch { /* 忽略 */ }
  }

  // 只写上报作用域令牌：给 Hook / 外部插件使用，仅能向 /api/v1/events 与 /ingest 推送事件，无权调用管理接口
  const INGEST_TOKEN_FILE = join(root, "data", ".ingest-token");
  let INGEST_TOKEN = "";
  try { INGEST_TOKEN = fsp.readFileSync(INGEST_TOKEN_FILE, "utf8").trim(); } catch { /* 首次启动 */ }
  if (!INGEST_TOKEN) {
    INGEST_TOKEN = randomBytes(16).toString("hex");
    try { fsp.mkdirSync(join(root, "data"), { recursive: true }); fsp.writeFileSync(INGEST_TOKEN_FILE, INGEST_TOKEN, { mode: 0o600 }); } catch { /* 忽略 */ }
  }

  function tokenOk(req, pathname) {
    const h = req.headers["x-td-token"];
    if (h && safeEq(h, TOKEN)) return true;
    if (h && INGEST_ONLY_PATHS.has(pathname) && safeEq(h, INGEST_TOKEN)) return true;
    const cookie = String(req.headers.cookie || "");
    const expected = `td_token=${TOKEN}`;
    return cookie.split(/;\s*/).some((kv) => safeEq(kv, expected));
  }

  /** 返回 403/413 的错误响应，或 null 表示通过（让调用方继续） */
  function guard(req, res, { method, pathname, searchParams }) {
    if (!LOCAL_HOST.test(String(req.headers.host || ""))) {
      return () => res.writeHead(403, { "Content-Type": "text/plain" }).end("forbidden host");
    }
    const isReadMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
    if (!isReadMethod && Number(req.headers["content-length"] || 0) > MAX_BODY) {
      return () => res.writeHead(413, { "Content-Type": "text/plain" }).end("payload too large");
    }
    const mutating = !isReadMethod
      || SIDE_EFFECT_GET_PATHS.has(pathname)
      || (pathname === "/snapshot" && searchParams.has("request"));
    if (mutating) {
      const origin = req.headers.origin;
      const allowExtOrigin = INGEST_ONLY_PATHS.has(pathname) && EXTENSION_ORIGIN.test(String(origin || ""));
      if (origin && !LOCAL_ORIGIN.test(String(origin)) && !allowExtOrigin) {
        return () => res.writeHead(403, { "Content-Type": "text/plain" }).end("forbidden origin");
      }
      if (!tokenOk(req, pathname)) {
        return () => res.writeHead(403, { "Content-Type": "text/plain" }).end("missing token (见 data/.token，或用页面访问)");
      }
    }
    return null;
  }

  return {
    guard,
    MAX_BODY,
    INGEST_TOKEN,
    COOKIE: `td_token=${TOKEN}; Path=/; HttpOnly; SameSite=Strict`,
  };
}
