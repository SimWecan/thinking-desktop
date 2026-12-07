/**
 * core/http.mjs — 微型路由器
 *
 * 精确路径 + 前缀通配（/icon/*）；handler 收结构化 ctx，不直接摸 req/res 字符串。
 * 不含任何业务路由——业务全部在 server/routes/*。
 */

export class PayloadTooLargeError extends Error {
  constructor() {
    super("payload too large");
    this.statusCode = 413;
  }
}

export function createRouter({ maxBody = 16 * 1024 * 1024 } = {}) {
  const routes = [];   // { method: "GET"|"POST"|"*", match: (path) => bool, handler }

  const add = (method, matcher, handler) => {
    routes.push({
      method,
      match: typeof matcher === "string" ? (p) => p === matcher : matcher,
      handler,
    });
    return add;
  };

  /** 请求入口：返回 true 表示已有路由处理 */
  async function dispatch(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    const ctx = {
      req, res,
      url,
      path: url.pathname,
      method: req.method,
      query: url.searchParams,
      /** 读 JSON 请求体；流式强制校验字节上限（防 chunked 绕过）。坏包返回 null（调用方 400） */
      readJson: () => new Promise((resolve, reject) => {
        const chunks = [];
        let bytes = 0;
        let overflow = false;
        req.on("data", (c) => {
          if (overflow) return;
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
          bytes += buf.length;
          if (bytes > maxBody) {
            overflow = true;
            chunks.length = 0;
            req.pause();
            reject(new PayloadTooLargeError());
            return;
          }
          chunks.push(buf);
        });
        req.on("end", () => {
          if (overflow) return;
          try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { resolve(null); }
        });
        req.on("error", () => { if (!overflow) resolve(null); });
      }),
    };
    for (const r of routes) {
      if (r.method !== "*" && r.method !== req.method) continue;
      if (!r.match(url.pathname)) continue;
      await r.handler(ctx);
      return true;
    }
    return false;
  }

  return { add, dispatch };
}
