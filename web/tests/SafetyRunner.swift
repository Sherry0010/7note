// Build after web/dist with swiftc macos/Sources/[[:upper:]]*.swift web/tests/SafetyRunner.swift -o build/safety
// Run from the project root. The file bridge and WebKit are real. SSH and save panels are fixtures.
import AppKit
import WebKit

@main
@MainActor
final class SafetyRunner: NSObject, WKScriptMessageHandler {
    typealias Row = [String: Any]
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private var view: WKWebView!
    private var testWindow: NSWindow?
    private var bridge: WebBridge!
    private var remote = "remote0"
    private var connection = "first"
    private var writes = 0
    private var wrongHost = 0
    private var panel = "Copy/Save.md"
    private var delay = false
    private var saves = 0
    private var fullReads = 0
    private var exportHTML = ""
    private let slowStarted = DispatchSemaphore(value: 0)
    private let releaseSlow = DispatchSemaphore(value: 0)
    private var heldAction = ""
    private var heldReply: (() -> Void)?
    private var directories = [String]()

    static func main() throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let runner = SafetyRunner()
        try runner.start()
        NSApp.run()
    }

    private func finish(_ message: String, _ success: Bool = false) -> Never {
        print(message)
        try? FileManager.default.removeItem(at: root)
        exit(success ? 0 : 1)
    }

    private func start() throws {
        let sessions = SessionStore(directory: root)
        let versions = VersionStore(root: root.appendingPathComponent("Backups"))
        try FileManager.default.createDirectory(at: root.appendingPathComponent("Copy"), withIntermediateDirectories: true)
        let tab: Row = ["id": "remote", "title": "Remote.md", "awaitingRemote": true, "isDraft": false,
                        "remote": ["hostId": "alias", "hostAlias": "alias", "remotePath": "/Remote.md", "identity": "original"]]
        let remoteVersions = RemoteVersionStore { [slowStarted, releaseSlow] channel, _, _, _ in
            precondition(channel == "slow")
            slowStarted.signal()
            _ = releaseSlow.wait(timeout: .now() + 15)
            throw CocoaError(.userCancelled)
        }
        bridge = WebBridge(windowId: "isolated", initialSessionOverride: ["tabs": [tab], "backup": ["remote": false, "backupPath": "~/test"] as Row],
                           sessions: sessions, versions: versions, remoteVersions: remoteVersions)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(self, name: "sevenNote")
        config.userContentController.addUserScript(WKUserScript(
            source: "localStorage.setItem('sevenNote.lastAutoUpdateCheck', String(Date.now()))",
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
        config.setURLSchemeHandler(LocalImageSchemeHandler(), forURLScheme: "localimg")
        config.setURLSchemeHandler(AppSchemeHandler(webRoot: URL(fileURLWithPath: "web/dist", isDirectory: true)), forURLScheme: "app")
        view = WKWebView(frame: NSRect(x: 0, y: 0, width: 1100, height: 780), configuration: config)
        bridge.webView = view
        let suite: String
        switch CommandLine.arguments.dropFirst().first {
        case "--ssh": suite = "ssh-races"
        case "--policy": suite = "ssh-backups"
        case "--images": suite = "image-races"
        case "--interaction":
            suite = "interaction"
            // WebKit needs an AppKit undo manager for text fields. Keep the window offscreen.
            testWindow = NSWindow(contentRect: view.frame, styleMask: [.titled], backing: .buffered, defer: false)
            testWindow?.contentView = view
            testWindow?.makeFirstResponder(view)
        default: suite = "safety"
        }
        let script = try ["safety-helpers", suite].map {
            try String(contentsOfFile: "web/tests/\($0).js", encoding: .utf8)
        }.joined(separator: "\n")
        bridge.onReady = { [self] in
            view.callAsyncJavaScript(script, arguments: ["root":root.path], in: nil, in: .page) { result in
                switch result {
                case .failure(let error): self.finish(String(describing: (error as NSError).userInfo))
                case .success(let value):
                    guard self.wrongHost == 0 else { self.finish("Accessed a different server") }
                    self.finish(String(describing: value), true)
                }
            }
        }
        view.load(URLRequest(url: URL(string: "app://7note/index.html")!))
        DispatchQueue.main.asyncAfter(deadline: .now() + 75) { self.finish("Timed out") }
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? Row, let id = body["id"] as? String, let action = body["action"] as? String else { return }
        let p = body["payload"] as? Row ?? [:]
        func send(_ value: Any) {
            view.callAsyncJavaScript("window.__sevenNoteReceive(id, value)", arguments: ["id":id, "value":value], in: nil, in: .page)
        }
        let host: Row = ["id":"alias", "alias":"alias", "connected":true,
                         "identity":connection == "other" ? "different" : "original", "connectionId":connection,
                         "homeDir":"~", "defaultPath":"~", "pinnedDirs":connection == "other" ? [] : ["/private/A"]]
        if action == "readFile" && p["revisionOnly"] as? Bool != true { fullReads += 1 }
        if action == heldAction && (action != "readFile" || p["revisionOnly"] as? Bool != true) {
            heldAction = ""
            heldReply = { [self] in
                if action == "sshReadFile" { send(["ok":true, "content":remote, "revision":remote] as Row) }
                else { bridge.userContentController(controller, didReceive: message) }
            }
            return
        }
        if ["sshReadFile","sshWriteFile","sshCheckFiles"].contains(action) {
            // A foreground poll may still carry a revoked handle while health is pending.
            guard p["hostId"] as? String == connection else {
                send(["ok":false,"disconnected":true])
                return
            }
            if connection == "other" { wrongHost += 1 }
        }
        switch action {
        case "wait":
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(p["ms"] as? Int ?? 20)) { send(true) }
        case "progress":
            print(p["label"] ?? "")
            fflush(stdout)
        case "exportPdf":
            exportHTML = p["html"] as? String ?? ""
            send(["exported":false])
        case "versions" where p["key"] as? String == "ssh:slow:/test.md":
            bridge.userContentController(controller, didReceive: message)
        case "slowStarted":
            send(slowStarted.wait(timeout: .now()) == .success)
        case "releaseSlow":
            releaseSlow.signal()
            send(true)
        case "versions" where (p["key"] as? String)?.hasPrefix("ssh:") == true:
            guard heldAction == "failBackup" else { finish("Unexpected SSH backup") }
            heldAction = ""
            heldReply = { [self] in
                view.callAsyncJavaScript("window.__sevenNoteReceive(id, null, 'fixture backup failed')", arguments: ["id":id], in: nil, in: .page)
            }
        case "fixture":
            let path = p["file"] as? String ?? "Note.md"
            guard !path.contains("..") && !path.hasPrefix("/") else { finish("Invalid fixture") }
            let file = root.appendingPathComponent(path)
            if let content = p["text"] as? String { try! content.write(to: file, atomically: true, encoding: .utf8) }
            if let image = p["image"] as? String { try! Data(base64Encoded: image)!.write(to: file) }
            if let text = p["remote"] as? String { remote = text }
            if let target = p["connection"] as? String { connection = target }
            if let next = p["panel"] as? String { panel = next }
            if let wait = p["delay"] as? Bool { delay = wait }
            if let hold = p["hold"] as? String { heldAction = hold }
            if p["release"] as? Bool == true { heldReply?(); heldReply = nil }
            if let name = p["rename"] as? String, !name.contains("/"), name.hasSuffix(".md") {
                try! FileManager.default.moveItem(at: file, to: root.appendingPathComponent(name))
            }
            if p["delete"] as? Bool == true { try! FileManager.default.removeItem(at: file) }
            let files = (try? FileManager.default.subpathsOfDirectory(atPath: root.path)) ?? []
            send(["file": (try? LocalFileStore.read(file)) ?? [:], "paths":files,
                  "held":heldReply != nil, "directories":directories, "fullReads":fullReads, "exportHTML":exportHTML,
                  "saves":saves, "writes":writes, "remote":remote, "wrong":wrongHost] as Row)
        case "sshListDir":
            let requested = p["path"] as? String ?? ""
            if connection == "other" && requested.contains("/private/A") { wrongHost += 1 }
            directories.append(connection + ":" + requested)
            send(["ok":true,"entries":[],"path":connection == "other" ? "/home/B" : "/private/A"] as Row)
        case "sshListHosts": send([host])
        case "sshHealth", "sshConnect": send(connection == "offline" ? ["connected":false] as Row : host)
        case "sshCheckFiles": send(["ok":true, "files":["/Remote.md":["revision":remote]], "images":[:]] as Row)
        case "sshReadFile": send(["ok":true, "content":remote, "revision":remote] as Row)
        case "sshWriteFile":
            if p["expectedRevision"] as? String != remote {
                send(["saved":false, "conflict":true, "revision":remote] as Row)
            } else {
                writes += 1
                remote = p["content"] as! String
                send(["saved":true, "revision":remote] as Row)
            }
        case "chooseImageDirectory": send(["path":root.appendingPathComponent("Selected").path])
        case "saveFile":
            saves += 1
            if p["forceSaveAs"] as? Bool == true || !(p["filePath"] is String) {
                send(LocalFileStore.save(p, to: root.appendingPathComponent(panel), selectedInPanel: true))
            } else if delay {
                delay = false
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(250)) { [self] in
                    bridge.userContentController(controller, didReceive: message)
                }
            } else { bridge.userContentController(controller, didReceive: message) }
        default:
            guard !action.hasPrefix("ssh") && !["confirmCloseUnsaved", "checkUpdates", "installUpdate", "cancelUpdate", "exportDocx"].contains(action) else {
                finish("Unexpected bridge action \(action)")
            }
            bridge.userContentController(controller, didReceive: message)
        }
    }
}
