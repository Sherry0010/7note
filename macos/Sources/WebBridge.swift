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
    private let fontsOnly: Bool
    private let exporting: Bool

    init(fontsOnly: Bool = false, exporting: Bool = false) {
        self.fontsOnly = fontsOnly
        self.exporting = exporting
    }

    private let previews = DispatchQueue(label: "7note.localPreviews", qos: .userInitiated)
    private var pending = Set<ObjectIdentifier>()

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let reqURL = urlSchemeTask.request.url,
              let components = URLComponents(url: reqURL, resolvingAgainstBaseURL: false),
              let path = components.queryItems?.first(where: { $0.name == "path" })?.value else {
            urlSchemeTask.didFailWithError(URLError(.badURL))
            return
        }

        let fileURL = URL(fileURLWithPath: path).standardizedFileURL
        let ext = fileURL.pathExtension.lowercased()
        if fontsOnly {
            guard ext == "woff2", let bundle = Bundle.main.resourceURL,
                  fileURL.deletingLastPathComponent().resolvingSymlinksInPath().path ==
                    bundle.appendingPathComponent("web/fonts").resolvingSymlinksInPath().path else {
                urlSchemeTask.didFailWithError(URLError(.noPermissionsToReadFile))
                return
            }
        }
        guard let mime = ext == "woff2" ? "font/woff2" : ImageAssetStore.mimeTypes[ext] else {
            urlSchemeTask.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        let id = ObjectIdentifier(urlSchemeTask)
        pending.insert(id)
        previews.async {
            let convert = ["image/tiff", "image/heic", "image/heif"].contains(mime)
            let data = (try? Data(contentsOf: fileURL)).flatMap { bytes -> Data? in
                if self.exporting && !convert && ext != "woff2" && !ImageAssetStore.isValidForExport(bytes) { return nil }
                return convert ? ImageAssetStore.previewPNG(bytes) : bytes
            }
            DispatchQueue.main.async {
                guard self.pending.contains(id) else { return }
                defer { self.pending.remove(id) }
                guard let data else {
                    urlSchemeTask.didFailWithError(URLError(.cannotDecodeContentData))
                    return
                }
                urlSchemeTask.didReceive(URLResponse(url: reqURL, mimeType: convert ? "image/png" : mime,
                                                     expectedContentLength: data.count, textEncodingName: nil))
                if self.pending.contains(id) { urlSchemeTask.didReceive(data) }
                if self.pending.contains(id) { urlSchemeTask.didFinish() }
            }
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        pending.remove(ObjectIdentifier(urlSchemeTask))
    }
}

/// Bridges JS actions in WKWebView to native macOS panels, filesystem, and window controls.
final class WebBridge: NSObject, WKScriptMessageHandler {
    let windowId: String
    weak var webView: WKWebView?
    weak var window: NSWindow?
    var onReady: (() -> Void)?
    var onThemeChanged: ((String, String, String) -> Void)?
    var onDetachTab: (([String: Any]) -> Bool)?
    var onRequestNewWindow: (() -> Void)?
    var onRequestCloseWindow: (() -> Void)?
    var onPreferencesUpdated: (([String: Any]) -> Void)?
    var getWindowCount: (() -> Int)?

    private var initialSessionOverride: [String: Any]?
    private let sessions: SessionStore
    private let versions: VersionStore
    private let remoteVersions: RemoteVersionStore
    private let localFiles = LocalFileWatch()
    private static let defaultDirKey = "defaultNotesDir"
    private static let defaultPdfDirKey = "defaultPdfDir"
    private static let defaultDocxDirKey = "defaultDocxDir"
    // All windows use the same index. Do not block WebKit on SQLite or snapshot I/O.
    private static let versionQueue = DispatchQueue(label: "7note.versions", qos: .utility)
    private static let remoteVersionQueue = DispatchQueue(label: "7note.remoteVersions", qos: .utility)
    // A successful close commits the final session in one batch. Ignore any
    // delayed timers or beforeunload messages that would resurrect a draft.
    var sessionClosed = false

