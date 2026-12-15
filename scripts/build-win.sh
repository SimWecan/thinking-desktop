#!/bin/bash
# 生成 Windows 源码安装包（zip）：项目运行所需子集 + install.ps1 + Inno 脚本
# 用法: scripts/build-win.sh
# 产物: dist/Thinking-Desktop-<版本>-win.zip
# 真机安装: 解压 → powershell -NoProfile -ExecutionPolicy Bypass -File win\install.ps1
# Setup.exe: 把 zip 内容放进 dist-src/ 后在 Windows 上 iscc win\installer.iss
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${TD_VERSION:-$(node -p "require('$ROOT/package.json').version")}"
STAGE="$(mktemp -d "${TMPDIR:-$ROOT}/td-win-XXXX")"
OUT="$ROOT/dist/Thinking-Desktop-$VERSION-win.zip"

echo "==> 版本 $VERSION · 组装 Windows 源码包"
# 白名单：排除 macOS 专用 bin/axread 与用户运行配置
for d in server web config win docs scripts test connectors tools; do
  [ -d "$ROOT/$d" ] && rsync -a --exclude '.DS_Store' --exclude '._*' --exclude 'superpowers' \
    --exclude 'agents.json' --exclude 'ui.json' --exclude 'icons.json' --exclude 'pricing.json' "$ROOT/$d" "$STAGE/"
done
for f in package.json README.md AI_SETUP.md RELEASE.md LICENSE; do
  [ -f "$ROOT/$f" ] && cp "$ROOT/$f" "$STAGE/"
done
rm -f "$STAGE/scripts/build-pkg.sh" "$STAGE/scripts/build-macos-portable.sh"   # macOS 专用

mkdir -p "$ROOT/dist"
rm -f "$OUT"
# COPYFILE_DISABLE 去掉 __MACOSX 资源叉垃圾
( COPYFILE_DISABLE=1; export COPYFILE_DISABLE; cd "$STAGE" && zip -q -r "$OUT" . )
# 固定名 + 校验文件：install-online.ps1 默认拉这两个
cp "$OUT" "$ROOT/dist/Thinking-Desktop-win.zip"
( cd "$ROOT/dist" && shasum -a 256 "Thinking-Desktop-win.zip" > "Thinking-Desktop-win.zip.sha256" )
rm -rf "$STAGE"
ls -lh "$OUT" "$ROOT/dist/Thinking-Desktop-win.zip" "$ROOT/dist/Thinking-Desktop-win.zip.sha256"
echo "完成。Windows 上解压后运行: powershell -NoProfile -ExecutionPolicy Bypass -File win\\install.ps1"
