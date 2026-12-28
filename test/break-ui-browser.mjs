#!/usr/bin/env node
/** Break-UI 隔离浏览器压测：node test/break-ui-browser.mjs [--strict] [--out=path.json] */
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { join, extname, normalize, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const WEB_ROOT = resolve(process.env.TD_BREAK_WEB_ROOT || join(ROOT, "web"));
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);

const LONG_NAMES = [
  "Aleksandra Wiśniewska-Kowalczyk 推理工作组",
  "Đặng Thị Ngọc Hân · 多模型并行思考与工具编排",
  "Christopher Alexander Montgomery III 工作站",
  "🦊 Fox",
  "王秀英 · 本机模型路由与工具审批中心",
  "Seán O'Brien-Ó Súilleabháin · 会话回溯",
  "🧑🏽‍💻 Priya Multi-Agent Orchestration Client",
  "Jo",
  "J",
  "نور الهدى عبد الرحمن · Arabic RTL Name",
  "Ólafur Darri Ólafsson · 超长会话回溯代理",
  "  Sam   Lee  多空格名称折叠测试",
  "🦊 <b data-injected=\"1\">不应注入</b> Escaping Test",
  "<img src=x onerror=\"window.__xss=1\"> 注入载荷测试",
];
// 服务端 store.mjs 对 model 字符串未设截断上限（"no limit found"），按真实企业蒸馏检查点命名测长标识。
const LONG_MODEL = "qwen3-next-80b-a3b-thinking-enterprise-distilled-long-context-2026-12-01-checkpoint-v2-fp16";
const LONG_PATH = "/Users/example/Library/Application Support/ThinkingDesktop/Profiles/Northwind-UltraLongWorkspace-Profile-01/Agents/EnterpriseDeployment/Sessions/2026/12/Archives/ProjectWithAnExceptionallyLongRepositoryDirectoryNameForBreakUiTesting/SubWorkspaceAlpha/SessionsWithVeryLongDirectoryChain/ProjectRoot-x7f9q2m8k4v6n3p1";
const ICONS = ["kimi-desktop", "deepseek-harness", "gemini-desktop", "chatgpt-desktop", "anthropic", "codex", "ollama"];

function makeAgents(count = 40) {
  return Array.from({ length: count }, (_, i) => {
    const short = i % 5 === 3 ? "J" : i % 7 === 4 ? "K" : "A";
    return {
      source: i < 10 ? `custom-${i}-${"enterprise".repeat(3)}` : `${ICONS[i % ICONS.length]}-${i}`,
      name: `${LONG_NAMES[i % LONG_NAMES.length]} ${i + 1}`,
      short, color: ["#4D6BFE", "#2E9BFF", "#00C853", "#FFAB00", "#EC407A", "#8B5CF6"][i % 6],
      icon: ICONS[i % ICONS.length], iconUrl: i % 11 === 4 ? "/icon/missing-break-ui.png" : "",
      anim: ["sonar", "moon", "prism", "knot", "asterisk", "term"][i % 6],
      thinking: i % 3 !== 1, busy: i % 4 === 0, installed: i !== 9,
      enabled: i !== 8, captureText: i % 9 === 0, running: i % 6 !== 5, connected: i !== 7,
      path: LONG_PATH, custom: i % 6 === 0, events: 120000 + i * 37,
    };
  });
}