    @MainActor
    func closeStep(_ phase: String, token: String, choice: String = "cancel") async throws -> [String: Any] {
        guard let webView else { throw CocoaError(.userCancelled) }
        let value: Any? = try await withCheckedThrowingContinuation { continuation in
            webView.callAsyncJavaScript(
                // JSON strips undefined optional fields before the WebKit bridge.
                "return JSON.parse(JSON.stringify(await window.__sevenNoteClose(phase, token, choice)))",
                arguments: ["phase": phase, "token": token, "choice": choice], in: nil, in: .page
            ) { continuation.resume(with: $0) }
        }
        guard let reply = value as? [String: Any], reply["ok"] is Bool else { throw CocoaError(.coderInvalidValue) }
        return reply
    }

    init(windowId: String, initialSessionOverride: [String: Any]? = nil,
         sessions: SessionStore = .shared, versions: VersionStore = .shared,
         remoteVersions: RemoteVersionStore = RemoteVersionStore()) {
        self.windowId = windowId
        self.initialSessionOverride = initialSessionOverride
        self.sessions = sessions
        self.versions = versions
        self.remoteVersions = remoteVersions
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
                initialSessionOverride = nil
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
            let saved = !sessionClosed && ((payload as? [String: Any]).map {
                sessions.saveWindowSession(windowId: windowId, payload: $0)
            } ?? false)
            reply(callbackId, result: saved)

        case "versions":
            guard let request = payload as? [String: Any] else {
                reply(callbackId, result: nil, error: "无效的版本请求")
                return
            }
            let key = request["key"] as? String ?? ""
            let remote = key.hasPrefix("ssh:")
            let queue = remote ? Self.remoteVersionQueue : Self.versionQueue
            queue.async {
                do {
                    if remote {
                        let result = try self.remoteVersions.handle(request)
                        self.reply(callbackId, result: result, sshChannel: RemoteVersionStore.reference(for: key)?.channel,
                                   rejectIfDisconnected: true)
                    } else {
                        guard (request["newKey"] as? String)?.hasPrefix("ssh:") != true else {
                            self.reply(callbackId, result: nil, error: "不能将本地版本关联到 SSH 文档")
                            return
                        }
                        var local = request
                        local["preserveLegacySSH"] = true
                        self.reply(callbackId, result: try self.versions.handle(local))
                    }
                } catch {
                    self.reply(callbackId, result: nil, error: error.localizedDescription)
                }
            }

        case "detachTab":
            let moved = !sessionClosed && ((payload as? [String: Any]).flatMap { onDetachTab?($0) } ?? false)
            reply(callbackId, result: moved)

        case "newWindow":
            onRequestNewWindow?()
            reply(callbackId, result: true)

        case "closeWindow":
            onRequestCloseWindow?()
            reply(callbackId, result: true)

        case "getWindowCount":
            reply(callbackId, result: getWindowCount?() ?? 1)

        case "broadcastPrefs":
            guard !sessionClosed, let changes = payload as? [String: Any], !changes.isEmpty,
                  changes.keys.allSatisfy(SessionStore.sharedKeys.contains),
                  JSONSerialization.isValidJSONObject(changes) else {
                reply(callbackId, result: false)
                return
            }
            let update = sessions.savePreferences(changes)
            onPreferencesUpdated?(update.values)
            reply(callbackId, result: update.saved)

        case "openFileDialog":
            presentOpenPanel { files in
                self.reply(callbackId, result: files)
            }

        case "readFile":
            if let request = payload as? [String: Any], let path = request["filePath"] as? String, path.hasPrefix("/") {
                LocalFileStore.queue.async {
                    let url = URL(fileURLWithPath: path)
                    if request["revisionOnly"] as? Bool == true {
                        guard let stamp = try? LocalFileStamp.at(url), let bytes = try? stamp.read(url) else {
                            self.reply(callbackId, result: nil)
                            return
                        }
                        self.reply(callbackId, result: ["revision": LocalFileStore.digest(bytes), "fileIdentity": stamp.identity])
                    } else {
                        self.reply(callbackId, result: Self.readMarkdownFile(at: url))
                    }
                }
            } else {
                reply(callbackId, result: NSNull())
            }

        case "watchLocalFiles":
            if let request = payload as? [String: Any], let paths = request["paths"] as? [String] {
                localFiles.onChange = { [weak self] changes in
                    self?.sendCommand(type: "localFilesChanged", payload: changes)
                }
                localFiles.update(paths.filter { $0.hasPrefix("/") }, enabled: request["enabled"] as? Bool != false)
            }
            reply(callbackId, result: true)

        case "chooseImageDirectory":
            let path = (payload as? [String: Any])?["directory"] as? String ?? ""
            var start = path.hasPrefix("/") ? URL(fileURLWithPath: path, isDirectory: true) : nil
            while let current = start, !FileManager.default.fileExists(atPath: current.path) {
                start = current.path == "/" ? nil : current.deletingLastPathComponent()
            }
            presentDirectoryPicker(title: "选择图片目录", message: "选择或新建存放图片的目录",
                                   key: nil, existing: start) { url in
                self.reply(callbackId, result: url.map { ["path": $0.path] } ?? [:])
            }

        case "inspectImages":
            let request = payload as? [String: Any] ?? [:]
            LocalFileStore.queue.async {
                self.reply(callbackId, result: ImageAssetStore.inspect(request))
            }

        case "saveFile":
            guard let request = payload as? [String: Any], request["content"] is String else {
                reply(callbackId, result: ["saved": false])
                return
            }
            let submit: (URL, Bool) -> Void = { url, selected in
                LocalFileStore.queue.async {
                    var move: ImageAssetStore?
                    let result = LocalFileStore.save(request, to: url, selectedInPanel: selected, onMove: { move = $0 }) { options in
                        guard let backup = options["backup"] as? [String: Any],
                              let content = backup["content"] as? String, let name = backup["name"] as? String,
                              let limits = backup["limits"] as? [String: Any]
                        else { throw LocalFileError("缺少整理前版本信息") }
                        try Self.versionQueue.sync {
                            _ = try self.versions.handle([
                                "op": "create", "key": "local:" + url.path, "title": url.lastPathComponent,
                                "content": content, "name": name, "limits": limits, "kind": "manual",
                                "beforeOrganize": true, "preserveLegacySSH": true
                            ])
                        }
                    }
                    if let move {
                        self.verifyMovedImages(move, at: url, saved: result, callbackId: callbackId)
                    } else {
                        self.reply(callbackId, result: result)
                    }
                }
            }
            if let path = request["filePath"] as? String, path.hasPrefix("/"), request["forceSaveAs"] as? Bool != true {
                submit(URL(fileURLWithPath: path), false)
            } else {
                ensureDefaultDirectory { defaultDir in
                    guard let defaultDir else { self.reply(callbackId, result: ["saved": false]); return }
                    self.presentSavePanel(directoryURL: defaultDir, suggestedName: request["suggestedName"] as? String ?? "未命名.md") { url in
                        guard let url else { self.reply(callbackId, result: ["saved": false]); return }
                        submit(url, true)
                    }
                }
            }

        case "confirmCloseUnsaved":
            guard let request = payload as? [String: Any],
                  let docs = CloseCoordinator.documents(request), !docs.isEmpty else {
                reply(callbackId, result: "cancel")
                return
            }
            let language = request["language"] as? String ?? "zh"
            reply(callbackId, result: CloseCoordinator.confirm([docs], language: language))

        case "reportCloseWarning":
            if let request = payload as? [String: Any], let warning = request["warning"] as? String {
                CloseCoordinator.report(warning, language: request["language"] as? String ?? "zh")
            }
            reply(callbackId, result: true)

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
                self.presentExportPdfPanel(directoryURL: pdfDir, suggestedName: suggestedName, html: html,
                                           accentColor: accentColor, remoteHostId: dict["remoteHostId"] as? String) { result in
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
                    let removed = SSHManager.shared.removeCustomHost(id: id)
                    let hosts = SSHManager.shared.listHosts()
                    self.reply(callbackId, result: ["ok": removed, "hosts": hosts])
                }
            } else {
                reply(callbackId, result: ["ok": false])
            }

