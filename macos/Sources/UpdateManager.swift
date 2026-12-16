import Cocoa
import CryptoKit
import Foundation

struct ReleaseUpdateInfo {
    let version: String
    let tagName: String
    let notes: String
    let publishedAt: String
    let downloadURL: String
    let htmlURL: String
    let assetName: String
    let sha256: String?
    let canAutoInstall: Bool
}

/// Zero-dependency native updater backed by GitHub Releases (with optional custom mirror feed fallback).
final class UpdateManager: NSObject, URLSessionDownloadDelegate {
    static let shared = UpdateManager()

    static let githubRepo = "Sherry0010/7note"
    static let githubLatestFeedURL = "https://github.com/\(githubRepo)/releases/latest/download/latest.json"
    static let githubLatestWebURL = "https://github.com/\(githubRepo)/releases/latest"
    static let githubReleasesPage = "https://github.com/\(githubRepo)/releases"

    private let lock = NSLock()
    private var downloadTask: URLSessionDownloadTask?
    private var progressHandler: ((Double) -> Void)?
    private var completionHandler: (([String: Any]) -> Void)?
    private var pendingExpectedSha256: String?
    private var pendingHtmlURL: String?

    private lazy var downloadSession: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 30
        cfg.timeoutIntervalForResource = 300
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }()

    var currentVersion: String {
        (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "1.1.0"
    }

    // MARK: - SemVer Comparison

    func isVersion(_ remote: String, newerThan current: String) -> Bool {
        let r = parseVersion(remote)
        let c = parseVersion(current)
        let count = max(r.count, c.count)
        for i in 0..<count {
            let rv = i < r.count ? r[i] : 0
            let cv = i < c.count ? c[i] : 0
            if rv != cv { return rv > cv }
        }
        return false
    }

    private func parseVersion(_ raw: String) -> [Int] {
        let cleaned = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^[vV]", with: "", options: .regularExpression)
            .split(separator: "-").first.map(String.init) ?? raw
        return cleaned.split(separator: ".").map { Int($0) ?? 0 }
    }

    // MARK: - Check for Updates (Zero-Rate-Limit Chain: Custom Feed -> GitHub CDN latest.json -> GitHub Web JSON)

    func checkForUpdates(completion: @escaping ([String: Any]) -> Void) {
        let customFeed = UserDefaults.standard.string(forKey: "sevenNote.customUpdateFeedURL")?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let feed = customFeed, !feed.isEmpty, let url = URL(string: feed) {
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
                self?.fetchGitHubWebLatest(completion: completion)
            }
        }
    }

    private func fetchStaticFeed(url: URL, completion: @escaping ([String: Any]?) -> Void) {
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        req.setValue("7note/\(currentVersion)", forHTTPHeaderField: "User-Agent")

        URLSession.shared.dataTask(with: req) { [weak self] data, response, error in
            guard let self = self,
                  error == nil,
                  let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode),
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let version = json["version"] as? String,
                  let downloadURL = json["url"] as? String else {
                completion(nil)
                return
            }
            let notes = (json["notes"] as? String) ?? ""
            let pubDate = (json["pubDate"] as? String) ?? ""
            let htmlURL = (json["htmlUrl"] as? String) ?? Self.githubReleasesPage
            let sha256 = json["sha256"] as? String
            let assetName = URL(string: downloadURL)?.lastPathComponent ?? "7note-v\(version)-arm64.zip"
            let hasUpdate = self.isVersion(version, newerThan: self.currentVersion)
            completion([
                "ok": true,
                "hasUpdate": hasUpdate,
                "currentVersion": self.currentVersion,
                "latestVersion": version,
                "notes": notes,
                "publishedAt": pubDate,
                "downloadUrl": downloadURL,
                "htmlUrl": htmlURL,
                "assetName": assetName,
                "sha256": sha256 ?? "",
                "canAutoInstall": assetName.lowercased().hasSuffix(".zip"),
            ])
        }.resume()
    }

    /// Queries github.com/.../releases/latest with Accept: application/json (no api.github.com 60/hr IP rate limit!).
    private func fetchGitHubWebLatest(completion: @escaping ([String: Any]) -> Void) {
        guard let url = URL(string: Self.githubLatestWebURL) else {
            completion(["ok": false, "currentVersion": currentVersion, "error": "Invalid update URL"])
            return
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("7note/\(currentVersion)", forHTTPHeaderField: "User-Agent")

        URLSession.shared.dataTask(with: req) { [weak self] data, response, error in
            guard let self = self else { return }
            if let error = error {
                completion(["ok": false, "currentVersion": self.currentVersion, "error": error.localizedDescription])
                return
            }
            guard let http = response as? HTTPURLResponse else {
                completion(["ok": false, "currentVersion": self.currentVersion, "error": "Network error"])
                return
            }
            if http.statusCode == 404 {
                completion([
                    "ok": true,
                    "hasUpdate": false,
                    "currentVersion": self.currentVersion,
                    "latestVersion": self.currentVersion,
                ])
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
            let assetName = "7note-v\(latestVersion)-arm64.zip"
            let downloadURL = "https://github.com/\(Self.githubRepo)/releases/download/\(tagName)/\(assetName)"
            let htmlURL = "https://github.com/\(Self.githubRepo)/releases/tag/\(tagName)"
            let hasUpdate = self.isVersion(latestVersion, newerThan: self.currentVersion)

            completion([
                "ok": true,
                "hasUpdate": hasUpdate,
                "currentVersion": self.currentVersion,
                "latestVersion": latestVersion,
                "notes": "",
                "publishedAt": "",
                "downloadUrl": downloadURL,
                "htmlUrl": htmlURL,
                "assetName": assetName,
                "sha256": "",
                "canAutoInstall": true,
            ])
        }.resume()
    }

    // MARK: - Download, Verify & Install

    func downloadAndInstall(
        downloadURLString: String,
        expectedSha256: String?,
        htmlURLString: String?,
        onProgress: @escaping (Double) -> Void,
        completion: @escaping ([String: Any]) -> Void
    ) {
        guard let url = URL(string: downloadURLString) else {
            completion(["ok": false, "error": "无效的下载地址"])
            return
        }

        // Verify current .app is in a writable location; otherwise fall back to browser download
        let appURL = Bundle.main.bundleURL
        let parentDir = appURL.deletingLastPathComponent()
        let isAppBundle = appURL.pathExtension.lowercased() == "app"
        let isWritable = FileManager.default.isWritableFile(atPath: parentDir.path)

        if !isAppBundle || !isWritable || !downloadURLString.lowercased().contains(".zip") {
            let fallback = URL(string: htmlURLString ?? downloadURLString) ?? url
            DispatchQueue.main.async {
                NSWorkspace.shared.open(fallback)
            }
            completion(["ok": true, "openedBrowser": true])
            return
        }

        lock.lock()
        downloadTask?.cancel()
        progressHandler = onProgress
        completionHandler = completion
        pendingExpectedSha256 = expectedSha256?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        pendingHtmlURL = htmlURLString
        let task = downloadSession.downloadTask(with: url)
        downloadTask = task
        lock.unlock()

        task.resume()
    }

    func cancelDownload() {
        lock.lock()
        downloadTask?.cancel()
        downloadTask = nil
        progressHandler = nil
        completionHandler = nil
        lock.unlock()
    }

    // MARK: - URLSessionDownloadDelegate

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didWriteData bytesWritten: Int64,
        totalBytesWritten: Int64,
        totalBytesExpectedToWrite: Int64
    ) {
        guard totalBytesExpectedToWrite > 0 else { return }
        let ratio = min(1.0, max(0.0, Double(totalBytesWritten) / Double(totalBytesExpectedToWrite)))
        lock.lock()
        let cb = progressHandler
        lock.unlock()
        cb?(ratio)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        lock.lock()
        let completion = completionHandler
        let expectedSha = pendingExpectedSha256
        completionHandler = nil
        progressHandler = nil
        self.downloadTask = nil
        lock.unlock()

        guard let completion = completion else { return }

        // Verify SHA-256 if provided
        if let expected = expectedSha, !expected.isEmpty {
            guard let data = try? Data(contentsOf: location) else {
                completion(["ok": false, "error": "无法读取下载文件"])
                return
            }
            let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
            if digest != expected {
                completion(["ok": false, "error": "安装包完整性校验失败 (SHA-256 不匹配)"])
                return
            }
        }

        // Stage and unzip via macOS native `ditto`
        let fm = FileManager.default
        let stageDir = fm.temporaryDirectory.appendingPathComponent("7note-update-\(UUID().uuidString)", isDirectory: true)
        do {
            try fm.createDirectory(at: stageDir, withIntermediateDirectories: true)
        } catch {
            completion(["ok": false, "error": error.localizedDescription])
            return
        }

        let zipCopy = stageDir.appendingPathComponent("update.zip")
        do {
            try fm.moveItem(at: location, to: zipCopy)
        } catch {
            completion(["ok": false, "error": error.localizedDescription])
            return
        }

        let extractDir = stageDir.appendingPathComponent("extracted", isDirectory: true)
        try? fm.createDirectory(at: extractDir, withIntermediateDirectories: true)

        let ditto = Process()
        ditto.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
        ditto.arguments = ["-xk", zipCopy.path, extractDir.path]
        do {
            try ditto.run()
            ditto.waitUntilExit()
        } catch {
            completion(["ok": false, "error": "解压更新包失败：\(error.localizedDescription)"])
            return
        }

        guard ditto.terminationStatus == 0 else {
            completion(["ok": false, "error": "解压更新包失败 (exit \(ditto.terminationStatus))"])
            return
        }

        guard let newAppURL = findAppBundle(in: extractDir) else {
            completion(["ok": false, "error": "更新包内未找到 7note.app"])
            return
        }

        // Verify bundle identifier matches 7note
        let newInfoURL = newAppURL.appendingPathComponent("Contents/Info.plist")
        if let dict = NSDictionary(contentsOf: newInfoURL),
           let bid = dict["CFBundleIdentifier"] as? String,
           let curBid = Bundle.main.bundleIdentifier,
           bid != curBid {
            completion(["ok": false, "error": "更新包签名标识不匹配 (\(bid))"])
            return
        }

        // Launch detached atomic swap + relaunch helper
        let currentAppPath = Bundle.main.bundleURL.path
        let pid = ProcessInfo.processInfo.processIdentifier
        let scriptPath = stageDir.appendingPathComponent("apply_update.sh")
        let script = """
        #!/bin/sh
        PID=\(pid)
        TARGET=\(shQuote(currentAppPath))
        NEWAPP=\(shQuote(newAppURL.path))
        STAGE=\(shQuote(stageDir.path))
        BACKUP="${TARGET}.old.$$"

        # Wait up to 10s for 7note to quit cleanly
        i=0
        while kill -0 "$PID" 2>/dev/null && [ $i -lt 50 ]; do
          sleep 0.2
          i=$((i + 1))
        done

        # A backup may still be pending, or the user may have cancelled quitting.
        if kill -0 "$PID" 2>/dev/null; then exit 1; fi
        xattr -dr com.apple.quarantine "$NEWAPP" 2>/dev/null || true
        mv "$TARGET" "$BACKUP" 2>/dev/null || exit 1
        if mv "$NEWAPP" "$TARGET" 2>/dev/null; then
          rm -rf "$BACKUP" "$STAGE"
          open -n "$TARGET"
        else
          mv "$BACKUP" "$TARGET" 2>/dev/null || true
          open -n "$TARGET"
        fi
        """

        do {
            try script.write(to: scriptPath, atomically: true, encoding: .utf8)
            try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: scriptPath.path)
            let launcher = Process()
            launcher.executableURL = URL(fileURLWithPath: "/bin/sh")
            launcher.arguments = ["-c", "nohup \(shQuote(scriptPath.path)) >/dev/null 2>&1 &"]
            try launcher.run()
        } catch {
            completion(["ok": false, "error": "启动更新程序失败：\(error.localizedDescription)"])
            return
        }

        completion(["ok": true, "restarting": true])
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
            NSApp.terminate(nil)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error = error else { return }
        lock.lock()
        let completion = completionHandler
        completionHandler = nil
        progressHandler = nil
        self.downloadTask = nil
        lock.unlock()
        completion?(["ok": false, "error": error.localizedDescription])
    }

    private func findAppBundle(in dir: URL) -> URL? {
        let fm = FileManager.default
        if let items = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) {
            if let direct = items.first(where: { $0.pathExtension.lowercased() == "app" }) {
                return direct
            }
            for sub in items {
                var isDir: ObjCBool = false
                if fm.fileExists(atPath: sub.path, isDirectory: &isDir), isDir.boolValue,
                   let nested = findAppBundle(in: sub) {
                    return nested
                }
            }
        }
        return nil
    }

    private func shQuote(_ s: String) -> String {
        "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}
