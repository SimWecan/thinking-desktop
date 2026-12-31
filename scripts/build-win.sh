#!/bin/bash
# 跨平台 Windows 安装包构建入口：
# - 默认调用 scripts/build-win.mjs 构建确定性纯源码包（跨 macOS/Windows 字节级一致）
# - 传入 --prebuilt-dir <dir> 或环境变量 TD_WIN_PREBUILT_DIR=<dir> 时，保留全部 C# 源码审计文件，
#   并将预编译的 ThinkingDesktopWallpaper.exe 与 ThinkingDesktopTray.exe（及其自包含运行时）打入包内 win/prebuilt/，
#   产出确定性 Thinking-Desktop-<ver>-win.zip、Thinking-Desktop-win.zip 与匹配的 .sha256。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

PREBUILT_DIR="${TD_WIN_PREBUILT_DIR:-}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --prebuilt-dir)
      if [ "$#" -lt 2 ]; then
        echo "错误：--prebuilt-dir 缺少目录参数" >&2
        exit 2
      fi
      PREBUILT_DIR="$2"
      shift 2
      ;;
    --prebuilt-dir=*)
      PREBUILT_DIR="${1#*=}"
      shift
      ;;
    *)
      shift
      ;;
  esac
done

if [ -z "$PREBUILT_DIR" ] || [ "$PREBUILT_DIR" = "none" ]; then
  exec node "$ROOT/scripts/build-win.mjs"
fi

exec node --input-type=module - "$ROOT" "$PREBUILT_DIR" <<'EOF'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const rootDir = resolve(process.argv[2]);
const prebuiltDir = resolve(process.argv[3]);
const distDir = process.env.TD_DIST_DIR ? resolve(process.env.TD_DIST_DIR) : join(rootDir, "dist");

if (!existsSync(prebuiltDir)) {
  console.error(`错误：预编译宿主目录不存在：${prebuiltDir}`);
  process.exit(1);
}

const requiredHosts = ["ThinkingDesktopWallpaper.exe", "ThinkingDesktopTray.exe"];
for (const exe of requiredHosts) {
  const full = join(prebuiltDir, exe);
  if (!existsSync(full) || !statSync(full).isFile() || statSync(full).size === 0) {
    console.error(`错误：预编译宿主缺失或为空：${full}`);
    process.exit(1);
  }
}

const buildWinMod = await import(pathToFileURL(join(rootDir, "scripts", "build-win.mjs")).href);
const version = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8")).version;
const stage = mkdtempSync(join(tmpdir(), "td-win-prebuilt-stage-"));
try {
  // 先按源码白名单组装（保留 win/ThinkingDesktopWallpaper/** 完整源码以供审计）
  buildWinMod.stageWindowsPackage(stage, rootDir);
  const prebuiltStage = join(stage, "win", "prebuilt");
  mkdirSync(prebuiltStage, { recursive: true });
  cpSync(prebuiltDir, prebuiltStage, {
    recursive: true,
    filter: (src) => {
      const name = basename(src);
      return name !== ".DS_Store" && !name.startsWith("._") && !name.endsWith(".pdb");
    },
  });
  const manifest = {
    version,
    arch: "win-x64",
    selfContained: true,
    hosts: requiredHosts,
  };
  writeFileSync(join(prebuiltStage, "prebuilt-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

  const { buffer, count } = buildWinMod.createDeterministicZip(stage);
  mkdirSync(distDir, { recursive: true });
  const outVer = join(distDir, `Thinking-Desktop-${version}-win.zip`);
  const outFixed = join(distDir, "Thinking-Desktop-win.zip");
  writeFileSync(outVer, buffer);
  writeFileSync(outFixed, buffer);
  const sha = createHash("sha256").update(buffer).digest("hex");
  writeFileSync(join(distDir, "Thinking-Desktop-win.zip.sha256"), `${sha}  Thinking-Desktop-win.zip\n`);

  console.log(`Windows 预编译双宿主包构建完成（v${version}，${count} 个文件，${buffer.length} 字节）`);
  console.log(`  ${basename(outVer)}`);
  console.log(`  ${outFixed} (+ .sha256)`);
  console.log(`  prebuilt: ${requiredHosts.join(", ")}`);
  console.log(`  sha256: ${sha}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
EOF