        case "sshTogglePin":
            if let dict = payload as? [String: Any],
               let hostId = dict["hostId"] as? String,
               let dirPath = dict["dirPath"] as? String {
                DispatchQueue.global(qos: .userInitiated).async {
                    guard let pins = SSHManager.shared.togglePinnedDir(hostId: hostId, dirPath: dirPath) else {
                        self.reply(callbackId, result: ["ok": false])
                        return
                    }
                    self.reply(callbackId, result: ["ok": true, "pinnedDirs": pins], sshChannel: hostId)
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
                    self.reply(callbackId, result: res, sshChannel: res["connectionId"] as? String)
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
                    let res = SSHManager.shared.health(hostId: hostId)
                    self.reply(callbackId, result: res, sshChannel: res["connectionId"] as? String)
                }
            } else {
                reply(callbackId, result: ["connected": false, "error": "缺少主机 ID"])
            }

        case "sshCheckFiles":
            if let dict = payload as? [String: Any], let hostId = dict["hostId"] as? String {
                let paths = dict["paths"] as? [String] ?? []
                let images = dict["images"] as? [String] ?? []
                DispatchQueue.global(qos: .utility).async {
                    let res = SSHManager.shared.checkFiles(hostId: hostId, paths: paths, images: images)
                    self.reply(callbackId, result: res, sshChannel: hostId)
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
                    self.reply(callbackId, result: res, sshChannel: hostId)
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
                    self.reply(callbackId, result: res, sshChannel: hostId)
                }
            } else {
                reply(callbackId, result: ["ok": false, "error": "参数不完整"])
            }

