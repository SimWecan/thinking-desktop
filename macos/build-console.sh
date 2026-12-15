#!/bin/bash
# 编译 macOS 控制台 App（双击启动：运行状态 / 实时日志 / 重启操作）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/Thinking Desktop.app"
BIN="$APP/Contents/MacOS/thinking-desktop-console"
SRC="$ROOT/macos/console/main.swift"

mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
if [ -x "$BIN" ] && [ "$BIN" -nt "$SRC" ]; then
  echo "console 宿主已是最新（跳过重编译）: $BIN"
else
  echo "编译 console 宿主…"
  swiftc -O -module-cache-path "${TMPDIR:-$ROOT/.verify}/swift-module-cache" "$SRC" -o "$BIN"
fi
cp "$ROOT/macos/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
cp "$ROOT/macos/console/Info.plist" "$APP/Contents/Info.plist"
cp "$ROOT/web/icon/thinking-desktop-512.png" "$APP/Contents/Resources/thinking-desktop.png"
echo "完成: $APP"
