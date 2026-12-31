/** routes/system.mjs — 系统域：重启 / 版本 / 日志 / 健康自检 / AX 读屏 */
import { execFile } from "node:child_process";
import os from "node:os";
import { existsSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import { psStats, getProcessesAsync } from "../../connectors/ps-sample.mjs";
import { collectPresence } from "../agents.mjs";
import { normalizeUiConfig } from "../config.mjs";
import { restartTarget, openExternalUrl, setWallpaperRunning, isWallpaperRunningInList } from "../platform/index.mjs";

export function register(router, ctx) {
  const { store, connectors, zstdAvailable, root, connectorsOff } = ctx;
  const runtimeHeaders = { "Content-Type": "application/json", "Cache-Control": "no-store" };

  // 首次发现可不带头；已固定实例或端点签名的客户端可拒绝误连和过期公告。
  function readEndpoint(req, res) {
    const endpoint = ctx.runtimeEndpoint?.(req.headers?.["x-td-instance-id"], req.headers?.["x-td-instance-signature"]);
    if (!endpoint) {
      const status = ctx.runtimeEndpoint ? 409 : 503;
      res.writeHead(status, runtimeHeaders);
      res.end(JSON.stringify({ ok: false, error: status === 409 ? "instance mismatch" : "endpoint unavailable" }));
    }
    return endpoint;
  }

  router.add("GET", "/api/runtime/endpoint", ({ req, res }) => {
    const endpoint = readEndpoint(req, res);
    if (!endpoint) return;
    res.writeHead(200, runtimeHeaders);
    res.end(JSON.stringify({ ok: true, ...endpoint }));
  });

  // 重启服务 / 壁纸宿主：macOS 用 launchctl，Windows 用 schtasks + 宿主进程；若壁纸处于关闭省电态，"both" 仅重启服务
  router.add("POST", "/restart", async ({ res, readJson }) => {
    const m = await readJson() || {};
    let target = String(m.target || "both");
    const wallOn = ctx.ui?.get?.()?.wallpaperEnabled !== false;
    if (!wallOn && target === "both") target = "server";
    if (!wallOn && target === "wallpaper") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, target, restarting: 0, skipped: "wallpaper-disabled" }));
      return;
    }
    const result = restartTarget(target, { root });
    console.log(`[restart] 收到重启请求: ${target}（restarting=${result.restarting}）`);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  });

  // 壁纸展示开关：开启/关闭原生壁纸宿主并持久化到 config/ui.json，关闭后释放 GPU/内存，文本回溯与 Token 账本继续运行
  router.add("GET", "/wallpaper", async ({ res }) => {
    const enabled = ctx.ui?.get?.()?.wallpaperEnabled !== false;
    const list = connectorsOff ? [] : await getProcessesAsync();
    const running = isWallpaperRunningInList(list);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, enabled, running, platform: process.platform }));
  });

  router.add("POST", "/wallpaper", async ({ res, readJson }) => {
    const body = (await readJson()) || {};
    const cur = ctx.ui?.get?.() || {};
    const nextEnabled = body.toggle === true
      ? cur.wallpaperEnabled === false
      : body.enabled !== false;
    const nextUi = normalizeUiConfig({ ...cur, wallpaperEnabled: nextEnabled });
    ctx.ui?.set?.(nextUi);
    if (!nextEnabled) store.clientsDebug.delete("wall");
    const ctl = connectorsOff
      ? { ok: true, enabled: nextEnabled, action: "mock-isolated", platform: process.platform }
      : setWallpaperRunning(nextEnabled, { root });
    console.log(`[wallpaper] 壁纸展示已${nextEnabled ? "开启" : "关闭（省电模式）"}（action=${ctl.action}）`);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    const payload = { ok: true, enabled: nextEnabled, action: ctl.action, platform: ctl.platform };
    if (ctl.autostart) payload.autostart = ctl.autostart;
    res.end(JSON.stringify(payload));
  });

  // 控制台 WKWebView 外链兜底：由服务端通过系统默认浏览器打开白名单 URL（避免 target="_blank" 在旧版宿主中无响应）
  router.add("POST", "/open-url", async ({ res, readJson }) => {
    const m = await readJson() || {};
    const result = openExternalUrl(m.url);
    res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(result));
  });

  router.add("GET", "/version", ({ res }) => {
    res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
    res.end(ctx.version);
  });

  // 服务日志尾部：控制台窗口的实时日志视图用（只读，随轮换最多保留末尾 200KB）
  router.add("GET", "/logs", ({ res, query }) => {
    const maxLines = Math.min(500, Math.max(20, parseInt(query.get("lines") || "120", 10) || 120));
    try {
      // 只读末尾 200KB：控制台每 2s 拉一次，整文件读（~1MB）纯属浪费
      const file = join(root, "logs", "server.log");
      const fd = openSync(file, "r");
      let text = "";
      try {
        const size = fstatSync(fd).size;
        const start = Math.max(0, size - 200 * 1024);
        const buf = Buffer.alloc(Math.min(size, 200 * 1024));
        readSync(fd, buf, 0, buf.length, start);
        text = buf.toString("utf8");
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        const lines = text.split("\n").filter((l) => l.trim()).slice(-maxLines);
        res.end(JSON.stringify({ ok: true, lines, sizeKb: Math.round(size / 1024) }));
      } finally { closeSync(fd); }
    } catch {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, lines: [], sizeKb: 0 }));
    }
  });

  // 自检：每个 AI 桌面端的连接方式 + 最后一次真实事件（区分「注册了」和「真的接到数据」）
  router.add("GET", "/health", ({ req, res }) => {
    const endpoint = ctx.runtimeEndpoint ? readEndpoint(req, res) : {};
    if (!endpoint) return;
    const sources = store.state({ agents: ctx.agents, ui: ctx.ui.get(), presence: collectPresence(ctx.connectors) }).sources;
    const byName = new Map();
    const structured = store.getStructuredChannels?.(90_000) || {};
    for (const c of connectors) {
      const e = byName.get(c.source) ?? { source: c.source, kinds: [], targets: [], events: 0, lastType: null, agoMs: null, dedupedActivity: false };
      if (!e.kinds.includes(c.kind)) e.kinds.push(c.kind);
      if (c.kind === "activity" && structured[c.source]) e.dedupedActivity = true;
      const rawTarget = c.path || c.dir || (c.match instanceof RegExp ? c.match.source : c.match) || c.bundleId || c.processName || null;
      if (rawTarget && !e.targets.includes(rawTarget)) e.targets.push(rawTarget);
      byName.set(c.source, e);
    }
    // 合并主动推送插件来源（MCP / Hook / Browser Companion / VS Code 扩展）
    for (const p of (ctx.activePlugins ? ctx.activePlugins.values() : [])) {
      const e = byName.get(p.source) ?? { source: p.source, kinds: [], targets: [], events: 0, lastType: p.lastType, agoMs: Date.now() - p.lastAt, dedupedActivity: false };
      if (!e.kinds.includes("tools-push")) e.kinds.push("tools-push");
      if (!e.targets.includes("/api/v1/events")) e.targets.push("/api/v1/events");
      byName.set(p.source, e);
    }
    for (const s of sources) {
      const e = byName.get(s.source);
      if (e) Object.assign(e, { events: s.events, lastType: s.lastType, agoMs: s.agoMs, busy: s.busy, turn: s.turn, openTools: s.openTools });
    }
    const w = store.clientsDebug.get("wall") || {};
    const g = w.haloGeom || {};
    res.writeHead(200, runtimeHeaders);
    res.end(JSON.stringify({
      ok: true,
      ...endpoint,
      uptimeMs: Math.round(process.uptime() * 1000),
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
      mem: (() => { const m = process.memoryUsage(); return {
        rss: Math.round(m.rss / 1048576),
        heap: Math.round(m.heapUsed / 1048576),
        external: Math.round(m.external / 1048576),
        arrayBuffers: Math.round(m.arrayBuffers / 1048576),
      }; })(),
      cpuPct: ctx.cpuPercent(),
      load: Math.round((os.loadavg()[0] || 0) * 100) / 100,   // 1 分钟负载
      cores: os.cpus().length,
      zstd: zstdAvailable,
      ps: psStats(),   // 进程采样合并效果：spawns 越少越好
      wallpaper: {
        enabled: ctx.ui?.get?.()?.wallpaperEnabled !== false,
        reporting: !!w?.at && Date.now() - w.at < 15000,
      },
      // 渲染侧性能（来自壁纸页遥测）：帧率、每帧渲染耗时、看板渲染耗时
      perf: {
        fps: g.fps ?? null,
        frameMs: g.frameMs ?? null,
        panelMs: w.panelMs ?? null,
        clients: store.clientsDebug.size,
      },
      connectors: [...byName.values()],
      structuredChannels: structured,
      // 闭源端：最近一次 CPU 采样（用来确认活动度检测真的在跑、阈值是否合适；若已有结构化通道则标注 deduped）
      activity: connectors.filter((c) => c.kind === "activity").map((c) => ({
        source: c.source,
        match: c.match instanceof RegExp ? c.match.source : c.match,
        threshold: c.cpuThreshold,
        deduped: !!structured[c.source],
        ...c.last,
      })),
    }));
  });

  // AX 读屏自检：异步执行 axread 避免阻塞 HTTP/SSE 事件循环，授权后 `trusted` 会变成 true
  router.add("GET", "/ax", async ({ res }) => {
    const bin = join(root, "bin", "axread");
    if (!existsSync(bin)) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ available: false, hint: "运行 macos/build-axread.sh 编译 bin/axread" }));
      return;
    }
    try {
      const out = await new Promise((resolve, reject) => {
        execFile(bin, ["com.google.GeminiMacOS", "com.openai.codex"], { encoding: "utf8", timeout: 4000 }, (err, stdout) => {
          if (err) reject(err); else resolve(stdout);
        });
      });
      const data = JSON.parse(String(out || "").trim() || "{}");
      // 未授权时给控制台一个明确的操作指引（授权按二进制指纹记，重编译会失效）
      const wallDbg = store.clientsDebug.get("wall");
      data.hostTrusted = !!wallDbg?.axTrusted;   // 壁纸 App 内的 AX 读屏是否已授权
      // 壁纸页刚启动/被遮挡时可能还没上报：区分「明确未授权」和「还没上报」，
      // 否则控制台会在服务重启后的头几秒误报「未授权」。
      data.hostReporting = !!wallDbg?.at && Date.now() - wallDbg.at < 15000;
      if (!data.trusted && !data.hostTrusted) {
        data.hint = "在 系统设置 → 隐私与安全性 → 辅助功能 中添加「Thinking Desktop Wallpaper」；授权按二进制指纹记，App 更新后需移除再添加";
      }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ available: true, error: String(err.message) }));
    }
  });
}
