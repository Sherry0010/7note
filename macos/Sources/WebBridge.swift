import Cocoa
import UniformTypeIdentifiers
import WebKit

/// Serves bundled web assets offline under `app://7note/...` without file:// CORS restrictions.
final class AppSchemeHandler: NSObject, WKURLSchemeHandler {
    private let webRoot: URL

    init(webRoot: URL) {
        self.webRoot = webRoot.standardizedFileURL
        super.init()
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let reqURL = urlSchemeTask.request.url else {
            urlSchemeTask.didFailWithError(URLError(.badURL))
            return
        }

        var relativePath = reqURL.path
        if relativePath.isEmpty || relativePath == "/" {
            relativePath = "/index.html"
        }
        while relativePath.hasPrefix("/") {
            relativePath.removeFirst()
        }

        let targetURL = webRoot.appendingPathComponent(relativePath).standardizedFileURL
        guard targetURL.path.hasPrefix(webRoot.path),
              let data = try? Data(contentsOf: targetURL) else {
            urlSchemeTask.didFailWithError(URLError(.fileDoesNotExist))
            return
        }

        let mime = Self.mimeType(for: targetURL.pathExtension.lowercased())
        let response = URLResponse(
            url: reqURL,
            mimeType: mime,
            expectedContentLength: data.count,
            textEncodingName: mime.hasPrefix("text/") || mime.contains("javascript") ? "utf-8" : nil
        )
        urlSchemeTask.didReceive(response)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {}

    private static func mimeType(for ext: String) -> String {
        switch ext {
        case "html": return "text/html"
        case "js", "mjs": return "application/javascript"
        case "css": return "text/css"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "json": return "application/json"
        case "woff2": return "font/woff2"
        default: return "application/octet-stream"
        }
    }
}

/// Serves local image files referenced by saved Markdown notes (`localimg://file?path=...`).
final class LocalImageSchemeHandler: NSObject, WKURLSchemeHandler {
    private static let imageMimeTypes: [String: String] = [
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "gif": "image/gif",
        "webp": "image/webp",
        "svg": "image/svg+xml",
        "bmp": "image/bmp",
        "avif": "image/avif",
        "woff2": "font/woff2",
    ]

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let reqURL = urlSchemeTask.request.url,
              let components = URLComponents(url: reqURL, resolvingAgainstBaseURL: false),
              let path = components.queryItems?.first(where: { $0.name == "path" })?.value else {
            urlSchemeTask.didFailWithError(URLError(.badURL))
            return
        }

        let fileURL = URL(fileURLWithPath: path).standardizedFileURL
        let ext = fileURL.pathExtension.lowercased()
        guard let mime = Self.imageMimeTypes[ext],
              let data = try? Data(contentsOf: fileURL) else {
            urlSchemeTask.didFailWithError(URLError(.fileDoesNotExist))
            return
        }

        let response = URLResponse(
            url: reqURL,
            mimeType: mime,
            expectedContentLength: data.count,
            textEncodingName: nil
        )
        urlSchemeTask.didReceive(response)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {}
}

/// Bridges JS actions in WKWebView to native macOS panels, filesystem, and window controls.
final class WebBridge: NSObject, WKScriptMessageHandler {
    let windowId: String
    weak var webView: WKWebView?
    weak var window: NSWindow?
    var onReady: (() -> Void)?
    var onThemeChanged: ((String, String, String) -> Void)?
    var onDetachTab: (([String: Any]) -> Void)?
    var onRequestNewWindow: (() -> Void)?
    var onRequestCloseWindow: (() -> Void)?
    var onPreferencesUpdated: (([String: Any]) -> Void)?
    var getWindowCount: (() -> Int)?

    private let initialSessionOverride: [String: Any]?
    private let sessions: SessionStore
    private let versions: VersionStore
    private static let defaultDirKey = "defaultNotesDir"
    private static let defaultPdfDirKey = "defaultPdfDir"
    private static let defaultDocxDirKey = "defaultDocxDir"
    // All windows use the same index. Do not block WebKit on SQLite or snapshot I/O.
    private static let versionQueue = DispatchQueue(label: "7note.versions", qos: .utility)
    private var pendingFlushes: [String: (Bool) -> Void] = [:]

    func requestCloseFlush(_ completion: @escaping (Bool) -> Void) {
        let token = UUID().uuidString
        pendingFlushes[token] = completion
        sendCommand(type: "prepareClose", payload: token)
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
            self?.pendingFlushes.removeValue(forKey: token)?(false)
        }
    }

