import CryptoKit
import Foundation
import SQLite3

/// Called on the version bridge's serial background queue. SQLite indexes versions;
/// the original Markdown bytes are independently readable, immutable .md files.
final class VersionStore {
    static let shared = VersionStore(root: SessionStore.shared.dataDirectory.appendingPathComponent("Backups"))

    private typealias Row = [String: Any]
    private let root: URL
    private let now: () -> Date
    private var db: OpaquePointer?
    private let fields = "id, createdAt, kind, name, note, bytes"

    init(root: URL, now: @escaping () -> Date = Date.init) {
        self.root = root
        self.now = now
    }

    deinit {
        if let db { sqlite3_close(db) }
    }

    /// Read legacy SSH rows on the version queue. Never initialize a local
    /// backup directory solely because a server connected.
    func legacyVersions(prefix: String) throws -> [[String: Any]] {
        guard FileManager.default.fileExists(atPath: root.appendingPathComponent("history.sqlite").path) else { return [] }
        try connect()
        return try query("""
            SELECT doc AS key, title, \(fields) FROM versions
            WHERE instr(doc, ?) = 1 ORDER BY rowid
            """, [prefix])
    }

    func handle(_ payload: [String: Any]) throws -> [String: Any] {
        guard let op = payload["op"] as? String else { throw Failure.invalid }
        try connect()
        if op == "documents" {
            let scope = payload["preserveLegacySSH"] as? Bool == true ? "substr(doc, 1, 4) <> 'ssh:'" : "1"
            let documents = try query("""
                SELECT doc AS key, title, createdAt FROM versions
                WHERE \(scope) AND rowid IN (SELECT MAX(rowid) FROM versions GROUP BY doc)
                ORDER BY rowid DESC
                """)
            return ["documents": documents]
        }
        guard let key = payload["key"] as? String, !key.isEmpty else { throw Failure.invalid }
        switch op {
        case "create":
            return try create(key, payload)
        case "list":
            return ["versions": try query("SELECT \(fields) FROM versions WHERE doc=? ORDER BY rowid DESC", [key])]
        case "read":
            guard let id = payload["id"] as? String,
                  var row = try query("SELECT \(fields), digest FROM versions WHERE doc=? AND id=?", [key, id]).first,
                  let digest = row.removeValue(forKey: "digest") as? String else { throw Failure.missing }
            let url = try snapshotURL(digest)
            let data = try Data(contentsOf: url)
            guard Self.hash(data) == digest, let text = String(data: data, encoding: .utf8) else { throw Failure.corrupt }
            return ["content": text, "version": row]
        case "associate":
            guard let newKey = payload["newKey"] as? String, !newKey.isEmpty else { throw Failure.invalid }
            try query("UPDATE versions SET doc=?, title=COALESCE(NULLIF(?, ''), title) WHERE doc=?",
                      [newKey, payload["title"] as? String ?? "", key])
            return ["ok": true]
        default:
            throw Failure.invalid
        }
    }

    private func create(_ key: String, _ payload: Row) throws -> Row {
        guard let content = payload["content"] as? String, let kind = payload["kind"] as? String,
              ["initial", "auto", "manual", "beforeRestore", "restore"].contains(kind) else { throw Failure.invalid }
        let data = Data(content.utf8)
        let digest = Self.hash(data)
        let url = try snapshotURL(digest)
        let timestamp = Int64(now().timeIntervalSince1970 * 1000)
        let title = payload["title"] as? String ?? key
        var removed = Set<String>()
        try query("BEGIN IMMEDIATE")
        do {
            let version: Row
            let skipped: Bool
            if (kind == "auto" || kind == "initial"),
               var latest = try query("SELECT \(fields), digest FROM versions WHERE doc=? ORDER BY rowid DESC LIMIT 1", [key]).first,
               latest.removeValue(forKey: "digest") as? String == digest {
                version = latest
                skipped = true
            } else {
                let id = UUID().uuidString
                let name = payload["name"] as? String ?? ""
                let note = payload["note"] as? String ?? ""
                try query("""
                    INSERT INTO versions(id, doc, title, createdAt, kind, name, note, digest, bytes)
                    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """, [id, key, title, String(timestamp), kind, name, note, digest, String(data.count)])
                version = ["id": id, "createdAt": timestamp, "kind": kind, "name": name, "note": note, "bytes": data.count]
                skipped = false
                removed = try prune(key, keeping: digest, timestamp: timestamp, limits: payload["limits"] as? Row ?? [:],
                                    preserveSSH: payload["preserveLegacySSH"] as? Bool == true)
            }
            // Write before committing the index. Even a duplicate can repair a missing blob.
            if (try? Data(contentsOf: url)) != data {
                try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                try data.write(to: url, options: .atomic)
            }
            try query("COMMIT")
            removeUnreferenced(removed)
            return ["version": version, "skipped": skipped]
        } catch {
            _ = try? query("ROLLBACK")
            throw error
        }
    }

