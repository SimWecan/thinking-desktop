/**
 * win/server-main.mjs — Windows 服务受管入口
 *
 * 职责：
 *  1) 统一包装 console 输出与 uncaughtException / unhandledRejection 落盘至 logs/server.log
 *  2) 按 10MB（默认 10 * 1024 * 1024 字节）滚动轮转 logs/server.log（保留历史备份，避免磁盘无限增长）
 *  3) 吞掉无控制台宿主下原始 stdout/stderr 可能抛出的 EPIPE，避免后台运行期意外崩溃
 *  4) 启动服务端并在日志中明确记录启动端口与端口回退/迁移原因
 */
import { appendFileSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { format } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_BACKUPS = 3;

function formatErrorDetail(err) {
  if (err instanceof Error) {
    const code = err.code ? ` [code=${err.code}]` : "";
    return `${err.stack || err.message}${code}`;
  }
  return format(err);
}

/**
 * 创建同步落盘且支持按字节阈值滚动轮转的日志写入器。
 * 默认路径：<root>/logs/server.log，阈值 10MB，保留 3 份备份（server.log.1 ~ .3）。
 */
export function createRotatingLogWriter({
  logPath,
  maxBytes = DEFAULT_MAX_LOG_BYTES,
  maxBackups = DEFAULT_MAX_BACKUPS,
  now = () => new Date(),
}) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_LOG_BYTES;
  const backups = Number.isInteger(maxBackups) && maxBackups >= 1 ? maxBackups : DEFAULT_MAX_BACKUPS;
  mkdirSync(dirname(logPath), { recursive: true });

  function currentSize() {
    try {
      return statSync(logPath).size;
    } catch {
      return 0;
    }
  }

  function rotate() {
    try {
      const oldest = `${logPath}.${backups}`;
      if (existsSync(oldest)) rmSync(oldest, { force: true });
      for (let i = backups - 1; i >= 1; i--) {
        const src = `${logPath}.${i}`;
        const dst = `${logPath}.${i + 1}`;
        if (existsSync(src)) renameSync(src, dst);
      }
      if (existsSync(logPath)) renameSync(logPath, `${logPath}.1`);
      return true;
    } catch {
      return false;
    }
  }

  function write(level, message) {
    const ts = now().toISOString();
    const text = String(message ?? "").replace(/\r?\n$/, "");
    const line = `[${ts}] [${level}] ${text}\n`;
    const byteLen = Buffer.byteLength(line, "utf8");
    const size = currentSize();
    if (size > 0 && size + byteLen > limit) {
      rotate();
    }
    try {
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, line, "utf8");
    } catch {
      // 写日志失败不得反过来击穿业务进程
    }
  }

  return { logPath, maxBytes: limit, maxBackups: backups, write, rotate };
}

/**
 * 接管 console.* 与进程未捕获异常钩子，返回 restore() 方便测试清理。
 */
export function installServerLogging({
  root,
  logPath = join(root, "logs", "server.log"),
  maxBytes = DEFAULT_MAX_LOG_BYTES,
  maxBackups = DEFAULT_MAX_BACKUPS,
  consoleTarget = console,
  processTarget = process,
  onUncaught = () => processTarget.exit(1),
  now = () => new Date(),
}) {
  const writer = createRotatingLogWriter({ logPath, maxBytes, maxBackups, now });

  const originals = {
    log: consoleTarget.log.bind(consoleTarget),
    info: consoleTarget.info.bind(consoleTarget),
    warn: consoleTarget.warn.bind(consoleTarget),
    error: consoleTarget.error.bind(consoleTarget),
  };

  function wrap(level, orig) {
    return (...args) => {
      writer.write(level, format(...args));
      try {
        orig(...args);
      } catch {
        // 无控制台窗口（CreateNoWindow=true）下 stdout/stderr 可能不可写或触发 EPIPE
      }
    };
  }

  consoleTarget.log = wrap("INFO", originals.log);
  consoleTarget.info = wrap("INFO", originals.info);
  consoleTarget.warn = wrap("WARN", originals.warn);
  consoleTarget.error = wrap("ERROR", originals.error);

  const handleUncaughtException = (err) => {
    writer.write("ERROR", `[uncaughtException] ${formatErrorDetail(err)}`);
    try {
      originals.error("[uncaughtException]", err);
    } catch {}
    onUncaught(err);
  };

  const handleUnhandledRejection = (reason) => {
    writer.write("ERROR", `[unhandledRejection] ${formatErrorDetail(reason)}`);
    try {
      originals.error("[unhandledRejection]", reason);
    } catch {}
  };

  processTarget.on("uncaughtException", handleUncaughtException);
  processTarget.on("unhandledRejection", handleUnhandledRejection);

  function restore() {
    consoleTarget.log = originals.log;
    consoleTarget.info = originals.info;
    consoleTarget.warn = originals.warn;
    consoleTarget.error = originals.error;
    processTarget.off("uncaughtException", handleUncaughtException);
    processTarget.off("unhandledRejection", handleUnhandledRejection);
  }

  return { writer, restore };
}

export async function runServerMain({
  root = join(dirname(fileURLToPath(import.meta.url)), ".."),
  preferredPort,
  boot,
  maxBytes = DEFAULT_MAX_LOG_BYTES,
  maxBackups = DEFAULT_MAX_BACKUPS,
  consoleTarget = console,
  processTarget = process,
  onUncaught = () => processTarget.exit(1),
} = {}) {
  const logging = installServerLogging({
    root,
    maxBytes,
    maxBackups,
    consoleTarget,
    processTarget,
    onUncaught,
  });

  const bootFn = boot ?? (await import("../server/index.mjs")).bootServer;
  logging.writer.write("INFO", `[server-main] starting Thinking Desktop server (pid=${processTarget.pid}, root=${root})`);

  try {
    const runtime = await bootFn({ root, preferredPort });
    const reasonTag = runtime?.fallbackReason ? `, fallbackReason=${runtime.fallbackReason}` : "";
    logging.writer.write(
      "INFO",
      `[server-main] server ready on 127.0.0.1:${runtime?.activePort} (preferred=${runtime?.preferredPort}${reasonTag})`,
    );
    return { runtime, logging };
  } catch (err) {
    logging.writer.write("ERROR", `[server-main] startup failed: ${formatErrorDetail(err)}`);
    throw err;
  }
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
  runServerMain().catch(() => {
    process.exit(1);
  });
}