    init(windowId: String, initialSessionOverride: [String: Any]? = nil,
         sessions: SessionStore = .shared, versions: VersionStore = .shared) {
        self.windowId = windowId
        self.initialSessionOverride = initialSessionOverride
        self.sessions = sessions
        self.versions = versions
        super.init()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let callbackId = body["id"] as? String,
              let action = body["action"] as? String else {
            return
        }
        let payload = body["payload"]

        switch action {
        case "ready":
            reply(callbackId, result: true)
            onReady?()

        case "loadSession":
            if let override = initialSessionOverride {
                var merged = sessions.loadPreferences()
                for (k, v) in override { merged[k] = v }
                merged["windowId"] = windowId
                merged["windowCount"] = getWindowCount?() ?? 1
                reply(callbackId, result: merged)
            } else if var saved = sessions.loadWindowSession(windowId: windowId) {
                saved["windowId"] = windowId
                saved["windowCount"] = getWindowCount?() ?? 1
                reply(callbackId, result: saved)
            } else {
                var prefs = sessions.loadPreferences()
                prefs["windowId"] = windowId
                prefs["windowCount"] = getWindowCount?() ?? 1
                reply(callbackId, result: prefs)
            }

        case "saveSession":
            let saved = (payload as? [String: Any]).map {
                sessions.saveWindowSession(windowId: windowId, payload: $0)
            } ?? false
            reply(callbackId, result: saved)

        case "closePrepared":
            reply(callbackId, result: true)
            if let data = payload as? [String: Any], let token = data["token"] as? String {
                pendingFlushes.removeValue(forKey: token)?(data["success"] as? Bool ?? false)
            }

        case "versions":
            guard let request = payload as? [String: Any] else {
                reply(callbackId, result: nil, error: "无效的版本请求")
                return
            }
            Self.versionQueue.async {
                do {
                    let result: [String: Any]
                    if (request["key"] as? String)?.hasPrefix("ssh:") == true {
                        result = try RemoteVersionStore().handle(request, legacy: self.versions)
                    } else {
                        guard (request["newKey"] as? String)?.hasPrefix("ssh:") != true else {
                            self.reply(callbackId, result: nil, error: "不能将本地版本关联到 SSH 文档")
                            return
                        }
                        var local = request
                        local["preserveLegacySSH"] = true
                        result = try self.versions.handle(local)
                    }
                    self.reply(callbackId, result: result)
                } catch {
                    self.reply(callbackId, result: nil, error: error.localizedDescription)
                }
            }

        case "detachTab":
            if let dict = payload as? [String: Any] {
                onDetachTab?(dict)
            }
            reply(callbackId, result: true)

        case "newWindow":
            onRequestNewWindow?()
            reply(callbackId, result: true)

        case "closeWindow":
            onRequestCloseWindow?()
            reply(callbackId, result: true)

        case "getWindowCount":
            reply(callbackId, result: getWindowCount?() ?? 1)

        case "broadcastPrefs":
            if let dict = payload as? [String: Any] {
                onPreferencesUpdated?(dict)
            }
            reply(callbackId, result: true)

        case "openFileDialog":
            presentOpenPanel { files in
                self.reply(callbackId, result: files)
            }

        case "readFile":
            if let dict = payload as? [String: Any],
               let path = dict["filePath"] as? String,
               let fileObj = Self.readMarkdownFile(at: URL(fileURLWithPath: path)) {
                reply(callbackId, result: fileObj)
            } else {
                reply(callbackId, result: NSNull())
            }

        case "saveFile":
            guard let dict = payload as? [String: Any],
                  let content = dict["content"] as? String else {
                reply(callbackId, result: ["saved": false])
                return
            }
            let filePath = dict["filePath"] as? String
            let suggestedName = (dict["suggestedName"] as? String) ?? "未命名.md"
            let forceSaveAs = (dict["forceSaveAs"] as? Bool) ?? false

            if let path = filePath, !path.isEmpty, !forceSaveAs {
                let targetURL = URL(fileURLWithPath: path)
                let result = Self.writeSmartMarkdown(
                    content: content,
                    targetURL: targetURL,
                    previousFileURL: targetURL,
                    removeOldSingleFileIfUpgraded: true
                )
                reply(callbackId, result: result)
            } else {
                ensureDefaultDirectory { defaultDir in
                    self.presentSavePanel(
                        directoryURL: defaultDir,
                        suggestedName: suggestedName,
                        content: content,
                        previousFileURL: filePath.flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0) }
                    ) { result in
                        self.reply(callbackId, result: result)
                    }
                }
            }

        case "confirmCloseUnsaved":
            let title = (payload as? [String: Any])?["title"] as? String ?? "未命名草稿"
            let backup = (payload as? [String: Any])?["backup"] as? Bool ?? false
            presentCloseAlert(title: title, backup: backup) { choice in
                self.reply(callbackId, result: choice)
            }

        case "startWindowDrag":
            if let event = NSApp.currentEvent, let win = window {
                win.performDrag(with: event)
            }
            reply(callbackId, result: true)

        case "toggleWindowZoom":
            window?.performZoom(nil)
            reply(callbackId, result: true)

        case "setTheme":
            if let dict = payload as? [String: Any], let theme = dict["theme"] as? String {
                let appearance = (dict["appearance"] as? String) ?? (theme.contains("dark") ? "dark" : "light")
                let chromeHex = (dict["chromeHex"] as? String) ?? (appearance == "dark" ? "#1A171E" : "#F3EFEA")
                onThemeChanged?(theme, appearance, chromeHex)
            }
            reply(callbackId, result: true)

