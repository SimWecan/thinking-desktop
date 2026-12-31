/**
 * TD-WIN2 回归测试：
 * - win/server-supervisor.ps1 纯 ASCII / CRLF / 互斥体 / .NET ProcessStartInfo / 无 cmd / 无 vbs / 崩溃退避 / supervisor.stop 优雅停机
 * - win/server-main.mjs 10MB 日志轮转、console/EPIPE 保护、uncaughtException & unhandledRejection 落盘
 * - server/core/port-guard.mjs + win/server-main.mjs 端口回退与热迁移原因落盘到 logs/server.log
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_MAX_LOG_BYTES,
  createRotatingLogWriter,
  installServerLogging,
  runServerMain,
} from "../win/server-main.mjs";
import { monitorPort, startWithPortGuard } from "../server/core/port-guard.mjs";
import { includeInWindowsPackage } from "../scripts/build-win.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function assertBalancedBraces(src, label) {
  let open = 0;
  for (const ch of src) {
    if (ch === "{") open++;
    else if (ch === "}") open--;
    assert.ok(open >= 0, `${label}: 出现未配对的 }`);
  }
  assert.equal(open, 0, `${label}: 大括号 {} 未配平（差额 ${open}）`);
}

test("win/server-supervisor.ps1：纯 ASCII + CRLF、互斥体防多实例、.NET ProcessStartInfo 直持子进程、彻底摒弃 cmd/vbs 与优雅停机", () => {
  const psPath = join(ROOT, "win/server-supervisor.ps1");
  assert.ok(existsSync(psPath), "必须存在 win/server-supervisor.ps1");
  const buf = readFileSync(psPath);
  assert.ok(buf.length > 100, "脚本非空");

  // 严格纯 ASCII（无 BOM、无任何非 ASCII 字节）+ CRLF
  assert.notDeepEqual(Array.from(buf.subarray(0, 3)), [0xef, 0xbb, 0xbf], "纯 ASCII 守护脚本不得含 UTF-8 BOM");
  for (let i = 0; i < buf.length; i++) {
    assert.ok(buf[i] <= 0x7f, `win/server-supervisor.ps1 字节偏移 ${i} 出现非 ASCII 字节 0x${buf[i].toString(16)}`);
    if (buf[i] === 0x0a) assert.equal(buf[i - 1], 0x0d, "win/server-supervisor.ps1 不得含裸 LF（必须 CRLF）");
  }

  const src = buf.toString("ascii");
  assertBalancedBraces(src, "win/server-supervisor.ps1");

  // 单实例互斥体
  assert.ok(src.includes("System.Threading.Mutex"), "必须使用 .NET Mutex 防多实例");
  assert.ok(src.includes("Local\\ThinkingDesktopServerSupervisor"), "互斥体名称必须为 Local\\ThinkingDesktopServerSupervisor");

  // 直接 .NET ProcessStartInfo 持有真实子进程 PID（无 cmd /c、无 .vbs、无管道死锁）
  assert.ok(src.includes("System.Diagnostics.ProcessStartInfo"), "必须使用 .NET ProcessStartInfo 直接拉起 node.exe");
  assert.ok(src.includes("System.Diagnostics.Process"), "必须持有 .NET Process 实例");
  assert.ok(src.includes("$psi.UseShellExecute = $false"), "UseShellExecute 必须为 false 以隐藏窗口并直持进程");
  assert.ok(src.includes("$psi.CreateNoWindow = $true"), "CreateNoWindow 必须为 true 避免弹窗闪烁");
  assert.ok(src.includes("$psi.RedirectStandardOutput = $false"), "不重定向标准输出以避免 4KB 管道死锁");
  assert.ok(src.includes("$psi.RedirectStandardError = $false"), "不重定向标准错误以避免 4KB 管道死锁");
  assert.ok(src.includes("$proc.Id"), "直接记录真实子进程 PID");
  assert.ok(src.includes("win\\server-main.mjs"), "默认启动 win\\server-main.mjs 受管入口");
  assert.doesNotMatch(src, /cmd\s*\/c|cmd\.exe|\.vbs|wscript|cscript/i, "禁止使用 cmd /c 或 .vbs/WSH 包装");

  // 崩溃退避自愈与 data/supervisor.stop 优雅停机（兼容 PS 5.1 无参 Kill()）
  assert.ok(src.includes('Join-Path $DataDir "supervisor.stop"'), "必须监听 data\\supervisor.stop 优雅停机标记");
  assert.match(src, /\$proc\.Kill\(\)/i, "须使用兼容 PS 5.1 的无参 Kill()");
  assert.ok(src.includes("[Math]::Pow(2,"), "崩溃重启必须具备指数退避");
  assert.ok(src.includes("ReleaseMutex()"), "退出时必须释放互斥体");

  // 确认两个新文件均被 build-win 打包白名单收录
  assert.equal(includeInWindowsPackage("win/server-supervisor.ps1"), true);
  assert.equal(includeInWindowsPackage("win/server-main.mjs"), true);
});

test("win/server-main.mjs：日志写入 logs/server.log、默认 10MB 阈值与按大小滚动轮转", (t) => {
  assert.equal(DEFAULT_MAX_LOG_BYTES, 10 * 1024 * 1024, "默认日志轮转阈值必须为 10MB");
  const root = mkdtempSync(join(tmpdir(), "td-win-log-rotate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const logPath = join(root, "logs", "server.log");
  const writer = createRotatingLogWriter({
    logPath,
    maxBytes: 220,
    maxBackups: 2,
    now: () => new Date("2026-12-31T10:00:00.000Z"),
  });

  for (let i = 1; i <= 10; i++) {
    writer.write("INFO", `line-${i}-${"x".repeat(45)}`);
  }

  assert.ok(existsSync(logPath), "主日志 logs/server.log 必须存在");
  assert.ok(existsSync(`${logPath}.1`), "超阈值后必须生成滚动备份 server.log.1");
  assert.ok(existsSync(`${logPath}.2`), "连续轮转必须保留 server.log.2");
  assert.equal(existsSync(`${logPath}.3`), false, "超出 maxBackups 的旧备份应被清理");

  const currentText = readFileSync(logPath, "utf8");
  assert.ok(currentText.includes("[2026-12-31T10:00:00.000Z] [INFO] line-10-"), "最新日志落在当前 server.log");
  assert.ok(Buffer.byteLength(currentText, "utf8") <= 220, "当前 server.log 大小不得超过轮转上限");
});

test("win/server-main.mjs：接管 console（吞掉 EPIPE）并落盘 uncaughtException / unhandledRejection", (t) => {
  const root = mkdtempSync(join(tmpdir(), "td-win-log-hooks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const fakeProcess = Object.assign(new EventEmitter(), { pid: 43210, exitCode: null });
  const throwingConsole = {
    log() { throw Object.assign(new Error("broken pipe"), { code: "EPIPE" }); },
    info() {},
    warn() {},
    error() { throw Object.assign(new Error("broken pipe"), { code: "EPIPE" }); },
  };

  let uncaughtCalls = 0;
  const logging = installServerLogging({
    root,
    consoleTarget: throwingConsole,
    processTarget: fakeProcess,
    onUncaught: () => { uncaughtCalls++; },
  });
  t.after(() => logging.restore());

  // 即使原始 console 抛 EPIPE，也不应向上抛出
  assert.doesNotThrow(() => {
    throwingConsole.log("hello %s", "world");
    throwingConsole.warn("warn-msg");
  });

  const fatal = Object.assign(new Error("boom-uncaught"), { code: "E_FATAL" });
  fakeProcess.emit("uncaughtException", fatal);
  fakeProcess.emit("unhandledRejection", new Error("boom-rejection"));

  assert.equal(uncaughtCalls, 1, "uncaughtException 应触发一次退出回调");
  const content = readFileSync(join(root, "logs", "server.log"), "utf8");
  assert.ok(content.includes("[INFO] hello world"), "console.log 写入 server.log");
  assert.ok(content.includes("[WARN] warn-msg"), "console.warn 写入 server.log");
  assert.ok(content.includes("[ERROR] [uncaughtException]"), "uncaughtException 写入 server.log");
  assert.ok(content.includes("boom-uncaught") && content.includes("[code=E_FATAL]"), "保留异常堆栈与错误码");
  assert.ok(content.includes("[ERROR] [unhandledRejection]") && content.includes("boom-rejection"), "unhandledRejection 写入 server.log");
});

test("win/server-main.mjs + port-guard.mjs：启动端口冲突回退与运行期端口迁移原因均写入 logs/server.log", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "td-win-port-log-"));
  const blocker = createServer().listen(0, "127.0.0.1");
  await once(blocker, "listening");
  const occupiedPort = blocker.address().port;

  let guard;
  let logging;
  const servers = [];
  t.after(async () => {
    await guard?.stop();
    logging?.restore();
    blocker.close();
    for (const s of servers) {
      try { s.close(); s.closeAllConnections?.(); } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  });

  function createListener() {
    const s = createServer((req, res) => {
      if (req.url === "/health") res.end('{"ok":true}');
      else res.end("ok");
    });
    servers.push(s);
    return s;
  }

  const fakeProcess = Object.assign(new EventEmitter(), { pid: process.pid });
  const result = await runServerMain({
    root,
    preferredPort: occupiedPort,
    processTarget: fakeProcess,
    onUncaught: () => {},
    boot: async ({ root: r, preferredPort }) => {
      const first = createListener();
      const rt = await startWithPortGuard(({ port }) => ({ server: first.listen(port) }), {
        root: r,
        preferredPort,
      });
      guard = monitorPort({
        root: r,
        server: first,
        runtime: rt,
        createListener,
        broadcast() {},
        intervalMs: 60_000,
        timeoutMs: 500,
        drainMs: 200,
      });
      return rt;
    },
  });
  logging = result.logging;

  assert.equal(result.runtime.fallbackReason, "EADDRINUSE");
  assert.notEqual(result.runtime.activePort, occupiedPort);

  // 触发运行期端口迁移
  guard.server.emit("error", Object.assign(new Error("port lost"), { code: "EACCES" }));
  await guard.check();

  const logText = readFileSync(join(root, "logs", "server.log"), "utf8");
  assert.ok(logText.includes("reason=EADDRINUSE"), "启动端口回退原因写入 logs/server.log");
  assert.ok(logText.includes("fallbackReason=EADDRINUSE"), "server-main 就绪日志包含 fallbackReason");
  assert.ok(logText.includes("[port-guard] 端口迁移") && logText.includes("reason=EACCES"), "运行期热迁移原因写入 logs/server.log");
});

test("win/server-main.mjs：启动失败时记录 startup failed 堆栈并重新抛出供外层非零退出", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "td-win-boot-fail-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const fakeProcess = Object.assign(new EventEmitter(), { pid: 99999 });
  const fakeConsole = { log() {}, info() {}, warn() {}, error() {} };
  await assert.rejects(
    runServerMain({
      root,
      consoleTarget: fakeConsole,
      processTarget: fakeProcess,
      onUncaught: () => {},
      boot: async () => { throw new Error("sqlite init failed"); },
    }),
    /sqlite init failed/,
  );

  const logText = readFileSync(join(root, "logs", "server.log"), "utf8");
  assert.ok(logText.includes("[server-main] startup failed:") && logText.includes("sqlite init failed"));
});
