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
        let moves = root.appendingPathComponent("moves")
        store = VersionStore(root: moves)
        let old = "local:/A.md", new = "local:/B.md", another = "local:/C.md"
        func bind(_ key: String, _ identity: String, previous: String? = nil,
                  sameDocument: Bool = false, window: String = "first") throws {
            var request: Row = ["op": "bindLocal", "key": key, "historyIdentity": identity,
                                "title": (key as NSString).lastPathComponent, "windowId": window]
            request["previousKey"] = previous
            request["sameDocument"] = sameDocument
            _ = try store.handle(request)
        }
        try bind(old, "A1")
        check(!fm.fileExists(atPath: moves.path), "opening an unversioned note creates no history")
        let moving = try create(old, "A original", "manual")["version"] as! Row
        let originalId = moving["id"] as! String
        try bind(old, "A1") // Legacy snapshots, no identity yet.
        try bind(old, "A2", sameDocument: true) // Atomic write, same note.
        let other = try create(new, "B original", "manual")["version"] as! Row
        let otherId = other["id"] as! String
        try bind(new, "B1")
        store = VersionStore(root: moves)
        try bind(new, "A2") // The old tab is closed, B.md previously existed.
        try bind(new, "A2", previous: old) // A second window observes the same move.
        check(try list(old).isEmpty && list(new).count == 1 && read(new, originalId)["content"] as? String == "A original",
              "closed rename after atomic save and restart follows the same version")
        let docs = try store.handle(["op": "documents"])["documents"] as! [Row]
        let archive = docs.compactMap { $0["key"] as? String }.first { $0.hasPrefix("archive:") }!
        check(try docs.count == 2 && read(archive, otherId)["content"] as? String == "B original",
              "unrelated destination history stays readable separately")
        mustFail({ try read(new, otherId) }, "new path never restores the displaced document")
        try bind(another, "B1")
        check(try list(archive).isEmpty && read(another, otherId)["content"] as? String == "B original",
              "displaced document can also be reopened under its own name")
        try bind(old, "replacement")
        check(try list(old).isEmpty, "reuse the old name without sharing history")
        try bind(old, "A2", previous: new)
        check(try list(new).isEmpty && read(old, originalId)["content"] as? String == "A original",
              "a subsequent rename back to the original path is reversible")
        mustFail({ try store.handle(["op":"create", "key":new, "historyIdentity":"A2", "kind":"auto",
                                     "content":"stale edit"]) }, "a stale tab cannot reattach history to an obsolete path")
        mustFail({ try store.handle(["op":"list", "key":another, "historyIdentity":"A2"]) },
                 "a stale tab cannot present an unrelated note's history as its own")
        mustFail({ try store.handle(["op":"read", "key":another, "historyIdentity":"A2", "id":otherId]) },
                 "a pending preview cannot cross a move")
        mustFail({ try store.handle(["op":"bindLocal", "key":old, "historyIdentity":"Z", "previousKey":c,
                                     "title":"B.md"]) }, "a move cannot bind SSH to a local path")
        check(try list(old).count == 1 && list(new).isEmpty, "failed bindings leave the live history untouched")
        _ = try store.handle(["op":"create", "key":old, "historyIdentity":"A1", "kind":"beforeReload",
                              "content":"other window unsaved"])
        try bind(new, "A2")
        check(try list(new).count == 2 && list(old).isEmpty, "another window can protect edits without reversing an atomic save")
        let draft = try create(a, "manual draft", "manual")["version"] as! Row
        _ = try store.handle(["op":"associate", "key":a, "newKey":another, "historyIdentity":"fresh", "title":"C.md"])
        check(try list(a).isEmpty && list(another).count == 1 &&
              read(another, draft["id"] as! String)["content"] as? String == "manual draft",
              "existing draft versions stay separate from a reused path's former occupant")
        try bind(old, "B1")
        check(try read(old, otherId)["content"] as? String == "B original", "former occupant can still follow its own identity")
        // A second window may still hold the inode from *before* several saves.
        try bind(new, "A2", window: "second")
        try bind(new, "A3", sameDocument: true)
        try bind(new, "A3", window: "third")
        try bind(new, "A4", sameDocument: true)
        let older: Row = ["op": "list", "key": new, "historyIdentity": "A2"]
        check(try (store.handle(older)["versions"] as? [Row])?.count == 2,
              "other window can still see the same note after consecutive atomic writes")
        try bind("local:/Moved.md", "A4", previous: new)
        try bind(new, "unrelated")
        _ = try store.handle(["op":"create", "key":new, "historyIdentity":"unrelated", "kind":"manual", "content":"new note"])
        mustFail({ try store.handle(older) }, "a pre-save window cannot see the replacement note after a move")
        mustFail({ try store.handle(["op":"create", "key":new, "historyIdentity":"A3", "kind":"auto",
                                     "content":"old note"]) }, "a pre-save window cannot back up to a reused name")
        check(try list(new).count == 1 && list("local:/Moved.md").count == 2, "both histories remain independent")
        let manual = root.appendingPathComponent("manual-only")
        store = VersionStore(root: manual)
        try bind(old, "V1")
        try bind(old, "V1", window: "second")
        try bind(old, "V2", sameDocument: true)
        check(!fm.fileExists(atPath: manual.path), "two windows and a save with backup disabled create no database")
        _ = try store.handle(["op":"create", "key":old, "historyIdentity":"V2", "kind":"manual", "content":"manual note"])
        try bind(new, "V2", previous: old)
        try bind(old, "V3")
        _ = try store.handle(["op":"create", "key":old, "historyIdentity":"V3", "kind":"manual", "content":"another note"])
        mustFail({ try store.handle(["op":"list", "key":old, "historyIdentity":"V1"]) },
                 "stale pre-backup window cannot see a reused name with automatic backups off")
        mustFail({ try store.handle(["op":"create", "key":old, "historyIdentity":"V1", "kind":"manual",
                                     "content":"wrong"]) }, "manual backup cannot cross a move")
        check(try list(old).count == 1 && list(new).count == 1, "manual histories remain separate")
        let blocked = root.appendingPathComponent("blocked", isDirectory: true)
        try fm.createDirectory(at: blocked, withIntermediateDirectories: true)
        try Data().write(to: blocked.appendingPathComponent("snapshots"))
        store = VersionStore(root: blocked)
        mustFail({ try create(a, body) }, "failed disk write should not report success")
        check(try list(a).isEmpty, "failed disk write leaves no phantom version")
        print("\(checks) version storage checks passed")
    }
}
