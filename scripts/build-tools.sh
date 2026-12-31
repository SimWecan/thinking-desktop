#!/bin/bash
# 打包 Thinking Desktop Tools 分发产物（Browser Companion Chrome/Edge 扩展 ZIP）
# 用法: bash scripts/build-tools.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${TD_VERSION:-$(node -p "require('$ROOT/package.json').version")}"
EXT_DIR="$ROOT/tools/thinking-desktop-tools/browser-extension"
OUT_VER="$ROOT/dist/Thinking-Desktop-Tools-Browser-$VERSION.zip"
OUT_FIXED="$ROOT/dist/Thinking-Desktop-Tools-Browser.zip"

mkdir -p "$EXT_DIR/icons" "$ROOT/dist"
cp "$ROOT/web/icon/thinking-desktop-64.png" "$EXT_DIR/icons/icon-64.png"
if [ -f "$ROOT/web/icon/thinking-desktop-128.png" ]; then
  cp "$ROOT/web/icon/thinking-desktop-128.png" "$EXT_DIR/icons/icon-128.png"
else
  cp "$ROOT/web/icon/thinking-desktop-512.png" "$EXT_DIR/icons/icon-128.png"
fi

rm -f "$OUT_VER" "$OUT_FIXED" "$OUT_FIXED.sha256"
( COPYFILE_DISABLE=1; export COPYFILE_DISABLE; cd "$EXT_DIR" && zip -q -r "$OUT_VER" . -x '*.DS_Store' )
( cd "$ROOT" && zip -q "$OUT_VER" LICENSE )
cp "$OUT_VER" "$OUT_FIXED"
( cd "$ROOT/dist" && shasum -a 256 "$(basename "$OUT_FIXED")" > "$(basename "$OUT_FIXED").sha256" )
ls -lh "$OUT_VER" "$OUT_FIXED" "$OUT_FIXED.sha256"