function localDate(offset = 0) {
  const d = new Date(Date.now() + offset * 86400000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function sumDay(date, agents, scale = 1) {
  const bySource = {};
  let totalInput = 0, totalOutput = 0, totalCacheRead = 0, estCost = 0, totalTokens = 0;
  for (const [i, a] of agents.slice(0, 28).entries()) {
    const input = Math.round((700000 + i * 937) * scale), cacheRead = Math.round((320000 + i * 313) * scale), output = Math.round((180000 + i * 271) * scale);
    const total = input + cacheRead + output;
    bySource[a.source] = {
      input, cacheRead, output, total, turns: i === 2 ? 1 : 12 + i, filesScanned: 3,
      estCost: i === 5 ? -42.5 : (12345678.9 - i * 1000.25) * scale, currency: i % 5 === 4 ? "CNY" : "USD",
      method: i % 3 === 0 ? "estimated" : "exact", model: i % 2 ? LONG_MODEL : "k2-thinking-latest",
    };
    totalInput += input; totalOutput += output; totalCacheRead += cacheRead; estCost += bySource[a.source].estCost; totalTokens += total;
  }
  return { date, totalTokens, totalInput, totalOutput, totalCacheRead, estCost, currency: "USD", cacheHitRate: .31,
    chatgptUnmetered: true, totalFilesScanned: 40, durationMs: 1284, analyzedAt: Date.now(), bySource };
}
function makeUsage(agents) {
  const days = Array.from({ length: 7 }, (_, i) => sumDay(localDate(i - 6), agents, .7 + i * .08));
  const today = sumDay(localDate(), agents, 1.1);
  days[6] = today;
  const aggregate = (list) => list.reduce((out, d) => ({ ...out, totalTokens: out.totalTokens + d.totalTokens,
    totalInput: out.totalInput + d.totalInput, totalOutput: out.totalOutput + d.totalOutput,
    estCost: out.estCost + d.estCost }), { totalTokens: 0, totalInput: 0, totalOutput: 0, estCost: 0 });
  const week = { ...today, ...aggregate(days), startDate: days[0].date, endDate: days[6].date };
  const monthDays = Array.from({ length: 28 }, (_, i) => sumDay(localDate(i - 27), agents, .55 + (i % 5) * .11));
  const month = { ...today, ...aggregate(monthDays), startDate: monthDays[0].date, endDate: monthDays.at(-1).date };
  return { monthKey: today.date.slice(0, 7), days, today, week, summary7d: week, month, monthDays, codexHeatmap: {} };
}

export function createBreakFixture(count = 40) {
  const agents = makeAgents(count);
  const ui = { ring: { x: .5, y: .5, scale: .3 }, ringText: "headline", panel: "hover", winddownSec: 30,
    lightsWindowSec: 12, ringChars: 90, visualPreset: "halo", displayMode: "all", wallpaperEnabled: true, guideDismissedVersion: "261221" };
  return { agents, usage: makeUsage(agents), ui, view: "all", wallpaperEnabled: true, healthDelayMs: 0, failAgentPost: false, seq: 0 };
}

const DATASET_MODES = ["worst", "demo", "empty", "one", "huge"];
function applyDatasetMode(state, mode) {
  const m = DATASET_MODES.includes(mode) ? mode : "worst";
  if (m === "demo") {
    const clean = makeAgents(4).map((a, i) => ({
      ...a, enabled: true, custom: false,
      name: ["Kimi", "DeepSeek Harness", "ChatGPT", "Gemini"][i],
      short: ["K", "D", "C", "G"][i], icon: ICONS[i], iconUrl: "",
      thinking: i < 2, busy: i === 0, path: `/Users/example/Library/Application Support/${a.icon}`,
    }));
    state.agents = clean;
    state.usage = makeUsage(clean);
  } else if (m === "empty") {
    state.agents = []; state.usage = makeUsage([]);
  } else if (m === "one") {
    const one = makeAgents(1).map((a) => ({ ...a, name: "J", short: "J", events: 1 }));
    state.agents = one; state.usage = makeUsage(one);
  } else if (m === "huge") {
    const many = makeAgents(1000).map((a) => ({ ...a, enabled: true }));
    state.agents = many; state.usage = makeUsage(many);
  } else {
    const worst = makeAgents(48);
    state.agents = worst; state.usage = makeUsage(worst);
  }
  state.datasetMode = m;
  return state;
}

// Dev-only 预览页：分段切换只写 mock 数据状态与 iframe URL，不修改被测组件 DOM/CSS。
function previewHtml(mode, surface) {
  const srcMap = { console: "/console?noguide=1", tray: "/tray?expanded=1", config: "/config" };
  const labels = [["worst", "Worst case"], ["demo", "Demo"], ["empty", "Empty"], ["one", "One"], ["huge", "1,000 rows"]];
  const safeMode = DATASET_MODES.includes(mode) ? mode : "worst";
  const safeSurface = srcMap[surface] ? surface : "console";
  return `<!doctype html><html><head><meta charset="utf-8"><title>Break-UI Dev Preview</title>
<style>html,body{margin:0;height:100%;background:#111}iframe{display:block;width:100%;height:100vh;border:0}
.td-break-bar{position:fixed;left:50%;bottom:12px;transform:translateX(-50%);display:flex;align-items:center;gap:4px;padding:5px 7px;border-radius:10px;background:#e5e7eb;color:#111;font:12px system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.22);z-index:2147483647}
.td-break-bar button{border:0;background:transparent;color:#111;padding:5px 10px;border-radius:7px;font:inherit;cursor:pointer}
.td-break-bar button.active{background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.15)}
.td-break-bar .sep{width:1px;height:18px;background:#c7cbd1;margin:0 3px}</style></head>
<body><iframe id="stage" src="${srcMap[safeSurface]}"></iframe>
<div class="td-break-bar" role="group" aria-label="Demo data / Worst case dataset switcher">
${labels.map(([m, label]) => `<button type="button" data-mode="${m}" class="${m === safeMode ? "active" : ""}">${label}</button>`).join("")}
<span class="sep"></span>${Object.keys(srcMap).map((s) => `<a href="/__preview?state=${safeMode}&surface=${s}" style="color:#111;text-decoration:none;padding:5px 8px;background:${s === safeSurface ? "#fff" : "transparent"};border-radius:7px">${s === "console" ? "Console" : s === "tray" ? "Tray" : "Config"}</a>`).join("")}
<span class="sep"></span><button type="button" id="sseBurst" title="Push 120 appearance SSE events">SSE burst</button>
</div>
<script>
document.querySelectorAll('[data-mode]').forEach((btn) => {
  btn.onclick = async () => {
    const mode = btn.dataset.mode;
    await fetch('/__dataset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) });
    const u = new URL(location.href); u.searchParams.set('state', mode); history.replaceState(null, '', u);
    document.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.td-break-bar a').forEach((a) => { a.href = a.getAttribute('href').replace(/([?&])state=[^&]*/, '$1state=' + mode); });
    const f = document.getElementById('stage'), fu = new URL(f.src); fu.searchParams.set('_r', String(Date.now())); f.src = fu.toString();
  };
});
document.getElementById('sseBurst').onclick = () => fetch('/__push', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: '/agents/changes', count: 120, type: 'appearance' }) });
</script></body></html>`;
}

function mime(file) {
  return ({ ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" })[extname(file)] || "application/octet-stream";
}

export async function startMockServer(state, { listenPort = 0 } = {}) {
  const sse = new Map();
  const requests = new Map();
  let png = null;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = decodeURIComponent(url.pathname);
    requests.set(path, (requests.get(path) || 0) + 1);
    const send = (code, body = {}, type = "application/json") => {
      res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
      res.end(type.startsWith("application/json") ? JSON.stringify(body) : body);
    };
    if (path === "/__preview") {
      const mode = url.searchParams.get("state") || "worst";
      const surface = url.searchParams.get("surface") || "console";
      applyDatasetMode(state, mode);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(previewHtml(mode, surface));
      return;
    }
    if (path === "/__dataset" && req.method === "POST") {
      const body = JSON.parse(await readBody(req) || "{}");
      applyDatasetMode(state, body.mode);
      return send(200, { ok: true, mode: state.datasetMode, count: state.agents.length });
    }
    if (path === "/__stats") return send(200, { requests: Object.fromEntries(requests) });
    if (path === "/__reset") { requests.clear(); return send(200, { ok: true }); }
    if (path === "/__config") {
      if (req.method === "POST") {
        const body = JSON.parse(await readBody(req) || "{}");
        Object.assign(state, body);
      }
      return send(200, { ok: true });
    }
    if (path === "/__push" && req.method === "POST") {
      const { channel = "/stream", count = 1, type = "appearance" } = JSON.parse(await readBody(req) || "{}");
      for (let i = 0; i < count; i++) {
        const payload = `data: ${JSON.stringify({ type, seq: i, ts: Date.now(), source: "break-ui-stress" })}\n\n`;
        for (const client of sse.get(channel) || []) client.write(payload);
      }
      return send(200, { ok: true, sent: count });
    }
    if (path === "/stream" || path === "/agents/changes") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write(`: connected\n\n`);
      if (!sse.has(path)) sse.set(path, new Set());
      sse.get(path).add(res);
      req.on("close", () => sse.get(path)?.delete(res));
      return;
    }
    if (path === "/__set-agents" && req.method === "POST") {
      const body = JSON.parse(await readBody(req) || "{}");
      const count = Math.max(0, Math.min(1200, Number(body.count) || 0));
      state.agents = makeAgents(count).map((a, i) => count === 1 ? { ...a, name: "J", short: "J", events: 1 } : a);
      state.usage = makeUsage(state.agents);
      state.view = "all";
      return send(200, { ok: true, count: state.agents.length });
    }
    if (path === "/__churn" && req.method === "POST") {
      state.churnSeq = (state.churnSeq || 0) + 1;
      state.agents.forEach((a, i) => {
        if (i < 300) { a.thinking = !a.thinking; a.busy = !a.busy; }
        if (i < 50) a.name = `${a.name.replace(/ \(rev \d+\)$/, "")} (rev ${state.churnSeq})`;
      });
      return send(200, { ok: true });
    }
    if (path === "/__bump-usage" && req.method === "POST") {
      state.usageSeq = (state.usageSeq || 0) + 1;
      const bump = state.usageSeq * 12345;
      for (const d of [...state.usage.days, state.usage.today, state.usage.week, state.usage.summary7d, state.usage.month]) {
        d.totalTokens += bump; d.estCost += bump * 0.5; d.analyzedAt = Date.now() + state.usageSeq;
      }
      for (const u of Object.values(state.usage.today.bySource)) { u.total += bump; u.estCost += bump * 0.5; }
      return send(200, { ok: true, seq: state.usageSeq });
    }
    const agentsResponse = () => ({ agents: state.agents, view: state.view, shot: false });
    const health = () => ({
      ok: true, uptimeMs: 1284 * 3600000, cpuPct: 42.4, rssMb: 512, load: 1.25, cores: 12,
      wallpaper: { enabled: state.wallpaperEnabled, reporting: true },
      connectors: state.agents.map((a, i) => ({ source: a.source, kinds: ["json", "activity"], targets: [a.path, `/Users/example/${a.source}/sessions/session-9f8e7d6c5b4a.jsonl`],
        busy: a.thinking, turn: a.thinking, openTools: a.busy ? 2 : 0, events: a.events, lastType: "thinking_delta",
        agoMs: i === 0 ? -5000 : i === 1 ? 0 : i === 2 ? 12 * 86400000 : 1200 + a.events % 9000 })),
    });
    if (req.method === "POST") {
      const raw = await readBody(req);
      let body = {}; try { body = JSON.parse(raw || "{}"); } catch {}
      if (path === "/view") {
        if (state.failViewPost) return send(500, { ok: false, error: "simulated view write failure" });
        state.view = body.agent || "all";
        return send(200, { view: state.view });
      }
      if (path === "/agents") {
        if (state.failAgentPost) return send(500, { ok: false, error: "simulated write failure" });
        if (body.source) state.agents = state.agents.map((a) => a.source === body.source ? { ...a, ...body } : a);
        return send(200, { ok: true });
      }
      if (path === "/ui") { Object.assign(state.ui, body); return send(200, { ok: true, ...state.ui }); }
      if (path === "/wallpaper") {
        if (state.failWallpaperPost) return send(500, { ok: false, error: "simulated wallpaper write failure" });
        state.wallpaperEnabled = body.enabled !== false;
        return send(200, { ok: true, enabled: state.wallpaperEnabled, running: state.wallpaperEnabled, platform: "darwin" });
      }
      if (path === "/restart") return send(200, { ok: true, target: body.target });
      if (path === "/stats/analyze") return send(200, state.usage);
      if (path === "/stats/pricing") return send(200, { ...pricingResponse(), ok: true });
      if (path === "/debug" || path === "/snapshot" || path === "/open-url") return send(200, { ok: true });
      return send(200, { ok: true });
    }
    if (path === "/console" || path === "/console.html") return send(200, readFileSync(join(WEB_ROOT, "console.html")), "text/html; charset=utf-8");
    if (path === "/config") return send(200, readFileSync(join(WEB_ROOT, "config.html")), "text/html; charset=utf-8");
    if (path === "/tray" || path === "/tray.html") return send(200, readFileSync(join(WEB_ROOT, "tray.html")), "text/html; charset=utf-8");
    if (path === "/wall" || path === "/haloflux" || path.startsWith("/haloflux/")) {
      return send(200, "<!doctype html><html><body style='margin:0;background:#06070a'></body></html>", "text/html; charset=utf-8");
    }
    if (path === "/health") {
      if (state.healthDelayMs) await new Promise((r) => setTimeout(r, state.healthDelayMs));
      if (state.offline) return send(503, { ok: false, error: "simulated service offline" });
      return send(200, health());
    }
    if (path === "/fs") {
      const dir = url.searchParams.get("path") || "/Users/example";
      return send(200, {
        path: dir, parent: dir === "/Users" ? "/" : "/Users",
        dirs: [{ name: "Library", path: dir + "/Library" }, { name: ".config", path: dir + "/.config" }], files: [],
      });
    }
    if (path === "/version") return send(200, "261221", "text/plain");
    if (path === "/state") return send(200, { ui: state.ui, waitingInputs: [], agents: state.agents, view: state.view });
    if (path === "/agents") {
      if (state.failAgentsGet) return send(500, { ok: false, error: "simulated agents outage" });
      return send(200, agentsResponse());
    }
    if (path === "/ui") return send(200, state.ui);
    if (path === "/wallpaper") return send(200, { ok: true, enabled: state.wallpaperEnabled, running: state.wallpaperEnabled, platform: "darwin" });
    if (path === "/tools/config") return send(200, { targets: [], unregisteredPlugins: [] });
    const pricingResponse = () => ({
      currency: "USD", usdToCny: 7.25, currencySymbol: "$", rates: {},
      clients: state.agents.slice(0, 30).map((a, i) => ({
        source: a.source, name: a.name, color: a.color,
        defaultRate: { input: 2.5 + i * .1, cacheRead: .25, output: 10 + i * .5, currency: "USD", isCustom: false },
        effectiveRate: { input: 2.5 + i * .1, cacheRead: .25, output: 10 + i * .5, currency: "USD", isCustom: false },
      })),
    });
    if (path === "/stats/pricing") return send(200, pricingResponse());
    if (path === "/update/check") return send(200, { ok: true, status: "latest", hasUpdate: false, currentVersion: "261221", latestVersion: "261221" });
    if (path === "/ax") return send(200, { available: false });
    if (path === "/api/runtime/endpoint") return send(503, { ok: false, error: "mock endpoint disabled" });
    if (path === "/logs") return send(200, { ok: true, lines: Array.from({ length: 40 }, (_, i) => `[stress] line ${i}`), sizeKb: 12 });
    if (path === "/stats/history") return send(200, state.usage);
    if (path === "/texts/history") {
      return send(200, {
        dates: [localDate(), localDate(-1)], date: localDate(),
        items: Array.from({ length: 60 }, (_, i) => ({
          ts: Date.now() - i * 60000, source: state.agents[i % state.agents.length]?.source || "kimi-desktop", workspace: LONG_PATH,
          text: `${LONG_NAMES[i % LONG_NAMES.length]} ${i} ` + "思考流长文本负载测试 with a very long unbroken english-token-block-".repeat(6) + "需要完整换行而不撑破窄窗。",
        })),
      });
    }
    if (path === "/snapshot") {
      if (!png) png = readFileSync(join(WEB_ROOT, "icon/thinking-desktop-64.png"));
      res.writeHead(200, { "Content-Type": "image/png" }); res.end(png); return;
    }
    if (path === "/icon/missing-break-ui.png") return send(404, { error: "intentional missing icon" });
    if (path.startsWith("/icon/") && path.endsWith(".svg")) {
      const name = normalize(path.slice(6));
      const file = join(WEB_ROOT, "icon", name);
      if (file.startsWith(join(WEB_ROOT, "icon")) && existsSync(file) && statSync(file).isFile()) {
        res.writeHead(200, { "Content-Type": "image/svg+xml" }); res.end(readFileSync(file)); return;
      }
      return send(404, { error: "svg icon not found" });
    }
    if (path.startsWith("/icon/") && path.endsWith(".png")) {
      // 与 server/routes/icons.mjs 对齐：优先本机已缓存官方商标（只读、不入库），其次 web/icon 自有资产，未命中返回 404 走真实占位回退。
      const rawName = decodeURIComponent(path.slice(6));
      const safeName = rawName.replace(/[^a-zA-Z0-9@._-]/g, "");
      const key = safeName.replace(/(@2x)?\.png$/, "");
      const worktreeRoot = ROOT.endsWith("/") ? ROOT.slice(0, -1) : ROOT;
      const wtMark = "/.td-worktrees/";
      const mainRoot = worktreeRoot.includes(wtMark) ? worktreeRoot.slice(0, worktreeRoot.indexOf(wtMark)) : worktreeRoot;
      const candidates = [];
      if (safeName && !safeName.includes("..")) {
        if (safeName.includes("@2x")) {
          for (const base of [join(worktreeRoot, "data/icons"), join(mainRoot, "data/icons")]) candidates.push(join(base, key + "@2x.png"));
        }
        for (const base of [join(worktreeRoot, "data/icons"), join(mainRoot, "data/icons")]) candidates.push(join(base, key + ".png"));
        candidates.push(join(WEB_ROOT, "icon", safeName));
      }
      for (const file of candidates) {
        if (existsSync(file) && statSync(file).isFile()) {
          res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" }); res.end(readFileSync(file)); return;
        }
      }
      return send(404, { error: "no cached icon" });
    }
    if (path.startsWith("/icon/")) {
      // 自定义上传图标（.gif/.webp 等 iconUrl）：返回可解码占位位图，保证自定义图标走正常图片分支而非 no-icon 回退。
      if (!png) png = readFileSync(join(WEB_ROOT, "icon/thinking-desktop-64.png"));
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" }); res.end(png); return;
    }
    // 静态资源只允许映射到 WEB_ROOT 目录（默认当前 worktree 的 web/，可用 TD_BREAK_WEB_ROOT 指向基线导出）。
    const safeRel = normalize(path).replace(/^[/\\]+/, "");
    const file = join(WEB_ROOT, safeRel);
    if (file.startsWith(WEB_ROOT) && existsSync(file) && statSync(file).isFile()) {
      res.writeHead(200, { "Content-Type": mime(file), "Cache-Control": "no-store" }); res.end(readFileSync(file)); return;
    }
    send(404, { error: `no mock route: ${path}` });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(listenPort, "127.0.0.1", resolve); });
  const port = server.address().port;
  return { server, port, url: `http://127.0.0.1:${port}` };
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let text = ""; req.setEncoding("utf8"); req.on("data", (chunk) => { text += chunk; }); req.on("end", () => resolve(text)); req.on("error", reject);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Cdp {
  constructor(url) {
    this.nextId = 1; this.pending = new Map(); this.listeners = new Map();
    this.socket = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener("error", reject, { once: true });
    });
    this.socket.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const p = this.pending.get(msg.id); if (!p) return; this.pending.delete(msg.id);
        msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
        return;
      }
      for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) { if (!this.listeners.has(method)) this.listeners.set(method, []); this.listeners.get(method).push(fn); }
  close() { this.socket.close(); }
}

