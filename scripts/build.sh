#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="7note"
BUILD_DIR="$ROOT/build"
APP_BUNDLE="$BUILD_DIR/Products.noindex/$APP_NAME.app"
CONTENTS="$APP_BUNDLE/Contents"

echo "==> [1/4] Building web editor bundle..."
cd "$ROOT/web"
if [ ! -d "node_modules" ]; then
  npm ci --no-audit --no-fund
fi
npm run build

echo "==> [2/4] Generating AppIcon.icns..."
ICON_FILE="$ROOT/macos/AppIcon.icns"
if [ ! -f "$ICON_FILE" ] || [ "$ROOT/scripts/make_icon.swift" -nt "$ICON_FILE" ]; then
  ICONSET_DIR="$BUILD_DIR/AppIcon.iconset"
  rm -rf "$ICONSET_DIR"
  swift "$ROOT/scripts/make_icon.swift" "$ICONSET_DIR"
  iconutil -c icns "$ICONSET_DIR" -o "$ICON_FILE"
  rm -rf "$ICONSET_DIR"
fi

echo "==> [3/4] Compiling Swift macOS shell..."
rm -rf "$APP_BUNDLE"
mkdir -p "$CONTENTS/MacOS" "$CONTENTS/Resources/web"

swiftc -O -file-prefix-map "$ROOT=." -target "${BUILD_ARCH:-$(uname -m)}-apple-macos13.0" \
  -framework Cocoa \
  -framework WebKit \
  -framework UniformTypeIdentifiers \
  "$ROOT"/macos/Sources/*.swift \
  -o "$CONTENTS/MacOS/$APP_NAME"

echo "==> [4/4] Assembling & ad-hoc signing $APP_NAME.app..."
cp "$ROOT/macos/Info.plist" "$CONTENTS/Info.plist"
cp "$ICON_FILE" "$CONTENTS/Resources/AppIcon.icns"
cp "$ROOT/LICENSE" "$CONTENTS/Resources/LICENSE"
cp -R "$ROOT/web/dist/." "$CONTENTS/Resources/web/"

codesign --force --deep --sign - "$APP_BUNDLE"

codesign --verify --deep --strict "$APP_BUNDLE"

echo ""
echo "Built successfully: $APP_BUNDLE"
du -sh "$APP_BUNDLE"
