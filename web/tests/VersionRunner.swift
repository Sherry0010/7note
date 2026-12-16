// After building web/dist, run from the project root on macOS:
// swiftc -target "$(uname -m)-apple-macos13.0" macos/Sources/[A-Z]*.swift web/tests/VersionRunner.swift -o build/version-runner
// ./build/version-runner
import AppKit
import WebKit

@main
struct VersionRunner {
    @MainActor static func main() throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let sessions = SessionStore(directory: root)
        let snapshots = VersionStore(root: root.appendingPathComponent("Backups"))
        let file = root.appendingPathComponent("Sample.md")
        try "# 试验记录".write(to: file, atomically: true, encoding: .utf8)
        let legacy = "旧稿\n\n\n\n&nbsp;\n\n末尾"
        let legacyKey = "local:" + file.path
        let seeded = try snapshots.handle(["op":"create", "key":legacyKey, "kind":"manual",
                                           "title":"Sample.md", "name":"旧格式", "content":legacy])
        let bridge = WebBridge(windowId: "test", initialSessionOverride: ["freshWindow": true],
                               sessions: sessions, versions: snapshots)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(bridge, name: "sevenNote")
        config.userContentController.addUserScript(WKUserScript(
            source: "localStorage.setItem('sevenNote.lastAutoUpdateCheck', String(Date.now()))",
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
        config.setURLSchemeHandler(AppSchemeHandler(webRoot: URL(fileURLWithPath: "web/dist", isDirectory: true)), forURLScheme: "app")
        let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 1100, height: 780), configuration: config)
        bridge.webView = view
        let script = try String(contentsOfFile: "web/tests/versions.js", encoding: .utf8)
        func finish(_ message: String, _ success: Bool = false) -> Never {
            print(message)
            try? FileManager.default.removeItem(at: root)
            exit(success ? 0 : 1)
        }
        bridge.onReady = {
            view.callAsyncJavaScript(script, arguments: ["path": file.path], in: nil, in: .page) { result in
                switch result {
                case .failure(let error): finish(String(describing: (error as NSError).userInfo))
                case .success(let value):
                    let blankPath = file.path + ".blank.md"
                    let key = "local:" + blankPath
                    let expected = "甲" + String(repeating: "\n", count: 6) + "乙"
                    guard (try? String(contentsOfFile: blankPath, encoding: .utf8)) == expected,
                          let versions = try? snapshots.handle(["op":"list", "key":key])["versions"] as? [[String: Any]],
                          let versionID = versions.first?["id"] as? String,
                          (try? snapshots.handle(["op":"read", "key":key, "id":versionID])["content"] as? String) == expected
                    else { finish("Blank paragraphs changed in the file or raw snapshot") }
                    guard let entry = seeded["version"] as? [String: Any], let oldID = entry["id"] as? String,
                          (try? snapshots.handle(["op":"read", "key":legacyKey, "id":oldID])["content"] as? String) == legacy
                    else { finish("Reading or restoring a legacy backup changed its original bytes") }
                    bridge.requestCloseFlush { ok in
                        guard ok, let saved = sessions.loadWindowSession(windowId: "test"),
                              let settings = saved["backup"] as? [String: Any], settings["minutes"] as? Int == 15,
                              let tabs = saved["tabs"] as? [[String: Any]],
                              let draft = tabs.last, let id = draft["id"] as? String,
                              tabs.first?["restorePending"] as? Bool == true,
                              (try? String(contentsOf: file, encoding: .utf8)) == "# 试验记录",
                              let list = try? snapshots.handle(["op":"list", "key":"draft:" + id])["versions"] as? [[String: Any]],
                              list.first?["kind"] as? String == "auto",
                              let backupID = list.first?["id"] as? String,
                              (try? snapshots.handle(["op":"read", "key":"draft:" + id, "id":backupID])["content"] as? String) == "退出前的内容"
                        else { finish("Close backup, session or original-file check failed") }
                        finish("\(value) + close flush, pending restore and original file verified", true)
                    }
                }
            }
        }
        view.load(URLRequest(url: URL(string: "app://7note/index.html")!))
        DispatchQueue.main.asyncAfter(deadline: .now() + 30) { finish("Timed out") }
        app.run()
    }
}
