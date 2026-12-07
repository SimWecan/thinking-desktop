/** routes/update.mjs — 对接 https://software.terrafin.top/thinkingwallpaperdownload.html 的版本检查与校验下载 */
import { checkForUpdate, downloadAndVerifyUpdate } from "../update.mjs";

export function register(router, ctx) {
  let cache = { at: 0, data: null };

  router.add("GET", "/update/check", async ({ res, query }) => {
    const force = query.has("force");
    const now = Date.now();
    if (!force && cache.data && now - cache.at < 60_000) {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(cache.data));
      return;
    }
    try {
      const data = await checkForUpdate({ currentVersion: ctx.version });
      cache = { at: now, data };
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({
        ok: false,
        currentVersion: ctx.version,
        downloadPage: "https://software.terrafin.top/thinkingwallpaperdownload.html",
        error: String(err?.message || err),
      }));
    }
  });

  // 写操作：受 security.mjs 默认令牌 + 回环 Origin 保护
  router.add("POST", "/update/download", async ({ res, readJson }) => {
    const body = (await readJson()) || {};
    try {
      const result = await downloadAndVerifyUpdate({
        currentVersion: ctx.version,
        artifactKey: typeof body.artifact === "string" ? body.artifact : "",
        openInstaller: body.open !== false,
      });
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
    }
  });
}
