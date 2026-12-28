#!/usr/bin/env node
/**
 * 跨平台 Windows 源码包构建（替代原依赖 rsync/zip/shasum 的 shell 实现）。
 * 在 macOS 与 Windows GitHub Actions 上产出字节级一致的可复现 zip：
 *  - 白名单目录/文件复制（排除本机私有配置、构建中间产物与测试临时目录）
 *  - Node 内置 zlib 生成标准 ZIP（正斜杠路径、UTF-8 标志、固定 DOS 时间戳）
 *  - Node crypto 生成与文件名匹配的 .sha256
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const WIN_COPY_DIRS = ["server", "web", "config", "win", "docs", "scripts", "test", "connectors", "tools"];
export const WIN_COPY_FILES = ["package.json", "README.md", "AI_SETUP.md", "RELEASE.md", "LICENSE"];
export const PRIVATE_CONFIG_NAMES = new Set(["agents.json", "ui.json", "icons.json", "pricing.json"]);
export const WIN_EXCLUDED_REL = new Set(["scripts/build-pkg.sh", "scripts/build-macos-portable.sh"]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** 是否应把仓库内相对路径 relPosix 打进 Windows 源码包 */
export function includeInWindowsPackage(relPosix) {
  if (!relPosix) return true;
  const parts = relPosix.split("/");
  const base = parts[parts.length - 1];
  if (base === ".DS_Store" || base.startsWith("._") || base === "superpowers") return false;
  if (PRIVATE_CONFIG_NAMES.has(base)) return false;
  if (WIN_EXCLUDED_REL.has(relPosix)) return false;
  // 排除 dotnet build 的中间与输出目录，源码包保持纯源码（预编译宿主单独出包）
  if (/^win\/ThinkingDesktopWallpaper\/(bin|obj)(\/|$)/.test(relPosix)) return false;
  // 排除测试运行残留的临时目录
  if (relPosix.startsWith("test/.td-") || relPosix.includes("/test/.td-")) return false;
  return true;
}

/** 白名单组装 Windows 源码包目录，返回排序后的相对文件清单 */
export function stageWindowsPackage(stageDir, rootDir = ROOT) {
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  const filter = (src) => {
    const rel = relative(rootDir, src).split(sep).join("/");
    return rel === "" ? true : includeInWindowsPackage(rel);
  };
  for (const d of WIN_COPY_DIRS) {
    const src = join(rootDir, d);
    if (!existsSync(src)) continue;
    cpSync(src, join(stageDir, d), { recursive: true, filter });
  }
  for (const f of WIN_COPY_FILES) {
    const src = join(rootDir, f);
    if (existsSync(src)) cpSync(src, join(stageDir, f));
  }
  return collectFiles(stageDir).map((f) => f.relPosix);
}

function collectFiles(dir) {
  const out = [];
  const walk = (cur) => {
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push({ full, relPosix: relative(dir, full).split(sep).join("/") });
    }
  };
  walk(dir);
  out.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));
  return out;
}

/** 用 Node 原生 zlib 写确定性标准 ZIP（deflate 压缩、UTF-8 名称、固定 2026-01-01 时间戳） */
export function createDeterministicZip(stageDir) {
  const files = collectFiles(stageDir);
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  // 2026-01-01 00:00:00 的 DOS 日期/时间编码（固定时间戳保证跨平台字节级可复现）
  const DOS_TIME = 0;
  const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const UTF8_FLAG = 0x0800;

  for (const f of files) {
    const nameBuf = Buffer.from(f.relPosix, "utf8");
    const data = readFileSync(f.full);
    const compressed = deflateRawSync(data, { level: 6 });
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed (2.0)
    local.writeUInt16LE(UTF8_FLAG, 6); // flags: UTF-8 filename
    local.writeUInt16LE(8, 8); // method: deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra length

    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central directory signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42); // local header offset

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central directory start disk
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return { buffer: Buffer.concat([...localParts, centralBuf, eocd]), count: files.length };
}

export function buildWindowsPackage({ rootDir = ROOT, distDir = process.env.TD_DIST_DIR || join(rootDir, "dist") } = {}) {
  const version = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8")).version;
  const stage = mkdtempSync(join(tmpdir(), "td-win-stage-"));
  try {
    stageWindowsPackage(stage, rootDir);
    const { buffer, count } = createDeterministicZip(stage);
    mkdirSync(distDir, { recursive: true });
    const outVer = join(distDir, `Thinking-Desktop-${version}-win.zip`);
    const outFixed = join(distDir, "Thinking-Desktop-win.zip");
    writeFileSync(outVer, buffer);
    writeFileSync(outFixed, buffer);
    const sha = createHash("sha256").update(buffer).digest("hex");
    writeFileSync(join(distDir, "Thinking-Desktop-win.zip.sha256"), `${sha}  Thinking-Desktop-win.zip\n`);
    return { version, outVer, outFixed, sha256: sha, size: buffer.length, fileCount: count };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  const r = buildWindowsPackage();
  console.log(`Windows 包构建完成（v${r.version}，${r.fileCount} 个文件，${r.size} 字节）`);
  console.log(`  ${basename(r.outVer)}`);
  console.log(`  ${r.outFixed} (+ .sha256)`);
  console.log(`  sha256: ${r.sha256}`);
}
