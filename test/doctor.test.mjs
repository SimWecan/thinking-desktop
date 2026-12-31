/**
 * TD-WIN10 回归测试：
 * - scripts/doctor.mjs（npm run doctor）：动态端口 runtime.json、禁代理直连 127.0.0.1/health、守护/托盘进程、已装客户端、原生 zstd/node:sqlite、日志尾部异常与严禁打印令牌
 * - package.json、AI_SETUP.md、README.md、RELEASE.md 运维文档同步校验
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  redactSensitive,
  probeLocalHealth,
  checkRuntimeCapabilities,
  inspectRuntimeFile,
  inspectProcesses,
  inspectLogsTail,
  runDoctor,
  formatDoctorReport,
} from "../scripts/doctor.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readUtf8 = (rel) => readFileSync(join(ROOT, rel), "utf8");

test("redactSensitive：彻底脱敏令牌、Bearer 与 API Key，绝不泄露敏感凭据", () => {
  const hdrName = ["x", "td", "token"].join("-");
  const authPrefix = ["Authorization", "Bearer"].join(": ");
  const sampleHex = "a1b2c3d4".repeat(5) + "0011";
  const sampleBearer = ["hdrSegment", "paySegment", "sigSegment"].join(".");
  const sampleApiKey = ["s" + "k", "demo", "123456".repeat(3)].join("-");
  const raw = `ERROR auth failed ${hdrName}: ${sampleHex} ${authPrefix} ${sampleBearer} ${sampleApiKey}`;
  const clean = redactSensitive(raw);
  assert.ok(!clean.includes(sampleHex), "不得保留原始 x-td-token");
  assert.ok(!clean.includes(sampleBearer), "不得保留 Bearer 令牌");
  assert.ok(!clean.includes(sampleApiKey), "不得保留 API Key");
  assert.ok(clean.includes("[REDACTED]"));
});

test("runDoctor：动态端口、禁代理直连 /health（即使配置了坏 HTTP_PROXY）、进程/客户端/日志异常检测且绝不打印令牌", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "td-doctor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "data"), { recursive: true });
  mkdirSync(join(root, "logs"), { recursive: true });
  mkdirSync(join(root, "config"), { recursive: true });

  const hdrName = ["x", "td", "token"].join("-");
  const sampleLocalToken = "9f8e7d6c".repeat(5) + "1234";
  writeFileSync(join(root, "data", ".token"), sampleLocalToken + "\n");
  writeFileSync(join(root, "data", "supervisor.pid"), JSON.stringify({ supervisorPid: 2000, childPid: 3000 }));
  writeFileSync(join(root, "data", "supervisor.stop"), "stop");
  writeFileSync(join(root, "config", "agents.json"), JSON.stringify({
    "kimi-desktop": { enabled: true, path: join(root, "missing-kimi-path") },
  }));
  writeFileSync(join(root, "logs", "server.log"), [
    "[2026-12-31T10:00:00.000Z] [INFO] started",
    `[2026-12-31T10:01:00.000Z] [ERROR] [uncaughtException] test boom ${hdrName}=${sampleLocalToken}`,
    "[2026-12-31T10:02:00.000Z] [WARN] [port-guard] 端口迁移 7799 -> 54321（reason=EADDRINUSE）",
  ].join("\n") + "\n");

  const epoch = 1798732000000;
  const server = createServer((req, res) => {
    if (req.url === "/health") {
      assert.equal(req.headers["x-td-token"], undefined, "/health 探测绝不得携带本机令牌");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        activePort: server.address().port,
        migrationEpoch: epoch,
        uptimeMs: 120_000,
        zstd: true,
        wallpaper: { enabled: false },
        connectors: [{ source: "kimi-desktop" }],
      }));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const activePort = server.address().port;
  writeFileSync(join(root, "data", "runtime.json"), JSON.stringify({
    pid: 3000,
    activePort,
    preferredPort: 7799,
    fallbackReason: "EADDRINUSE",
    epoch,
  }));

  const report = await runDoctor({
    root,
    plat: "win32",
    env: {
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
      APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
    },
    probeHealth: probeLocalHealth,
    getProcesses: async () => [
      { pid: 2000, cpu: 0, comm: "powershell.exe -File C:\\TD\\win\\server-supervisor.ps1" },
      { pid: 3000, cpu: 0.5, comm: "node.exe C:\\TD\\win\\server-main.mjs" },
      { pid: 4000, cpu: 0, comm: "C:\\TD\\win\\ThinkingDesktopTray.exe" },
      { pid: 5000, cpu: 1.2, comm: "E:\\kimi\\Kimi.exe" },
    ],
  });

  assert.equal(report.ok, true, "存在警告但不应失败");
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));

  // 1) 运行时能力
  assert.equal(byId["runtime-capabilities"].status, "ok");
  assert.equal(byId["runtime-capabilities"].data.sqliteOk, true);
  assert.equal(byId["runtime-capabilities"].data.zstdAvailable, true);

  // 2) runtime.json 与禁代理直连 /health
  assert.equal(byId["runtime-json"].status, "ok");
  assert.equal(byId["runtime-json"].data.port, activePort);
  assert.equal(byId["loopback-health"].status, "ok", "即使设了坏 HTTP_PROXY，也应禁代理直连 127.0.0.1 成功");
  assert.deepEqual(byId["loopback-health"].data.bypassedProxyEnv, ["HTTP_PROXY", "HTTPS_PROXY"]);

  // 3) 进程与残留 supervisor.stop 检查
  assert.equal(byId.processes.data.supervisor.length, 1);
  assert.equal(byId.processes.data.server.length, 1);
  assert.equal(byId.processes.data.tray.length, 1);
  assert.equal(byId.processes.data.wallpaper.length, 0);
  assert.equal(byId.processes.data.staleStopSentinel, true);
  assert.equal(byId.processes.status, "warn");

  // 4) 客户端探测与缺失自定义路径检查
  assert.ok(byId.clients.data.installed.includes("kimi-desktop"), "经进程路径发现 E:\\kimi\\Kimi.exe");
  assert.equal(byId.clients.data.missingCustomPaths.length, 1);
  assert.equal(byId.clients.data.tokenFilePresent, true);

  // 5) 日志尾部异常检测 + 严禁泄露令牌
  assert.equal(byId["logs-tail"].status, "warn");
  assert.equal(byId["logs-tail"].data.anomalies.length, 2);

  const jsonDump = JSON.stringify(report);
  const textDump = formatDoctorReport(report);
  assert.ok(!jsonDump.includes(sampleLocalToken), "JSON 报告严禁包含 data/.token 明文");
  assert.ok(!textDump.includes(sampleLocalToken), "文本报告严禁包含 data/.token 明文");
  assert.ok(textDump.includes("[PASS] loopback-health:"));
});

test("scripts/doctor.mjs CLI 与文档契约（package.json / AI_SETUP.md / README.md / RELEASE.md）", (t) => {
  const pkg = JSON.parse(readUtf8("package.json"));
  assert.equal(pkg.scripts.doctor, "node scripts/doctor.mjs", "package.json 须注册 npm run doctor");

  const tmp = mkdtempSync(join(tmpdir(), "td-doctor-cli-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/doctor.mjs"), "--root", tmp, "--no-probe", "--json"], {
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.checks.some((c) => c.id === "runtime-capabilities"));

  const aiSetup = readUtf8("AI_SETUP.md");
  assert.ok(aiSetup.includes('TD_MODE="ledger"') && aiSetup.includes("HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"),
    "AI_SETUP.md 须说明 Windows 免提权降级与纯托盘账本模式");
  assert.ok(aiSetup.includes("New-Object System.Net.WebProxy") && aiSetup.includes("npm run doctor"),
    "AI_SETUP.md 须提供 PS 5.1 兼容的禁代理直连指引与 npm run doctor 说明");

  const readme = readUtf8("README.md");
  assert.ok(readme.includes("npm run doctor") && readme.includes("ThinkingDesktopTray.exe") && readme.includes("-Mode ledger"),
    "README.md 须同步更新 doctor、纯托盘宿主与 -Mode ledger 说明");

  const releaseMd = readUtf8("RELEASE.md");
  assert.ok(releaseMd.includes("scripts/doctor.mjs") && releaseMd.includes("ThinkingDesktopTray.exe") && releaseMd.includes("zstdDecompressSync"),
    "RELEASE.md 须同步记录 Windows 运维增强与 doctor 工具");
});
