/**
 * server/core/security.mjs 与 server/core/http.mjs 安全边界单测：
 * - 非 GET/HEAD/OPTIONS 请求默认要求回环 Origin 与令牌（覆盖 /ui /stats /agents/icon /test/pause /test/resume）
 * - 带副作用 GET（/selftest、/snapshot?request=1）要求令牌
 * - 流式请求体（无 Content-Length / chunked）超限抛出 PayloadTooLargeError (413)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSecurity } from "../server/core/security.mjs";
import { createRouter, PayloadTooLargeError } from "../server/core/http.mjs";
import * as routeIcons from "../server/routes/icons.mjs";
import * as routePages from "../server/routes/pages.mjs";
import * as routeAgents from "../server/routes/agents.mjs";
import { AgentRegistry } from "../server/agents.mjs";

function makeRes() {
  const out = { status: 0, headers: {}, body: "" };
  return {
    out,
    writeHead(code, headers = {}) { out.status = code; out.headers = headers; return this; },
    end(body = "") { out.body = String(body || ""); return this; },
  };
}

function makeGuardFixture() {
  const root = mkdtempSync(join(tmpdir(), "td-sec-"));
  const sec = createSecurity({ root });
  const token = readFileSync(join(root, "data", ".token"), "utf8").trim();
  return { root, sec, token, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("所有 POST 写接口默认拦截无令牌请求（含 /ui /stats /agents/icon /test/pause /test/resume）", () => {
  const fx = makeGuardFixture();
  try {
    for (const pathname of ["/ui", "/stats", "/agents/icon", "/test/pause", "/test/resume", "/ingest", "/agents"]) {
      const res = makeRes();
      const blocked = fx.sec.guard(
        { headers: { host: "127.0.0.1:7799" } },
        res,
        { method: "POST", pathname, searchParams: new URLSearchParams() },
      );
      assert.ok(blocked, `${pathname} 无令牌应被拦截`);
      blocked();
      assert.equal(res.out.status, 403);
    }
  } finally { fx.cleanup(); }
});

test("非本机 Origin 或非回环 Host 均返回 403", () => {
  const fx = makeGuardFixture();
  try {
    const res1 = makeRes();
    const b1 = fx.sec.guard(
      { headers: { host: "evil.example:7799", "x-td-token": fx.token } },
      res1,
      { method: "GET", pathname: "/state", searchParams: new URLSearchParams() },
    );
    assert.ok(b1); b1(); assert.equal(res1.out.status, 403);

    const res2 = makeRes();
    const b2 = fx.sec.guard(
      { headers: { host: "127.0.0.1:7799", origin: "https://evil.example", "x-td-token": fx.token } },
      res2,
      { method: "POST", pathname: "/ui", searchParams: new URLSearchParams() },
    );
    assert.ok(b2); b2(); assert.equal(res2.out.status, 403);
  } finally { fx.cleanup(); }
});

test("合法令牌放行写接口；普通只读 GET 放行，副作用 GET 仍需令牌", () => {
  const fx = makeGuardFixture();
  try {
    const okPost = fx.sec.guard(
      { headers: { host: "127.0.0.1:7799", origin: "http://127.0.0.1:7799", "x-td-token": fx.token } },
      makeRes(),
      { method: "POST", pathname: "/ui", searchParams: new URLSearchParams() },
    );
    assert.equal(okPost, null);

    const okCookie = fx.sec.guard(
      { headers: { host: "127.0.0.1:7799", cookie: `a=1; td_token=${fx.token}` } },
      makeRes(),
      { method: "POST", pathname: "/agents/icon", searchParams: new URLSearchParams() },
    );
    assert.equal(okCookie, null);

    const okGet = fx.sec.guard(
      { headers: { host: "127.0.0.1:7799" } },
      makeRes(),
      { method: "GET", pathname: "/state", searchParams: new URLSearchParams() },
    );
    assert.equal(okGet, null);

    const blockSnapReq = fx.sec.guard(
      { headers: { host: "127.0.0.1:7799" } },
      makeRes(),
      { method: "GET", pathname: "/snapshot", searchParams: new URLSearchParams("request=1") },
    );
    assert.ok(blockSnapReq);

    const blockSelftest = fx.sec.guard(
      { headers: { host: "127.0.0.1:7799" } },
      makeRes(),
      { method: "GET", pathname: "/selftest", searchParams: new URLSearchParams("click=1") },
    );
    assert.ok(blockSelftest);
  } finally { fx.cleanup(); }
});

test("流式请求体超限抛出 PayloadTooLargeError（防 chunked 绕过 Content-Length）", async () => {
  const router = createRouter({ maxBody: 64 });
  router.add("POST", "/echo", async ({ readJson, res }) => {
    const data = await readJson();
    res.writeHead(200).end(JSON.stringify(data));
  });
  const req = new EventEmitter();
  req.method = "POST";
  req.url = "/echo";
  req.pause = () => {};

  const dispatchPromise = router.dispatch(req, makeRes());
  req.emit("data", Buffer.alloc(40, "a"));
  req.emit("data", Buffer.alloc(40, "b"));
  req.emit("end");

  await assert.rejects(dispatchPromise, (err) => err instanceof PayloadTooLargeError && err.statusCode === 413);
});

test("畸形编码路径与 .. 图标请求安全返回 400 不抛异常", async () => {
  const fx = makeGuardFixture();
  try {
    const router = createRouter();
    routeIcons.register(router, { root: fx.root });
    routePages.register(router, { root: fx.root, cookie: fx.sec.COOKIE, fs: { existsSync: () => false, statSync: () => ({ isDirectory: () => false, isFile: () => false }), readFileSync: () => "" } });

    for (const badUrl of ["/%E0%A4%A", "/icon/..bad.png", "/icon/custom/..bad.png", "/icon/%E0%A4%A", "/icon/custom/%E0%A4%A"]) {
      const res = makeRes();
      const handled = await router.dispatch({ method: "GET", url: badUrl }, res);
      assert.equal(handled, true);
      assert.equal(res.out.status, 400, `${badUrl} 应返回 400`);
    }
  } finally { fx.cleanup(); }
});

test("/fs 限制在 home 目录内，且仅在 hidden=1 时列出点开头隐藏目录", async () => {
  const fx = makeGuardFixture();
  try {
    const router = createRouter();
    routeAgents.register(router, {
      root: fx.root,
      store: { flags: { shotAt: 0 }, sourceStats: new Map(), isBusy: () => false },
      agents: new AgentRegistry(fx.root),
      hub: { broadcast: () => {} },
      connectors: [],
    });

    const resOut = makeRes();
    await router.dispatch({ method: "GET", url: "/fs?path=/etc" }, resOut);
    assert.equal(resOut.out.status, 403);

    const resDef = makeRes();
    await router.dispatch({ method: "GET", url: "/fs?path=~" }, resDef);
    assert.equal(resDef.out.status, 200);
    const defDirs = JSON.parse(resDef.out.body).dirs;
    assert.equal(defDirs.some((d) => d.name.startsWith(".")), false, "默认不应列出隐藏目录");

    const resHid = makeRes();
    await router.dispatch({ method: "GET", url: "/fs?path=~&hidden=1" }, resHid);
    assert.equal(resHid.out.status, 200);
    const hidDirs = JSON.parse(resHid.out.body).dirs;
    assert.ok(Array.isArray(hidDirs));
  } finally { fx.cleanup(); }
});
