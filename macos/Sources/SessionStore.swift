import Foundation

/// Persists global preferences and per-window tab sessions cleanly to `~/Library/Application Support/7note/session.json`.
final class SessionStore {
    static let shared = SessionStore()

    private let fileURL: URL
    var dataDirectory: URL { fileURL.deletingLastPathComponent() }
    private let lock = NSLock()
    static let sharedKeys: Set<String> = [
        "theme", "fontSize", "editorWidth", "autoSaveFiles", "autoReload", "watchLocalFiles",
        "docxFirstLineIndent", "docxStripColors", "language", "ssh", "backup"
    ]
    private static let layoutKeys = ["sidebarOpen", "formatBarOpen", "immersiveMode", "outlineCollapsed", "filesCollapsed"]
    private var pendingPreferences: [String: Any] = [:]
    // A failed read must not reset unrelated settings, especially the SSH opt-out.
    private var lastPreferences: [String: Any] = [:]

    private convenience init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let dir = base.appendingPathComponent("7note", isDirectory: true)
        self.init(directory: dir)
    }

    init(directory dir: URL) {
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        self.fileURL = dir.appendingPathComponent("session.json")
    }

    private func readRoot(ifDamaged: ((Data) -> Void)? = nil) -> [String: Any]? {
        do {
            let data = try Data(contentsOf: fileURL)
            if let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { return root }
            guard let ifDamaged else { return nil }
            ifDamaged(data)
            return [:]
        } catch CocoaError.fileReadNoSuchFile { return [:] }
        catch { return nil }
    }

    @discardableResult
    private func writeRoot(_ dict: [String: Any], preserving damaged: Data? = nil) -> Bool {
        guard JSONSerialization.isValidJSONObject(dict),
              let data = try? JSONSerialization.data(withJSONObject: dict, options: [.prettyPrinted]) else {
            return false
        }
        // Only a validated session commit may rebuild malformed recovery data.
        if let damaged {
            let fm = FileManager.default
            let copy = dataDirectory.appendingPathComponent("session-recovery-\(UUID().uuidString).json")
            guard let attrs = try? fm.attributesOfItem(atPath: fileURL.path),
                  attrs[.type] as? FileAttributeType == .typeRegular, attrs[.referenceCount] as? Int == 1,
                  fm.isWritableFile(atPath: fileURL.path),
                  (try? fm.copyItem(at: fileURL, to: copy)) != nil,
                  (try? Data(contentsOf: copy)) == damaged, (try? Data(contentsOf: fileURL)) == damaged
            else { return false }
        }
        guard (try? data.write(to: fileURL, options: .atomic)) != nil else { return false }
        lastPreferences = dict["prefs"] as? [String: Any] ?? lastPreferences
        pendingPreferences.removeAll()
        return true
    }

    /// Returns saved window IDs on app launch (migrates legacy single-window sessions automatically).
    func savedWindowIds() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        guard let root = readRoot() else { return [] }
        if let windows = root["windows"] as? [[String: Any]], !windows.isEmpty {
            return windows.compactMap { $0["windowId"] as? String }
        }
        if let tabs = root["tabs"] as? [[String: Any]], !tabs.isEmpty {
            return ["main"]
        }
        return []
    }

    private func preferences(in root: [String: Any]) -> [String: Any] {
        if !root.isEmpty {
            lastPreferences = (root["prefs"] as? [String: Any]) ??
                root.filter { Self.sharedKeys.contains($0.key) || Self.layoutKeys.contains($0.key) }
        }
        return lastPreferences.merging(pendingPreferences, uniquingKeysWith: Self.mergePreference)
    }

    func loadPreferences() -> [String: Any] {
        lock.withLock { preferences(in: readRoot() ?? [:]) }
    }

    // Each window submits only the changed backup or SSH fields.
    private static func mergePreference(_ old: Any, _ new: Any) -> Any {
        guard let group = old as? [String: Any], let changes = new as? [String: Any] else { return new }
        return group.merging(changes) { _, value in value }
    }

    // Keep explicit changes for the next session write if the disk is temporarily unavailable.
    func savePreferences(_ changes: [String: Any]) -> (saved: Bool, values: [String: Any]) {
        lock.withLock {
            pendingPreferences.merge(changes, uniquingKeysWith: Self.mergePreference)
            let root = readRoot()
            let merged = preferences(in: root ?? [:])
            let values = merged.filter { changes[$0.key] != nil }
            guard var root else { return (false, values) }
            root["prefs"] = merged
            return (writeRoot(root), values)
        }
    }

    /// Loads a specific window's session merged with global preferences.
    func loadWindowSession(windowId: String) -> [String: Any]? {
        lock.lock()
        defer { lock.unlock() }
        let root = readRoot() ?? [:]
        var merged = preferences(in: root)

        if let windows = root["windows"] as? [[String: Any]] {
            if let win = windows.first(where: { ($0["windowId"] as? String) == windowId }) {
                for (k, v) in win { merged[k] = v }
                if let tabs = merged["tabs"] as? [[String: Any]] { merged["tabs"] = tabs.map(Self.recoveryEntry) }
                return merged
            }
            return merged.isEmpty ? nil : merged
        }

        // Legacy single-window session migration
        if windowId == "main", let tabs = root["tabs"] as? [[String: Any]] {
            var session = root.merging(merged) { _, latest in latest }
            session["tabs"] = tabs.map(Self.recoveryEntry)
            return session
        }
        return nil
    }

    /// Crash recovery includes in-progress local edits until the close is authorized.
    @discardableResult
    func saveWindowSession(windowId: String, payload: [String: Any],
                           detached: (windowId: String, tab: [String: Any])? = nil) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        var damaged: Data?
        guard var root = readRoot(ifDamaged: { damaged = $0 }) else { return false }
        // A crash may leave either the old layout or the new one, never half a move.
        if let detached {
            guard let id = detached.tab["id"] as? String, !id.isEmpty,
                  detached.windowId != windowId,
                  let tabs = payload["tabs"] as? [[String: Any]], !tabs.isEmpty,
                  !tabs.contains(where: { $0["id"] as? String == id }),
                  let active = payload["activeTabId"] as? String,
                  tabs.contains(where: { $0["id"] as? String == active }),
                  (root["windows"] as? [[String: Any]])?.contains(where: {
                      $0["windowId"] as? String == detached.windowId
                  }) != true else { return false }
            merge(windowId: detached.windowId, payload: ["activeTabId": id, "tabs": [detached.tab]], into: &root)
        }
        merge(windowId: windowId, payload: payload, into: &root)
        return writeRoot(root, preserving: damaged)
    }

    struct ClosingWindow {
        let windowId: String
        let session: [String: Any]
        let discarded: Set<String>
    }

    /// Commit all windows together, only after the last editor passed verification.
    /// A failed write must leave every window open and its recovery data intact.
    func finishClose(_ batch: [ClosingWindow], keepWindows: Bool) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        var damaged: Data?
        guard var root = readRoot(ifDamaged: { damaged = $0 }) else { return false }
        for closing in batch {
            guard var tabs = closing.session["tabs"] as? [[String: Any]] else { return false }
            for tab in tabs where !(tab["remote"] is [String: Any]) {
                guard let id = tab["id"] as? String, let saved = tab["savedContent"] as? String,
                      closing.discarded.contains(id) ||
                        (tab["content"] as? String == saved && tab["restorePending"] as? Bool != true)
                else { return false }
            }
            tabs.removeAll { tab in
                guard let id = tab["id"] as? String, closing.discarded.contains(id) else { return false }
                return !(tab["remote"] is [String: Any]) && !(tab["filePath"] is String)
            }
            for i in tabs.indices where tabs[i]["filePath"] is String && !(tabs[i]["remote"] is [String: Any]) {
                // On next launch disk wins. Keep only the last saved text as an
                // offline fallback, never a discarded edit or pending restore.
                guard let saved = tabs[i]["savedContent"] as? String else { return false }
                tabs[i]["content"] = saved
                tabs[i]["reopenFromDisk"] = true
                tabs[i].removeValue(forKey: "restorePending")
                tabs[i].removeValue(forKey: "imports")
            }
            var session = closing.session
            session["tabs"] = tabs
            if !tabs.contains(where: { ($0["id"] as? String) == (session["activeTabId"] as? String) }) {
                session["activeTabId"] = tabs.first?["id"]
            }
            merge(windowId: closing.windowId, payload: session, into: &root)
        }
        if !keepWindows, var windows = root["windows"] as? [[String: Any]] {
            let ids = Set(batch.map(\.windowId))
            windows.removeAll { ids.contains($0["windowId"] as? String ?? "") }
            root["windows"] = windows
        }
        return writeRoot(root, preserving: damaged)
    }

    // An SSH session is a locator, never a cache of text or an open channel.
    private static func recoveryEntry(_ tab: [String: Any]) -> [String: Any] {
        guard let remote = tab["remote"] as? [String: Any] else { return tab }
        var reference = tab.filter { ["id", "title", "filePath", "isDraft", "scrollTop"].contains($0.key) }
        reference["remote"] = remote.filter { ["hostId", "hostAlias", "remotePath", "mtime", "revision", "identity"].contains($0.key) }
        reference["awaitingRemote"] = true
        return reference
    }

    private func merge(windowId: String, payload: [String: Any], into root: inout [String: Any]) {
        var prefs = preferences(in: root)
        // A delayed tab/quit snapshot can predate another window's broadcast.
        for key in Self.sharedKeys where prefs[key] == nil { prefs[key] = payload[key] }
        for key in Self.layoutKeys where payload[key] != nil { prefs[key] = payload[key] }
        root["prefs"] = prefs

        var windows = (root["windows"] as? [[String: Any]]) ?? []
        var entry: [String: Any] = ["windowId": windowId]
        if let activeTabId = payload["activeTabId"] { entry["activeTabId"] = activeTabId }
        if let tabs = payload["tabs"] as? [[String: Any]] {
            if tabs.isEmpty { entry["freshWindow"] = true }
            entry["tabs"] = tabs.map(Self.recoveryEntry)
        }

        if let idx = windows.firstIndex(where: { ($0["windowId"] as? String) == windowId }) {
            windows[idx] = entry
        } else {
            windows.append(entry)
        }
        root["windows"] = windows
        // Clean legacy top-level keys after migration
        root.removeValue(forKey: "tabs")
        root.removeValue(forKey: "activeTabId")
    }
}