        case "sshWriteFile":
            if let dict = payload as? [String: Any],
               let hostId = dict["hostId"] as? String,
               let path = dict["path"] as? String,
               let content = dict["content"] as? String,
               let expectedRevision = dict["expectedRevision"] as? String {
                DispatchQueue.global(qos: .userInitiated).async {
                    let res = SSHManager.shared.writeRemoteFile(
                        hostId: hostId,
                        remotePath: path,
                        content: content,
                        expectedRevision: expectedRevision
                    )
                    self.reply(callbackId, result: res, sshChannel: hostId)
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
                    self.reply(callbackId, result: res, sshChannel: hostId)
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
                    owner: windowId,
                    downloadURLString: downloadUrl,
                    expectedSha256: sha256,
                    expectedVersion: dict["version"] as? String,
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
            UpdateManager.shared.cancelDownload(owner: windowId)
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
        key: String?,
        existing: URL?,
        completion: ((URL?) -> Void)?
    ) {
        let panel = NSOpenPanel()
        panel.title = title
        panel.message = message
        panel.prompt = key == nil ? "选择" : "设为默认目录"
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
            if let key { UserDefaults.standard.set(url.path, forKey: key) }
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
        try? LocalFileStore.read(url)
    }

    // Interactive opens report failures together. Background reads never show a panel.
    static func openMarkdownFiles(_ urls: [URL], report: ([String], Bool) -> Bool = confirmOpenTargets) -> [[String: Any]] {
        var files = [[String: Any]]()
        var failures = [String]()
        var targets = [URL]()
        func read(_ url: URL) {
            do {
                guard let file = try LocalFileStore.read(url) else { throw LocalFileError("文件不存在") }
                files.append(file)
            } catch {
                failures.append("\(url.path)\n\(error.localizedDescription)")
            }
        }
        for url in urls {
            if let stamp = try? LocalFileStamp.at(url), stamp.mode & S_IFMT == S_IFLNK {
                let target = url.resolvingSymlinksInPath()
                if (try? LocalFileStamp.at(target))?.regular == true {
                    failures.append("符号链接 · \(url.path)\n→ \(target.path)")
                    targets.append(target)
                    continue
                }
            }
            read(url)
        }
        if !failures.isEmpty, report(failures, !targets.isEmpty), !targets.isEmpty {
            failures.removeAll()
            targets.forEach(read)
            if !failures.isEmpty { _ = report(failures, false) }
        }
        return files
    }

    private static func confirmOpenTargets(_ failures: [String], _ hasTargets: Bool) -> Bool {
        let alert = NSAlert()
        alert.messageText = hasTargets ? "无法直接打开符号链接，是否打开指向的真实文件？" : "部分文件无法打开"
        alert.informativeText = failures.joined(separator: "\n\n")
        alert.addButton(withTitle: hasTargets ? "取消" : "好")
        if hasTargets { alert.addButton(withTitle: "打开真实文件") }
        return alert.runModal() == .alertSecondButtonReturn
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

    // Re-parse the committed Markdown before unlinking any originals. Never hold
    // the local writer queue while waiting for WebKit.
    private func verifyMovedImages(_ assets: ImageAssetStore, at url: URL, saved: [String: Any], callbackId: String) {
        DispatchQueue.main.async {
            self.webView?.callAsyncJavaScript(
                "return window.__sevenNoteCheckImages(text, paths)",
                arguments: ["text": saved["content"] as? String ?? "", "paths": assets.imagePaths], in: nil, in: .page
            ) { result in
                let verified = (try? result.get() as? Bool) == true
                LocalFileStore.queue.async {
                    var response = saved
                    let current = try? LocalFileStore.read(url)
                    let unchanged = current?["revision"] as? String == saved["revision"] as? String &&
                        current?["fileIdentity"] as? String == saved["fileIdentity"] as? String
                    let warning = verified && unchanged ? assets.finishMoves() : "无法核对已保存的图片引用，已保留原图"
                    if let warning {
                        response["warning"] = [saved["warning"] as? String, warning].compactMap { $0 }.joined(separator: "\n")
                    }
                    self.reply(callbackId, result: response)
                }
            }
        }
    }

    private func reply(_ callbackId: String, result: Any?, error: String? = nil,
                       sshChannel: String? = nil, rejectIfDisconnected: Bool = false) {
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
            // Another window can reconnect between the SSH response and JS dispatch.
            if let sshChannel, !SSHManager.shared.isCurrent(sshChannel) {
                let message = "SSH 连接已失效，请重新连接并确认服务器身份"
                if rejectIfDisconnected {
                    self.reply(callbackId, result: nil, error: message)
                } else {
                    self.reply(callbackId, result: ["ok": false, "connected": false, "saved": false,
                                                     "disconnected": true, "error": message])
                }
                return
            }
            self.webView?.evaluateJavaScript(js)
        }
    }

    private func presentOpenPanel(completion: @escaping ([[String: Any]]) -> Void) {
        let panel = NSOpenPanel()
        panel.resolvesAliases = false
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
            completion(Self.openMarkdownFiles(panel.urls))
        }

        if let win = window {
            panel.beginSheetModal(for: win, completionHandler: handler)
        } else {
            handler(panel.runModal())
        }
    }

    private func presentSavePanel(directoryURL: URL, suggestedName: String, completion: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedName
        if let markdown = UTType(filenameExtension: "md") { panel.allowedContentTypes = [markdown] }
        panel.canCreateDirectories = true
        panel.directoryURL = directoryURL
        let handler: (NSApplication.ModalResponse) -> Void = { response in
            completion(response == .OK ? panel.url : nil)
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
        remoteHostId: String?,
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
            PdfExporter.export(html: html, accentColor: accentColor, remoteHostId: remoteHostId, to: destURL) { success, error in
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
            let destination = Result { try ExportDestination(destURL) }
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    try DocxExporter.export(docJSON: docJSON, baseDir: baseDir, options: options, to: destination.get())
                    completion(["exported": true, "filePath": destURL.path, "title": destURL.lastPathComponent])
                } catch {
                    completion(["exported": false, "error": error.localizedDescription])
                }
            }
        }

        if let win = window {
            panel.beginSheetModal(for: win, completionHandler: handler)
        } else {
            handler(panel.runModal())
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
