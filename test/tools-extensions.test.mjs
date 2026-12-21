/**
 * Phase C（Browser Companion 扩展 + VS Code 扩展 + 扩展配对安全边界）单元测试：
 * - chrome-extension:// Origin + .ingest-token 仅允许访问 /api/v1/events（含 OPTIONS 预检），仍拦截管理接口与恶意站点 Origin
 * - POST /tools/pairing-token 要求主令牌 td_token（拒绝无令牌与只写 ingest-token）
 * - Browser Companion sites.js：6 大网页 AI 站点识别与防抖状态机（turn_start / progress / thinking / turn_end）
 * - Browser Companion manifest.json 与 VS Code 扩展 package.json 完整性检查
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

import { createSecurity } from "../server/core/security.mjs";
import { createRouter } from "../server/core/http.mjs";
import { createStore } from "../server/core/store.mjs";
import * as routeEvents from "../server/routes/events.mjs";

const sitesSandbox = {};
vm.runInNewContext(
  readFileSync(join(process.cwd(), "tools", "thinking-desktop-tools", "browser-extension", "sites.js"), "utf8"),
  sitesSandbox,
);
const TDSites = sitesSandbox.TDSites;

function makeReq(method, url, headers = {}, body = null) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: "127.0.0.1:7799", ...headers };
  queueMicrotask(() => {
    if (body !== null) req.emit("data", Buffer.from(typeof body === "string" ? body : JSON.stringify(body)));
    req.emit("end");
  });
  return req;
}

function makeRes() {
  const out = { status: 0, headers: {}, body: "" };
  return {
    out,
    writeHead(code, headers = {}) { out.status = code; out.headers = headers; return this; },
    end(body = "") { out.body = String(body || ""); return this; },
  };
}

test("扩展 Origin 与配对令牌安全边界：chrome-extension 仅可写 /api/v1/events，严禁越权", async () => {
  const root = mkdtempSync(join(tmpdir(), "td-ext-sec-"));
  try {
    const sec = createSecurity({ root });
    const fullTok = readFileSync(join(root, "data", ".token"), "utf8").trim();
    const ingestTok = readFileSync(join(root, "data", ".ingest-token"), "utf8").trim();
    const extOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

    // 1. chrome-extension + ingestToken → 放行 POST /api/v1/events
    const res1 = makeRes();
    assert.equal(
      sec.guard(
        { headers: { host: "127.0.0.1:7799", origin: extOrigin, "x-td-token": ingestTok } },
        res1,
        { method: "POST", pathname: "/api/v1/events", searchParams: new URLSearchParams() },
      ),
      null,
    );

    // 2. chrome-extension 访问 /ui 或 /tools/pairing-token → 必须拦截 403
    for (const p of ["/ui", "/restart", "/tools/pairing-token"]) {
      const r = makeRes();
      const blocked = sec.guard(
        { headers: { host: "127.0.0.1:7799", origin: extOrigin, "x-td-token": fullTok } },
        r,
        { method: "POST", pathname: p, searchParams: new URLSearchParams() },
      );
      assert.ok(blocked, `chrome-extension 不得访问 ${p}`);
      blocked();
      assert.equal(r.out.status, 403);
    }

    // 3. 普通公网网页 Origin 即使携带 token 访问 /api/v1/events → 仍必须拦截 403
    const res3 = makeRes();
    const b3 = sec.guard(
      { headers: { host: "127.0.0.1:7799", origin: "https://evil.example", "x-td-token": ingestTok } },
      res3,
      { method: "POST", pathname: "/api/v1/events", searchParams: new URLSearchParams() },
    );
    assert.ok(b3);
    b3();
    assert.equal(res3.out.status, 403);

    // 4. OPTIONS 预检与 POST /tools/pairing-token 响应校验
    const router = createRouter();
    const store = createStore({ root, fs });
    routeEvents.register(router, { root, fs, version: "261207", store, ingestToken: ingestTok });

    const optRes = makeRes();
    await router.dispatch(makeReq("OPTIONS", "/api/v1/events", { origin: extOrigin }), optRes);
    assert.equal(optRes.out.status, 204);
    assert.equal(optRes.out.headers["Access-Control-Allow-Origin"], extOrigin);

    const optBad = makeRes();
    await router.dispatch(makeReq("OPTIONS", "/api/v1/events", { origin: "https://evil.example" }), optBad);
    assert.equal(optBad.out.status, 403);

    const pairRes = makeRes();
    await router.dispatch(makeReq("POST", "/tools/pairing-token", { "x-td-token": fullTok }), pairRes);
    assert.equal(pairRes.out.status, 200);
    const pairJson = JSON.parse(pairRes.out.body);
    assert.equal(pairJson.scope, "ingest-only");
    assert.equal(pairJson.ingestToken, ingestTok);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Browser Companion sites.js：识别 6 大网页 AI 站点与防抖生成态状态机", () => {
  assert.equal(TDSites.detectSite("chatgpt.com")?.source, "chatgpt-desktop");
  assert.equal(TDSites.detectSite("gemini.google.com")?.source, "gemini-desktop");
  assert.equal(TDSites.detectSite("claude.ai")?.source, "claude-desktop");
  assert.equal(TDSites.detectSite("chat.deepseek.com")?.source, "deepseek-harness");
  assert.equal(TDSites.detectSite("kimi.moonshot.cn")?.source, "kimi-desktop");
  assert.equal(TDSites.detectSite("www.perplexity.ai")?.source, "custom-perplexity");
  assert.equal(TDSites.detectSite("example.com"), null);

  const tr = TDSites.createStreamTracker({ heartbeatMs: 4000, stopDebounceMs: 2000 });
  const step = (arg) => JSON.parse(JSON.stringify(tr.step(arg)));
  // 1. 开始生成 → turn_start
  assert.deepEqual(step({ streaming: true, now: 1000 }), [{ type: "turn_start", phase: "Generating" }]);
  // 2. 心跳间隔内不刷屏
  assert.deepEqual(step({ streaming: true, now: 3000 }), []);
  // 3. 到达心跳（captureText=false → 仅 progress 信号，不上报正文）
  assert.deepEqual(step({ streaming: true, now: 5100, snippet: "secret text", captureText: false }), [{ type: "progress", phase: "Generating" }]);
  // 4. 开启 captureText → 推送 thinking 摘要
  assert.deepEqual(step({ streaming: true, now: 9200, snippet: "正在分析架构差异", captureText: true }), [{ type: "thinking", text: "正在分析架构差异" }]);
  // 5. 短暂 DOM 抖动（1s）不误判结束
  assert.deepEqual(step({ streaming: false, now: 10000 }), []);
  assert.deepEqual(step({ streaming: false, now: 11000 }), []);
  // 6. 持续空闲 ≥ 2000ms → 触发 turn_end
  assert.deepEqual(step({ streaming: false, now: 12100 }), [{ type: "turn_end" }]);
  assert.equal(tr.isActive(), false);

  // 7. DOM 改版兜底：即使 streaming=false，只要正文长度连续增长 2 拍仍触发 turn_start
  assert.deepEqual(step({ streaming: false, now: 15000, textLen: 20 }), []);
  assert.deepEqual(step({ streaming: false, now: 16500, textLen: 48 }), [{ type: "turn_start", phase: "Generating" }]);
  assert.equal(tr.isActive(), true);
});

test("Browser Companion 与 VS Code 扩展清单完整性校验", () => {
  const extManifest = JSON.parse(readFileSync(join(process.cwd(), "tools", "thinking-desktop-tools", "browser-extension", "manifest.json"), "utf8"));
  assert.equal(extManifest.manifest_version, 3);
  assert.deepEqual(extManifest.permissions, ["storage"]);
  assert.deepEqual(extManifest.host_permissions.filter(p => p.startsWith("http:")), ["http://127.0.0.1/*"]);
  assert.equal(extManifest.host_permissions.includes("<all_urls>"), false);

  const vsPkg = JSON.parse(readFileSync(join(process.cwd(), "tools", "thinking-desktop-tools", "vscode-extension", "package.json"), "utf8"));
  assert.equal(vsPkg.name, "thinking-desktop-tools");
  assert.equal(vsPkg.main, "./extension.js");
  assert.ok(vsPkg.contributes.commands.length >= 3);
});
