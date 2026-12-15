/**
 * routes/agents.mjs — 绑定客户端：列表 / 新增自定义 / 删除 / 改色 / 改路径 / 改图标，
 * 以及壁纸视图形态切换。
 */
import { existsSync, mkdirSync, writeFileSync, renameSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join, dirname, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { collectPresence, VENDOR_PRESETS } from "../agents.mjs";

const ICON_EXT = { "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/jpeg": "jpg" };
const validIconSource = (source) => /^[a-z0-9_.-]{1,40}$/i.test(source) && !source.includes("..") && !source.endsWith(".");
const MAX_ICON_BYTES = 8 * 1024 * 1024;   // 商标动图常见 3–8MB：本地回环服务，8MB 仍安全

// 坐标相对最终图标边长。只接受有交集的裁切范围，舍弃其它字段。
function parseCrop({ zoom, x, y, width, height }) {
  if (![zoom, x, y, width, height].every(Number.isFinite) ||
      zoom < 0.25 || zoom > 40 || width <= 0 || height <= 0 || Math.max(width, height) !== 1 ||
      Math.abs(x) >= (zoom + width) / 2 || Math.abs(y) >= (zoom + height) / 2) return null;
  return { zoom, x, y, width, height };
}

export function register(router, ctx) {
  const { store, agents, hub } = ctx;
  const shotRequested = () => Date.now() - store.flags.shotAt < 3000;

  router.add("GET", "/agents/changes", ({ req, res }) => ctx.agentChanges.subscribe(req, res));

  router.add("POST", "/agents", async ({ res, readJson }) => {
    const m = await readJson();
    if (!m) { res.writeHead(400).end("bad request"); return; }
    // 动作型请求：新增自定义客户端 / 一键接入未绑定插件源 / 删除
    if (m.action === "register") {
      const source = agents.registerPluginSource(m.source, { name: m.name, color: m.color });
      if (!source) { res.writeHead(400).end("invalid source"); return; }
      ctx.refreshConnectors?.();
      ctx.usageAnalyzer?.clearCache?.();
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ source, agents: agents.agents(store.sourceStats, Date.now(), collectPresence(ctx.connectors), store.isBusy) }));
      return;
    }
    if (m.action === "create") {
      const source = agents.createCustom({ name: m.name, color: m.color, path: m.path });
      ctx.refreshConnectors?.();
      ctx.usageAnalyzer?.clearCache?.();
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ source, agents: agents.agents(store.sourceStats, Date.now(), collectPresence(ctx.connectors), store.isBusy) }));
      return;
    }
    if (m.action === "remove") {
      const removed = agents.removeCustom(m.source);
      // 仅在确认删除自定义客户端且 source 合法时清掉对应自定义图标，防路径穿越
      if (removed && validIconSource(String(m.source || ""))) {
        for (const ext of ["png", "gif", "webp", "jpg"]) {
          try { unlinkSync(join(ctx.root, "data", "icons", "custom", `${m.source}.${ext}`)); } catch { /* 不存在 */ }
        }
        ctx.refreshConnectors?.();
        ctx.usageAnalyzer?.clearCache?.();
      }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ agents: agents.agents(store.sourceStats, Date.now(), collectPresence(ctx.connectors), store.isBusy) }));
      return;
    }
    if (m.iconCrop != null) {
      m.iconCrop = parseCrop(m.iconCrop);
      if (!m.iconCrop) { res.writeHead(400).end("bad crop"); return; }
    }
    agents.update(m.source, m, collectPresence(ctx.connectors));
    if (m.color || m.iconFile !== undefined) ctx.agentChanges?.broadcast({ type: "appearance" });
    // 绑定/正文采集是采集许可：改动后立即关闭/重建后台计时器，并失效用量扫描缓存。
    if (m.enabled !== undefined || m.captureText !== undefined || m.path !== undefined) {
      ctx.refreshConnectors?.();
      ctx.usageAnalyzer?.clearCache?.();
    }
    const list = agents.agents(store.sourceStats, Date.now(), collectPresence(ctx.connectors), store.isBusy);
    // 自定义路径当场校验：不存在时给控制台一个明确提示（仍会保存，方便先填后建）
    const pathOk = typeof m.path !== "string" || !m.path.trim() || existsSync(m.path.trim());
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ agents: list, shot: shotRequested(), pathOk }));
  });

  // 自定义图标/动图上传：dataUrl → data/icons/custom/<source>.<ext>
  router.add("POST", "/agents/icon", async ({ res, readJson }) => {
    const m = await readJson();
    if (!m || !m.source || !m.dataUrl) { res.writeHead(400).end("bad request"); return; }
    const mm = String(m.dataUrl).match(/^data:(image\/[a-z+]+);base64,(.+)$/i);
    if (!mm) { res.writeHead(400).end("bad image"); return; }
    const ext = ICON_EXT[mm[1].toLowerCase()];
    if (!ext) { res.writeHead(400).end("unsupported type"); return; }
    const buf = Buffer.from(mm[2], "base64");
    if (!buf.length || buf.length > MAX_ICON_BYTES) { res.writeHead(413).end("too large"); return; }
    const source = String(m.source);
    if (!validIconSource(source) || (!Object.hasOwn(VENDOR_PRESETS, source) && !agents.bindings[source]?.custom)) {
      res.writeHead(404).end("unknown agent");
      return;
    }
    const iconCrop = m.iconCrop == null ? null : parseCrop(m.iconCrop);
    if (m.iconCrop != null && !iconCrop) { res.writeHead(400).end("bad crop"); return; }
    const dir = join(ctx.root, "data", "icons", "custom");
    mkdirSync(dir, { recursive: true });
    const file = `${source}.${ext}`;
    const tmp = join(dir, file + ".tmp");
    try {
      writeFileSync(tmp, buf);
      renameSync(tmp, join(dir, file));
    } finally {
      try { unlinkSync(tmp); } catch { /* 已替换 */ }
    }
    const updated = agents.update(source, { iconFile: file, iconCrop }).find((a) => a.source === source);
    // 同一客户端只保留一个图标文件（换格式时清掉旧的）
    for (const old of ["png", "gif", "webp", "jpg"]) {
      if (old === ext) continue;
      try { unlinkSync(join(dir, `${source}.${old}`)); } catch { /* 不存在 */ }
    }
    ctx.agentChanges?.broadcast({ type: "appearance" });
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, iconUrl: updated.iconUrl, iconCrop }));
  });

  // 目录浏览（控制台选「AI 客户端文件夹」用）：只列目录、限制在本机 home 下；?hidden=1 允许浏览 .dsh/.claude/.codex
  router.add("GET", "/fs", ({ res, query }) => {
    const home = homedir();
    const raw = String(query.get("path") || home);
    const showHidden = query.get("hidden") === "1" || query.get("hidden") === "true";
    const target = resolve(raw.startsWith("~") ? join(home, raw.slice(1)) : raw);
    if (target !== home && !target.startsWith(home + sep)) { res.writeHead(403).end("outside home"); return; }
    let dirs = [];
    try {
      dirs = readdirSync(target)
        .filter((n) => showHidden || !n.startsWith("."))
        .map((n) => ({ name: n, path: join(target, n), dir: (() => { try { return statSync(join(target, n)).isDirectory(); } catch { return false; } })() }))
        .filter((d) => d.dir)
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 200);
    } catch { /* 无权限/不存在 */ }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ path: target, parent: target === home ? null : dirname(target), dirs }));
  });

  router.add("GET", "/agents", ({ res, query }) => {
    const refreshInstalled = query.has("refresh");
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({
      agents: agents.agents(store.sourceStats, Date.now(), collectPresence(ctx.connectors), store.isBusy, { refreshInstalled }),
      view: agents.view,
      shot: shotRequested(),
    }));
  });

  // 壁纸视图选择：all = 综合形态；其它 = 单一 agent 形态
  router.add("POST", "/view", async ({ res, readJson }) => {
    const m = await readJson();
    if (!m) { res.writeHead(400).end("bad request"); return; }
    const view = agents.setView(m.agent);
    // 广播给所有 SSE 客户端（壁纸页据此切换形态）
    hub.broadcast({ source: "thinking-desktop", type: "view", ts: Date.now(), payload: { agent: view } });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ view }));
  });
}
