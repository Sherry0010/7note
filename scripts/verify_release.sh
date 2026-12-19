#!/usr/bin/env bash
# Verify the same assets before uploading and after downloading the draft.
set -euo pipefail
cd "$1"
tag="$2"
archive="7note-$tag-arm64-update.zip"
dmg="7note-$tag-arm64.dmg"
shasum -a 256 -c SHA256SUMS.txt
cmp "$dmg" 7note-arm64.dmg
swift - "$tag" "$archive" <<'SWIFT'
import CryptoKit
import Foundation
let tag = CommandLine.arguments[1], name = CommandLine.arguments[2]
let data = try Data(contentsOf: URL(fileURLWithPath: "latest.json"))
let feed = try JSONDecoder().decode([String:String].self, from: data)
let archive = try Data(contentsOf: URL(fileURLWithPath: name))
let digest = SHA256.hash(data: archive).map { String(format: "%02x", $0) }.joined()
let base = "https://github.com/Sherry0010/7note/releases"
guard let raw = feed["url"], let url = URL(string: raw),
      raw.removingPercentEncoding == "\(base)/download/\(tag)/\(name)",
      feed["htmlUrl"] == "\(base)/tag/\(tag)", feed["version"] == String(tag.dropFirst()),
      feed["sha256"] == digest,
      !raw.lowercased().contains(".zip"), url.pathExtension == "zip", url.lastPathComponent == name
else { fatalError("Update feed does not match this release or old-client compatibility rules") }
SWIFT

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
ditto -xk "$archive" "$work/zip"
hdiutil verify -quiet "$dmg"
mkdir "$work/dmg"
hdiutil attach -quiet -nobrowse -readonly -noautoopen -mountpoint "$work/dmg" "$dmg"
trap 'hdiutil detach -quiet "$work/dmg" && rm -rf "$work"' EXIT
app="$work/zip/7note.app"
diff -qr "$app" "$work/dmg/7note.app"
test "$(readlink "$work/dmg/Applications")" = /Applications
test "$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")" = com.youngzhi.7note
test "v$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")" = "$tag"
test "$(lipo -archs "$app/Contents/MacOS/7note")" = arm64
test -s "$app/Contents/Resources/web/index.html"
codesign --verify --deep --strict "$app"
codesign --verify --deep --strict "$work/dmg/7note.app"
echo "Verified $tag feed, hashes, app identity and matching signed arm64 apps."
