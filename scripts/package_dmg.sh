#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="7note"
BUILD_DIR="$ROOT/build"
APP_BUNDLE="$BUILD_DIR/Products.noindex/$APP_NAME.app"
CONTENTS="$APP_BUNDLE/Contents"
VERSION="$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$ROOT/macos/Info.plist")"
DMG_PATH="$BUILD_DIR/${APP_NAME}-v${VERSION}-arm64.dmg"
STAGE_DIR="$BUILD_DIR/Products.noindex/dmg-stage"

BUILD_ARCH=arm64 "$ROOT/scripts/build.sh"
if [[ "$(lipo -archs "$CONTENTS/MacOS/$APP_NAME")" != arm64 ]]; then
  echo "Expected an arm64-only app" >&2
  exit 1
fi

echo "==> Creating arm64 ZIP archive (for in-app auto-update)..."
ZIP_PATH="$BUILD_DIR/${APP_NAME}-v${VERSION}-arm64-update.zip"
rm -f "$ZIP_PATH"
ditto -c -k --sequesterRsrc --keepParent "$APP_BUNDLE" "$ZIP_PATH"
ZIP_SHA256="$(shasum -a 256 "$ZIP_PATH" | awk '{print $1}')"

echo "==> Creating compressed DMG installer..."
rm -rf "$STAGE_DIR" "$DMG_PATH"
mkdir -p "$STAGE_DIR"
cp -R "$APP_BUNDLE" "$STAGE_DIR/"
ln -s /Applications "$STAGE_DIR/Applications"

cat > "$STAGE_DIR/首次打开说明.txt" <<EOF
7note v${VERSION} 安装说明（macOS 13 及以上，仅适用于 Apple Silicon Mac）

1. 升级前请先保存所有修改，尤其是 SSH 文档，并退出旧版。
2. 将 7note.app 拖入 Applications（应用程序）文件夹。升级时选择「替换」，随后推出安装镜像，从「应用程序」启动。
3. 此版本使用临时签名，未经 Apple 公证。如果 macOS 提示无法验证开发者，请先核对发布页中的 SHA-256。
   确认下载来源可信后，可在「系统设置 → 隐私与安全性」中为 7note 选择「仍要打开」。
   https://github.com/Sherry0010/7note/releases/tag/v${VERSION}
EOF

hdiutil create \
  -volname "7note v${VERSION}" \
  -srcfolder "$STAGE_DIR" \
  -ov \
  -format UDZO \
  "$DMG_PATH" >/dev/null

rm -rf "$STAGE_DIR"

echo ""
echo "Apple Silicon ZIP ready: $ZIP_PATH"
echo "ZIP SHA-256: $ZIP_SHA256"
echo "Apple Silicon DMG ready: $DMG_PATH"
lipo -info "$APP_BUNDLE/Contents/MacOS/$APP_NAME"
ls -lh "$ZIP_PATH" "$DMG_PATH"
python3 "$ROOT/scripts/release_metadata.py"
