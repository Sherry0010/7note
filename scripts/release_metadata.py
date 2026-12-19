"""Generate the release notes, update feed and checksums for an arm64 build."""

import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil

root = Path(__file__).resolve().parents[1]
out = root / "build"
info = plistlib.loads((out / "Products.noindex/7note.app/Contents/Info.plist").read_bytes())
if info["CFBundleIdentifier"] != "com.youngzhi.7note":
    raise SystemExit("Unexpected app identifier")
version = info["CFBundleShortVersionString"]
tag = "v" + version
package = json.loads((root / "web/package.json").read_text())
lock = json.loads((root / "web/package-lock.json").read_text())
if {version, info["CFBundleVersion"], package["version"], lock["version"],
        lock["packages"][""]["version"]} != {version}:
    raise SystemExit("Version mismatch between app, package and lockfile")
if os.environ.get("GITHUB_REF_TYPE") == "tag" and os.environ.get("GITHUB_REF_NAME") != tag:
    raise SystemExit(f"Expected release tag {tag}")

changelog = (root / "CHANGELOG.md").read_text(encoding="utf-8")
section = re.search(r"^## " + re.escape(version) + r" · (\d{4}-\d{2}-\d{2})\n(.*?)(?=^## |\Z)",
                    changelog, re.MULTILINE | re.DOTALL)
if not section:
    raise SystemExit(f"No changelog entry for {tag}")
date, notes = section.groups()
repo = "https://github.com/Sherry0010/7note"
dmg = out / f"7note-{tag}-arm64.dmg"
# 1.1.0 guesses the old ZIP name when the feed is unavailable. Its installer
# hangs on quit. With the feed, it opens htmlUrl if the raw URL lacks ".zip".
# 1.1.1+ read the decoded path extension and verify the actual ZIP digest.
archive = dmg.with_name(dmg.stem + "-update.zip")
download = f"{repo}/releases/download/{tag}/{archive.stem}%2Ezip"
stable = out / "7note-arm64.dmg"
shutil.copyfile(dmg, stable)


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


feed = {
    "version": version,
    "pubDate": date,
    "notes": notes.split("### English")[0].strip().replace("### ", "").replace("`", ""),
    "url": download,
    "htmlUrl": f"{repo}/releases/tag/{tag}",
    "sha256": sha256(archive),
}
latest = out / "latest.json"
latest.write_text(json.dumps(feed, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
hashes = "".join(f"{sha256(p)}  {p.name}\n" for p in (dmg, stable, archive, latest))
(out / "SHA256SUMS.txt").write_text(hashes, encoding="utf-8")
(out / "release-notes.md").write_text(
    f"**[下载 7note {tag} · Apple Silicon]({repo}/releases/download/{tag}/{dmg.name})**\n\n"
    f"{notes.strip()}\n\n"
    "### 安装与校验\n\n"
    "打开 DMG，将 `7note.app` 拖入「应用程序」。本版使用临时签名，未经 Apple 公证。"
    "若系统提示无法验证开发者，核对下载来源和校验值后，可在「系统设置 → 隐私与安全性」中选择「仍要打开」。\n\n"
    f"DMG SHA-256  `{sha256(dmg)}`\n\n"
    "带版本号的 DMG 与 `7note-arm64.dmg` 内容相同。ZIP 和 `latest.json` 用于应用内更新。"
    "完整校验值见 `SHA256SUMS.txt`。\n", encoding="utf-8")
