// A signed test bundle and a fake launcher exercise updates without running an installer.
import Foundation

@main
struct UpdateValidationTests {
    static func main() throws {
        let fm = FileManager.default, manager = UpdateManager.shared
        let root = fm.temporaryDirectory.appendingPathComponent("7note-update-" + UUID().uuidString)
        try fm.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: root) }
        var checks = 0
        func check(_ ok: Bool, _ reason: String) {
            if !ok { print("Failed: " + reason); exit(1) }
            checks += 1
        }
        func run(_ path: String, _ args: [String]) throws -> Int32 {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: path)
            process.arguments = args
            try process.run()
            process.waitUntilExit()
            return process.terminationStatus
        }
        let app = root.appendingPathComponent("Sample.app")
        let contents = app.appendingPathComponent("Contents")
        let exe = contents.appendingPathComponent("MacOS/7note")
        let entry = contents.appendingPathComponent("Resources/web/index.html")
        let identifier = "test.7note.update"
        let version = "99.8.7"
        let info = ["CFBundleIdentifier": identifier, "CFBundleShortVersionString": version,
                    "CFBundleExecutable":"7note", "CFBundlePackageType":"APPL", "CFBundleVersion":"3"]
        try fm.createDirectory(at: exe.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fm.createDirectory(at: entry.deletingLastPathComponent(), withIntermediateDirectories: true)
        try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
            .write(to: contents.appendingPathComponent("Info.plist"))
        func accepted(_ candidate: String = "99.8.7") -> Bool {
            manager.validApplication(app, identifier: identifier, version: candidate)
        }
        check(!accepted(), "metadata-only directory")
        try Data("<html>test</html>".utf8).write(to: entry)
        try Data("not a binary".utf8).write(to: exe)
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: exe.path)
        check(!accepted(), "invalid executable")
        try fm.removeItem(at: exe)
        let binary = Bundle.main.executableURL!
        try fm.createSymbolicLink(at: exe, withDestinationURL: binary)
        check(!accepted(), "executable symlink")
        try fm.removeItem(at: exe)
        let fixture = root.appendingPathComponent("test.c")
        try Data("int main(void) { return 0; }".utf8).write(to: fixture)
        check(try run("/usr/bin/clang", ["-arch","x86_64",fixture.path,"-o",exe.path]) == 0, "make Intel-only fixture")
        check(try run("/usr/bin/codesign", ["--force","--sign","-",app.path]) == 0, "seal Intel-only fixture")
        check(!accepted(), "reject a signed Intel-only app")
        try fm.removeItem(at: exe)
        try fm.copyItem(at: binary, to: exe)
        check(!accepted(), "unsealed app bundle")
        check(try run("/usr/bin/codesign", ["--force","--sign","-",app.path]) == 0, "sign temporary test bundle")
        check(accepted(), "signed native test bundle")
        let apps = root.appendingPathComponent("Applications")
        let installed = apps.appendingPathComponent("7note.app")
        let products = root.appendingPathComponent("Products.noindex/7note.app")
        try fm.createDirectory(at: apps, withIntermediateDirectories: true)
        try fm.createDirectory(at: products.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fm.copyItem(at: app, to: products)
        func updatable(_ url: URL) -> Bool {
            UpdateManager.canReplace(url, identifier: identifier, applications: [apps])
        }
        check(updatable(app) && !updatable(products), "standalone writable install vs build product")
        try fm.copyItem(at: app, to: installed)
        check(updatable(installed) && !updatable(app), "update the installed copy, never the duplicate")
        check(UpdateManager.canReplace(app, identifier: "other.id", applications: [apps]),
              "unrelated install does not redirect the updater")
        let package = "7note-v99.8.7-arm64-update.zip"
        let download = UpdateManager.githubReleasesPage + "/download/v99.8.7/" + package
        let sha = String(repeating: "ab", count: 32)
        func fallback(_ digest: String, url: String = "", draft: Bool = false) -> [String: Any]? {
            manager.releaseInfo(["tag_name":"v99.8.7", "draft":draft, "prerelease":false,
                                 "assets":[["state":"uploaded", "name":package, "digest":digest,
                                            "browser_download_url":url.isEmpty ? download : url]]])
        }
        let verified = fallback("sha256:" + sha)
        check(verified?["canAutoInstall"] as? Bool == true && verified?["sha256"] as? String == sha &&
              verified?["downloadUrl"] as? String == download, "GitHub asset digest enables direct fallback")
        check(fallback("sha256:") == nil && fallback("sha1:" + sha) == nil &&
              fallback("sha256:" + sha, url: "https://example.invalid/package.zip") == nil &&
              fallback("sha256:" + sha, draft: true) == nil, "refuse unsigned, unrelated or draft fallback")
        check(!accepted("99.8.8") && !accepted("") && !accepted("99.8.7junk"), "version differs from release")
        check(!manager.validApplication(app, identifier: "other", version: version), "wrong application")
        try fm.setAttributes([.posixPermissions: 0o644], ofItemAtPath: exe.path)
        check(!accepted(), "missing execution permission")
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: exe.path)
        try Data("tampered".utf8).write(to: entry)
        check(!accepted(), "changed signed resource")
        try fm.removeItem(at: entry)
        check(!accepted(), "missing web app")
        let marker = root.appendingPathComponent("ready")
        UpdateManager.confirmLaunch(arguments: ["test","--7note-update","../bad"])
        check(!fm.fileExists(atPath: marker.path), "unrelated launch")
        UpdateManager.confirmLaunch(arguments: ["test","--7note-update",String(root.lastPathComponent.dropFirst("7note-update-".count))])
        check(fm.fileExists(atPath: marker.path), "editor ready acknowledgement")

        for mode in ["started","failed","timeout","interrupted","replaced","newStage","beforeExit","beforeMove","duringMove","newExecutable","targetSymlink"] {
            let dir = root.appendingPathComponent("fixture '\(mode)")
            let stage = dir.appendingPathComponent("7note-update-" + UUID().uuidString)
            let target = dir.appendingPathComponent("Test.app")
            let update = stage.appendingPathComponent("Test.app")
            try fm.createDirectory(at: stage, withIntermediateDirectories: true)
            let old = Data("original".utf8), new = Data("replacement".utf8)
            try fm.createDirectory(at: target, withIntermediateDirectories: false)
            try fm.createDirectory(at: update, withIntermediateDirectories: false)
            try old.write(to: target.appendingPathComponent("bundle"))
            try new.write(to: update.appendingPathComponent("bundle"))
            let program = target.appendingPathComponent("Contents/MacOS/7note")
            try fm.createDirectory(at: program.deletingLastPathComponent(), withIntermediateDirectories: true)
            try old.write(to: program)
            let script = manager.installScript(target: UpdateManager.InstallTarget(target)!, newApp: update, stage: stage, pid: 99999999)
            let previous = dir.appendingPathComponent("Former.app")
            let unrelated = Data("installed by user".utf8)
            if mode == "beforeExit" || mode == "targetSymlink" {
                try fm.moveItem(at: target, to: previous)
                if mode == "targetSymlink" {
                    try fm.createSymbolicLink(at: target, withDestinationURL: previous)
                } else {
                    try fm.createDirectory(at: target, withIntermediateDirectories: false)
                    try unrelated.write(to: target.appendingPathComponent("bundle"))
                }
            } else if mode == "newExecutable" {
                try unrelated.write(to: program, options: .atomic)
            }
            let body = """
            mv() {
                if [ "\(mode)" = interrupted ] && [ "$1" = "$NEWAPP" ]; then
                    mkdir "$2"
                    return 1
                fi
                if { [ "\(mode)" = beforeMove ] && [ "$1" = "$NEWAPP" ]; } ||
                   { [ "\(mode)" = duringMove ] && [ "$1" = "$TARGET" ]; }; then
                    /bin/mv "$TARGET" "$TARGET.previous" && mkdir "$TARGET" && printf 'installed by user' > "$TARGET/bundle" || exit 93
                fi
                /bin/mv "$@"
            }
            open() {
                case "\(mode)" in
                    beforeExit|beforeMove|duringMove|newExecutable|targetSymlink) touch "$STAGE/started" "$STAGE/ready" ;;
                    started) test -f "$BACKUP/bundle" && test "$4" = "--7note-update" && test "$5" = "\(String(stage.lastPathComponent.dropFirst("7note-update-".count)))" || exit 90; touch "$STAGE/ready" ;;
                    failed) return 1 ;;
                    newStage) mv "$STAGE" "$STAGE.saved" && mkdir "$STAGE" && touch "$STAGE/user-file" "$STAGE/ready" || exit 92 ;;
                    replaced) mv "$BACKUP" "$STAGE/saved" && mkdir "$BACKUP" && touch "$BACKUP/user-file" "$STAGE/ready" || exit 91 ;;
                esac
                return 0
            }
            sleep() { :; }
            """ + "\n" + script
            let status = try run("/bin/sh", ["-c",body])
            let result = try? Data(contentsOf: target.appendingPathComponent("bundle"))
            let backups = try fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
                .filter { $0.lastPathComponent.hasPrefix(".7note-update.") }
            check(backups.allSatisfy { backup in
                (try? fm.contentsOfDirectory(atPath: backup.path).allSatisfy { !$0.hasSuffix(".app") }) == true
            }, "no second app exposed after " + mode)
            switch mode {
            case "beforeExit", "beforeMove", "duringMove", "newExecutable", "targetSymlink":
                check(status != 0 && !fm.fileExists(atPath: stage.appendingPathComponent("started").path),
                      "stop before launching a changed installation " + mode)
                if mode == "newExecutable" {
                    check(try Data(contentsOf: program) == unrelated, "preserve a new program inside the same folder")
                } else if mode == "targetSymlink" {
                    check(try fm.destinationOfSymbolicLink(atPath:target.path) == previous.path, "never replace a new symlink")
                } else {
                    check(result == unrelated, "preserve a replacement at the install path " + mode)
                }
            case "started":
                check(status == 0 && result == new && backups.isEmpty && !fm.fileExists(atPath: stage.path), "clean up after ready")
            case "failed":
                check(status != 0 && result == old && backups.isEmpty, "restore old application if open fails")
            case "interrupted":
                check(status != 0 && result == old, "partial cross-volume copy leaves original in place")
            case "newStage":
                check(status != 0 && backups.count == 1 && fm.fileExists(atPath: stage.appendingPathComponent("user-file").path),
                      "ignore acknowledgement inside a replaced staging directory")
            case "replaced":
                check(status != 0 && backups.count == 1 && fm.fileExists(atPath: backups[0].appendingPathComponent("previous/user-file").path)
                      && (try? Data(contentsOf: stage.appendingPathComponent("saved/bundle"))) == old, "keep unrelated replacement and original")
            case "timeout":
                check(status != 0 && backups.count == 1 && (try? Data(contentsOf: backups[0].appendingPathComponent("previous/bundle"))) == old,
                      "retain the full original on startup timeout without registering a second app")
            default: fatalError("Unhandled test mode " + mode)
            }
        }
        print("\(checks) update package and launch checks passed")
    }
}