        case "openExternalUrl":
            if let dict = payload as? [String: Any],
               let raw = dict["url"] as? String,
               let url = URL(string: raw),
               let scheme = url.scheme?.lowercased(),
               ["http", "https", "mailto"].contains(scheme) {
                NSWorkspace.shared.open(url)
            }
            reply(callbackId, result: true)

        case "exportPdf":
            guard let dict = payload as? [String: Any],
                  let html = dict["html"] as? String else {
                reply(callbackId, result: ["exported": false])
                return
            }
            let suggestedName = (dict["suggestedName"] as? String) ?? "未命名.pdf"
            let accentColor = (dict["accentColor"] as? String) ?? "#4B2546"
            ensureDefaultPdfDirectory { pdfDir in
                self.presentExportPdfPanel(directoryURL: pdfDir, suggestedName: suggestedName, html: html, accentColor: accentColor) { result in
                    self.reply(callbackId, result: result)
                }
            }

        case "exportDocx":
            guard let dict = payload as? [String: Any],
                  let docJSON = dict["docJSON"] as? [String: Any] else {
                reply(callbackId, result: ["exported": false, "error": "文档内容为空"])
                return
            }
            let suggestedName = (dict["suggestedName"] as? String) ?? "未命名.docx"
            let filePath = dict["filePath"] as? String
            let baseDir = filePath.flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0).deletingLastPathComponent().path }
            let optsDict = (dict["options"] as? [String: Any]) ?? [:]
            let options = DocxExportOptions(
                firstLineIndent: (optsDict["firstLineIndent"] as? Bool) ?? false,
                stripColors: (optsDict["stripColors"] as? Bool) ?? false,
                remoteHostId: dict["remoteHostId"] as? String
            )
            ensureDefaultDocxDirectory { docxDir in
                self.presentExportDocxPanel(
                    directoryURL: docxDir,
                    suggestedName: suggestedName,
                    docJSON: docJSON,
                    baseDir: baseDir,
                    options: options
                ) { result in
                    self.reply(callbackId, result: result)
                }
            }

        case "revealInFinder":
            if let dict = payload as? [String: Any],
               let path = dict["filePath"] as? String {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
            }
            reply(callbackId, result: true)

        case "openFolder":
            if let dict = payload as? [String: Any],
               let path = dict["path"] as? String {
                NSWorkspace.shared.open(URL(fileURLWithPath: path, isDirectory: true))
            }
            reply(callbackId, result: true)

        case "getAppSettings":
            reply(callbackId, result: currentAppSettings())

        case "chooseNotesDir":
            chooseDefaultDirectory { url in
                let val: Any = url?.path ?? NSNull()
                self.reply(callbackId, result: ["path": val])
            }

        case "choosePdfDir":
            chooseDefaultPdfDirectory { url in
                let val: Any = url?.path ?? NSNull()
                self.reply(callbackId, result: ["path": val])
            }

        case "chooseDocxDir":
            chooseDefaultDocxDirectory { url in
                let val: Any = url?.path ?? NSNull()
                self.reply(callbackId, result: ["path": val])
            }

        case "setDefaultMarkdownApp":
            setAsDefaultMarkdownApp { ok, errorMsg in
                var res = self.currentAppSettings()
                res["ok"] = ok
                if let err = errorMsg { res["error"] = err }
                self.reply(callbackId, result: res)
            }

        // MARK: Remote SSH Bridge Actions (all async on background queue)
        case "sshListHosts":
            DispatchQueue.global(qos: .userInitiated).async {
                let hosts = SSHManager.shared.listHosts()
                DispatchQueue.main.async { self.reply(callbackId, result: hosts) }
            }

        case "sshSaveHost":
            if let dict = payload as? [String: Any] {
                DispatchQueue.global(qos: .userInitiated).async {
                    let saved = SSHManager.shared.saveCustomHost(dict)
                    let hosts = SSHManager.shared.listHosts()
                    DispatchQueue.main.async {
                        self.reply(callbackId, result: ["ok": true, "hostId": saved.id, "hosts": hosts])
                    }
                }
            } else {
                reply(callbackId, result: ["ok": false])
            }

        case "sshRemoveHost":
            if let id = (payload as? [String: Any])?["hostId"] as? String {
                DispatchQueue.global(qos: .userInitiated).async {
                    SSHManager.shared.removeCustomHost(id: id)
                    let hosts = SSHManager.shared.listHosts()
                    DispatchQueue.main.async { self.reply(callbackId, result: ["ok": true, "hosts": hosts]) }
                }
            } else {
                reply(callbackId, result: ["ok": false])
            }

        case "sshTogglePin":
            if let dict = payload as? [String: Any],
               let hostId = dict["hostId"] as? String,
               let dirPath = dict["dirPath"] as? String {
                DispatchQueue.global(qos: .userInitiated).async {
                    let pins = SSHManager.shared.togglePinnedDir(hostId: hostId, dirPath: dirPath)
                    DispatchQueue.main.async { self.reply(callbackId, result: ["ok": true, "pinnedDirs": pins]) }
                }
            } else {
                reply(callbackId, result: ["ok": false])
            }

        case "sshConnect":
            if let dict = payload as? [String: Any], let hostId = dict["hostId"] as? String {
                let password = dict["password"] as? String
                let saveToKeychain = (dict["saveToKeychain"] as? Bool) ?? false
                let automatic = (dict["automatic"] as? Bool) ?? false
                DispatchQueue.global(qos: .userInitiated).async {
                    let res = SSHManager.shared.connect(hostId: hostId, password: password,
                                                        saveToKeychain: saveToKeychain, automatic: automatic)
                    DispatchQueue.main.async { self.reply(callbackId, result: res) }
                }
            } else {
                reply(callbackId, result: ["connected": false, "error": "缺少主机 ID"])
            }

        case "sshDisconnect":
            if let hostId = (payload as? [String: Any])?["hostId"] as? String {
                DispatchQueue.global(qos: .userInitiated).async {
                    SSHManager.shared.disconnect(hostId: hostId)
                    DispatchQueue.main.async { self.reply(callbackId, result: ["ok": true]) }
                }
            } else {
                reply(callbackId, result: ["ok": false])
            }

        case "sshHealth":
            if let hostId = (payload as? [String: Any])?["hostId"] as? String {
                DispatchQueue.global(qos: .utility).async {
                    self.reply(callbackId, result: SSHManager.shared.health(hostId: hostId))
                }
            } else {
                reply(callbackId, result: ["connected": false, "error": "缺少主机 ID"])
            }

        case "sshCheckFiles":
            if let dict = payload as? [String: Any], let hostId = dict["hostId"] as? String {
                let paths = dict["paths"] as? [String] ?? []
                let images = dict["images"] as? [String] ?? []
                DispatchQueue.global(qos: .utility).async {
                    self.reply(callbackId, result: SSHManager.shared.checkFiles(hostId: hostId, paths: paths, images: images))
                }
            } else {
                reply(callbackId, result: ["ok": false, "error": "缺少主机 ID"])
            }

        case "sshListDir":
            if let dict = payload as? [String: Any],
               let hostId = dict["hostId"] as? String {
                let path = (dict["path"] as? String) ?? "~"
                DispatchQueue.global(qos: .userInitiated).async {
                    let res = SSHManager.shared.listDirectory(hostId: hostId, remotePath: path)
                    DispatchQueue.main.async { self.reply(callbackId, result: res) }
                }
            } else {
                reply(callbackId, result: ["ok": false, "error": "参数不完整"])
            }

        case "sshReadFile":
            if let dict = payload as? [String: Any],
               let hostId = dict["hostId"] as? String,
               let path = dict["path"] as? String {
                DispatchQueue.global(qos: .userInitiated).async {
                    let res = SSHManager.shared.readRemoteFile(hostId: hostId, remotePath: path)
                    DispatchQueue.main.async { self.reply(callbackId, result: res) }
                }
            } else {
                reply(callbackId, result: ["ok": false, "error": "参数不完整"])
            }

        case "sshStatFile":
            if let dict = payload as? [String: Any],
               let hostId = dict["hostId"] as? String,
               let path = dict["path"] as? String {
                DispatchQueue.global(qos: .userInitiated).async {
                    let res = SSHManager.shared.statRemoteFile(hostId: hostId, remotePath: path)
                    DispatchQueue.main.async { self.reply(callbackId, result: res) }
                }
            } else {
                reply(callbackId, result: ["ok": false])
            }

        case "sshWriteFile":
            if let dict = payload as? [String: Any],
               let hostId = dict["hostId"] as? String,
               let path = dict["path"] as? String,
               let content = dict["content"] as? String {
                let expectedMtime = dict["expectedMtime"] as? Int
                let force = (dict["force"] as? Bool) ?? false
                let expectedRevision = dict["expectedRevision"] as? String
                DispatchQueue.global(qos: .userInitiated).async {
                    let res = SSHManager.shared.writeRemoteFile(
                        hostId: hostId,
                        remotePath: path,
                        content: content,
                        expectedMtime: expectedMtime,
                        force: force,
                        expectedRevision: expectedRevision
                    )
                    DispatchQueue.main.async { self.reply(callbackId, result: res) }
                }
            } else {
                reply(callbackId, result: ["saved": false, "error": "参数不完整"])
            }

        case "sshCreateFile":
            if let dict = payload as? [String: Any],
               let hostId = dict["hostId"] as? String,
               let dirPath = dict["dirPath"] as? String,
               let fileName = dict["fileName"] as? String {
                DispatchQueue.global(qos: .userInitiated).async {
                    let res = SSHManager.shared.createRemoteFile(hostId: hostId, dirPath: dirPath, fileName: fileName)
                    DispatchQueue.main.async { self.reply(callbackId, result: res) }
                }
            } else {
                reply(callbackId, result: ["ok": false, "error": "参数不完整"])
            }

        case "checkUpdates":
            // The nonpersistent web views do not share localStorage. Keep the
            // existing 12-hour throttle across windows without persisting pages.
            if (payload as? [String: Any])?["automatic"] as? Bool == true {
                let key = "sevenNote.lastAutoUpdateCheck"
                let now = Date().timeIntervalSince1970
                if now - UserDefaults.standard.double(forKey: key) < 12 * 3600 {
                    reply(callbackId, result: ["ok": true, "hasUpdate": false])
                    return
                }
                UserDefaults.standard.set(now, forKey: key)
            }
            UpdateManager.shared.checkForUpdates { [weak self] res in
                DispatchQueue.main.async {
                    self?.reply(callbackId, result: res)
                }
            }

        case "installUpdate":
            if let dict = payload as? [String: Any],
               let downloadUrl = dict["downloadUrl"] as? String {
                let sha256 = dict["sha256"] as? String
                let htmlUrl = dict["htmlUrl"] as? String
                UpdateManager.shared.downloadAndInstall(
                    downloadURLString: downloadUrl,
                    expectedSha256: sha256,
                    htmlURLString: htmlUrl,
                    onProgress: { [weak self] ratio in
                        self?.sendCommand(type: "updateProgress", payload: ratio)
                    },
                    completion: { [weak self] res in
                        DispatchQueue.main.async {
                            self?.reply(callbackId, result: res)
                        }
                    }
                )
            } else {
                reply(callbackId, result: ["ok": false, "error": "缺少下载地址"])
            }

        case "cancelUpdate":
            UpdateManager.shared.cancelDownload()
            reply(callbackId, result: ["ok": true])

        default:
            reply(callbackId, result: NSNull())
        }
    }

    func chooseDefaultDirectory(completion: ((URL?) -> Void)? = nil) {
        presentDirectoryPicker(
            title: "选择 7note 默认笔记目录",
            message: "请选择用于存放 7note 笔记的默认文件夹",
            key: Self.defaultDirKey,
            existing: storedDirectory(forKey: Self.defaultDirKey),
            completion: completion
        )
    }

    func chooseDefaultPdfDirectory(completion: ((URL?) -> Void)? = nil) {
        presentDirectoryPicker(
            title: "选择 7note 默认 PDF 导出目录",
            message: "请选择用于存放 7note 导出 PDF 的默认文件夹",
            key: Self.defaultPdfDirKey,
            existing: storedDirectory(forKey: Self.defaultPdfDirKey),
            completion: completion
        )
    }

    func chooseDefaultDocxDirectory(completion: ((URL?) -> Void)? = nil) {
        presentDirectoryPicker(
            title: "选择 7note 默认 Word 导出目录",
            message: "请选择用于存放 7note 导出 Word (.docx) 的默认文件夹",
            key: Self.defaultDocxDirKey,
            existing: storedDirectory(forKey: Self.defaultDocxDirKey),
            completion: completion
        )
    }

    private func presentDirectoryPicker(
        title: String,
        message: String,
        key: String,
        existing: URL?,
        completion: ((URL?) -> Void)?
    ) {
        let panel = NSOpenPanel()
        panel.title = title
        panel.message = message
        panel.prompt = "设为默认目录"
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        if let existing = existing {
            panel.directoryURL = existing
        }

        let handler: (NSApplication.ModalResponse) -> Void = { response in
            guard response == .OK, let url = panel.url else {
                completion?(nil)
                return
            }
            UserDefaults.standard.set(url.path, forKey: key)
            completion?(url)
        }

        if let win = window {
            panel.beginSheetModal(for: win, completionHandler: handler)
        } else {
            handler(panel.runModal())
        }
    }

    func sendCommand(type: String, payload: Any? = nil) {
        var cmd: [String: Any] = ["type": type]
        if let payload = payload {
            cmd["payload"] = payload
        }
        guard let data = try? JSONSerialization.data(withJSONObject: cmd),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        DispatchQueue.main.async {
            self.webView?.evaluateJavaScript("window.__sevenNoteCommand && window.__sevenNoteCommand(\(json));")
        }
    }

    static func readMarkdownFile(at url: URL) -> [String: Any]? {
        guard let content = try? String(contentsOf: url, encoding: .utf8) else { return nil }
        return [
            "filePath": url.path,
            "title": url.lastPathComponent,
            "content": content,
        ]
    }

    // MARK: - Smart Save (Single .md vs Folder with assets/)

    /// Saves pure-text notes as a single `.md` file; notes with images as `<Name>/<Name>.md` + `<Name>/assets/image-N.<ext>`.
    private static func writeSmartMarkdown(
        content: String,
        targetURL: URL,
        previousFileURL: URL?,
        removeOldSingleFileIfUpgraded: Bool
    ) -> [String: Any] {
        let fm = FileManager.default
        let dataImageMatches = findDataImageMatches(in: content)
        let localImageMatches = findRelativeLocalImagePaths(in: content)
        let hasImages = !dataImageMatches.isEmpty || !localImageMatches.isEmpty

        let finalMdURL: URL
        var upgradedFromSingleFile = false

        if hasImages {
            let stem = targetURL.deletingPathExtension().lastPathComponent
            let parentDir = targetURL.deletingLastPathComponent()
            if parentDir.lastPathComponent == stem {
                finalMdURL = targetURL
            } else {
                let bundleDir = parentDir.appendingPathComponent(stem, isDirectory: true)
                try? fm.createDirectory(at: bundleDir, withIntermediateDirectories: true)
                finalMdURL = bundleDir.appendingPathComponent("\(stem).md")
                upgradedFromSingleFile = (previousFileURL?.standardizedFileURL == targetURL.standardizedFileURL)
            }
        } else {
            finalMdURL = targetURL
        }

        var updatedContent = content

        if hasImages {
            let noteDir = finalMdURL.deletingLastPathComponent()
            let assetsDir = noteDir.appendingPathComponent("assets", isDirectory: true)
            try? fm.createDirectory(at: assetsDir, withIntermediateDirectories: true)

            // 1. Copy existing relative local images when saving to a new location (Save As or single->folder upgrade)
            if let prevDir = previousFileURL?.deletingLastPathComponent().standardizedFileURL,
               prevDir != noteDir.standardizedFileURL,
               !localImageMatches.isEmpty {
                var copiedMap: [String: String] = [:]
                for relPath in localImageMatches {
                    if copiedMap[relPath] != nil { continue }
                    let srcURL = prevDir.appendingPathComponent(relPath).standardizedFileURL
                    guard fm.fileExists(atPath: srcURL.path) else { continue }
                    let fileName = srcURL.lastPathComponent
                    var destURL = assetsDir.appendingPathComponent(fileName)
                    if fm.fileExists(atPath: destURL.path) {
                        destURL = nextAvailableAssetURL(in: assetsDir, ext: srcURL.pathExtension.isEmpty ? "png" : srcURL.pathExtension)
                    }
                    try? fm.copyItem(at: srcURL, to: destURL)
                    copiedMap[relPath] = "./assets/\(destURL.lastPathComponent)"
                }
                for (oldRel, newRel) in copiedMap {
                    updatedContent = updatedContent.replacingOccurrences(of: oldRel, with: newRel)
                }
            }

            // 2. Extract embedded data:image/...;base64,... blobs into assets/image-N.<ext>
            if !dataImageMatches.isEmpty {
                var extractedCache: [String: String] = [:]
                for match in dataImageMatches {
                    if extractedCache[match.fullURI] != nil { continue }
                    guard let imgData = Data(base64Encoded: match.base64, options: .ignoreUnknownCharacters) else {
                        continue
                    }
                    let ext = fileExtension(forImageSubtype: match.subtype)
                    let destURL = nextAvailableAssetURL(in: assetsDir, ext: ext)
                    do {
                        try imgData.write(to: destURL, options: .atomic)
                        extractedCache[match.fullURI] = "./assets/\(destURL.lastPathComponent)"
                    } catch {
                        continue
                    }
                }
                for (uri, relPath) in extractedCache {
                    updatedContent = updatedContent.replacingOccurrences(of: uri, with: relPath)
                }
            }
        }

        do {
            try updatedContent.write(to: finalMdURL, atomically: true, encoding: .utf8)
            if removeOldSingleFileIfUpgraded,
               upgradedFromSingleFile,
               let prev = previousFileURL,
               prev.standardizedFileURL != finalMdURL.standardizedFileURL {
                try? fm.removeItem(at: prev)
            }
            return [
                "saved": true,
                "filePath": finalMdURL.path,
                "title": finalMdURL.lastPathComponent,
                "content": updatedContent,
            ]
        } catch {
            return ["saved": false]
        }
    }

    private struct DataImageMatch {
        let fullURI: String
        let subtype: String
        let base64: String
    }

    private static func findDataImageMatches(in text: String) -> [DataImageMatch] {
        guard let regex = try? NSRegularExpression(
            pattern: #"data:image/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)"#,
            options: []
        ) else { return [] }
        let ns = text as NSString
        let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
        return matches.map { m in
            DataImageMatch(
                fullURI: ns.substring(with: m.range(at: 0)),
                subtype: ns.substring(with: m.range(at: 1)).lowercased(),
                base64: ns.substring(with: m.range(at: 2))
            )
        }
    }

    private static func findRelativeLocalImagePaths(in text: String) -> [String] {
        var found: [String] = []
        let patterns = [
            #"!\[[^\]]*\]\(([^)\s"]+)"#,
            #"<img\b[^>]*\bsrc=["']([^"']+)["']"#,
        ]
        let ns = text as NSString
        for pat in patterns {
            guard let regex = try? NSRegularExpression(pattern: pat, options: [.caseInsensitive]) else { continue }
            for m in regex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
                let raw = ns.substring(with: m.range(at: 1))
                let lower = raw.lowercased()
                if lower.hasPrefix("http://") || lower.hasPrefix("https://") || lower.hasPrefix("data:") || lower.hasPrefix("blob:") || raw.hasPrefix("/") {
                    continue
                }
                found.append(raw)
            }
        }
        return found
    }

    private static func fileExtension(forImageSubtype subtype: String) -> String {
        switch subtype {
        case "jpeg", "jpg": return "jpg"
        case "svg+xml": return "svg"
        case "png", "gif", "webp", "bmp", "avif": return subtype
        default: return "png"
        }
    }

    private static func nextAvailableAssetURL(in assetsDir: URL, ext: String) -> URL {
        let fm = FileManager.default
        var idx = 1
        while true {
            let candidate = assetsDir.appendingPathComponent("image-\(idx).\(ext)")
            if !fm.fileExists(atPath: candidate.path) {
                return candidate
            }
            idx += 1
        }
    }

    // MARK: - Native Panels & Default Directory Helpers

    private func currentAppSettings() -> [String: Any] {
        let notesDir = storedDirectory(forKey: Self.defaultDirKey)?.path ?? ""
        let pdfDir = storedDirectory(forKey: Self.defaultPdfDirKey)?.path ?? ""
        let mdType = UTType("net.daringfireball.markdown") ?? UTType(filenameExtension: "md")
        let defaultAppURL = mdType.flatMap { NSWorkspace.shared.urlForApplication(toOpen: $0) }
        let isDefault = defaultAppURL?.standardizedFileURL == Bundle.main.bundleURL.standardizedFileURL
            || defaultAppURL?.lastPathComponent == "7note.app"
        let defaultAppName = defaultAppURL?.deletingPathExtension().lastPathComponent ?? "未设置"
        let version = UpdateManager.shared.currentVersion

        return [
            "notesDir": notesDir,
            "pdfDir": pdfDir,
            "docxDir": storedDirectory(forKey: Self.defaultDocxDirKey)?.path ?? "",
            "isDefaultMarkdownApp": isDefault,
            "defaultAppName": defaultAppName,
            "appVersion": version,
        ]
    }

    private func setAsDefaultMarkdownApp(completion: @escaping (Bool, String?) -> Void) {
        let mdType = UTType("net.daringfireball.markdown") ?? UTType(filenameExtension: "md")
        guard let type = mdType else {
            completion(false, "无法识别 Markdown 文件类型")
            return
        }
        NSWorkspace.shared.setDefaultApplication(at: Bundle.main.bundleURL, toOpen: type) { error in
            DispatchQueue.main.async {
                completion(error == nil, error?.localizedDescription)
            }
        }
    }

    private func storedDirectory(forKey key: String) -> URL? {
        guard let path = UserDefaults.standard.string(forKey: key), !path.isEmpty else {
            return nil
        }
        let url = URL(fileURLWithPath: path, isDirectory: true)
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), isDir.boolValue {
            return url
        }
        return nil
    }

    private func storedDefaultDirectory() -> URL? {
        storedDirectory(forKey: Self.defaultDirKey)
    }

    private func ensureDefaultDirectory(completion: @escaping (URL?) -> Void) {
        if let dir = storedDefaultDirectory() {
            completion(dir)
            return
        }
        chooseDefaultDirectory(completion: completion)
    }

    private func ensureDefaultPdfDirectory(completion: @escaping (URL?) -> Void) {
        if let dir = storedDirectory(forKey: Self.defaultPdfDirKey) {
            completion(dir)
            return
        }
        chooseDefaultPdfDirectory(completion: completion)
    }

    private func ensureDefaultDocxDirectory(completion: @escaping (URL?) -> Void) {
        if let dir = storedDirectory(forKey: Self.defaultDocxDirKey) {
            completion(dir)
            return
        }
        chooseDefaultDocxDirectory(completion: completion)
    }

    private func reply(_ callbackId: String, result: Any?, error: String? = nil) {
        let resultJSON: String
        if let result = result, !(result is NSNull) {
            if let data = try? JSONSerialization.data(withJSONObject: [result]),
               let arrStr = String(data: data, encoding: .utf8),
               arrStr.count >= 2 {
                resultJSON = String(arrStr.dropFirst().dropLast())
            } else {
                resultJSON = "null"
            }
        } else {
            resultJSON = "null"
        }

        let errJSON: String
        if let error = error,
           let data = try? JSONSerialization.data(withJSONObject: [error]),
           let arrStr = String(data: data, encoding: .utf8),
           arrStr.count >= 2 {
            errJSON = String(arrStr.dropFirst().dropLast())
        } else {
            errJSON = "undefined"
        }

        let js = "window.__sevenNoteReceive && window.__sevenNoteReceive(\"\(callbackId)\", \(resultJSON), \(errJSON));"
        DispatchQueue.main.async {
            self.webView?.evaluateJavaScript(js)
        }
    }

    private func presentOpenPanel(completion: @escaping ([[String: Any]]) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.allowedContentTypes = Self.markdownContentTypes()
        if let dir = storedDefaultDirectory() {
            panel.directoryURL = dir
        }

        let handler: (NSApplication.ModalResponse) -> Void = { response in
            guard response == .OK else {
                completion([])
                return
            }
            let files = panel.urls.compactMap { Self.readMarkdownFile(at: $0) }
            completion(files)
        }

        if let win = window {
            panel.beginSheetModal(for: win, completionHandler: handler)
        } else {
            handler(panel.runModal())
        }
    }

    private func presentSavePanel(
        directoryURL: URL?,
        suggestedName: String,
        content: String,
        previousFileURL: URL?,
        completion: @escaping ([String: Any]) -> Void
    ) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedName
        panel.allowedContentTypes = Self.markdownContentTypes()
        panel.canCreateDirectories = true
        if let dir = directoryURL {
            panel.directoryURL = dir
        }

        let handler: (NSApplication.ModalResponse) -> Void = { response in
            guard response == .OK, let url = panel.url else {
                completion(["saved": false])
                return
            }
            let res = Self.writeSmartMarkdown(
                content: content,
                targetURL: url,
                previousFileURL: previousFileURL,
                removeOldSingleFileIfUpgraded: false
            )
            completion(res)
        }

        if let win = window {
            panel.beginSheetModal(for: win, completionHandler: handler)
        } else {
            handler(panel.runModal())
        }
    }

    private func presentExportPdfPanel(
        directoryURL: URL?,
        suggestedName: String,
        html: String,
        accentColor: String,
        completion: @escaping ([String: Any]) -> Void
    ) {
        let panel = NSSavePanel()
        panel.title = "导出 PDF"
        panel.prompt = "导出"
        panel.nameFieldStringValue = suggestedName
        panel.allowedContentTypes = [.pdf]
        panel.canCreateDirectories = true

        if let dir = directoryURL {
            panel.directoryURL = dir
        }

        let handler: (NSApplication.ModalResponse) -> Void = { response in
            guard response == .OK, let destURL = panel.url else {
                completion(["exported": false])
                return
            }
            PdfExporter.export(html: html, accentColor: accentColor, to: destURL) { success, error in
                if success {
                    completion(["exported": true, "filePath": destURL.path, "title": destURL.lastPathComponent])
                } else {
                    completion(["exported": false, "error": error ?? "导出失败"])
                }
            }
        }

        if let win = window {
            panel.beginSheetModal(for: win, completionHandler: handler)
        } else {
            handler(panel.runModal())
        }
    }

    private func presentExportDocxPanel(
        directoryURL: URL?,
        suggestedName: String,
        docJSON: [String: Any],
        baseDir: String?,
        options: DocxExportOptions,
        completion: @escaping ([String: Any]) -> Void
    ) {
        let panel = NSSavePanel()
        panel.title = "导出标准 Word (.docx)"
        panel.prompt = "导出"
        panel.nameFieldStringValue = suggestedName.hasSuffix(".docx") ? suggestedName : "\(suggestedName).docx"
        if let docxType = UTType(filenameExtension: "docx") {
            panel.allowedContentTypes = [docxType]
        }
        panel.canCreateDirectories = true
        if let dir = directoryURL {
            panel.directoryURL = dir
        }

        let handler: (NSApplication.ModalResponse) -> Void = { response in
            guard response == .OK, let destURL = panel.url else {
                completion(["exported": false])
                return
            }
            do {
                try DocxExporter.export(docJSON: docJSON, baseDir: baseDir, options: options, to: destURL)
                completion(["exported": true, "filePath": destURL.path, "title": destURL.lastPathComponent])
            } catch {
                completion(["exported": false, "error": error.localizedDescription])
            }
        }

        if let win = window {
            panel.beginSheetModal(for: win, completionHandler: handler)
        } else {
            handler(panel.runModal())
        }
    }

    private func presentCloseAlert(title: String, backup: Bool, completion: @escaping (String) -> Void) {
        let alert = NSAlert()
        alert.messageText = "是否保存对「\(title)」的更改？"
        alert.informativeText = backup
            ? "选择「不保存」不会写回原文件。版本历史会保留文字和图片链接，不保留内嵌图片。"
            : "如果不保存，当前标签页未写入文件的内容可能会丢失。"
        alert.alertStyle = .warning
        alert.addButton(withTitle: "保存")
        alert.addButton(withTitle: "不保存")
        alert.addButton(withTitle: "取消")

        let handleResponse: (NSApplication.ModalResponse) -> Void = { resp in
            switch resp {
            case .alertFirstButtonReturn: completion("save")
            case .alertSecondButtonReturn: completion("discard")
            default: completion("cancel")
            }
        }

        if let win = window {
            alert.beginSheetModal(for: win, completionHandler: handleResponse)
        } else {
            handleResponse(alert.runModal())
        }
    }

    private static func markdownContentTypes() -> [UTType] {
        var types: [UTType] = []
        if let md = UTType(filenameExtension: "md") {
            types.append(md)
        }
        types.append(.plainText)
        return types
    }
}