    private func prune(_ key: String, keeping: String, timestamp: Int64, limits: Row, preserveSSH: Bool) throws -> Set<String> {
        func limit(_ field: String, _ fallback: Int) -> Int64 {
            guard let n = limits[field] as? Int, n > 0 && n <= 1_000_000 else { return Int64(fallback) }
            return Int64(n)
        }
        let days = limit("days", 30)
        let maxBytes = limit("mb", 2048) * 1024 * 1024
        // Legacy SSH originals remain available for migration and verification.
        let scope = preserveSSH ? "substr(doc, 1, 4) <> 'ssh:'" : "1"
        let expired = try query("""
            DELETE FROM versions WHERE \(scope) AND (
                (kind IN ('initial', 'auto') AND createdAt < ?) OR
                (kind IN ('beforeRestore', 'restore') AND createdAt < ?) OR
                rowid IN (SELECT rowid FROM versions WHERE doc=? AND kind IN ('initial', 'auto')
                          ORDER BY rowid DESC LIMIT -1 OFFSET ?))
            RETURNING digest
            """, [String(timestamp - days * 86_400_000), String(timestamp - max(days, 30) * 86_400_000),
                  key, String(limit("count", 100))])
        var removed = Set(expired.compactMap { $0["digest"] as? String })
        // Count shared bytes once. Only load eviction candidates if the quota is exceeded.
        let usage = try query("SELECT SUM(bytes) AS size FROM (SELECT MAX(bytes) AS bytes FROM versions WHERE \(scope) GROUP BY digest)")
        guard var size = usage.first?["size"] as? Int64 else { throw Failure.corrupt }
        if size <= maxBytes { return removed }
        // A single protected reference protects the entire file.
        let files = try query("""
            SELECT digest, MAX(bytes) AS bytes FROM versions WHERE \(scope) AND digest<>?
            GROUP BY digest HAVING MAX(kind NOT IN ('initial','auto'))=0 ORDER BY MAX(rowid)
            """, [keeping])
        for file in files {
            if size <= maxBytes { break }
            guard let digest = file["digest"] as? String else { throw Failure.corrupt }
            try query("DELETE FROM versions WHERE \(scope) AND digest=?", [digest])
            size -= file["bytes"] as? Int64 ?? 0
            removed.insert(digest)
        }
        guard size <= maxBytes else { throw Failure.full }
        return removed
    }

    // Never unlink a snapshot before the retention transaction commits. Recheck
    // references under the writer lock in case another instance reused the file.
    private func removeUnreferenced(_ digests: Set<String>) {
        guard !digests.isEmpty else { return }
        do {
            try query("BEGIN IMMEDIATE")
            for digest in digests {
                if try query("SELECT 1 FROM versions WHERE digest=? LIMIT 1", [digest]).isEmpty {
                    try? FileManager.default.removeItem(at: snapshotURL(digest))
                }
            }
            try query("COMMIT")
        } catch {
            _ = try? query("ROLLBACK")
        }
    }

    private static func hash(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private func snapshotURL(_ digest: String) throws -> URL {
        guard digest.utf8.count == 64, digest.allSatisfy({ $0.isHexDigit }) else { throw Failure.corrupt }
        return root.appendingPathComponent("snapshots/\(digest.prefix(2))/\(digest).md")
    }

    private func connect() throws {
        if db != nil { return }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        do {
            let path = root.appendingPathComponent("history.sqlite").path
            guard sqlite3_open(path, &db) == SQLITE_OK else { throw databaseError() }
            sqlite3_busy_timeout(db, 3000)
            try query("""
                CREATE TABLE IF NOT EXISTS versions (
                    id TEXT PRIMARY KEY, doc TEXT NOT NULL, title TEXT NOT NULL,
                    createdAt INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
                    note TEXT NOT NULL, digest TEXT NOT NULL, bytes INTEGER NOT NULL
                )
                """)
            try query("CREATE INDEX IF NOT EXISTS versions_doc ON versions(doc)")
            try query("CREATE INDEX IF NOT EXISTS versions_digest ON versions(digest)")
        } catch {
            if let db { sqlite3_close(db) }
            db = nil
            throw error
        }
    }

    @discardableResult
    private func query(_ sql: String, _ parameters: [String] = []) throws -> [Row] {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { throw databaseError() }
        defer { sqlite3_finalize(statement) }
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        for (i, value) in parameters.enumerated() {
            guard sqlite3_bind_text(statement, Int32(i + 1), value, Int32(value.utf8.count), transient) == SQLITE_OK
            else { throw databaseError() }
        }
        var rows: [Row] = []
        while true {
            switch sqlite3_step(statement) {
            case SQLITE_ROW:
                var row: Row = [:]
                for i in 0..<sqlite3_column_count(statement) {
                    let name = String(cString: sqlite3_column_name(statement, i))
                    if sqlite3_column_type(statement, i) == SQLITE_INTEGER {
                        row[name] = sqlite3_column_int64(statement, i)
                    } else if let bytes = sqlite3_column_text(statement, i) {
                        let buffer = UnsafeBufferPointer(start: bytes, count: Int(sqlite3_column_bytes(statement, i)))
                        row[name] = String(decoding: buffer, as: UTF8.self)
                    }
                }
                rows.append(row)
            case SQLITE_DONE:
                return rows
            default:
                throw databaseError()
            }
        }
    }

    private func databaseError() -> Error {
        NSError(domain: "7note.versionStore", code: Int(sqlite3_errcode(db)),
                userInfo: [NSLocalizedDescriptionKey: String(cString: sqlite3_errmsg(db))])
    }

    private enum Failure: LocalizedError {
        case invalid, missing, corrupt, full
        var errorDescription: String? {
            switch self {
            case .invalid: return "备份参数不完整"
            case .missing: return "未找到此文档的历史版本"
            case .corrupt: return "备份内容校验失败，无法恢复"
            case .full: return "备份空间不足，请提高备份空间上限"
            }
        }
    }
}
