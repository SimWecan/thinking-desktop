/**
 * index.mjs — 进程入口（瘦）：解析端口与工作目录，交给组合根 app.mjs。
 * 业务逻辑一律不许进这个文件。
 */
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { start } from "./app.mjs";
import { DEFAULT_PORT, startWithPortGuard } from "./core/port-guard.mjs";

export async function bootServer({
  root = join(dirname(fileURLToPath(import.meta.url)), ".."),
  preferredPort = Number(process.env.THINKING_DESKTOP_PORT) || DEFAULT_PORT,
} = {}) {
  return startWithPortGuard(start, { root, preferredPort });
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
  await bootServer();
}
