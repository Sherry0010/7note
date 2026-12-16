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
        let store = VersionStore(root: local)
        let prefix = "ssh:test%3Aalias:"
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

        let remote = RemoteVersionStore { host, script, payload, _ in
            precondition(host == "test:alias")
            let task = Process()
            task.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
            task.arguments = ["-I","-B","-X","utf8","-c",script]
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
            var data: Row = ["op":op, "key":key, "backupPath":server.path]
            data.merge(extras) { _, new in new }
            return try remote.handle(data, legacy: store)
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
        check(try call("migrate", prefix)["migrated"] as? Int == 0, "first connect")
        let text = "# 远程文档\n\n你好 📝\r\n![图片](./a.png)\n"
        try create(a, text, "initial")
        check(try create(a, text)["skipped"] as? Bool == true, "dedup adjacent automatic backups")
        try create(a, text, "manual")
        try create(b, text, "beforeOverwrite")
        check(!fm.fileExists(atPath:local.path), "no snapshots or local SQLite for SSH")
        check(try list(a).count == 2 && snapshots().count == 1, "dedup bytes across documents")
        let id = try list(a).first!["id"] as! String
        check(try call("read", a, ["id":id])["content"] as? String == text, "full UTF-8 snapshot")
        mustFail({try call("read", b, ["id":id])}, "cross-document lookup")
        check(try (call("documents", prefix)["documents"] as? [Row])?.count == 2, "remote document list")
        check(try fm.attributesOfItem(atPath:server.path)[.posixPermissions] as? Int == 0o700, "private root")
        check(try fm.attributesOfItem(atPath:snapshots()[0].path)[.posixPermissions] as? Int == 0o600, "private snapshot")
        try Data("broken".utf8).write(to:snapshots()[0])
        mustFail({try call("read", a, ["id":id])}, "corrupt content refused")
        try create(a, text)
        check(try call("read", a, ["id":id])["content"] as? String == text, "repair damaged snapshot")
        try create(a, "next", "auto", ["count":1])
        check(try list(a).count == 2, "retention keeps manual versions")
        let big = String(repeating:"abc",count:200_000)
        try create(a, big, "manual", ["mb":1])
        mustFail({try create(b, big + "more", "auto", ["mb":1])}, "quota does not evict protected versions")
        check(try list(b).count == 1, "quota rollback")
        _ = try store.handle(["op":"create","key":b,"content":"old content","kind":"manual","title":"old","name":"old name"])
        _ = try store.handle(["op":"create","key":"ssh:other:/other","content":"isolated","kind":"auto"])
        check(try call("migrate", prefix)["migrated"] as? Int == 1, "migrate only this host")
        check(try call("migrate", prefix)["migrated"] as? Int == 0, "idempotent migration")
        let old = try list(b).first { $0["name"] as? String == "old name" }!
        check(try call("read", b, ["id":old["id"]!])["content"] as? String == "old content", "migrated body and metadata")
        check(try store.handle(["op":"read","key":b,"id":old["id"]!])["content"] as? String == "old content", "legacy copy unchanged")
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
            "remote": ["hostId": "test", "remotePath": "/note.md", "mtime": 42],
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
        check(tabs[1]["content"] as? String == "local draft" &&
              (session["ssh"] as? Row)?["healthSeconds"] as? Int == 20, "local draft and SSH preferences")
        print("\(checks) remote version checks passed")
    }
}
