/**
 * config/ui.json 的默认值与合法性校验。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { normalizeUiConfig, UI_DEFAULTS } from "../server/config.mjs";
import { isWallpaperRunningInList } from "../server/platform/index.mjs";
import { createStore } from "../server/core/store.mjs";
import { createRouter } from "../server/core/http.mjs";
import { AgentRegistry } from "../server/agents.mjs";
import { register as registerSystem } from "../server/routes/system.mjs";

test("圆环几何：越界值被夹取", () => {
  const c = normalizeUiConfig({ ring: { x: 99, y: -9, scale: 0 } });
  assert.equal(c.ring.x, 1.5);
  assert.equal(c.ring.y, -0.5);
  assert.equal(c.ring.scale, 0.15);
});

test("缺省时返回默认值", () => {
  assert.deepEqual(normalizeUiConfig(null), { ...UI_DEFAULTS, ring: { ...UI_DEFAULTS.ring } });
  assert.deepEqual(normalizeUiConfig({}), { ...UI_DEFAULTS, ring: { ...UI_DEFAULTS.ring } });
});

test("合法值被采用", () => {
  const c = normalizeUiConfig({ ringText: "full", panel: "always", winddownSec: 45, lightsWindowSec: 20, ringChars: 120, ring: { x: 0.3, y: 0.6, scale: 1.4 } });
  assert.equal(c.ringText, "full");
  assert.equal(c.panel, "always");
  assert.equal(c.winddownSec, 45);
  assert.equal(c.lightsWindowSec, 20);
  assert.equal(c.ringChars, 120);
  assert.deepEqual(c.ring, { x: 0.3, y: 0.6, scale: 1.4 });
});

test("越界/非法值回落到默认", () => {
  const c = normalizeUiConfig({ ringText: "weird", panel: "x", winddownSec: 9999, lightsWindowSec: -1, ringChars: "abc" });
  assert.equal(c.ringText, "headline");
  assert.equal(c.panel, "hover");
  assert.equal(c.winddownSec, 600);        // 夹到上限
  assert.equal(c.lightsWindowSec, 3);  // 夹到下限
  assert.equal(c.ringChars, UI_DEFAULTS.ringChars);
  assert.deepEqual(c.ring, { ...UI_DEFAULTS.ring });
});

test("壁纸展示开关：normalizeUiConfig、进程检测与 /wallpaper 路由（省电模式）", async () => {
  assert.equal(normalizeUiConfig({}).wallpaperEnabled, true);
  assert.equal(normalizeUiConfig({ wallpaperEnabled: false }).wallpaperEnabled, false);
  assert.equal(normalizeUiConfig({ wallpaperEnabled: true }).wallpaperEnabled, true);

  assert.equal(isWallpaperRunningInList([{ comm: "/Applications/Thinking Desktop Wallpaper.app/Contents/MacOS/thinking-desktop-wallpaper" }], "darwin"), true);
  assert.equal(isWallpaperRunningInList([{ comm: "/Applications/Thinking Desktop.app/Contents/MacOS/thinking-desktop-console" }], "darwin"), false);
  assert.equal(isWallpaperRunningInList([{ comm: "C:\\App\\ThinkingDesktopWallpaper.exe" }], "win32"), true);

  const root = mkdtempSync(join(tmpdir(), "td-wp-toggle-"));
  const store = createStore({ root, fs });
  const agents = new AgentRegistry(root);
  let uiCfg = normalizeUiConfig({});
  const ui = { get: () => uiCfg, set: (next) => { uiCfg = next; } };
  const router = createRouter({ maxBody: 1024 * 1024 });
  registerSystem(router, {
    root,
    store,
    agents,
    ui,
    connectors: [],
    zstdAvailable: true,
    connectorsOff: true,
    version: "261208",
    cpuPercent: () => 0,
  });

  const callRoute = async (method, urlStr, bodyObj = null) => {
    let status = 200, out = "";
    const req = Readable.from(bodyObj != null ? [Buffer.from(JSON.stringify(bodyObj))] : []);
    req.method = method;
    req.url = urlStr;
    req.headers = {};
    const res = {
      writeHead(s) { status = s; return res; },
      end(chunk) { if (chunk) out += String(chunk); },
    };
    await router.dispatch(req, res);
    return { status, data: JSON.parse(out) };
  };

  try {
    // 初始开启
    const g0 = await callRoute("GET", "/wallpaper");
    assert.equal(g0.status, 200);
    assert.equal(g0.data.enabled, true);

    // 关闭壁纸（省电模式）
    store.clientsDebug.set("wall", { at: Date.now() });
    const pOff = await callRoute("POST", "/wallpaper", { enabled: false });
    assert.equal(pOff.status, 200);
    assert.equal(pOff.data.enabled, false);
    assert.equal(ui.get().wallpaperEnabled, false);
    assert.equal(store.clientsDebug.has("wall"), false, "关闭壁纸应清除旧 wall 遥测");

    // 关闭状态下 /health 反映 wallpaper.enabled=false，且 /restart { target: 'wallpaper' } 跳过重启
    const h = await callRoute("GET", "/health");
    assert.equal(h.data.wallpaper.enabled, false);
    const rSkip = await callRoute("POST", "/restart", { target: "wallpaper" });
    assert.equal(rSkip.data.skipped, "wallpaper-disabled");

    // 一键 toggle 重新开启壁纸
    const pOn = await callRoute("POST", "/wallpaper", { toggle: true });
    assert.equal(pOn.status, 200);
    assert.equal(pOn.data.enabled, true);
    assert.equal(ui.get().wallpaperEnabled, true);
  } finally {
    store.flushOnExit();
    rmSync(root, { recursive: true, force: true });
  }
});
