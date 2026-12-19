// Run from the project root on macOS:
// mkdir -p build
// swiftc -target "$(uname -m)-apple-macos13.0" macos/Sources/{SessionStore,VersionStore}.swift web/tests/VersionStoreTests.swift -o build/version-store-tests
// ./build/version-store-tests
import Foundation

@main
struct VersionStoreTests {
    typealias Row = [String: Any]

    static func main() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? fm.removeItem(at: root) }
        var time = Date(timeIntervalSince1970: 1_800_000_000)
        var store = VersionStore(root: root, now: { time })
        var checks = 0
        func check(_ value: Bool, _ message: String) {
            precondition(value, message)
            checks += 1
        }
        func mustFail(_ operation: () throws -> Row, _ message: String) {
            do { _ = try operation(); preconditionFailure(message) }
            catch { checks += 1 }
        }
        func files() -> [URL] {
            let folder = root.appendingPathComponent("snapshots")
            return fm.enumerator(at: folder, includingPropertiesForKeys: nil)!.compactMap {
                guard let url = $0 as? URL, url.pathExtension == "md" else { return nil }
                return url
            }
        }
        @discardableResult
        func create(_ key: String, _ text: String, _ kind: String = "auto", _ limits: Row = [:]) throws -> Row {
            let result = try store.handle(["op": "create", "key": key, "title": "Test", "content": text, "kind": kind,
                                           "note": "one\ntwo", "name": "测试 ' 😄", "limits": limits])
            precondition(JSONSerialization.isValidJSONObject(result))
            return result
        }
        func list(_ key: String) throws -> [Row] {
            try store.handle(["op": "list", "key": key])["versions"] as! [Row]
        }
        func read(_ key: String, _ id: String) throws -> Row {
            try store.handle(["op": "read", "key": key, "id": id])
        }

        let a = "draft:1"
        let b = "local:/My folder/O'Brien.md"
        let c = "ssh:host:/O'Brien.md"
        let body = "# 你好\n\n**Markdown**\r\n![image](./assets/test.png)"
        try create(a, body, "initial")
        check(try create(a, body)["skipped"] as? Bool == true, "skip unchanged auto")
        try create(a, body, "manual")
        try create(c, body)
        let first = try list(a)
        check(first.count == 2 && files().count == 1, "manual duplicate and shared snapshot")
        check(first.first?["kind"] as? String == "manual", "newest first even within the same millisecond")
        check(first.first?["createdAt"] as? Int64 == 1_800_000_000_000, "timestamp in ms")
        check(first.first?["name"] as? String == "测试 ' 😄", "verbatim metadata")
        let id = first[0]["id"] as! String
        check(try String(contentsOf: files()[0], encoding: .utf8) == body, "standalone markdown")
        mustFail({ try read(c, id) }, "cross-document read")
        _ = try store.handle(["op": "associate", "key": a, "newKey": b, "title": "O'Brien.md"])
        store = VersionStore(root: root, now: { time })
        check(try list(a).isEmpty && list(b).count == 2, "first save associates draft across restart")
        check(try read(b, id)["content"] as? String == body, "persistent version")
        let documents = try store.handle(["op": "documents"])["documents"] as! [Row]
        check(documents.count == 2 && documents.last?["title"] as? String == "O'Brien.md", "document list")
        try Data("wrong".utf8).write(to: files()[0])
        mustFail({ try read(b, id) }, "corrupt snapshot")
        try create(c, body)
        check(try read(b, id)["content"] as? String == body, "repair damaged duplicate")
        try create(c, "v2")
        try create(c, "v3", "auto", ["count": 1])
        check(try list(c).count == 1 && files().count == 2, "count limit keeps shared snapshots")
        try create(b, "v4", "beforeRestore")
        try create(b, body, "restore")
        time.addTimeInterval(2 * 86_400)
        try create(c, "", "auto", ["days": 1])
        check(try list(b).count == 3 && list(c).count == 1, "age limit protects manual and restore versions")
        let emptyID = try list(c)[0]["id"] as! String
        check(try read(c, emptyID)["content"] as? String == "", "empty version")
        time.addTimeInterval(31 * 86_400)
        try create(c, "v5")
        check(try list(b).count == 1 && files().count == 2, "old automatic versions expire, manual survives")
        let big = String(repeating: "X", count: 600_000)
        try create(c, big, "auto", ["mb": 1])
        try create(b, big, "manual", ["mb": 1])
        mustFail({ try create(c, big + "!", "auto", ["mb": 1]) }, "quota cannot evict protected files")
        check(try list(c).count == 2 && files().count == 3, "quota rejection rolls back metadata and keeps files")
        let bigger = String(repeating: "Z", count: 370_000)
        try create(c, bigger, "auto", ["mb": 1])
        try create(c, bigger + "!", "auto", ["mb": 1])
        check(try list(c).count == 2 && files().count == 3, "evict oldest unprotected bytes first")
        check(try read(b, id)["content"] as? String == body, "old manual still intact")
        let organize: Row = ["op":"create", "kind":"manual", "key":"local:/plan.md", "name":"整理图片前",
                             "content":"![a](photo.png)", "beforeOrganize":true]
        _ = try store.handle(organize)
        let duplicate = try store.handle(organize)
        check(try duplicate["skipped"] as? Bool == true && list("local:/plan.md").count == 1,
              "retrying the same organization reuses the protected snapshot")
        var different = organize
        different["content"] = "updated"
        _ = try store.handle(different)
        different.removeValue(forKey:"beforeOrganize")
        _ = try store.handle(different)
        check(try list("local:/plan.md").count == 3, "changed text and explicit manual versions stay distinct")
        check(try store.handle(organize)["skipped"] as? Bool == true, "intervening records do not defeat retry deduplication")
        let aged = "local:/long-lived.md"
        try create(aged, "unchanged")
        time.addTimeInterval(31 * 86_400)
        try create(aged, "unchanged", "initial")
        try create(aged, "today")
        let retained = try list(aged)
        check(try retained.count == 2 && read(aged, retained[1]["id"] as! String)["content"] as? String == "unchanged",
              "reopening after expiry protects the original through the next automatic backup")
        let delayed = "local:/retry.md"
        let latest = try create(delayed, "new text")["version"] as! Row
        var original: Row = ["op": "create", "kind": "initial", "key": delayed, "content": "old text",
                             "before": latest["createdAt"]!, "limits": ["count": 1]]
        mustFail({ try store.handle(original) }, "a delayed original cannot replace the only later backup")
        check(try list(delayed).map { $0["id"] as! String } == [latest["id"] as! String], "keep newest on failed insertion")
        original["limits"] = ["count": 2]
        _ = try store.handle(original)
        check(try list(delayed).map { $0["kind"] as! String } == ["auto", "initial"], "recover original behind the newer edit")
        check(try create(delayed, "new text")["skipped"] as? Bool == true, "retry does not change the latest content")
        let recent = try store.handle(["op": "documents"])["documents"] as! [Row]
        check(recent.first?["title"] as? String == "Test" && recent.first?["key"] as? String == delayed, "keep latest document metadata")
        let quota = "local:/quota.md"
        let current = try create(quota, String(repeating: "Y", count: 600_000))["version"] as! Row
        mustFail({ try store.handle(["op":"create", "key":quota, "kind":"initial", "content":String(repeating:"Q", count:600_000),
                                     "before":current["createdAt"]!, "limits":["mb":1]]) }, "late original cannot use newer snapshot's space")
        check(try list(quota).first?["id"] as? String == current["id"] as? String, "newest snapshot survives quota rollback")
        let blocked = root.appendingPathComponent("blocked", isDirectory: true)
        try fm.createDirectory(at: blocked, withIntermediateDirectories: true)
        try Data().write(to: blocked.appendingPathComponent("snapshots"))
        store = VersionStore(root: blocked)
        mustFail({ try create(a, body) }, "failed disk write should not report success")
        check(try list(a).isEmpty, "failed disk write leaves no phantom version")
        print("\(checks) version storage checks passed")
    }
}
