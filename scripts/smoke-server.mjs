#!/usr/bin/env node
/**
 * 打包产物冒烟测试：在指定应用目录用 THINKING_DESKTOP_CONNECTORS=off 与随机空闲端口启动真实服务，
 * 验证 /health、/console、/stats/pricing 正常响应后彻底清理子进程。不触碰本机 7799 正式服务或用户数据。
 * 用法：node scripts/smoke-server.mjs [appDir]
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";

const appDir = resolve(process.argv[2] || new URL("..", import.meta.url).pathname);
const entry = join(appDir, "server", "index.mjs");
if (!existsSync(entry)) {
  console.error(`冒烟失败：找不到服务入口 ${entry}`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

const port = await getFreePort();
const base = `http://127.0.0.1:${port}`;
let logTail = "";
const child = spawn(process.execPath, ["--max-old-space-size=256", entry], {
  cwd: appDir,
  env: {
    ...process.env,
    THINKING_DESKTOP_PORT: String(port),
    THINKING_DESKTOP_CONNECTORS: "off",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", (d) => { logTail = (logTail + d.toString("utf8")).slice(-12000); });
child.stderr.on("data", (d) => { logTail = (logTail + d.toString("utf8")).slice(-12000); });

function killChild() {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(child.pid, "SIGKILL");
    }
  } catch { /* 已退出 */ }
}

let failed = null;
try {
  let healthy = false;
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error(`服务进程提前退出 code=${child.exitCode}`);
    try {
      const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) {
        const d = await r.json();
        if (d.ok === true) { healthy = true; break; }
      }
    } catch { /* 尚未就绪 */ }
    await sleep(250);
  }
  if (!healthy) throw new Error("服务 /health 在 30s 内未就绪");

  const htmlRes = await fetch(`${base}/console`, { signal: AbortSignal.timeout(5000) });
  if (!htmlRes.ok) throw new Error(`/console 返回 HTTP ${htmlRes.status}`);
  const ct = htmlRes.headers.get("content-type") || "";
  if (!ct.toLowerCase().includes("text/html")) throw new Error(`/console Content-Type 异常: ${ct}`);
  const html = await htmlRes.text();
  if (!html.includes("<html") || !html.includes("charset")) throw new Error("/console 返回内容不是完整 HTML");

  const priceRes = await fetch(`${base}/stats/pricing`, { signal: AbortSignal.timeout(5000) });
  if (!priceRes.ok) throw new Error(`/stats/pricing 返回 HTTP ${priceRes.status}`);
  const pricing = await priceRes.json();
  if (typeof pricing.currency !== "string") throw new Error("/stats/pricing 响应结构异常");

  console.log(`冒烟通过：隔离服务在 ${base} 正常启动，/health、/console、/stats/pricing 均正常`);
} catch (err) {
  failed = err;
} finally {
  killChild();
  await sleep(300);
  killChild();
}

if (failed) {
  console.error(`冒烟失败：${failed.message}\n--- 服务输出尾部 ---\n${logTail}`);
  process.exit(1);
}
