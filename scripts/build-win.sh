#!/bin/bash
# 兼容入口：实际跨平台构建逻辑已收拢到 scripts/build-win.mjs（Node 内置 zlib 写 zip，跨 macOS/Windows 字节级一致）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
exec node "$ROOT/scripts/build-win.mjs" "$@"
