import Cocoa
import CryptoKit
import Security
import Foundation

/// Zero-dependency native updater backed by GitHub Releases (with optional custom mirror feed fallback).
final class UpdateManager: NSObject, URLSessionDownloadDelegate {
    static let shared = UpdateManager()

    static let githubRepo = "Sherry0010/7note"
    static let githubLatestFeedURL = "https://github.com/\(githubRepo)/releases/latest/download/latest.json"
    static let githubLatestWebURL = "https://github.com/\(githubRepo)/releases/latest"
    static let githubReleasesPage = "https://github.com/\(githubRepo)/releases"

    // Pin both the bundle and the executable before a download or the quit prompt can stall.
    struct InstallTarget: Equatable {
        let url: URL
        let directory: String
        let program: String

        init?(_ url: URL) {
            guard let bundle = try? LocalFileStamp.at(url), bundle.directory,
                  let executable = try? LocalFileStamp.at(url.appendingPathComponent("Contents/MacOS/7note")),
                  executable.regular else { return nil }
            self.url = url
            directory = bundle.identity
            program = executable.identity
        }
    }
    private let installation = InstallTarget(Bundle.main.bundleURL)

    // Update the running copy only. Never silently switch to another install.
    static func canReplace(_ app: URL, identifier: String?, applications: [URL]) -> Bool {
        guard app.pathExtension.lowercased() == "app", let identifier,
              !app.pathComponents.contains(where: { $0.hasSuffix(".noindex") || $0 == "AppTranslocation" }),
              FileManager.default.isWritableFile(atPath: app.deletingLastPathComponent().path),
              let current = InstallTarget(app) else { return false }
        for directory in applications {
            let installed = directory.appendingPathComponent("7note.app")
            if bundleInfo(installed, expected: identifier) != nil {
                return InstallTarget(installed)?.directory == current.directory
            }
        }
        return true
    }

    private var canReplaceRunningApp: Bool {
        let fm = FileManager.default
        return installation != nil && installation == InstallTarget(Bundle.main.bundleURL) &&
            Self.canReplace(Bundle.main.bundleURL, identifier: Bundle.main.bundleIdentifier,
                            applications: fm.urls(for: .applicationDirectory, in: .localDomainMask) +
                                          fm.urls(for: .applicationDirectory, in: .userDomainMask))
    }

    struct Download {
        let task: URLSessionDownloadTask
        let owner: String
        let sha256: String
        let version: String
        let progress: (Double) -> Void
        let completion: ([String: Any]) -> Void
    }
    private let lock = NSLock()
    private var current: Download?
    @MainActor private var stagedRestart: (owner: String, script: URL)?

