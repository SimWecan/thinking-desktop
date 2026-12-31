#!/usr/bin/env node
/**
 * scripts/doctor.mjs — Thinking Desktop 跨平台一键运维自检 CLI（npm run doctor）
 *
 * 检查项：
 *  1) Node.js 运行时能力（Node >= 22.5、node:sqlite、node:zlib 原生 zstd / 外部 zstd CLI）
 *  2) data/runtime.json 动态端口公告校验
 *  3) 禁代理直连 127.0.0.1:<activePort>/health 健康检查与实例代数核对
 *  4) 守护进程、服务进程与托盘/壁纸宿主进程状态（含 supervisor.pid / 残留 supervisor.stop 检查）
 *  5) 本机已安装 AI 客户端探测与自定义绑定路径有效性
 *  6) logs/server.log、logs/supervisor.log 尾部异常扫描（严格脱敏，绝不读取或打印任何令牌）
 */

import { existsSync, openSync, fstatSync, readSync, closeSync, readFileSync } from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import zlib from "node:zlib";

import { detectInstalled, VENDOR_PRESETS } from "../server/agents.mjs";
import { hasNativeZstd } from "../connectors/zstd-jsonl-poll.mjs";
import { resolveZstdBin } from "../server/connectors.mjs";
import { getProcessesAsync } from "../connectors/ps-sample.mjs";

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PORT = 7799;

const ANOMALY_RE = /(uncaughtException|unhandledRejection|EADDRINUSE|EACCES|EPERM|FATAL|startup failed|Access is denied|端口迁移|exited unexpectedly|\bERROR\b|\[ERROR\])/i;

/** 严格脱敏：绝不泄露 x-td-token / td_token / Bearer / API Key / 长随机令牌 */
export function redactSensitive(text) {
  let s = String(text ?? "");
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, "Bearer [REDACTED]");
  s = s.replace(/(x-td-token|td_token|authorization|api[_-]?key|secret|token)\s*([:=]\s*)(["']?)[^\s"',;}{]+(\3)/gi, "$1$2$3[REDACTED]$4");
  s = s.replace(/\b(?:sk|pk|ghp|gho|github_pat|AIza)[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]");
  s = s.replace(/\b[0-9a-f]{32,}\b/gi, "[REDACTED_HEX]");
  return s;
}

/** 禁代理直连 127.0.0.1 的轻量 HTTP GET（不走 HTTP_PROXY/HTTPS_PROXY，不传任何令牌，不跟随重定向） */
export function probeLocalHealth(port, { timeoutMs = 2500 } = {}) {
  return new Promise((resolveProbe) => {
    let settled = false;
    const done = (val) => { if (!settled) { settled = true; resolveProbe(val); } };
    try {
      const req = http.get(
        {
          host: "127.0.0.1",
          port,
          path: "/health",
          agent: false,
          headers: { Accept: "application/json" },
          timeout: timeoutMs,
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            if (body.length < 512 * 1024) body += chunk;
          });
          res.on("end", () => {
            try {
              const json = JSON.parse(body || "{}");
              done({ ok: res.statusCode === 200 && json?.ok === true, statusCode: res.statusCode, data: json });
            } catch (err) {
              done({ ok: false, statusCode: res.statusCode, error: `invalid json: ${err.message}` });
            }
          });
        },
      );
      req.on("timeout", () => {
        req.destroy(new Error(`timeout after ${timeoutMs}ms`));
      });
      req.on("error", (err) => {
        done({ ok: false, statusCode: 0, error: err.code || err.message });
      });
    } catch (err) {
      done({ ok: false, statusCode: 0, error: err.message });
    }
  });
}

function readTailLines(filePath, maxBytes = 64 * 1024, maxLines = 120) {
  if (!existsSync(filePath)) return null;
  const fd = openSync(filePath, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    const lines = buf.toString("utf8").split(/\r?\n/).filter((l) => l.trim());
    return { size, lines: lines.slice(-maxLines) };
  } finally {
    closeSync(fd);
  }
}

export async function checkRuntimeCapabilities({ zlibMod = zlib, checkSqlite } = {}) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 5);

  let sqliteOk = false;
  let sqliteError = null;
  if (typeof checkSqlite === "function") {
    sqliteOk = !!(await checkSqlite());
  } else {
    try {
      const mod = await import("node:sqlite");
      sqliteOk = typeof mod?.DatabaseSync === "function";
    } catch (err) {
      sqliteError = err.message;
    }
  }

  const nativeZstd = hasNativeZstd(zlibMod);
  const zstdBin = resolveZstdBin({ preferNative: true, zlibMod });
  const zstdMode = nativeZstd ? "node:zlib" : (zstdBin ? `cli:${zstdBin}` : "missing");

  return {
    nodeVersion: process.versions.node,
    nodeOk,
    sqliteOk,
    sqliteError,
    nativeZstd,
    zstdAvailable: !!zstdBin,
    zstdMode,
  };
}

