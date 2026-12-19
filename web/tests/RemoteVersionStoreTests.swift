// Offline integration tests. A local Python process takes the place of SSH.
// swiftc -target "$(uname -m)-apple-macos13.0" macos/Sources/{SessionStore,VersionStore,RemoteVersionStore,SSHManager}.swift web/tests/RemoteVersionStoreTests.swift -o build/remote-version-tests
// ./build/remote-version-tests
import Foundation

@main
struct RemoteVersionStoreTests {
    typealias Row = [String: Any]

    static func main() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? fm.removeItem(at: root) }
        let local = root.appendingPathComponent("Mac")
        let server = root.appendingPathComponent("模拟服务器 ' SSH")
        var now = Date()
        let store = VersionStore(root: local, now: { now })
        let prefix = "ssh:test%3Achannel:"
        let a = prefix + "/data/test:one.md"
        let b = prefix + "/data/'目录'/test:one.md"
        var checks = 0
        func check(_ condition: Bool, _ label: String) {
            precondition(condition, label)
            checks += 1
        }
        func mustFail(_ action: () throws -> Row, _ label: String) {
            do { _ = try action(); preconditionFailure(label) } catch { checks += 1 }
        }

        var failMetadata = false
        var elapsedDays = 0
        let remote = RemoteVersionStore { host, script, payload, _ in
            precondition(host == "test:channel" && payload["key"] == nil)
            precondition(["list", "documents", "read", "create"].contains(payload["op"] as! String))
            let task = Process()
            task.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
            let clock = (payload["path"] as? String)?.hasPrefix("/late-") == true
                ? "import time; time.time = lambda: 1750000000.0 + \(elapsedDays) * 86400\n" : ""
            let fault = failMetadata ? """
            import errno, os
            replace = os.replace
            def inject(src, dst):
                if dst.endswith('/document.json'):
                    raise OSError(errno.ENOSPC, 'simulated disk full')
                return replace(src, dst)
            os.replace = inject
            """ : ""
            task.arguments = ["-I","-B","-X","utf8","-c",clock + fault + "\n" + script]
            let input = Pipe(), output = Pipe()
            task.standardInput = input
            task.standardOutput = output
            try task.run()
            try input.fileHandleForWriting.write(contentsOf: JSONSerialization.data(withJSONObject: payload))
            try input.fileHandleForWriting.close()
            let data = output.fileHandleForReading.readDataToEndOfFile()
            task.waitUntilExit()
            precondition(task.terminationStatus == 0)
            return try JSONSerialization.jsonObject(with: data) as! Row
        }
        @discardableResult func call(_ op: String, _ key: String, _ extras: Row = [:]) throws -> Row {
            let folder = key.hasPrefix(prefix + "/late-") ? root.appendingPathComponent("late") : server
            var data: Row = ["op":op, "key":key, "backupPath":folder.path]
            data.merge(extras) { _, new in new }
            return try remote.handle(data)
        }
        @discardableResult func create(_ key: String, _ text: String, _ kind: String = "auto", _ limits: Row = [:]) throws -> Row {
            try call("create", key, ["content":text, "kind":kind, "title":"文件.md", "limits":limits])
        }
        func list(_ key: String) throws -> [Row] {
            try call("list", key)["versions"] as! [Row]
        }
        func snapshots() -> [URL] {
            let dir = server.appendingPathComponent("snapshots")
            return fm.enumerator(at: dir, includingPropertiesForKeys: nil)!.compactMap {
                guard let url = $0 as? URL, url.pathExtension == "md" else { return nil }
                return url
            }
        }
        for op in ["migrate", "prepare", "import"] {
            mustFail({ try call(op, prefix) }, "obsolete operation refused before transport")
        }
        check(!fm.fileExists(atPath: server.path), "no remote directory before a normal operation")
        let unused = root.appendingPathComponent("unused/backups")
        check(try (call("list", a, ["backupPath":unused.path])["versions"] as? [Row])?.isEmpty == true,
              "query missing store without initializing it")
        mustFail({try call("read", a, ["backupPath":unused.path, "id":"missing"])}, "read missing store")
        check(!fm.fileExists(atPath:unused.deletingLastPathComponent().path), "no parent directory on query")
        try fm.createDirectory(at:unused, withIntermediateDirectories:true)
        check(try (call("list", a, ["backupPath":unused.path])["versions"] as? [Row])?.isEmpty == true,
              "empty directory has empty history")
        check(try (call("documents", prefix, ["backupPath":unused.path])["documents"] as? [Row])?.isEmpty == true,
              "empty document list")
        check(try fm.contentsOfDirectory(atPath:unused.path).isEmpty, "queries leave no marker or subfolders")
        let text = "# 远程文档\n\n你好 📝\r\n![图片](./a.png)\n"
        try create(a, text, "initial")
        check(try create(a, text)["skipped"] as? Bool == true, "dedup adjacent automatic backups")
        let documents = server.appendingPathComponent("documents")
        let infoA = try fm.contentsOfDirectory(at: documents, includingPropertiesForKeys: nil).first!
            .appendingPathComponent("document.json")
        failMetadata = true
        mustFail({try create(b, text, "beforeOverwrite")}, "fail first metadata commit for B")
        failMetadata = false
        check(try list(b).isEmpty, "no partial history after first commit fails")
        check(try (call("documents", prefix)["documents"] as? [Row])?.count == 1, "ignore uncommitted B")
        let versionsB = try fm.contentsOfDirectory(at: documents, includingPropertiesForKeys: nil)
            .first { $0.lastPathComponent != infoA.deletingLastPathComponent().lastPathComponent }!
            .appendingPathComponent("versions")
        func checkBlockedCleanup() throws {
            try fm.setAttributes([.posixPermissions:0o100], ofItemAtPath:versionsB.path)
            defer { try? fm.setAttributes([.posixPermissions:0o700], ofItemAtPath:versionsB.path) }
            mustFail({try call("list", b)}, "cannot assume an unreadable history is empty")
            mustFail({try call("documents", prefix)}, "document list cannot ignore unreadable versions")
            mustFail({try create(a, "next", "auto", ["count":1])}, "do not prune a shared snapshot without all references")
        }
        try checkBlockedCleanup()
        try create(a, "temporary", "auto", ["count":1])
        try create(a, text, "auto", ["count":1])
        check(try list(a).count == 1, "incomplete B does not block new A versions")
        try create(b, text, "manual")
        let manual = try list(b).first!["id"] as! String
        try checkBlockedCleanup()
        check(try call("read", b, ["id":manual])["content"] as? String == text, "shared manual snapshot survives failed cleanup")
        check(try list(a).count == 1, "failed cleanup did not commit a partial new version")
        try create(a, text, "manual")
        check(try list(a).count == 2, "backup resumes when permissions are restored")
        check(try list(b).count == 1, "retry an interrupted first backup")

        let heldInfo = root.appendingPathComponent("held.json")
        try fm.moveItem(at: infoA, to: heldInfo)
        mustFail({try call("list", a)}, "missing metadata with versions is not an empty history")
        mustFail({try create(a, "other")}, "never recreate missing metadata over existing records")
        mustFail({try create(b, "other")}, "do not prune with incomplete reference counts")
        check(!fm.fileExists(atPath:infoA.path), "missing metadata is not silently rewritten")
        try fm.moveItem(at: heldInfo, to: infoA)
        check(!fm.fileExists(atPath:local.path), "no snapshots or local SQLite for SSH")
        check(try list(a).count == 2 && snapshots().count == 1, "dedup bytes across documents")
        let id = try list(a).first!["id"] as! String
        check(try call("read", a, ["id":id])["content"] as? String == text, "full UTF-8 snapshot")
        mustFail({try call("read", b, ["id":id])}, "cross-document lookup")
        check(try (call("documents", prefix)["documents"] as? [Row])?.count == 2, "remote document list")
        check(try fm.attributesOfItem(atPath:server.path)[.posixPermissions] as? Int == 0o700, "private root")
        check(try fm.attributesOfItem(atPath:snapshots()[0].path)[.posixPermissions] as? Int == 0o600, "private snapshot")
        let held = root.appendingPathComponent("held")
        let shard = snapshots()[0].deletingLastPathComponent()
        try fm.moveItem(at:shard, to:held)
        mustFail({try call("read", a, ["id":id])}, "missing blob directory")
        check(!fm.fileExists(atPath:shard.path), "read cannot create a snapshot shard")
        try fm.moveItem(at:held, to:shard)
        let versions = infoA.deletingLastPathComponent().appendingPathComponent("versions")
        try fm.moveItem(at:versions, to:held)
        mustFail({try call("list", a)}, "missing versions directory")
        check(!fm.fileExists(atPath:versions.path), "list cannot create a versions directory")
        try fm.moveItem(at:held, to:versions)
        try fm.setAttributes([.posixPermissions:0o755], ofItemAtPath:versions.path)
        mustFail({try call("list", a)}, "reject readable but non-private versions directory")
        try fm.setAttributes([.posixPermissions:0o700], ofItemAtPath:versions.path)
        check(try call("read", a, ["id":id])["content"] as? String == text, "read existing private history after repair")
        try Data("broken".utf8).write(to:snapshots()[0])
        mustFail({try call("read", a, ["id":id])}, "corrupt content refused")
        try create(a, text)
        check(try call("read", a, ["id":id])["content"] as? String == text, "repair damaged snapshot")
        try create(a, "next", "auto", ["count":1])
        check(try list(a).count == 2, "retention keeps manual versions")
        for count in [1, 2, 100] {
            let doc = prefix + "/late-\(count).md"
            // A fixed clock makes the backfill collide with the preceding manual timestamp.
            let prior = try create(doc, "prior", "manual")["version"] as! Row
            let latest = try create(doc, "current", "auto", ["count":count])["version"] as! Row
            let retry: Row = ["kind":"initial", "content":"original", "before":latest["createdAt"]!,
                              "limits":["count":count]]
            let result = try call("create", doc, retry)
            check(result["stored"] as? Bool == (count > 1), "distinguish retention refusal from a stored original")
            check(try call("create", doc, retry)["skipped"] as? Bool == true, "lost retry reply is idempotent")
            let history = try list(doc)
            check(history.count == min(count, 2) + 1 && history.first?["id"] as? String == latest["id"] as? String,
                  "retrying the original preserves the latest version at count \(count)")
            check(try call("read", doc, ["id":latest["id"]!])["content"] as? String == "current", "recover latest bytes")
            check(history.last?["id"] as? String == prior["id"] as? String, "older manual remains last")
            if count > 1 {
                check((result["latest"] as? Row)?["id"] as? String == latest["id"] as? String, "report latest after backfill")
                check(try call("read", doc, ["id":history[1]["id"]!])["content"] as? String == "original",
                      "keep the original behind the current revision")
            }
        }
        for kind in ["initial", "auto"] {
            let doc = prefix + "/late-no-reply-" + kind
            let latest = try create(doc, "newest", "auto")["version"] as! Row
            let retry: Row = ["kind":kind, "content":"older", "retry":true, "limits":["count":1]]
            let denied = try call("create", doc, retry)
            check(denied["stored"] as? Bool == false && denied["version"] == nil, "never acknowledge the wrong version")
            check(try call("read", doc, ["id":latest["id"]!])["content"] as? String == "newest", "recover unacknowledged edits")
            try call("create", doc, ["kind":kind, "content":"older", "retry":true, "limits":["count":2]])
            let history = try list(doc)
            check(history.count == 2 && history[0]["id"] as? String == latest["id"] as? String &&
                  history[1]["kind"] as? String == kind, "retry without receipt precedes other window's current version")
        }
        let big = String(repeating:"abc",count:200_000)
        let shared = prefix + "/late-shared.md", edited = prefix + "/late-budget.md"
        try create(shared, big, "manual")
        let recent = try create(edited, big + "edited", "auto")["version"] as! Row
        let late: Row = ["kind":"initial", "content":big, "before":recent["createdAt"]!, "limits":["mb":1]]
        check(try call("create", edited, late)["skipped"] as? Bool == true, "shared original cannot evict latest under reduced quota")
        check(try call("read", edited, ["id":recent["id"]!])["content"] as? String == big + "edited", "keep latest despite quota")
        check(try list(shared).count == 1, "keep manual version of shared source")
        for (i, sample) in [("original", false), ("original", true), ("older", true)].enumerated() {
            let doc = prefix + "/late-age-\(i).md"
            try create(doc, sample.0)
            elapsedDays += 31
            let request: Row = ["kind":"initial", "content":"original", "retry":sample.1]
            let original = try call("create", doc, request)
            check(original["stored"] as? Bool == true, "aged originals confirmed even after retry")
            try create(doc, "edited")
            let history = try list(doc)
            check(try history.count == 2 && call("read", doc, ["id":history[1]["id"]!])["content"] as? String == "original",
                  "read the original after automatic cleanup")
        }
        try create(a, big, "manual", ["mb":1])
        mustFail({try create(b, big + "more", "auto", ["mb":1])}, "quota does not evict protected versions")
        check(try list(b).count == 1, "quota rollback")
        let receipts = server.appendingPathComponent("imports")
        check(!fm.fileExists(atPath: receipts.path), "no new receipt directory")
        try fm.createDirectory(at: receipts, withIntermediateDirectories: false)
        let receipt = receipts.appendingPathComponent(UUID().uuidString)
        try Data("retained".utf8).write(to: receipt)
        // Seed rows from an earlier installation, including one sharing a local blob.
        let old = try store.handle(["op":"create", "key":b, "content":big, "kind":"auto"])
        let oldID = (old["version"] as! Row)["id"] as! String
        _ = try store.handle(["op":"create","key":"local:/a.md","content":big,"kind":"auto", "preserveLegacySSH":true])
        now.addTimeInterval(365 * 86400)
        _ = try store.handle(["op":"create","key":"local:/b.md","content":big + "new","kind":"auto",
                              "limits":["mb":1, "days":1], "preserveLegacySSH":true])
        let visible = try store.handle(["op":"documents", "preserveLegacySSH":true])["documents"] as! [Row]
        check(visible.count == 1 && visible[0]["key"] as? String == "local:/b.md", "legacy rows stay hidden")
        check(try store.handle(["op":"read","key":b,"id":oldID])["content"] as? String == big,
              "local age and capacity cleanup keep SSH rows and their bytes")
        check(try list(b).count == 1, "an existing server history does not import old Mac rows")
        let previous = try list(b).first!["id"] as! String
        try create(b, "server-only", "manual")
        check(try call("read", b, ["id":previous])["content"] as? String == text, "existing server versions survive")
        check(try Data(contentsOf:receipt) == Data("retained".utf8), "old receipt unaffected")
        let other = root.appendingPathComponent("other")
        let empty = try call("documents", prefix, ["backupPath":other.path])["documents"] as! [Row]
        check(empty.isEmpty && !fm.fileExists(atPath:other.path), "listing another path creates nothing")
        for kind in ["beforeOverwrite", "beforeReload"] {
            let protected = try store.handle(["op":"create","key":"local:/b.md","content":kind,
                                              "kind":kind, "preserveLegacySSH":true])
            check((protected["version"] as? Row)?["kind"] as? String == kind, "local protective copy")
        }
        let isolated = root.appendingPathComponent("unrelated")
        try fm.createDirectory(at:isolated.appendingPathComponent("documents"),withIntermediateDirectories:true)
        mustFail({try call("list", a, ["backupPath":isolated.path])}, "unrelated directory refused")
        let link = root.appendingPathComponent("symlink")
        try fm.createSymbolicLink(at:link,withDestinationURL:server)
        mustFail({try call("list", a, ["backupPath":link.path])}, "symlink refused")
        // Exercise the actual disk writer even when a legacy client supplies
        // remote bodies. Local drafts should keep their normal crash recovery.
        let sessions = SessionStore(directory: root.appendingPathComponent("Sessions"))
        let remoteTab: Row = [
            "id": "ssh", "filePath": NSNull(), "title": "note.md",
            "content": "never-persist-dirty", "savedContent": "never-persist-saved",
            "remote": ["hostId": "test", "remotePath": "/note.md", "mtime": 42,
                       "identity":"verified", "connectionId":"never-persist-channel"],
            "scrollTop": 112, "restorePending": true
        ]
        let draft: Row = ["id":"draft", "content":"local draft", "savedContent":""]
        check(sessions.saveWindowSession(windowId:"main", payload:[
            "tabs": [remoteTab, draft], "activeTabId": "ssh", "ssh": ["healthSeconds": 20]
        ]), "write mixed tab session")
        let raw = try String(contentsOf: sessions.dataDirectory.appendingPathComponent("session.json"), encoding: .utf8)
        check(!raw.contains("never-persist"), "no SSH bodies in session file")
        let session = sessions.loadWindowSession(windowId:"main")!
        let tabs = session["tabs"] as! [Row]
        check(tabs[0]["awaitingRemote"] as? Bool == true && tabs[0]["scrollTop"] as? Int == 112 &&
              tabs[0]["restorePending"] == nil && (tabs[0]["remote"] as? Row)?["remotePath"] as? String == "/note.md",
              "remote locator and scroll position only")
        check((tabs[0]["remote"] as? Row)?["identity"] as? String == "verified", "persist stable identity only")
        check(tabs[1]["content"] as? String == "local draft" &&
              (session["ssh"] as? Row)?["healthSeconds"] as? Int == 20, "local draft and SSH preferences")
        print("\(checks) remote version checks passed")
    }
}