    private lazy var downloadSession: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 30
        cfg.timeoutIntervalForResource = 300
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }()

    var currentVersion: String {
        (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "1.1.4"
    }

    // MARK: - SemVer Comparison

    func isVersion(_ remote: String, newerThan current: String) -> Bool {
        guard let r = parseVersion(remote), let c = parseVersion(current) else { return false }
        let count = max(r.count, c.count)
        for i in 0..<count {
            let rv = i < r.count ? r[i] : 0
            let cv = i < c.count ? c[i] : 0
            if rv != cv { return rv > cv }
        }
        return false
    }

    private func parseVersion(_ raw: String) -> [Int]? {
        guard raw.range(of: #"\Av?[0-9]+(?:\.[0-9]+){1,2}\z"#, options: .regularExpression) != nil else { return nil }
        let parts = raw.dropFirst(raw.hasPrefix("v") ? 1 : 0).split(separator: ".")
        let values = parts.compactMap { Int($0) }
        return values.count == parts.count ? values : nil
    }

    // MARK: - Check for Updates (Zero-Rate-Limit Chain: Custom Feed -> GitHub CDN latest.json -> GitHub Web JSON)

    private static func isHTTPS(_ url: URL?) -> Bool {
        guard let url, let host = url.host, !host.isEmpty else { return false }
        return url.scheme?.lowercased() == "https" && url.user == nil && url.password == nil
    }

    private static func package(_ raw: String?, digest: String?) -> (url: URL, sha256: String)? {
        guard let raw, let url = URL(string: raw), isHTTPS(url),
              !url.hasDirectoryPath, url.pathExtension.lowercased() == "zip",
              let digest, digest.utf8.count == 64, digest.allSatisfy({ $0.isASCII && $0.isHexDigit })
        else { return nil }
        return (url, digest.lowercased())
    }

    private static func releasePage(_ raw: String?) -> URL {
        let prefix = githubReleasesPage + "/tag/"
        if let raw, raw.hasPrefix(prefix),
           raw.dropFirst(prefix.count).range(of: #"\Av?[0-9][a-zA-Z0-9._+-]*\z"#, options: .regularExpression) != nil,
           let url = URL(string: raw) { return url }
        return URL(string: githubReleasesPage)!
    }

    func updateInfo(version: String, download: String? = nil, digest: String? = nil,
                    page: String? = nil, notes: String = "") -> [String: Any] {
        guard parseVersion(version) != nil else {
            return ["ok": false, "error": "更新版本号无效", "currentVersion": currentVersion]
        }
        let package = Self.package(download, digest: digest)
        let release = Self.releasePage(page).absoluteString
        return [
            "ok": true, "hasUpdate": isVersion(version, newerThan: currentVersion),
            "currentVersion": currentVersion, "latestVersion": version, "notes": notes,
            "downloadUrl": package?.url.absoluteString ?? release, "htmlUrl": release,
            "sha256": package?.sha256 ?? "", "canAutoInstall": package != nil,
        ]
    }

    func checkForUpdates(completion reply: @escaping ([String: Any]) -> Void) {
        func completion(_ info: [String: Any]) {
            var result = info
            if info["canAutoInstall"] as? Bool == true && !canReplaceRunningApp {
                result["canAutoInstall"] = false
                result["downloadUrl"] = info["htmlUrl"]
                result["manualReason"] = "location"
            }
            reply(result)
        }
        let customFeed = UserDefaults.standard.string(forKey: "sevenNote.customUpdateFeedURL")?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let feed = customFeed, let url = URL(string: feed), Self.isHTTPS(url) {
            fetchStaticFeed(url: url) { [weak self] result in
                if let result = result {
                    completion(result)
                } else {
                    self?.fetchGitHubCDNThenWeb(completion: completion)
                }
            }
        } else {
            fetchGitHubCDNThenWeb(completion: completion)
        }
    }

    private func fetchGitHubCDNThenWeb(completion: @escaping ([String: Any]) -> Void) {
        guard let cdnURL = URL(string: Self.githubLatestFeedURL) else {
            fetchGitHubWebLatest(completion: completion)
            return
        }
        fetchStaticFeed(url: cdnURL) { [weak self] result in
            if let result = result {
                completion(result)
            } else {
                self?.fetchGitHubRelease(completion: completion)
            }
        }
    }

    private func fetchStaticFeed(url: URL, completion: @escaping ([String: Any]?) -> Void) {
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        req.setValue("7note/\(currentVersion)", forHTTPHeaderField: "User-Agent")

        downloadSession.dataTask(with: req) { [weak self] data, response, error in
            guard let self = self,
                  error == nil,
                  let http = response as? HTTPURLResponse, Self.isHTTPS(http.url),
                  (200..<300).contains(http.statusCode),
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let version = json["version"] as? String else {
                completion(nil)
                return
            }
            let info = self.updateInfo(version: version, download: json["url"] as? String,
                                       digest: json["sha256"] as? String, page: json["htmlUrl"] as? String,
                                       notes: json["notes"] as? String ?? "")
            completion(info["ok"] as? Bool == true ? info : nil)
        }.resume()
    }

    // GitHub also publishes SHA-256 digests. A missing CDN feed need not force a manual install.
    func releaseInfo(_ json: [String: Any]) -> [String: Any]? {
        guard let tag = json["tag_name"] as? String,
              tag.range(of: #"\Av[0-9]+\.[0-9]+\.[0-9]+\z"#, options: .regularExpression) != nil,
              json["draft"] as? Bool == false, json["prerelease"] as? Bool == false,
              let assets = json["assets"] as? [[String: Any]] else { return nil }
        let version = String(tag.dropFirst())
        for name in ["7note-\(tag)-arm64-update.zip", "7note-\(tag)-arm64.zip"] {
            let url = "\(Self.githubReleasesPage)/download/\(tag)/\(name)"
            guard let asset = assets.first(where: { $0["name"] as? String == name }),
                  asset["browser_download_url"] as? String == url,
                  asset["state"] as? String == "uploaded",
                  let digest = asset["digest"] as? String, digest.hasPrefix("sha256:"),
                  Self.package(url, digest: String(digest.dropFirst(7))) != nil else { continue }
            return updateInfo(version: version, download: url, digest: String(digest.dropFirst(7)),
                              page: "\(Self.githubReleasesPage)/tag/\(tag)")
        }
        return nil
    }

    private func fetchGitHubRelease(completion: @escaping ([String: Any]) -> Void) {
        let url = URL(string: "https://api.github.com/repos/\(Self.githubRepo)/releases/latest")!
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        req.setValue("7note/\(currentVersion)", forHTTPHeaderField: "User-Agent")
        downloadSession.dataTask(with: req) { data, response, _ in
            guard let http = response as? HTTPURLResponse, http.statusCode == 200, Self.isHTTPS(http.url),
                  let data, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let info = self.releaseInfo(json) else {
                self.fetchGitHubWebLatest(completion: completion)
                return
            }
            completion(info)
        }.resume()
    }

    private func fetchGitHubWebLatest(completion: @escaping ([String: Any]) -> Void) {
        guard let url = URL(string: Self.githubLatestWebURL) else {
            completion(["ok": false, "currentVersion": currentVersion, "error": "Invalid update URL"])
            return
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("7note/\(currentVersion)", forHTTPHeaderField: "User-Agent")

        downloadSession.dataTask(with: req) { [weak self] data, response, error in
            guard let self = self else { return }
            if let error = error {
                completion(["ok": false, "currentVersion": self.currentVersion, "error": error.localizedDescription])
                return
            }
            guard let http = response as? HTTPURLResponse, Self.isHTTPS(http.url) else {
                completion(["ok": false, "currentVersion": self.currentVersion, "error": "Network error"])
                return
            }
            guard (200..<300).contains(http.statusCode),
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let tagName = json["tag_name"] as? String,
                  !tagName.isEmpty else {
                completion(["ok": false, "currentVersion": self.currentVersion, "error": "HTTP \(http.statusCode)"])
                return
            }

            let latestVersion = tagName.replacingOccurrences(of: "^[vV]", with: "", options: .regularExpression)
            // This fallback has no archive digest. Offer the release page only.
            completion(self.updateInfo(version: latestVersion, page: "\(Self.githubReleasesPage)/tag/\(tagName)"))
        }.resume()
    }

    // MARK: - Download, Verify & Install

    @MainActor func downloadAndInstall(
        owner: String,
        downloadURLString: String,
        expectedSha256: String?,
        expectedVersion: String?,
        htmlURLString: String?,
        onProgress: @escaping (Double) -> Void,
        completion: @escaping ([String: Any]) -> Void
    ) {
        // Revalidate the bridge payload even if the UI previously offered installation.
        guard let package = Self.package(downloadURLString, digest: expectedSha256),
              let expectedVersion, isVersion(expectedVersion, newerThan: currentVersion),
              canReplaceRunningApp else {
            let opened = NSWorkspace.shared.open(Self.releasePage(htmlURLString))
            completion(opened ? ["ok": true, "openedBrowser": true] : ["ok": false, "error": "无法打开发行页面"])
            return
        }

        let task = downloadSession.downloadTask(with: package.url)
        if begin(Download(task: task, owner: owner, sha256: package.sha256, version: expectedVersion, progress: onProgress, completion: completion)) {
            task.resume()
        }
    }

    @MainActor func begin(_ request: Download) -> Bool {
        let accepted = lock.withLock {
            guard current == nil, stagedRestart == nil else { return false }
            current = request
            return true
        }
        if !accepted {
            request.task.cancel()
            request.completion(["ok": false, "error": "已有更新正在进行，请等待完成或在原窗口取消"])
        }
        return accepted
    }

    // Exactly one of cancellation, failure or successful staging owns the reply.
    private func take(_ task: URLSessionTask) -> Download? {
        lock.withLock {
            guard current?.task === task else { return nil }
            defer { current = nil }
            return current
        }
    }

    @MainActor func cancelDownload(owner: String) {
        if let request = lock.withLock({ current }), request.owner == owner, let cancelled = take(request.task) {
            cancelled.task.cancel()
            cancelled.completion(["ok": false, "cancelled": true])
        }
        if stagedRestart?.owner == owner { cancelStagedRestart() }
    }

    // MARK: - URLSessionDownloadDelegate

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(Self.isHTTPS(request.url) ? request : nil)
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didWriteData bytesWritten: Int64,
        totalBytesWritten: Int64,
        totalBytesExpectedToWrite: Int64
    ) {
        guard totalBytesExpectedToWrite > 0 else { return }
        let ratio = min(1.0, max(0.0, Double(totalBytesWritten) / Double(totalBytesExpectedToWrite)))
        DispatchQueue.main.async {
            guard let request = self.lock.withLock({ self.current }), request.task === downloadTask else { return }
            request.progress(ratio)
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard let request = lock.withLock({ current }), request.task === downloadTask else { return }
        func fail(_ message: String) {
            take(downloadTask)?.completion(["ok": false, "error": message])
        }

        guard let data = try? Data(contentsOf: location, options: .mappedIfSafe) else {
            fail("无法读取下载文件")
            return
        }
        let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        guard digest == request.sha256 else {
            fail("安装包完整性校验失败 (SHA-256 不匹配)")
            return
        }
        guard let http = downloadTask.response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              Self.isHTTPS(http.url) else {
            fail("更新下载响应无效")
            return
        }

        // Stage and unzip via macOS native `ditto`
        let fm = FileManager.default
        let stageDir = fm.temporaryDirectory.appendingPathComponent("7note-update-\(UUID().uuidString)", isDirectory: true)
        var prepared = false
        defer { if !prepared { try? fm.removeItem(at: stageDir) } }
        do {
            try fm.createDirectory(at: stageDir, withIntermediateDirectories: true)
        } catch {
            fail(error.localizedDescription)
            return
        }

        let zipCopy = stageDir.appendingPathComponent("update.zip")
        let extractDir = stageDir.appendingPathComponent("extracted", isDirectory: true)
        let ditto = Process()
        ditto.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
        ditto.arguments = ["-xk", zipCopy.path, extractDir.path]
        do {
            try fm.moveItem(at: location, to: zipCopy)
            try fm.createDirectory(at: extractDir, withIntermediateDirectories: true)
            try ditto.run()
            ditto.waitUntilExit()
        } catch {
            fail("解压更新包失败：\(error.localizedDescription)")
            return
        }

        guard ditto.terminationStatus == 0 else {
            fail("解压更新包失败 (exit \(ditto.terminationStatus))")
            return
        }

        guard let newAppURL = findAppBundle(in: extractDir) else {
            fail("更新包内未找到 7note.app")
            return
        }

        guard validApplication(newAppURL, identifier: Bundle.main.bundleIdentifier, version: request.version) else {
            fail("更新包的版本、主程序、架构、资源或签名不符合要求")
            return
        }

        // Saving a draft can take minutes or cancel termination.
        guard let installation, canReplaceRunningApp else {
            fail("原应用已变更，更新已停止。请重新打开应用后再检查更新。")
            return
        }
        let scriptPath = stageDir.appendingPathComponent("apply_update.sh")
        let script = installScript(target: installation, newApp: newAppURL, stage: stageDir,
                                   pid: ProcessInfo.processInfo.processIdentifier)

        do {
            try script.write(to: scriptPath, atomically: true, encoding: .utf8)
            try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: scriptPath.path)
        } catch {
            fail("启动更新程序失败：\(error.localizedDescription)")
            return
        }

        prepared = true
        DispatchQueue.main.async { self.scheduleRestart(for: downloadTask, script: scriptPath) }
    }

    @MainActor func scheduleRestart(for task: URLSessionDownloadTask, script: URL) {
        guard let request = take(task) else {
            try? FileManager.default.removeItem(at: script.deletingLastPathComponent())
            return
        }
        stagedRestart = (request.owner, script)
        request.completion(["ok": true, "restarting": true])
        // AppKit must be able to resume the close task during terminateLater.
        Timer.scheduledTimer(timeInterval: 0.35, target: self, selector: #selector(self.requestRestart(_:)),
                             userInfo: script, repeats: false)
    }

    @objc @MainActor private func requestRestart(_ timer: Timer) {
        guard let script = timer.userInfo as? URL, stagedRestart?.script == script else { return }
        NSApp.terminate(nil)
    }

    @discardableResult
    @MainActor func cancelStagedRestart() -> String? {
        guard let (owner, script) = stagedRestart else { return nil }
        stagedRestart = nil
        try? FileManager.default.removeItem(at: script.deletingLastPathComponent())
        return owner
    }

    // Only applicationWillTerminate may launch the helper, after every editor
    // verified its close and the session was committed.
    @MainActor func launchStagedRestart() {
        guard let script = stagedRestart?.script else { return }
        stagedRestart = nil
        do {
            let launcher = Process()
            launcher.executableURL = URL(fileURLWithPath: "/bin/sh")
            launcher.arguments = ["-c", "nohup \(shQuote(script.path)) >/dev/null 2>&1 &"]
            try launcher.run()
        } catch {
            NSAlert(error: error).runModal()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error else { return }
        take(task)?.completion(["ok": false, "error": error.localizedDescription])
    }

    static func bundleInfo(_ app: URL, expected: String?) -> NSDictionary? {
        guard let expected, !expected.isEmpty,
              let info = NSDictionary(contentsOf: app.appendingPathComponent("Contents/Info.plist")),
              info["CFBundleIdentifier"] as? String == expected else { return nil }
        return info
    }

    func validApplication(_ app: URL, identifier: String?, version: String) -> Bool {
        let contents = app.appendingPathComponent("Contents")
        let executable = contents.appendingPathComponent("MacOS/7note")
        let page = contents.appendingPathComponent("Resources/web/index.html")
        guard let info = Self.bundleInfo(app, expected: identifier),
              info["CFBundlePackageType"] as? String == "APPL",
              info["CFBundleExecutable"] as? String == "7note",
              let release = info["CFBundleShortVersionString"] as? String,
              release == version || "v" + release == version,
              release.range(of: #"\A[0-9]+(?:\.[0-9]+){1,2}\z"#, options: .regularExpression) != nil,
              isVersion(release, newerThan: currentVersion),
              (try? executable.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true,
              FileManager.default.isExecutableFile(atPath: executable.path),
              let entry = try? page.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
              entry.isRegularFile == true, (entry.fileSize ?? 0) > 0,
              let architectures = CFBundleCopyExecutableArchitecturesForURL(executable as CFURL) as? [NSNumber],
              architectures.contains(NSNumber(value: CPU_TYPE_ARM64)) else { return false }
        var code: SecStaticCode?
        let flags = SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSStrictValidate | kSecCSCheckNestedCode)
        guard SecStaticCodeCreateWithPath(app as CFURL, [], &code) == errSecSuccess, let code else { return false }
        return SecStaticCodeCheckValidity(code, flags, nil) == errSecSuccess
    }

    // Wait for a real editor before removing the previous application.
    static func confirmLaunch(arguments: [String] = ProcessInfo.processInfo.arguments) {
        guard let flag = arguments.firstIndex(of: "--7note-update"), arguments.indices.contains(flag + 1),
              let id = UUID(uuidString: arguments[flag + 1]) else { return }
        let ready = FileManager.default.temporaryDirectory.appendingPathComponent("7note-update-\(id.uuidString)/ready")
        try? Data().write(to: ready, options: .withoutOverwriting)
    }

    func installScript(target: InstallTarget, newApp: URL, stage: URL, pid: Int32) -> String {
        """
        #!/bin/sh
        PID=\(pid)
        TARGET=\(shQuote(target.url.path))
        NEWAPP=\(shQuote(newApp.path))
        STAGE=\(shQuote(stage.path))
        original() {
          [ "$(stat -f '%d:%i' "$1")" = \(shQuote(target.directory)) ] &&
          [ "$(stat -f '%d:%i' "$1/Contents/MacOS/7note")" = \(shQuote(target.program)) ]
        }

        i=0
        while kill -0 "$PID" 2>/dev/null && [ $i -lt 50 ]; do
          sleep 0.2
          i=$((i + 1))
        done
        if kill -0 "$PID" 2>/dev/null; then exit 1; fi
        original "$TARGET" || exit 1
        # Complete a possible cross-volume copy before moving the installed app.
        STAGE_ID=$(stat -f '%d:%i' "$STAGE") || exit 1
        HOLD=$(mktemp -d "$(dirname "$TARGET")/.7note-update.XXXXXX") || exit 1
        BACKUP="$HOLD/previous"
        NEXT="$HOLD/next"
        if ! mv "$NEWAPP" "$NEXT"; then
          original "$TARGET" && open -n "$TARGET"
          exit 1
        fi
        NEW_ID=$(stat -f '%d:%i' "$NEXT") || exit 1
        original "$TARGET" || exit 1
        mv "$TARGET" "$BACKUP" || exit 1
        if ! original "$BACKUP"; then
          if [ ! -e "$TARGET" ] && [ ! -L "$TARGET" ]; then mv "$BACKUP" "$TARGET"; fi
          exit 1
        fi
        [ ! -e "$TARGET" ] && [ ! -L "$TARGET" ] || exit 1
        if mv "$NEXT" "$TARGET"; then
          [ "$(stat -f '%d:%i' "$TARGET")" = "$NEW_ID" ] || exit 1
          if open -n "$TARGET" --args --7note-update \(shQuote(String(stage.lastPathComponent.dropFirst("7note-update-".count)))); then
            i=0
            while [ ! -f "$STAGE/ready" ] && [ "$i" -lt 120 ]; do
              sleep 0.5
              i=$((i + 1))
            done
            # On timeout the new process may still be running. Keep the backup.
            [ -f "$STAGE/ready" ] || exit 1
            [ "$(stat -f '%d:%i' "$STAGE")" = "$STAGE_ID" ] || exit 1
            original "$BACKUP" || exit 1
            [ "$(stat -f '%d:%i' "$TARGET")" = "$NEW_ID" ] || exit 1
            rm -rf "$BACKUP" "$STAGE"
            rmdir "$HOLD"
            exit 0
          fi
          [ "$(stat -f '%d:%i' "$TARGET")" = "$NEW_ID" ] || exit 1
          mv "$TARGET" "$NEXT" || exit 1
        fi
        [ ! -e "$TARGET" ] && [ ! -L "$TARGET" ] || exit 1
        original "$BACKUP" || exit 1
        mv "$BACKUP" "$TARGET" || exit 1
        original "$TARGET" || exit 1
        open -n "$TARGET"
        [ "$(stat -f '%d:%i' "$NEXT")" = "$NEW_ID" ] && rm -rf "$NEXT"
        rmdir "$HOLD"
        exit 1
        """
    }

    private func findAppBundle(in dir: URL) -> URL? {
        let keys: [URLResourceKey] = [.isDirectoryKey, .isSymbolicLinkKey]
        guard let entries = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: keys,
                                                          options: [.skipsHiddenFiles, .skipsPackageDescendants]) else { return nil }
        for case let url as URL in entries where url.pathExtension.lowercased() == "app" {
            let values = try? url.resourceValues(forKeys: Set(keys))
            if values?.isDirectory == true, values?.isSymbolicLink == false { return url }
        }
        return nil
    }

    private func shQuote(_ s: String) -> String {
        "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}
