#!/usr/bin/env bash
# Offline regression tests for macOS. Install web dependencies first.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p build
work="$(mktemp -d "$PWD/build/tests.XXXXXX")"
trap 'rm -rf "$work"' EXIT
target="$(uname -m)-apple-macos13.0"
export CLANG_MODULE_CACHE_PATH="$PWD/build/swift-cache"

npm --prefix web run build
python3 -B web/tests/test_ssh_files.py

run_suite() {
  local suite="$1"
  shift
  echo "==> $suite"
  swiftc -target "$target" "$@" "web/tests/$suite.swift" -o "$work/$suite"
  "$work/$suite"
}

run_suite HistoryRunner macos/Sources/[[:upper:]]*.swift
run_suite UpdateValidationTests macos/Sources/{UpdateManager,LocalFileStore,ImageAssetStore}.swift
run_suite LatexToOmmlTests macos/Sources/LatexToOmml.swift
run_suite LocalFileStoreTests macos/Sources/{LocalFileStore,ImageAssetStore}.swift
run_suite VersionStoreTests macos/Sources/{SessionStore,VersionStore}.swift
run_suite RemoteVersionStoreTests macos/Sources/{SessionStore,VersionStore,RemoteVersionStore,SSHManager}.swift
run_suite SSHIdentityTests macos/Sources/{SSHManager,RemoteVersionStore}.swift
for suite in ExportDestinationTests DocxExporterTests PdfExporterTests VersionRunner WindowCloseRunner SafetyRunner; do
  run_suite "$suite" macos/Sources/[[:upper:]]*.swift
done
"$work/SafetyRunner" --ssh
"$work/SafetyRunner" --policy
"$work/SafetyRunner" --images
"$work/SafetyRunner" --interaction
