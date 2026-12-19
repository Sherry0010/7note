// Run from the project root after building web/dist.
// swiftc -target "$(uname -m)-apple-macos13.0" macos/Sources/[[:upper:]]*.swift web/tests/WindowCloseRunner.swift -o build/window-close-runner
// ./build/window-close-runner
import AppKit
import WebKit

@main @MainActor
struct WindowCloseRunner {
    typealias Row = [String: Any]
    static var checks = 0

    static func check(_ passed: Bool, _ label: String) {
        guard passed else { print("Failed: " + label); exit(1) }
        checks += 1
    }

    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        // A main-queue timeout would hang along with a broken terminateLater.
        DispatchQueue.global().asyncAfter(deadline: .now() + 30) {
            print("Close test timed out")
            try? FileManager.default.removeItem(at: root)
            exit(1)
        }
        Task {
            do {
                try await run(root)
            } catch {
                print((error as NSError).userInfo)
                try? FileManager.default.removeItem(at: root)
                exit(1)
            }
        }
        app.run()
    }

    static func run(_ root: URL) async throws {
        try checkOpenFiles(root)
        try checkUpdates(root)
        try checkPreferences(root)
        let sessions = SessionStore(directory: root)
        let snapshots = VersionStore(root: root.appendingPathComponent("Backups"))
        func tabs(_ id: String) -> [Row] {
            sessions.loadWindowSession(windowId: id)?["tabs"] as? [Row] ?? []
        }
        // Disk safety when older clients supply raw SSH bodies and a live channel.
        let draft: Row = ["id": "draft", "content": "in progress", "isDraft": true, "savedContent": ""]
        let remote: Row = [
            "id": "remote", "content": "private", "savedContent": "private", "imports": ["private"],
            "remote": ["hostId": "test", "remotePath": "/a.md", "identity": "server",
                       "connectionId": "private", "content": "private"]
        ]
        let recovery: Row = ["activeTabId": "draft", "tabs": [draft, remote], "autoReload": true, "watchLocalFiles": false]
        let legacy = SessionStore(directory: root.appendingPathComponent("legacy-draft"))
        let legacyFile = legacy.dataDirectory.appendingPathComponent("session.json")
        try JSONSerialization.data(withJSONObject: recovery).write(to: legacyFile)
        check(legacy.saveWindowSession(windowId: "second", payload: ["tabs": []]), "second window saves before main")
        let migrated = SessionStore(directory: legacy.dataDirectory)
        let main = migrated.loadWindowSession(windowId: "main")
        check(migrated.savedWindowIds() == ["main", "second"] && main?["activeTabId"] as? String == "draft" &&
              (main?["tabs"] as? [Row])?.first?["content"] as? String == "in progress",
              "an interrupted upgrade keeps the original draft on cold start")
        check(try !String(contentsOf: legacyFile, encoding: .utf8).contains("private"), "migration discards SSH bodies and channels")
        check(sessions.saveWindowSession(windowId: "recovery", payload: recovery), "write recovery")
        check(tabs("recovery").first?["content"] as? String == "in progress", "recover draft after crash")
        let raw = try String(contentsOf: root.appendingPathComponent("session.json"), encoding: .utf8)
        check(!raw.contains("private"), "no SSH text, imports or active channel on disk")
        check(sessions.loadPreferences()["autoReload"] as? Bool == true &&
              sessions.loadPreferences()["watchLocalFiles"] as? Bool == false, "remember shared settings")
        let discarded = SessionStore.ClosingWindow(windowId: "recovery", session: recovery, discarded: ["draft", "remote"])
        let unapproved = SessionStore.ClosingWindow(windowId: "recovery", session: recovery, discarded: [])
        check(!sessions.finishClose([unapproved], keepWindows: true), "never commit a draft missing from the decision")
        let bad = SessionStore.ClosingWindow(windowId: "invalid", session: [:], discarded: [])
        check(!sessions.finishClose([discarded, bad], keepWindows: true) && tabs("recovery").count == 2, "no partial discard")
        check(sessions.finishClose([discarded], keepWindows: true), "commit confirmed discard")
        check(tabs("recovery").count == 1 && tabs("recovery")[0]["awaitingRemote"] as? Bool == true &&
              (tabs("recovery")[0]["remote"] as? Row)?["identity"] as? String == "server", "retain only SSH locator")
        check(sessions.loadWindowSession(windowId: "recovery")?["activeTabId"] as? String == "remote", "repair selection")
        check(sessions.finishClose([discarded], keepWindows: false) && sessions.savedWindowIds().isEmpty, "remove secondary window")
        let remaining: Row = ["activeTabId": "remote", "tabs": [remote]]
        var restoring = draft
        restoring["restorePending"] = true
        check(sessions.saveWindowSession(windowId: "main", payload: recovery), "seed two tabs")
        check(!sessions.saveWindowSession(windowId: "main", payload: recovery, detached: ("new", restoring)),
              "reject duplicate tab without changing the original layout")
        check(tabs("main").count == 2 && tabs("new").isEmpty, "no partial transfer")
        check(sessions.saveWindowSession(windowId: "main", payload: remaining, detached: ("new", restoring)),
              "move and persist the detached draft together")
        let cold = SessionStore(directory: root)
        let recovered = (cold.loadWindowSession(windowId: "new")?["tabs"] as? [Row])?.first
        check(recovered?["content"] as? String == "in progress" && recovered?["restorePending"] as? Bool == true &&
              tabs("main").count == 1, "cold recovery before destination WebKit is ready")
        check(sessions.saveWindowSession(windowId: "main", payload: ["activeTabId":"draft", "tabs":[draft]],
                                         detached: ("ssh", remote)) &&
              tabs("ssh").first?["content"] == nil && tabs("ssh").first?["awaitingRemote"] as? Bool == true,
              "SSH handoff persists only the locator")

        let local = CloseCoordinator.Document(id: "one", title: "note.md", path: "/one/note.md", backup: false, images: false)
        let ssh = CloseCoordinator.Document(id: "two", title: "note.md", path: "SSH host · /two/note.md", backup: true, images: true)
        let single = CloseCoordinator.confirmationAlert([[local]], language: "zh")!
        check(single.buttons.map(\.title) == ["保存", "不保存", "取消"] &&
              single.informativeText.contains("/one/note.md"), "single decision identifies the file")
        check(single.buttons[0].keyEquivalent == "\r" && single.buttons[2].keyEquivalent == "\u{1b}",
              "Return saves and Escape cancels")
        let multiple = CloseCoordinator.confirmationAlert([[local], [ssh]], language: "zh")!
        let names = ((multiple.accessoryView as? NSScrollView)?.documentView as? NSTextView)?.string ?? ""
        check(multiple.buttons.map(\.title) == ["全部保存", "全部不保存", "取消"] &&
              ["窗口 1", "/one/note.md", "窗口 2", "SSH host · /two/note.md"].allSatisfy(names.contains), "group paths by window")
        check(multiple.informativeText.contains("关闭备份") && multiple.informativeText.contains("图片数据") &&
              !single.informativeText.contains("关闭备份"), "explain enabled backups and image limitations")

        var views: [WKWebView] = []
        func editor(_ id: String, fresh: Bool = true) async -> WebBridge {
            let initial: Row? = fresh ? ["freshWindow": true, "backup": ["auto": false], "watchLocalFiles": false] : nil
            let bridge = WebBridge(windowId: id, initialSessionOverride: initial, sessions: sessions, versions: snapshots)
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            config.userContentController.add(bridge, name: "sevenNote")
            config.setURLSchemeHandler(AppSchemeHandler(webRoot: URL(fileURLWithPath: "web/dist", isDirectory: true)), forURLScheme: "app")
            config.userContentController.addUserScript(WKUserScript(source: """
                localStorage.setItem('sevenNote.lastAutoUpdateCheck', String(Date.now()))
                window.cmd = (type, payload) => window.__sevenNoteCommand({type, payload})
                window.typeText = text => {
                  const field = document.querySelector('#source-editor')
                  field.value = text
                  field.dispatchEvent(new InputEvent('input', { inputType: 'insertText', bubbles: true }))
                }
                """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
            let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 1100, height: 780), configuration: config)
            views.append(view)
            bridge.webView = view
            await withCheckedContinuation { ready in
                bridge.onReady = { ready.resume() }
                view.load(URLRequest(url: URL(string: "app://7note/index.html")!))
            }
            bridge.onReady = nil
            return bridge
        }
        @discardableResult
        func js(_ editor: WebBridge, _ script: String, arguments: Row = [:]) async throws -> Any? {
            try await withCheckedThrowingContinuation { callback in
                editor.webView!.callAsyncJavaScript(script, arguments: arguments, in: nil, in: .page) {
                    callback.resume(with: $0)
                }
            }
        }
        func unexpected(_ message: String, _ language: String) { print("Unexpected warning: " + message); exit(1) }
        defer { views.removeAll() }
        let sender = await editor("sender")
        let notified = try await js(sender, """
            return await new Promise(resolve => {
              const receive = window.__sevenNoteReceive
              window.__sevenNoteReceive = (id, result, error) => {
                if (id !== 'preference-test') return receive(id, result, error)
                window.__sevenNoteReceive = receive
                resolve(result)
              }
              window.webkit.messageHandlers.sevenNote.postMessage({
                id:'preference-test', action:'broadcastPrefs',
                payload:{backup:{auto:false,remote:false,backupPath:'~/current'}}
              })
            })
            """)
        func hasLatestBackup() -> Bool {
            let backup = SessionStore(directory: root).loadPreferences()["backup"] as? Row
            return backup?["backupPath"] as? String == "~/current" && backup?["remote"] as? Bool == false
        }
        check(notified as? Bool == true && hasLatestBackup(), "broadcast persisted before a window snapshot")
        try await js(sender, """
            cmd('toggleMode'); cmd('newTab'); typeText('moved draft')
            window.detach = async () => {
              document.querySelector('.tab-item.active').dispatchEvent(new MouseEvent('contextmenu', {bubbles:true}))
              document.getElementById('ctx-detach-tab').click()
              for (let n = 0; n < 100 && document.body.inert; n++) await new Promise(r => setTimeout(r, 20))
              return document.querySelectorAll('.tab-item').length
            }
            """)
        sender.onDetachTab = { _ in false }
        check(try await js(sender, "return await detach()") as? Int == 2, "failed detach keeps original tab")
        sender.onDetachTab = { payload in
            guard let tab = payload["tab"] as? Row, let remaining = payload["remaining"] as? Row else { return false }
            return sessions.saveWindowSession(windowId: "sender", payload: remaining, detached: ("receiver", tab))
        }
        check(try await js(sender, "return await detach()") as? Int == 1 &&
              tabs("receiver").first?["content"] as? String == "moved draft", "remove tab after successful native handoff")
        check(hasLatestBackup(), "detaching a tab cannot revert a backup change")
        let a = await editor("a")
        let b = await editor("b")
        var prompts = 0
        let clean = await CloseCoordinator.run([a, b], sessions: sessions, keepWindows: true, canCommit: { false },
                                               prompt: { _, _ in prompts += 1; return "cancel" }, notify: unexpected)
        check(!clean && prompts == 0 && !a.sessionClosed && !b.sessionClosed, "clean drafts skip prompt, interrupted quit releases both")
        let first = root.appendingPathComponent("one/note.md")
        let second = root.appendingPathComponent("two/note.md")
        for (bridge, file) in [(a, first), (b, second)] {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try "saved".write(to: file, atomically: true, encoding: .utf8)
            try await js(bridge, "cmd('openFiles', [file]); cmd('toggleMode'); typeText(text)",
                         arguments: ["file": WebBridge.readMarkdownFile(at: file)!, "text": bridge === a ? "new" : ""])
        }
        let canceled = await CloseCoordinator.run([a, b], sessions: sessions, keepWindows: true, prompt: { groups, _ in
            prompts += 1
            check(groups.map(\.count) == [1, 1] && groups[0][0].path == first.path && groups[1][0].path == second.path,
                  "distinguish same names and catch a cleared document")
            return "cancel"
        }, notify: unexpected)
        check(!canceled && prompts == 1, "a single quit prompt and both windows retained")
        check(try await js(a, "return document.querySelector('#source-editor').value") as? String == "new", "cancel retains edits")
        check(try await js(b, "return document.body.inert") as? Bool == false, "cancel resumes editing")
        // Emulate a rejected save in the second window after the first succeeds.
        try await js(b, """
            window.realClose = window.__sevenNoteClose
            window.__sevenNoteClose = (step,...args) => step === 'apply' ? {ok:false} : window.realClose(step,...args)
            """)
        let partial = await CloseCoordinator.run([a, b], sessions: sessions, keepWindows: true,
                                                  prompt: { _, _ in "save" }, notify: unexpected)
        check(!partial && !a.sessionClosed && !b.sessionClosed, "partial save leaves all windows open")
        check(try String(contentsOf: first, encoding: .utf8) == "new" &&
              String(contentsOf: second, encoding: .utf8) == "saved", "preserve successful writes")
        try await js(b, "window.__sevenNoteClose = window.realClose; cmd('newTab'); typeText('![](data:image/png;base64,QUJD)')")
        let stale = try await b.closeStep("inspect", token: "stale")
        check(CloseCoordinator.documents(stale)?.count == 2, "dirty draft and local note")
        check(try await b.closeStep("inspect", token: "second")["ok"] as? Bool == false, "reject overlapping close")
        _ = try await b.closeStep("cancel", token: "second")
        check(try await b.closeStep("inspect", token: "third")["ok"] as? Bool == false, "unrelated cancellation cannot release a close")
        try await js(b, "typeText('a later edit')")
        check(try await b.closeStep("apply", token: "stale", choice: "discard")["ok"] as? Bool == false, "new edits block close")
        _ = try await b.closeStep("cancel", token: "stale")
        try await js(b, "typeText('![](data:image/png;base64,QUJD)')")
        try await js(b, """
            window.__sevenNoteClose = async (step,...args) => {
              const result = await window.realClose(step,...args)
              if (step === 'apply') result.warning = 'Backup failed'
              return result
            }
            """)
        var warnings = [String]()
        let committed = await CloseCoordinator.run([a, b], sessions: sessions, keepWindows: true, prompt: { groups, _ in
            prompts += 1
            check(groups.map(\.count) == [0, 2] && groups[1][1].images, "only remaining dirty items including image-only draft")
            return "discard"
        }, notify: { message, _ in warnings.append(message) })
        check(committed && a.sessionClosed && b.sessionClosed, "commit all windows together")
        check(hasLatestBackup(), "stale close snapshots cannot revert a backup change")
        check(warnings == ["Backup failed"] && prompts == 2, "backup warning does not repeat the save prompt")
        try await js(b, """
            window.webkit.messageHandlers.sevenNote.postMessage({
              id: "delayed-session", action: "saveSession", payload: { tabs: [{id:'late'}] }
            })
            """)
        check(tabs("b").count == 1 && tabs("b")[0]["content"] as? String == "saved", "no discarded draft or discarded local text")
        try "changed while closed".write(to: second, atomically: true, encoding: .utf8)
        let reopened = await editor("b", fresh: false)
        check(try await js(reopened, "cmd('toggleMode'); return document.querySelector('#source-editor').value") as? String
                == "changed while closed", "normal restart loads disk")
        try await js(reopened, "typeText('more'); typeText('changed while closed')")
        let cleanClose = await CloseCoordinator.run([reopened], sessions: sessions, keepWindows: true,
            prompt: { _, _ in prompts += 1; return "cancel" }, notify: unexpected)
        check(cleanClose && prompts == 2, "returning to saved text needs no confirmation")
        let retry = await editor("a", fresh: false)
        try await js(retry, "cmd('toggleMode'); typeText('save at quit')")
        let blocked = root.appendingPathComponent("not-a-session-folder")
        try "blocked".write(to: blocked, atomically: true, encoding: .utf8)
        let refused = await CloseCoordinator.run([retry], sessions: SessionStore(directory: blocked), keepWindows: true,
            prompt: { _, _ in "save" }, notify: { message, _ in warnings.append(message) })
        check(!refused && !retry.sessionClosed && warnings.count == 2, "failed session write does not close a window")
        check(try String(contentsOf: first, encoding: .utf8) == "save at quit", "a successful file write remains saved")
        let retried = await CloseCoordinator.run([retry], sessions: sessions, keepWindows: true,
            prompt: { _, _ in prompts += 1; return "cancel" }, notify: unexpected)
        check(retried && prompts == 2, "retry a failed session commit without asking to save twice")

        // Withhold A's notification until B has changed a different checkbox.
        let left = await editor("left"), right = await editor("right")
        let baseline: Row = ["backup": ["auto": true, "remote": true, "onClose": true, "backupPath":"~/same"] as Row]
        check(sessions.savePreferences(baseline).saved, "seed shared backup settings")
        var updates = [Row]()
        for window in [left, right] {
            try await js(window, "cmd('syncPreferences', prefs)", arguments: ["prefs":baseline])
            window.onPreferencesUpdated = { updates.append($0) }
        }
        try await js(left, "document.getElementById('backup-remote').click()")
        try await js(right, "document.getElementById('backup-onClose').click()")
        let persisted = SessionStore(directory:root).loadPreferences()["backup"] as? Row
        check(updates.count == 2 && persisted?["remote"] as? Bool == false && persisted?["onClose"] as? Bool == false &&
              persisted?["backupPath"] as? String == "~/same", "two windows cannot re-enable SSH by changing another option")
        for window in [left,right] {
            for prefs in updates {
                try await js(window, "cmd('syncPreferences', prefs)", arguments: ["prefs":prefs])
            }
            check(try await js(window, """
              return !document.getElementById('backup-remote').checked && !document.getElementById('backup-onClose').checked &&
                document.getElementById('backup-backupPath').value === '~/same'
              """) as? Bool == true, "both senders receive the same merged settings")
        }

        let target = await editor("restart")
        try await js(target, "cmd('toggleMode'); typeText('unsaved before restart')")
        let quit = UpdateQuit(sessions, target)
        updateQuit = quit
        NSApp.delegate = quit
        quit.schedule()
    }

    // NSApp.delegate and WebBridge.webView are weak.
    private static var updateQuit: UpdateQuit?

    // Exercise the actual updater timer and AppKit quit loop with a suspended
    // local task. This test delegate never starts an installer.
    @MainActor final class UpdateQuit: NSObject, NSApplicationDelegate {
        let manager = UpdateManager()
        let sessions: SessionStore
        let editor: WebBridge
        let view: WKWebView
        var prompts = 0

        init(_ sessions: SessionStore, _ editor: WebBridge) {
            self.sessions = sessions
            self.editor = editor
            view = editor.webView!
        }

        func schedule() {
            let stage = sessions.dataDirectory.appendingPathComponent("restart-\(prompts)")
            let task = URLSession.shared.downloadTask(with: stage)
            let request = UpdateManager.Download(task: task, owner: editor.windowId,
                sha256: String(repeating: "a", count: 64), version: "9.9.9", progress: { _ in },
                completion: { check($0["restarting"] as? Bool == true, "updater requests restart") })
            check(manager.begin(request), "updater accepts initial request and retry")
            manager.scheduleRestart(for: task, script: stage.appendingPathComponent("unused.sh"))
        }

        func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
            let cancel = prompts == 0
            Task { @MainActor in
                let allowed = await CloseCoordinator.run([editor], sessions: sessions, keepWindows: true,
                    prompt: { groups, _ in
                        self.prompts += 1
                        check(groups.map(\.count) == [1], "update quit sees the unsaved draft")
                        return cancel ? "cancel" : "discard"
                    }, notify: { message, _ in check(false, message) })
                check(allowed == !cancel && editor.sessionClosed == allowed, "quit follows the update decision")
                if cancel {
                    check(manager.cancelStagedRestart() == editor.windowId,
                          "quit cancellation notifies the window that requested the update")
                }
                sender.reply(toApplicationShouldTerminate: allowed)
                if cancel { schedule() }
            }
            return .terminateLater
        }

        func applicationWillTerminate(_ notification: Notification) {
            check(prompts == 2 && editor.sessionClosed, "only the confirmed retry terminates the app")
            try? FileManager.default.removeItem(at: sessions.dataDirectory)
            print("\(checks) session and window close checks passed")
        }
    }

    static func checkPreferences(_ root: URL) throws {
        let dir = root.appendingPathComponent("legacy")
        let sessions = SessionStore(directory: dir)
        let file = dir.appendingPathComponent("session.json")
        let stale: Row = ["theme": "light", "fontSize": "standard", "sidebarOpen": false, "tabs": [["id": "note"]]]
        try JSONSerialization.data(withJSONObject: stale).write(to: file)
        check(sessions.savePreferences(["theme": "dark", "autoSaveFiles": false]).saved, "update legacy settings")
        let restored = SessionStore(directory: dir).loadWindowSession(windowId: "main")
        check(restored?["theme"] as? String == "dark" && restored?["fontSize"] as? String == "standard" &&
              (restored?["tabs"] as? [Row])?.first?["id"] as? String == "note", "legacy draft and unrelated settings preserved")
        check(sessions.saveWindowSession(windowId: "main", payload: stale), "write older snapshot")
        check(sessions.saveWindowSession(windowId: "main", payload: ["sidebarOpen": true, "tabs": []]), "change window layout")
        let prefs = sessions.loadPreferences()
        check(prefs["theme"] as? String == "dark" && prefs["sidebarOpen"] as? Bool == true, "only layout accepts subsequent snapshots")

        let protectedSettings = SessionStore(directory: root.appendingPathComponent("saved-opt-out"))
        let protectedFile = protectedSettings.dataDirectory.appendingPathComponent("session.json")
        check(protectedSettings.savePreferences(["backup":["remote":false, "backupPath":"~/my-private"] as Row]).saved,
              "store SSH opt-out before an unrelated write fails")
        let reader = SessionStore(directory:protectedSettings.dataDirectory)
        _ = reader.loadPreferences()
        try Data("unreadable".utf8).write(to:protectedFile)
        let result = reader.savePreferences(["backup":["onClose":false]])
        let fallback = result.values["backup"] as? Row
        check(!result.saved && fallback?["remote"] as? Bool == false && fallback?["backupPath"] as? String == "~/my-private",
              "a failed partial write cannot broadcast defaults over an SSH opt-out")
        check(reader.saveWindowSession(windowId:"main",payload:["tabs":[], "backup":["remote":true]]),
              "recover settings after an interrupted write")
        let reloaded = SessionStore(directory:protectedSettings.dataDirectory).loadPreferences()["backup"] as? Row
        check(reloaded?["remote"] as? Bool == false && reloaded?["onClose"] as? Bool == false &&
              reloaded?["backupPath"] as? String == "~/my-private", "retain unrelated fields across recovery and restart")

        let retry = SessionStore(directory: root.appendingPathComponent("retry"))
        let unavailable = retry.dataDirectory.appendingPathComponent("session.json")
        let damaged = Data("corrupt".utf8)
        try damaged.write(to: unavailable)
        check(!retry.savePreferences(["autoSaveFiles": false]).saved, "failed preference save reported")
        check(!retry.savePreferences(["backup":["remote":false]]).saved, "remember an offline SSH opt-out")
        let queued = retry.savePreferences(["backup":["onClose":false]])
        let pendingGroup = queued.values["backup"] as? Row
        check(!queued.saved && pendingGroup?["remote"] as? Bool == false && pendingGroup?["onClose"] as? Bool == false,
              "pending edits to different fields merge even during a disk failure")
        check(try Data(contentsOf: unavailable) == damaged, "unreadable recovery data not replaced")
        check(retry.loadPreferences()["autoSaveFiles"] as? Bool == false, "new windows use the latest pending preferences")
        let files = FileManager.default
        func backups() throws -> [URL] {
            try files.contentsOfDirectory(at: retry.dataDirectory, includingPropertiesForKeys: nil)
                .filter { $0.lastPathComponent != "session.json" }
        }
        check(try backups().isEmpty, "preference update alone cannot rebuild a session")
        let closed = SessionStore.ClosingWindow(windowId: "other", session: ["autoSaveFiles": true, "tabs": []], discarded: [])
        check(retry.finishClose([closed], keepWindows: true), "malformed JSON does not permanently block quit")
        let copies = try backups()
        check(try copies.count == 1 && Data(contentsOf: copies[0]) == damaged, "damaged bytes preserved before rebuilding")
        check(SessionStore(directory: retry.dataDirectory).loadPreferences()["autoSaveFiles"] as? Bool == false,
              "failed preferences retried before an older snapshot")
        let recovered = SessionStore(directory: retry.dataDirectory).loadPreferences()["backup"] as? Row
        check(recovered?["remote"] as? Bool == false && recovered?["onClose"] as? Bool == false, "persist both pending fields after recovery")
        check(retry.saveWindowSession(windowId: "other", payload: ["tabs": []]), "normal session saves after recovery")
        check(try backups() == copies, "normal sessions create no extra recovery files")
        try files.removeItem(at: unavailable)
        try files.createSymbolicLink(at: unavailable, withDestinationURL: copies[0])
        check(!retry.finishClose([closed], keepWindows: true), "never repair a symlink instead of a session")
        check(try files.destinationOfSymbolicLink(atPath: unavailable.path) == copies[0].path, "session link not replaced")
    }

    static func checkOpenFiles(_ root: URL) throws {
        let file = root.appendingPathComponent("note.md")
        let link = root.appendingPathComponent("link.md")
        let missing = root.appendingPathComponent("missing.md")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try "note".write(to: file, atomically: true, encoding: .utf8)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: file)
        let partial = WebBridge.openMarkdownFiles([file, link, missing]) { messages, canResolve in
            check(canResolve && messages.count == 2 && messages[0].contains(link.path) &&
                  messages[1].contains(missing.path), "report all failed paths")
            return false
        }
        check(partial.count == 1 && partial.first?["content"] as? String == "note", "cancel link keeps ordinary document")
        let resolved = WebBridge.openMarkdownFiles([link]) { _, canResolve in canResolve }
        check(resolved.first?["filePath"] as? String == file.resolvingSymlinksInPath().path &&
              WebBridge.readMarkdownFile(at: link) == nil, "explicit target open never follows links on background reads")
    }

    static func checkUpdates(_ root: URL) throws {
        let manager = UpdateManager()
        let mirror = "https://mirror.example.invalid/release.ZIP?token=temporary"
        let release = UpdateManager.githubReleasesPage + "/tag/v9.9.9"
        let digest = String(repeating: "Ab01", count: 16)
        for bad in ["", "n/a", "9..1", "9.0.0-preview"] {
            let reply = manager.updateInfo(version: bad, download: mirror, digest: digest)
            check(reply["ok"] as? Bool == false && reply["hasUpdate"] == nil, "reject malformed update \(bad)")
        }
        let valid = manager.updateInfo(version: "9.9.9", download: mirror, digest: digest, page: release)
        check(valid["canAutoInstall"] as? Bool == true && valid["downloadUrl"] as? String == mirror &&
              valid["sha256"] as? String == digest.lowercased(), "allow HTTPS mirror ZIP with 64 hex digits")
        let invalid: [String?] = [nil, "", String(digest.dropLast()), digest + "0", digest.dropLast() + "z",
                                  digest.dropLast() + "３", digest + "\n"]
        for hash in invalid {
            let info = manager.updateInfo(version: "9.9.9", download: mirror, digest: hash, page: release)
            check(info["canAutoInstall"] as? Bool == false && info["downloadUrl"] as? String == release,
                  "invalid hash only offers manual release page")
        }
        for url in ["http://mirror.example.invalid/release.zip", "file:///tmp/app.zip", "https:///broken.zip",
                    "https://example.invalid/other?name=update.zip", "https://example.invalid/update.zip.exe"] {
            let info = manager.updateInfo(version: "9.9.9", download: url, digest: digest, page: url)
            check(info["canAutoInstall"] as? Bool == false &&
                  info["downloadUrl"] as? String == UpdateManager.githubReleasesPage, "reject invalid update URL")
        }
        let fallback = manager.updateInfo(version: "9.9.9", page: release)
        check(fallback["canAutoInstall"] as? Bool == false && fallback["downloadUrl"] as? String == release,
              "GitHub fallback has no verified archive")
        for page in [mirror, UpdateManager.githubReleasesPage + "/download/v9.9.9/update.zip", release + "/../../download/app.zip"] {
            let info = manager.updateInfo(version: "9.9.9", download: mirror, page: page)
            check(info["htmlUrl"] as? String == UpdateManager.githubReleasesPage, "never open an unverified archive manually")
        }
        let app = root.appendingPathComponent("Sample.app")
        let plist = app.appendingPathComponent("Contents/Info.plist")
        let expected = "test.7note"
        try FileManager.default.createDirectory(at: plist.deletingLastPathComponent(), withIntermediateDirectories: true)
        check(UpdateManager.bundleInfo(app, expected: expected) == nil, "reject missing update Info.plist")
        for candidate in [nil, "", "other.app", expected] as [String?] {
            let data = try PropertyListSerialization.data(fromPropertyList: candidate.map { ["CFBundleIdentifier": $0] } ?? [:],
                                                          format: .xml, options: 0)
            try data.write(to: plist)
            check((UpdateManager.bundleInfo(app, expected: expected) != nil) == (candidate == expected),
                  "require a nonempty matching identifier")
        }
        check(UpdateManager.bundleInfo(app, expected: nil) == nil, "unknown running identifier blocks installation")
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        var replies = [Row]()
        // Suspended local tasks exercise the real cancellation paths without a download or install.
        func request(_ owner: String) -> UpdateManager.Download {
            .init(task: session.downloadTask(with: root), owner: owner, sha256: digest.lowercased(), version: "9.9.9",
                  progress: { _ in }, completion: { replies.append($0) })
        }
        let a = request("a"), b = request("b")
        let redirect = HTTPURLResponse(url: URL(string: mirror)!, statusCode: 302, httpVersion: nil, headerFields: nil)!
        for scheme in ["https", "http"] {
            let next = URLRequest(url: URL(string: "\(scheme)://cdn.example.invalid/assets/123?token=temporary")!)
            var called = false
            manager.urlSession(session, task: a.task, willPerformHTTPRedirection: redirect, newRequest: next) { proposed in
                called = true
                check(proposed?.url == (scheme == "https" ? next.url : nil), "refuse HTTP downgrade on archive redirect")
            }
            check(called, "redirect answered")
        }
        check(manager.begin(a) && !manager.begin(b) && replies.first?["error"] != nil, "second window gets a busy reply")
        manager.cancelDownload(owner: "b")
        check(replies.count == 1, "another window cannot cancel the owner")
        manager.cancelDownload(owner: "a")
        check(replies.count == 2 && replies.last?["cancelled"] as? Bool == true, "cancel completes the pending request")
        let retry = request("b")
        check(manager.begin(retry), "retry after cancellation")
        manager.urlSession(session, task: a.task, didCompleteWithError: URLError(.cancelled))
        check(replies.count == 2, "late callback cannot finish the retry")
        manager.urlSession(session, downloadTask: retry.task, didFinishDownloadingTo: root.appendingPathComponent("note.md"))
        check(replies.count == 3 && (replies.last?["error"] as? String)?.contains("SHA-256") == true &&
              FileManager.default.fileExists(atPath: root.appendingPathComponent("note.md").path),
              "wrong checksum stops before extraction and completes the request")
        let stage = root.appendingPathComponent("staged")
        try FileManager.default.createDirectory(at: stage, withIntermediateDirectories: true)
        let ready = request("a")
        check(manager.begin(ready), "retry after failed staging")
        manager.scheduleRestart(for: ready.task, script: stage.appendingPathComponent("test.sh"))
        manager.cancelDownload(owner: "b")
        check(FileManager.default.fileExists(atPath: stage.path) && replies.last?["restarting"] as? Bool == true,
              "staged restart remains owned by the requesting window")
        manager.cancelStagedRestart()
        check(!FileManager.default.fileExists(atPath: stage.path) && manager.begin(request("b")), "cancelled quit permits retry")
        manager.cancelDownload(owner: "b")
    }
}