export function inspectRuntimeFile(root) {
  const file = join(root, "data", "runtime.json");
  if (!existsSync(file)) {
    return { exists: false, valid: false, file, port: DEFAULT_PORT, reason: "missing" };
  }
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const port = Number(raw?.activePort);
    const pid = Number(raw?.pid);
    const epoch = Number(raw?.epoch);
    const valid = Number.isInteger(port) && port >= 1 && port <= 65535
      && Number.isSafeInteger(pid) && pid >= 1
      && Number.isSafeInteger(epoch) && epoch >= 0;
    return {
      exists: true,
      valid,
      file,
      port: valid ? port : DEFAULT_PORT,
      preferredPort: Number(raw?.preferredPort) || DEFAULT_PORT,
      pid: valid ? pid : null,
      epoch: valid ? epoch : null,
      fallbackReason: raw?.fallbackReason ?? null,
      reason: valid ? null : "invalid-fields",
    };
  } catch (err) {
    return { exists: true, valid: false, file, port: DEFAULT_PORT, reason: `parse-error: ${err.message}` };
  }
}

export function inspectProcesses(root, processList, { plat = process.platform, runtimePid = null } = {}) {
  const list = Array.isArray(processList) ? processList : [];
  const norm = (s) => String(s || "").replace(/\\/g, "/").toLowerCase();
  const matches = (re) => list.filter((p) => re.test(norm(p?.comm))).map((p) => ({ pid: p.pid, comm: redactSensitive(p.comm) }));

  const supervisor = matches(/server-supervisor\.ps1/);
  const tray = plat === "win32"
    ? matches(/thinkingdesktoptray(?:\.exe)?$/)
    : matches(/thinking-desktop(?:-tray|-console)?$/);
  const wallpaper = plat === "win32"
    ? matches(/thinkingdesktopwallpaper(?:\.exe)?$/)
    : matches(/thinking-desktop-wallpaper$/);
  const server = list
    .filter((p) => (runtimePid && p.pid === runtimePid) || /(?:server\/index\.mjs|win\/server-main\.mjs)/.test(norm(p?.comm)))
    .map((p) => ({ pid: p.pid, comm: redactSensitive(p.comm) }));

  const pidFile = join(root, "data", "supervisor.pid");
  const stopFile = join(root, "data", "supervisor.stop");
  let supervisorPidFile = null;
  if (existsSync(pidFile)) {
    try { supervisorPidFile = JSON.parse(readFileSync(pidFile, "utf8")); } catch { supervisorPidFile = { invalid: true }; }
  }

  return {
    sampled: Array.isArray(processList),
    server,
    supervisor,
    tray,
    wallpaper,
    supervisorPidFile,
    staleStopSentinel: existsSync(stopFile),
  };
}

export function inspectLogsTail(root) {
  const files = ["server.log", "supervisor.log", "server.err.log"];
  const summary = [];
  const anomalies = [];
  for (const name of files) {
    const full = join(root, "logs", name);
    const tail = readTailLines(full);
    if (!tail) continue;
    const bad = tail.lines.filter((line) => ANOMALY_RE.test(line));
    summary.push({ file: `logs/${name}`, sizeBytes: tail.size, tailLines: tail.lines.length, anomalyCount: bad.length });
    for (const line of bad.slice(-5)) {
      anomalies.push({ file: `logs/${name}`, line: redactSensitive(line).slice(0, 260) });
    }
  }
  return { files: summary, anomalies: anomalies.slice(-10) };
}