async function launchChrome() {
  const executable = CHROME_CANDIDATES.find((p) => existsSync(p));
  if (!executable) throw new Error("未找到 Chrome/Chromium，请设置 CHROME_PATH");
  const userDir = mkdtempSync(join(ROOT, "test/.td-break-chrome-"));
  const proc = spawn(executable, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-features=Translate,MediaRouter",
    "--remote-debugging-port=0", `--user-data-dir=${userDir}`, "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  const wsUrl = await new Promise((resolve, reject) => {
    let err = "", settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; reject(new Error(`Chrome 启动超时: ${err.slice(-1000)}`)); } }, 20000);
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      err = (err + chunk).slice(-12000);
      const m = err.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m && !settled) { settled = true; clearTimeout(timer); resolve(m[1]); }
    });
    proc.once("exit", (code) => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`Chrome 提前退出 ${code}: ${err.slice(-1000)}`)); } });
  });
  const httpBase = wsUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*/, "");
  return {
    httpBase, executable,
    async close() {
      try { process.kill(-proc.pid, "SIGKILL"); } catch { try { proc.kill("SIGKILL"); } catch {} }
      rmSync(userDir, { recursive: true, force: true });
    },
  };
}

async function openPage(chrome, port, { path, width, height, dpr = 1, reducedMotion = false, label }) {
  const created = await fetch(`${chrome.httpBase}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  const cdp = new Cdp(created.webSocketDebuggerUrl);
  const errors = [];
  cdp.on("Runtime.exceptionThrown", (event) => errors.push(event.exceptionDetails?.exception?.description || event.exceptionDetails?.text || "exception"));
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false });
  if (reducedMotion) await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    try { localStorage.setItem("td.console.guideDismissedVersion", "261221"); } catch {}
    window.__tdCls = { score: 0, count: 0 };
    try { new PerformanceObserver((list) => { for (const e of list.getEntries()) if (!e.hadRecentInput) { window.__tdCls.score += e.value; window.__tdCls.count++; } }).observe({ type: "layout-shift", buffered: false }); } catch {}
  ` });
  const loaded = new Promise((resolve) => { const timer = setTimeout(resolve, 10000); cdp.on("Page.loadEventFired", () => { clearTimeout(timer); resolve(); }); });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}${path}` });
  await loaded;
  const evaluate = async (expression) => {
    const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || "evaluate failed");
    return r.result?.value;
  };
  const waitFor = async (expr, timeout = 8000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) { try { if (await evaluate(expr)) return; } catch {} await sleep(60); }
    throw new Error(`[${label}] 等待超时: ${expr}`);
  };
  const close = async () => { cdp.close(); await fetch(`${chrome.httpBase}/json/close/${created.id}`).catch(() => {}); };
  return { cdp, label, width, height, dpr, errors, evaluate, waitFor, close };
}

const AUDIT_FN = `(() => {
  const de = document.documentElement, vw = de.clientWidth;
  const badControls = [];
  const controls = document.querySelectorAll('button, input, select, [role="button"]');
  for (const el of controls) {
    if (!el.checkVisibility?.()) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    let p = el.parentElement, locallyScrollable = false;
    while (p && p !== document.body) {
      const s = getComputedStyle(p);
      // 注意：CSS Overflow L3 会把 overflow-x:auto 配对的 visible overflow-y 计算为 auto。
      // 因此显式列出有意的横向滚动容器（.pricing-table 数值矩阵），其余仅放行纯横向滚动条（如 .tabs）。
      const intentionalH = /(auto|scroll)/.test(s.overflowX) && (p.classList.contains("pricing-table") || !/(auto|scroll)/.test(s.overflowY));
      if (intentionalH && p.scrollWidth > p.clientWidth + 1) { locallyScrollable = true; break; }
      p = p.parentElement;
    }
    if (!locallyScrollable && (r.left < -2 || r.right > vw + 2)) {
      badControls.push({ tag: el.tagName, id: el.id, cls: String(el.className).slice(0, 60), left: Math.round(r.left), right: Math.round(r.right) });
    }
  }
  const badImages = [];
  for (const img of document.querySelectorAll('img')) {
    if (!img.checkVisibility?.() || img.complete === false || img.naturalWidth > 0) continue;
    if (img.getBoundingClientRect().width < 2) continue;
    badImages.push(String(img.getAttribute('src') || '').slice(0, 100));
  }
  const wideElements = [];
  if (de.scrollWidth > vw + 1) {
    const all = Array.from(document.querySelectorAll('body *')).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && (r.right > vw + 2 || r.width > vw + 2) && el.checkVisibility?.();
    });
    all.sort((a, b) => {
      const al = a.getBoundingClientRect(), bl = b.getBoundingClientRect();
      return (al.right - bl.right) || (bl.width - al.width);
    });
    const seen = [];
    for (const el of all) {
      const r = el.getBoundingClientRect();
      if (seen.some((s) => s.contains(el))) continue;
      seen.push(el);
      const cs = getComputedStyle(el);
      wideElements.push({ tag: el.tagName, id: el.id, cls: String(el.className).slice(0, 50), left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), minWidth: cs.minWidth, flex: cs.flex, display: cs.display, flexWrap: cs.flexWrap, gridCols: cs.gridTemplateColumns.slice(0, 60) });
      if (wideElements.length >= 12) break;
    }
  }
  const text = document.body?.innerText || "";
  return { innerWidth: window.innerWidth, clientWidth: vw, scrollWidth: de.scrollWidth, wideElements,
    horizontalOverflow: de.scrollWidth > vw + 1, badControls: badControls.slice(0, 12), badControlCount: badControls.length,
    badImages: badImages.slice(0, 10), badImageCount: badImages.length,
    badTokens: (text.match(/(^|\\s)(NaN|Infinity|undefined|null)(\\s|$)/g) || []).slice(0, 5),
    injected: Boolean(document.querySelector('[data-injected]')) || window.__xss === 1, cls: window.__tdCls };
})()`;

function recordCheck(report, name, ok, detail = null) {
  report.checks.push({ name, ok: Boolean(ok), detail });
}

export async function runBreakUiBrowser({ strict = false, out = "", log = console.log } = {}) {
  let state = createBreakFixture(40);
  const mock = await startMockServer(state);
  const chrome = await launchChrome();
  const report = { generatedAt: new Date().toISOString(), chrome: chrome.executable, webRoot: WEB_ROOT, fixture: { agents: state.agents.length }, checks: [], surfaces: {}, failures: [] };
  const pages = [];
  const newPage = async (opts) => { const p = await openPage(chrome, mock.port, opts); pages.push(p); return p; };
  const auditSurface = async (key, p) => {
    const a = await p.evaluate(AUDIT_FN);
    recordCheck(report, `${key}: 无页面级横向溢出`, !a.horizontalOverflow, { innerWidth: a.innerWidth, clientWidth: a.clientWidth, scrollWidth: a.scrollWidth, wideElements: a.wideElements });
    recordCheck(report, `${key}: 可见操作控件不被推出视口`, a.badControlCount === 0, a.badControls);
    recordCheck(report, `${key}: 可见图片无破图（404 图标有回退）`, a.badImageCount === 0, a.badImages);
    if (await p.evaluate(`(() => { const t = document.querySelector('.pricing-table'); if (!t || !t.checkVisibility?.()) return true; const r = t.getBoundingClientRect(); return r.left >= -1 && r.right <= document.documentElement.clientWidth + 1; })()`)) {
      recordCheck(report, `${key}: 横向滚动容器自身边界在视口内`, true, null);
    } else {
      recordCheck(report, `${key}: 横向滚动容器自身边界在视口内`, false, await p.evaluate(`(() => { const r = document.querySelector('.pricing-table').getBoundingClientRect(); return { left: r.left, right: r.right, vw: document.documentElement.clientWidth }; })()`));
    }
    recordCheck(report, `${key}: 不渲染 NaN/undefined/null 或注入元素`, a.badTokens.length === 0 && !a.injected, { badTokens: a.badTokens, injected: a.injected });
    recordCheck(report, `${key}: 无未捕获页面异常`, p.errors.length === 0, p.errors.slice(0, 5));
    report.surfaces[key] = a;
    return a;
  };

  try {
    // Console：长模型名、48 客户端并发思考、Ledger、SSE 与焦点。
    state.agents = makeAgents(48); state.usage = makeUsage(state.agents);
    const c = await newPage({ path: "/console?noguide=1", width: 1280, height: 800, dpr: 1.25, label: "console-main" });
    await c.waitFor(`document.querySelectorAll('.client-card').length >= 30 && document.getElementById('uTotal')?.textContent !== '—'`);
    await c.evaluate(`switchTab('overview'); document.getElementById('usageDetails').open = true; true`);
    await sleep(200);
    await auditSurface("Console · 125% DPI · 1280×800", c);
    const usageFocus = await c.evaluate(`(async () => {
      const button = document.querySelector('#usageBars .u-day');
      button.focus(); const before = button.dataset.date;
      await fetch('/__bump-usage', { method: 'POST' });
      await pollUsage(true);
      return { before, rebuilt: !button.isConnected, after: document.activeElement?.dataset?.date || '', tag: document.activeElement?.tagName };
    })()`);
    recordCheck(report, "Console: 账本数据真实变化重建后焦点仍在原日期柱", usageFocus.before && usageFocus.rebuilt && usageFocus.after === usageFocus.before, usageFocus);

    await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ healthDelayMs: 30 }) });
    const stormCls = await c.evaluate(`(async () => {
      window.__tdCls = { score: 0, count: 0 };
      await fetch('/__push', { method: 'POST', body: JSON.stringify({ channel: '/stream', count: 400, type: 'thinking_delta' }) });
      await Promise.all(Array.from({ length: 8 }, () => poll()));
      await new Promise((r) => setTimeout(r, 350));
      return { cls: Number(window.__tdCls.score.toFixed(4)), shifts: window.__tdCls.count, sw: document.documentElement.scrollWidth, vw: document.documentElement.clientWidth };
    })()`);
    recordCheck(report, "Console: 400 SSE + 8 并发轮询下 CLS<0.05 且无横向溢出", stormCls.cls < 0.05 && stormCls.sw <= stormCls.vw + 1, stormCls);
    await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ healthDelayMs: 0 }) });

    await c.evaluate(`switchTab('system'); true`);
    await c.waitFor(`document.querySelectorAll('#pricingRows .p-row').length >= 20`);
    const pricingFocus = await c.evaluate(`(async () => {
      const fx = document.getElementById('pricingFx');
      fx.focus(); fx.value = '8.88';
      await loadPricingConfig({ preserveDrafts: true });
      const fxKeptWhileFocused = fx.value === '8.88' && document.activeElement === fx;
      fx.value = '7.25'; fx.blur();
      const row = document.querySelector('#pricingRows .p-row');
      const source = row.dataset.source;
      const input = row.querySelector('.p-in');
      input.focus(); input.value = '99.25'; input.dispatchEvent(new Event('input', { bubbles: true }));
      await window.onClientsChanged({ rescan: false });
      const liveRow = Array.from(document.querySelectorAll('#pricingRows .p-row')).find((el) => el.dataset.source === source);
      const liveInput = liveRow?.querySelector('.p-in');
      return { fxKeptWhileFocused, liveFocused: document.activeElement === liveInput, draftKept: liveInput?.value === '99.25', selStart: liveInput?.selectionStart };
    })()`);
    recordCheck(report, "Console: 价格输入草稿与焦点在其他客户端变更刷新后保持", pricingFocus.fxKeptWhileFocused && pricingFocus.liveFocused && pricingFocus.draftKept, pricingFocus);

    const stableClients = await c.evaluate(`(async () => {
      switchTab('clients');
      const button = document.querySelector('.client-card [data-act="color"]');
      button.focus(); const before = button;
      let childMutations = 0;
      const observer = new MutationObserver((list) => { for (const m of list) childMutations += m.removedNodes.length + m.addedNodes.length; });
      observer.observe(document.getElementById('bindList'), { childList: true, subtree: true });
      for (let i = 0; i < 20; i++) await renderBinds();
      observer.disconnect();
      return { sameNode: document.activeElement === before && button.dataset.act === 'color', activeAct: document.activeElement?.dataset?.act || '', childMutations, cards: document.querySelectorAll('.client-card').length };
    })()`);
    recordCheck(report, "Console: 20 次客户端轮询保持节点、焦点且不重排子节点", stableClients.sameNode && stableClients.childMutations === 0, stableClients);

    await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ failAgentsGet: true }) });
    const outage = await c.evaluate(`(async () => {
      const beforeCount = document.querySelectorAll('#bindList .client-card').length;
      await renderBinds({ force: true });
      const kept = document.querySelectorAll('#bindList .client-card').length;
      const errorBox = document.querySelector('#bindList .client-state.error');
      const retryVisible = Boolean(errorBox?.querySelector('button'));
      return { beforeCount, kept, errorShown: Boolean(errorBox), retryVisible };
    })()`);
    recordCheck(report, "Console: /agents 500 故障时保留已有卡片并提供重试入口", outage.beforeCount > 0 && outage.kept === outage.beforeCount && outage.errorShown && outage.retryVisible, outage);
    await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ failAgentsGet: false }) });
    const recovered = await c.evaluate(`(async () => {
      await renderBinds({ force: true });
      return { errorLeft: Boolean(document.querySelector('#bindList .client-state.error')), cards: document.querySelectorAll('#bindList .client-card').length };
    })()`);
    recordCheck(report, "Console: 故障恢复后清除错误横幅且保留卡片", !recovered.errorLeft && recovered.cards === outage.beforeCount, recovered);

    await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ healthDelayMs: 140 }) });
    await fetch(`${mock.url}/__reset`, { method: "POST" });
    await c.evaluate(`Promise.all([poll(), poll(), poll()])`);
    await sleep(220);
    const healthStats = await (await fetch(`${mock.url}/__stats`)).json();
    recordCheck(report, "Console: 并发健康轮询防重入，不产生 3 组并行请求", (healthStats.requests["/health"] || 0) <= 1, healthStats.requests["/health"] || 0);
    await fetch(`${mock.url}/__config`, { method: "POST", body: JSON.stringify({ healthDelayMs: 0 }) });

    await c.evaluate(`fetch('/__reset', {method:'POST'}); fetch('/__push', {method:'POST', body: JSON.stringify({channel:'/stream', count:400, type:'thinking_delta'})})`);
    await sleep(200);
    await auditSurface("Console · SSE 400 事件后", c);

    const fmtCheck = await c.evaluate(`(() => ({
      moneyBig: fmtMoney(12345678.9, "$"),
      moneyNeg: fmtMoney(-42.5, "$"),
      moneyZero: fmtMoney(0, "¥"),
      moneyNull: fmtMoney(null, "$"),
      up: fmtUptime(1284 * 3600000),
      ago12d: fmtAgo(12 * 86400000),
      agoSkew: fmtAgo(-5000),
      rawHugeInDom: (document.body.innerText || "").includes("$12345678."),
    }))()`);
    recordCheck(report, "Console: 金额千分位/负数/零值与小数点舍入格式正确且无裸大数", fmtCheck.moneyBig === "$12,345,678.90" && fmtCheck.moneyNeg === "-$42.50" && fmtCheck.moneyZero === "¥0.00" && fmtCheck.moneyNull === "$0.00" && !fmtCheck.rawHugeInDom, fmtCheck);
    recordCheck(report, "Console: 超长运行时长与相对时间按天进位且时钟回拨不误报", /53/.test(fmtCheck.up) && !/1284/.test(fmtCheck.up) && /(天|d)/.test(fmtCheck.ago12d) && Boolean(fmtCheck.agoSkew), { up: fmtCheck.up, ago12d: fmtCheck.ago12d, agoSkew: fmtCheck.agoSkew });
    await c.close();

    // Console 窄窗和 200% DPI / 200% 浏览器缩放等效 CSS 视口（1440px 屏 @200% -> 720 CSS px）。
    for (const vp of [{ label: "320×720 · 200% DPI", width: 320, height: 720, dpr: 2 }, { label: "390×844 · 125% DPI", width: 390, height: 844, dpr: 1.25 }, { label: "720×540 · 1440p@200%缩放", width: 720, height: 540, dpr: 2 }, { label: "960×540 · 200% DPI", width: 960, height: 540, dpr: 2 }]) {
      const p = await newPage({ path: "/console?noguide=1", ...vp, label: "console-" + vp.width });
      await p.waitFor(`document.querySelectorAll('.client-card').length >= 30`);
      await p.evaluate(`switchTab('overview'); document.getElementById('usageDetails').open = true; true`);
      await sleep(100);
      await auditSurface("Console · " + vp.label, p);
      await p.evaluate(`switchTab('clients'); document.querySelectorAll('.client-details, .client-advanced').forEach(d => d.open = true); true`);
      await p.evaluate(`document.querySelectorAll('.client-advanced').forEach(d => d.open = true); true`);
      await sleep(80);
      await auditSurface("Console 客户端详情 · " + vp.label, p);

      await p.evaluate(`switchTab('overview'); openLedgerModal(); true`);
      await p.waitFor(`document.querySelectorAll('#ledgerHeatmap .hm-cell:not(.future)').length >= 20 && document.querySelectorAll('#ledgerSourceTabs .port-pill').length >= 20`);
      const ledgerFocus = await p.evaluate(`(async () => {
        const cell = document.querySelector('#ledgerHeatmap .hm-cell:not(.future):nth-of-type(9)') || document.querySelector('#ledgerHeatmap .hm-cell:not(.future)');
        const cellDate = cell.dataset.date;
        cell.focus();
        await fetch('/__bump-usage', { method: 'POST' });
        await loadLedgerMonth(ledgerMonthKey, false);
        const cellOk = document.activeElement?.classList?.contains('hm-cell') && document.activeElement?.dataset?.date === cellDate;
        const pill = Array.from(document.querySelectorAll('#ledgerSourceTabs .port-pill')).find((el) => el.dataset.source);
        const src = pill.dataset.source;
        pill.focus();
        await fetch('/__bump-usage', { method: 'POST' });
        await loadLedgerMonth(ledgerMonthKey, false);
        const pillOk = document.activeElement?.classList?.contains('port-pill') && document.activeElement?.dataset?.source === src;
        const box = document.querySelector('#ledgerPop .ledger-box').getBoundingClientRect();
        return { cellOk, pillOk, boxLeft: Math.round(box.left), boxRight: Math.round(box.right), vw: document.documentElement.clientWidth };
      })()`);
      recordCheck(report, `Console 账本弹窗 (${vp.label}): 热力图/端口刷新后焦点保持`, ledgerFocus.cellOk && ledgerFocus.pillOk, ledgerFocus);
      await auditSurface("Console 账本弹窗 · " + vp.label, p);
      await p.evaluate(`closeLedgerModal(); switchTab('history'); true`);
      await p.waitFor(`document.querySelectorAll('#histList .hist-item').length >= 20`);
      await auditSurface("Console 思考回溯 · " + vp.label, p);
      await p.evaluate(`switchTab('system'); document.querySelectorAll('#pane-system details').forEach(d => d.open = true); true`);
      await p.waitFor(`document.querySelectorAll('#pricingRows .p-row').length >= 20`);
      await sleep(60);
      await auditSurface("Console 系统集成 · " + vp.label, p);

      if (vp.width === 320) {
        const palInfo = await p.evaluate(`(() => {
          document.getElementById('commandTrigger').focus();
          TDCommands.open();
          const r = document.getElementById('commandPalette').getBoundingClientRect();
          return { open: document.getElementById('commandPalette').open, left: Math.round(r.left), right: Math.round(r.right), vw: document.documentElement.clientWidth };
        })()`);
        recordCheck(report, "Console 命令面板: 320px 宽视口内完整显示", palInfo.open && palInfo.left >= -1 && palInfo.right <= palInfo.vw + 1, palInfo);
        await cdpKey(p.cdp, "Escape");
        await sleep(60);
        const palEsc = await p.evaluate(`({ open: document.getElementById('commandPalette').open, triggerFocused: document.activeElement?.id === 'commandTrigger' })`);
        recordCheck(report, "Console 命令面板: Escape 关闭并恢复触发器焦点", !palEsc.open && palEsc.triggerFocused, palEsc);
      }
      await p.close();
    }

    // 1000 行未分页极端集合（数据边界注入，不修改组件标记）。
    state.agents = makeAgents(1000).map((a) => ({ ...a, enabled: true })); state.usage = makeUsage(state.agents);
    const many = await newPage({ path: "/console?noguide=1", width: 1440, height: 900, dpr: 1, label: "console-1000" });
    await many.waitFor(`document.querySelectorAll('.client-card').length === 1000`, 20000);
    await many.evaluate(`switchTab('clients'); true`);
    await sleep(60);
    const perf = await many.evaluate(`(async () => {
      let writes = 0; const box = document.getElementById('bindList');
      const obs = new MutationObserver((list) => { for (const m of list) writes += m.addedNodes.length + m.removedNodes.length; });
      obs.observe(box, { childList: true, subtree: true });
      const t0 = performance.now(); await renderBinds(); const ms = performance.now() - t0;
      obs.disconnect();
      return { ms: Math.round(ms), writes, cards: document.querySelectorAll('.client-card').length };
    })()`);
    recordCheck(report, "Console: 1000 客户端未变化刷新零节点增删且低于 150ms", perf.writes === 0 && perf.cards === 1000 && perf.ms < 150, perf);
    const churn = await many.evaluate(`(async () => {
      let elementAdds = 0, elementRemoves = 0, textWrites = 0;
      const box = document.getElementById('bindList');
      const untouchedBefore = Array.from(document.querySelectorAll('#bindList .client-card')).slice(60, 200);
      const focusBtn = untouchedBefore[10].querySelector('[data-act="hex"]');
      focusBtn.focus();
      const obs = new MutationObserver((list) => {
        for (const m of list) {
          for (const n of m.addedNodes) { if (n.nodeType === 1) elementAdds++; else textWrites++; }
          for (const n of m.removedNodes) { if (n.nodeType === 1) elementRemoves++; else textWrites++; }
        }
      });
      obs.observe(box, { childList: true, subtree: true });
      await fetch('/__churn', { method: 'POST' });
      const t0 = performance.now(); await renderBinds({ force: true }); const ms = performance.now() - t0;
      obs.disconnect();
      const untouchedAfter = Array.from(document.querySelectorAll('#bindList .client-card')).slice(60, 200);
      return {
        ms: Math.round(ms), elementAdds, elementRemoves, textWrites, cards: document.querySelectorAll('.client-card').length,
        untouchedIdentity: untouchedAfter.every((el, i) => el === untouchedBefore[i]),
        focusKept: document.activeElement === focusBtn,
      };
    })()`);
    recordCheck(report, "Console: 1000 客户端搅动仅替换 50 张改名卡、未改名卡零移动且焦点保持", churn.cards === 1000 && churn.elementAdds === 50 && churn.elementRemoves === 50 && churn.untouchedIdentity && churn.focusKept && many.errors.length === 0, churn);
    await many.close();

    // Empty（0 客户端）与 One（1 客户端、单字母名 J）集合：数据边界切换，不改页面标记。
    Object.assign(state, createBreakFixture(40));
    state.agents = []; state.usage = makeUsage([]); state.view = "all";
    const emptyC = await newPage({ path: "/console?noguide=1", width: 1280, height: 800, dpr: 1, label: "console-empty" });
    await emptyC.waitFor(`typeof renderBinds === 'function'`);
    await emptyC.evaluate(`(() => { switchTab('clients'); return renderBinds({ force: true }); })()`);
    await emptyC.waitFor(`Boolean(document.querySelector('#bindList .client-empty-state'))`);
    await auditSurface("Console 空态客户端", emptyC);
    await emptyC.evaluate(`(() => { switchTab('overview'); document.getElementById('usageDetails').open = true; lastUsageAt = 0; return pollUsage(true); })()`);
    await sleep(200);
    await auditSurface("Console 空态账本", emptyC);
    await emptyC.close();

    const emptyTray = await newPage({ path: "/tray", width: 64, height: 400, dpr: 2, label: "tray-empty" });
    await emptyTray.waitFor(`document.getElementById('composite') && getComputedStyle(document.getElementById('composite')).visibility !== 'hidden'`);
    await sleep(250);
    await auditSurface("Tray 空态收起", emptyTray);
    await emptyTray.close();

    const emptyCfg = await newPage({ path: "/config", width: 1024, height: 768, dpr: 1, label: "config-empty" });
    await emptyCfg.waitFor(`Boolean(document.querySelector('#list .empty'))`);
    await auditSurface("Config 空态列表", emptyCfg);
    await emptyCfg.close();

    Object.assign(state, createBreakFixture(40));
    state.agents = makeAgents(1).map((a) => ({ ...a, name: "J", short: "J", events: 1 }));
    state.usage = makeUsage(state.agents);
    const oneC = await newPage({ path: "/console?noguide=1", width: 390, height: 844, dpr: 1.25, label: "console-one" });
    await oneC.waitFor(`document.querySelectorAll('.client-card').length === 1`);
    await oneC.evaluate(`switchTab('clients'); document.querySelectorAll('.client-advanced').forEach(d => d.open = true); true`);
    await sleep(80);
    await auditSurface("Console 单客户端 One 列表", oneC);
    await oneC.evaluate(`(() => { switchTab('overview'); lastUsageAt = 0; return pollUsage(true); })()`);
    await sleep(150);
    await auditSurface("Console 单客户端 One 账本", oneC);
    await oneC.close();

    Object.assign(state, createBreakFixture(40));

    // Tray：SSE appearance 风暴、展开选择、减少动态。
    state.agents = makeAgents(24).filter((a) => a.enabled);
    const tray = await newPage({ path: "/tray?expanded=1", width: 96, height: 1400, dpr: 1.25, label: "tray-storm" });
    await tray.waitFor(`document.querySelectorAll('#tray .icon:not(.hidden)').length >= 10`);
    await sleep(300);
    await fetch(`${mock.url}/__reset`, { method: "POST" });
    await tray.evaluate(`window.__tdCls = { score: 0, count: 0 }; fetch('/__push', { method: 'POST', body: JSON.stringify({ channel: '/agents/changes', count: 120, type: 'appearance' }) })`);
    await sleep(700);
    const trayStats = await (await fetch(`${mock.url}/__stats`)).json();
    const appearanceFetches = trayStats.requests["/agents"] || 0;
    const trayCls = await tray.evaluate(`window.__tdCls.score`);
    recordCheck(report, "Tray: 120 条 appearance SSE 合并为少量拉取（≤3 次）", appearanceFetches <= 3, appearanceFetches);
    recordCheck(report, "Tray: 120 条 appearance SSE 风暴下 CLS < 0.05", trayCls < 0.05, Number(trayCls.toFixed(4)));
    const traySelect = await tray.evaluate(`(async () => {
      const button = document.querySelector('#tray .icon[data-src]');
      button.focus(); button.click();
      await new Promise((r) => setTimeout(r, 350));
      return { focusedComposite: document.activeElement?.id === 'composite', expanded: document.getElementById('composite').getAttribute('aria-expanded') };
    })()`);
    recordCheck(report, "Tray: 键盘焦点入口选择单 Agent 后焦点回到综合入口", traySelect.focusedComposite && traySelect.expanded === "false", traySelect);
    await auditSurface("Tray · 展开与收回", tray);
    await tray.close();

    const trayReduced = await newPage({ path: "/tray?expanded=1", width: 64, height: 1100, dpr: 2, reducedMotion: true, label: "tray-reduced" });
    await trayReduced.waitFor(`document.querySelectorAll('#tray .icon:not(.hidden)').length >= 10`);
    await sleep(150);
    const moving = await trayReduced.evaluate(`Array.from(document.querySelectorAll('#tray .icon.think .fx i, #tray .icon.think .tilefx i')).map(e => getComputedStyle(e).animationName).filter(n => n && n !== 'none')`);
    recordCheck(report, "Tray: 200% DPI + reduced-motion 下内容特效动画停止", moving.length === 0, moving);
    await auditSurface("Tray · 64px 宽 · 200% DPI", trayReduced);
    await trayReduced.close();
    Object.assign(state, createBreakFixture(40));

    // Config：在不允许改 config.html 的前提下用真实页面检测，并验证共享 Token 可修复项。
    state.agents = makeAgents(40); state.usage = makeUsage(state.agents);
    const cfg = await newPage({ path: "/config", width: 1024, height: 768, dpr: 1.25, label: "config-main" });
    await cfg.waitFor(`document.querySelectorAll('#list .agent').length >= 30`);
    await cfg.evaluate(`document.getElementById('behaviorDetails').open = true; document.getElementById('runtimeDetails').open = true; document.querySelectorAll('.agent-details').forEach(d => { if (Math.random() < .25) d.open = true; }); true`);
    await sleep(120);
    await auditSurface("Config · 125% DPI · 1024×768", cfg);
    const cfgFocus = await cfg.evaluate(`(async () => {
      const button = document.querySelector('#list [data-focus="bind"]');
      const source = button.closest('.agent').dataset.source;
      button.focus(); await load();
      return { activeFocus: document.activeElement?.dataset?.focus || '', source: document.activeElement?.closest('.agent')?.dataset.source || '', expected: source };
    })()`);
    recordCheck(report, "Config: 状态轮询重建后绑定按钮焦点与来源保持", cfgFocus.activeFocus === "bind" && cfgFocus.source === cfgFocus.expected, cfgFocus);
    const firstColor = await cfg.evaluate(`(() => { const b = document.querySelector('#list .swatch'); b.dataset.testColor = '1'; b.focus(); b.click(); return true; })()`);
    recordCheck(report, "Config: 色板按钮可通过鼠标/键盘入口打开", firstColor && await cfg.evaluate(`document.getElementById('palette').open`), null);
    await cdpKey(cfg.cdp, "Escape");
    await sleep(80);
    const paletteClosed = await cfg.evaluate(`({ open: document.getElementById('palette').open, focusedColor: document.activeElement?.dataset?.testColor || '' })`);
    recordCheck(report, "Config: Escape 关闭调色盘并恢复触发按钮焦点", !paletteClosed.open && paletteClosed.focusedColor === "1", paletteClosed);
    const cfgStorm = await cfg.evaluate(`(async () => {
      const swatch = document.querySelector('#list .swatch');
      swatch.focus(); swatch.click();
      const hex = document.getElementById('customHex');
      hex.value = '#123'; hex.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.all([load(), load(), load()]);
      return { stillOpen: document.getElementById('palette').open, focusKept: document.activeElement === hex, draftKept: hex.value === '#123' };
    })()`);
    recordCheck(report, "Config: 并发状态轮询不覆盖调色盘草稿或抢夺输入焦点", cfgStorm.stillOpen && cfgStorm.focusKept && cfgStorm.draftKept, cfgStorm);
    await cfg.evaluate(`closePalette()`);
    await cfg.close();

    for (const vp of [{ label: "320×700 · 200% DPI", width: 320, height: 700, dpr: 2 }, { label: "960×540 · 200% DPI", width: 960, height: 540, dpr: 2 }]) {
      const p = await newPage({ path: "/config", ...vp, label: "config-" + vp.width });
      await p.waitFor(`document.querySelectorAll('#list .agent').length >= 30`);
      await p.evaluate(`document.getElementById('behaviorDetails').open = true; document.getElementById('runtimeDetails').open = true; document.querySelectorAll('.agent-details').forEach(d => d.open = true); true`);
      await sleep(120);
      await auditSurface("Config · " + vp.label, p);
      await p.close();
    }
  } catch (error) {
    report.fatalError = String(error?.stack || error);
  } finally {
    for (const p of pages) { try { await p.close(); } catch {} }
    await chrome.close();
    mock.server.closeAllConnections?.();
    await new Promise((resolve) => mock.server.close(resolve));
  }

  report.failures = report.checks.filter((c) => !c.ok).map((c) => ({ name: c.name, detail: c.detail }));
  report.passed = report.failures.length === 0 && !report.fatalError;
  log(`Break-UI: ${report.checks.filter((c) => c.ok).length}/${report.checks.length} checks passed; failures=${report.failures.length}`);
  for (const f of report.failures) log(`  FAIL ${f.name} :: ${JSON.stringify(f.detail)}`);
  if (report.fatalError) log(`  FATAL ${report.fatalError}`);
  if (out) writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  if (strict && !report.passed) throw new Error(`Break-UI strict failed: ${report.failures.length} checks${report.fatalError ? " (fatal: " + report.fatalError + ")" : ""}`);
  return report;
}

async function cdpKey(cdp, key) {
  const code = key === "Escape" ? "Escape" : key;
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: key === "Escape" ? 27 : 0 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: key === "Escape" ? 27 : 0 });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  if (process.argv.includes("--serve")) {
    const portArg = process.argv.find((a) => a.startsWith("--port="));
    const port = portArg ? Number(portArg.slice(7)) : 4173;
    const state = createBreakFixture(48);
    startMockServer(state, { listenPort: port }).then((mock) => {
      console.log(`Break-UI dev preview: ${mock.url}/__preview?state=worst&surface=console`);
      console.log("Segments: Worst case / Demo / Empty / One / 1,000 rows (selection persisted in URL). Ctrl+C to stop.");
      const stop = () => { mock.server.closeAllConnections?.(); mock.server.close(() => process.exit(0)); };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    }).catch((e) => { console.error(e); process.exitCode = 1; });
  } else {
    const strict = process.argv.includes("--strict");
    const outArg = process.argv.find((a) => a.startsWith("--out="));
    runBreakUiBrowser({ strict, out: outArg ? outArg.slice(6) : "" }).catch((e) => { console.error(e); process.exitCode = 1; });
  }
}
