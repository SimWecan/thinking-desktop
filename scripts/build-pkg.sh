#!/bin/bash
# 生成 macOS 安装包（.pkg，未签名——本机/开发分发用）
# 用法: scripts/build-pkg.sh
# 产物: dist/Thinking-Desktop-<版本>-macos.pkg
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${TD_VERSION:-$(node -p "require('$ROOT/package.json').version")}"
STAGE="$(mktemp -d "${TMPDIR:-$ROOT}/td-pkg-XXXX")"
PAYLOAD="$STAGE/payload"
SCRIPTS="$STAGE/scripts"
INSTALL_ROOT="Applications/Thinking Desktop"     # pkg 内目标路径（/ 前缀由 pkgbuild 补）
APP="Thinking Desktop Wallpaper.app"
CONSOLE_APP="Thinking Desktop.app"
OUT="$ROOT/dist/Thinking-Desktop-$VERSION-macos.pkg"

echo "==> 版本 $VERSION · 编译壁纸与控制台宿主"
"$ROOT/macos/build-wallpaper.sh"
"$ROOT/macos/build-console.sh"
"$ROOT/macos/build-axread.sh" || echo "    axread 编译失败（AX 读屏将不可用，不影响安装）"

echo "==> 组装 payload（白名单）→ /$INSTALL_ROOT"
mkdir -p "$PAYLOAD/$INSTALL_ROOT/config" "$SCRIPTS"
# 白名单组装：只打运行必需目录与文件，彻底杜绝 GIF/宣传片/本机配置误入安装包
for d in server connectors web macos docs scripts test bin tools; do
  [ -d "$ROOT/$d" ] && rsync -a --exclude '.DS_Store' --exclude '._*' --exclude 'superpowers' "$ROOT/$d" "$PAYLOAD/$INSTALL_ROOT/"
done
for f in package.json README.md AI_SETUP.md RELEASE.md LICENSE; do
  [ -f "$ROOT/$f" ] && cp "$ROOT/$f" "$PAYLOAD/$INSTALL_ROOT/"
done
[ -f "$ROOT/config/ui.example.json" ] && cp "$ROOT/config/ui.example.json" "$PAYLOAD/$INSTALL_ROOT/config/ui.example.json"
# 已编译的宿主 App 放项目目录内（install 脚本按相对路径引用）
cp -R "$ROOT/$APP" "$PAYLOAD/$INSTALL_ROOT/$APP"
cp -R "$ROOT/$CONSOLE_APP" "$PAYLOAD/$INSTALL_ROOT/$CONSOLE_APP"
mkdir -p "$PAYLOAD/$INSTALL_ROOT/logs" "$PAYLOAD/$INSTALL_ROOT/data"
touch "$PAYLOAD/$INSTALL_ROOT/data/.gitkeep" "$PAYLOAD/$INSTALL_ROOT/logs/.gitkeep"

cat > "$SCRIPTS/postinstall" <<'EOS'
#!/bin/bash
# 安装后：把项目属主交给控制台用户，写入 LaunchAgents 并启动服务
set -e
ROOT="/Applications/Thinking Desktop"
LABEL="com.simwecan.thinking-desktop"
WALL_LABEL="com.simwecan.thinking-desktop-wallpaper"
USER_NAME="$(stat -f %Su /dev/console)"
USER_UID="$(id -u "$USER_NAME")"

# 兼容 Apple Silicon (/opt/homebrew/bin/node) 与 Intel (/usr/local/bin/node)
NODE_BIN=""
for cand in /opt/homebrew/bin/node /usr/local/bin/node "$(PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin command -v node 2>/dev/null || true)"; do
  if [ -n "$cand" ] && [ -x "$cand" ]; then NODE_BIN="$cand"; break; fi
done
NODE_BIN="${NODE_BIN:-/opt/homebrew/bin/node}"

chown -R "$USER_NAME":staff "$ROOT"

mkdir -p "/Users/$USER_NAME/Library/LaunchAgents"
sed -e "s|__ROOT__|$ROOT|g" -e "s|/opt/homebrew/bin/node|$NODE_BIN|g" "$ROOT/macos/$LABEL.plist" > "/Users/$USER_NAME/Library/LaunchAgents/$LABEL.plist"
sed -e "s|__ROOT__|$ROOT|g" -e "s|/opt/homebrew/bin/node|$NODE_BIN|g" "$ROOT/macos/$WALL_LABEL.plist" > "/Users/$USER_NAME/Library/LaunchAgents/$WALL_LABEL.plist"
chown "$USER_NAME":staff "/Users/$USER_NAME/Library/LaunchAgents/"*.plist

launchctl asuser "$USER_UID" launchctl bootout "gui/$USER_UID/$LABEL" 2>/dev/null || true
launchctl asuser "$USER_UID" launchctl bootout "gui/$USER_UID/$WALL_LABEL" 2>/dev/null || true
launchctl asuser "$USER_UID" launchctl bootstrap "gui/$USER_UID" "/Users/$USER_NAME/Library/LaunchAgents/$LABEL.plist"
launchctl asuser "$USER_UID" launchctl bootstrap "gui/$USER_UID" "/Users/$USER_NAME/Library/LaunchAgents/$WALL_LABEL.plist"
launchctl asuser "$USER_UID" launchctl kickstart -k "gui/$USER_UID/$LABEL"
launchctl asuser "$USER_UID" launchctl kickstart -k "gui/$USER_UID/$WALL_LABEL"
echo "Thinking Desktop 已安装并启动：http://127.0.0.1:7799/console"
EOS
chmod +x "$SCRIPTS/postinstall"

mkdir -p "$ROOT/dist"
rm -f "$OUT" "$OUT.sha256"
echo "==> pkgbuild → $OUT"
pkgbuild --root "$PAYLOAD" \
  --scripts "$SCRIPTS" \
  --identifier com.simwecan.thinking-desktop \
  --version "$VERSION" \
  --ownership recommended \
  --install-location / \
  "$OUT"
( cd "$ROOT/dist" && shasum -a 256 "$(basename "$OUT")" > "$(basename "$OUT").sha256" )
rm -rf "$STAGE"
ls -lh "$OUT" "$OUT.sha256"
echo "完成。安装: 双击 pkg（未签名，或 sudo installer -pkg \"$OUT\" -target /）"