export async function runDoctor({
  root = DEFAULT_ROOT,
  env = process.env,
  plat = process.platform,
  zlibMod = zlib,
  checkSqlite,
  probeHealth = probeLocalHealth,
  getProcesses = () => getProcessesAsync(3000),
  skipProbe = false,
} = {}) {
  const checks = [];

  // 1) 运行时能力：Node >= 22.5、node:sqlite、原生 zstd
  const cap = await checkRuntimeCapabilities({ zlibMod, checkSqlite });
  checks.push({
    id: "runtime-capabilities",
    status: (cap.nodeOk && cap.sqliteOk && cap.zstdAvailable) ? "ok" : (!cap.nodeOk || !cap.sqliteOk ? "fail" : "warn"),
    detail: `Node v${cap.nodeVersion} · node:sqlite=${cap.sqliteOk ? "ok" : "missing"} · zstd=${cap.zstdMode}`,
    data: cap,
  });

  // 2) data/runtime.json 动态端口
  const rt = inspectRuntimeFile(root);
  checks.push({
    id: "runtime-json",
    status: rt.valid ? "ok" : (rt.exists ? "fail" : "warn"),
    detail: rt.valid
      ? `activePort=${rt.port} (preferred=${rt.preferredPort}, pid=${rt.pid}, epoch=${rt.epoch}${rt.fallbackReason ? `, fallback=${rt.fallbackReason}` : ""})`
      : (rt.exists ? `runtime.json 无效 (${rt.reason})` : `未找到 data/runtime.json（回退探测默认端口 ${rt.port}）`),
    data: rt,
  });

  // 3) 禁代理直连 127.0.0.1:<activePort>/health
  const proxyEnvSet = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]
    .filter((k) => !!String(env?.[k] || "").trim());
  let health = { skipped: true, ok: false };
  if (!skipProbe) {
    health = await probeHealth(rt.port);
    const epochMismatch = health.ok && rt.valid && health.data?.migrationEpoch != null
      && Number(health.data.migrationEpoch) !== rt.epoch;
    const portMismatch = health.ok && rt.valid && health.data?.activePort != null
      && Number(health.data.activePort) !== rt.port;
    const healthOk = health.ok && !epochMismatch && !portMismatch;
    checks.push({
      id: "loopback-health",
      status: healthOk ? "ok" : "fail",
      detail: healthOk
        ? `http://127.0.0.1:${rt.port}/health OK (直连禁代理${proxyEnvSet.length ? `, 已绕过 ${proxyEnvSet.join("/")}` : ""}, uptime=${Math.round((health.data?.uptimeMs || 0) / 1000)}s, wallpaper=${health.data?.wallpaper?.enabled === false ? "off" : "on"})`
        : (epochMismatch || portMismatch
          ? `端点公告不一致：runtime.json(port=${rt.port}, epoch=${rt.epoch}) vs /health(port=${health.data?.activePort}, epoch=${health.data?.migrationEpoch})`
          : `http://127.0.0.1:${rt.port}/health 不可达（${health.error || `HTTP ${health.statusCode}`}）`),
      data: {
        url: `http://127.0.0.1:${rt.port}/health`,
        bypassedProxyEnv: proxyEnvSet,
        ok: healthOk,
        statusCode: health.statusCode || 0,
        activePort: health.data?.activePort ?? null,
        migrationEpoch: health.data?.migrationEpoch ?? null,
        wallpaperEnabled: health.data?.wallpaper?.enabled ?? null,
        zstd: health.data?.zstd ?? null,
        connectorsCount: Array.isArray(health.data?.connectors) ? health.data.connectors.length : null,
      },
    });
  }

  // 4) 守护、服务与托盘/壁纸进程
  let procList = null;
  try { procList = await getProcesses(); } catch { procList = null; }
  const procs = inspectProcesses(root, procList, { plat, runtimePid: rt.pid });
  const procStatus = procs.staleStopSentinel ? "warn" : ((procs.server.length > 0 || health.ok) ? "ok" : "warn");
  checks.push({
    id: "processes",
    status: procStatus,
    detail: `server=${procs.server.length} · supervisor=${procs.supervisor.length} · tray=${procs.tray.length} · wallpaper=${procs.wallpaper.length}${procs.staleStopSentinel ? " · 存在残留 data/supervisor.stop" : ""}`,
    data: procs,
  });

  // 5) 已装客户端路径与绑定检查
  let bindings = {};
  const agentsFile = join(root, "config", "agents.json");
  if (existsSync(agentsFile)) {
    try { bindings = JSON.parse(readFileSync(agentsFile, "utf8")) || {}; } catch { bindings = {}; }
  }
  const installedMap = detectInstalled({ plat, env, processList: procList, bindings });
  const installedSources = Object.entries(installedMap).filter(([, v]) => v).map(([k]) => k);
  const enabledSources = Object.entries(bindings).filter(([, b]) => b?.enabled === true).map(([k]) => k);
  const missingCustomPaths = [];
  for (const [src, b] of Object.entries(bindings)) {
    const p = String(b?.path || "").trim();
    if (p && !existsSync(p)) missingCustomPaths.push({ source: src, path: redactSensitive(p) });
  }
  checks.push({
    id: "clients",
    status: missingCustomPaths.length > 0 ? "warn" : "ok",
    detail: `已检测到 ${installedSources.length}/${Object.keys(VENDOR_PRESETS).length} 个客户端，已启用 ${enabledSources.length} 个${missingCustomPaths.length ? `，${missingCustomPaths.length} 个自定义路径不存在` : ""}`,
    data: {
      installed: installedSources,
      enabled: enabledSources,
      missingCustomPaths,
      tokenFilePresent: existsSync(join(root, "data", ".token")),
    },
  });

  // 6) 日志尾部异常（严格脱敏）
  const logs = inspectLogsTail(root);
  checks.push({
    id: "logs-tail",
    status: logs.anomalies.length > 0 ? "warn" : "ok",
    detail: logs.files.length === 0
      ? "尚未生成 logs/server.log 或 logs/supervisor.log"
      : `扫描 ${logs.files.length} 个日志文件，发现 ${logs.anomalies.length} 条尾部异常`,
    data: logs,
  });

  const hasFail = checks.some((c) => c.status === "fail");
  const hasWarn = checks.some((c) => c.status === "warn");
  return {
    ok: !hasFail,
    overall: hasFail ? "fail" : (hasWarn ? "warn" : "ok"),
    root,
    platform: plat,
    checkedAt: new Date().toISOString(),
    checks,
  };
}

export function formatDoctorReport(report) {
  const badge = { ok: "[PASS]", warn: "[WARN]", fail: "[FAIL]" };
  const lines = [
    `Thinking Desktop Doctor (${report.platform}) — ${report.overall.toUpperCase()}`,
    `Root: ${report.root}`,
    "",
  ];
  for (const c of report.checks) {
    lines.push(`${badge[c.status] || "[INFO]"} ${c.id}: ${redactSensitive(c.detail)}`);
    if (c.id === "clients" && c.data?.installed?.length) {
      lines.push(`       installed: ${c.data.installed.join(", ")}`);
    }
    if (c.id === "clients" && c.data?.missingCustomPaths?.length) {
      for (const m of c.data.missingCustomPaths) {
        lines.push(`       missing path [${m.source}]: ${m.path}`);
      }
    }
    if (c.id === "logs-tail" && c.data?.anomalies?.length) {
      for (const a of c.data.anomalies.slice(-5)) {
        lines.push(`       ${a.file}: ${a.line}`);
      }
    }
  }
  return lines.join("\n");
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === metaUrl;
  }
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  let root = DEFAULT_ROOT;
  let asJson = false;
  let skipProbe = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") asJson = true;
    else if (argv[i] === "--no-probe") skipProbe = true;
    else if (argv[i] === "--root" && argv[i + 1]) root = resolve(argv[++i]);
  }
  const report = await runDoctor({ root, skipProbe });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatDoctorReport(report));
  }
  process.exit(report.ok ? 0 : 1);
}
