import Foundation

/// Persists global preferences and per-window tab sessions cleanly to `~/Library/Application Support/7note/session.json`.
final class SessionStore {
    static let shared = SessionStore()

    private let fileURL: URL
    var dataDirectory: URL { fileURL.deletingLastPathComponent() }
    private let lock = NSLock()

    private convenience init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let dir = base.appendingPathComponent("7note", isDirectory: true)
        self.init(directory: dir)
    }

    init(directory dir: URL) {
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        self.fileURL = dir.appendingPathComponent("session.json")
    }

    private func readRoot() -> [String: Any] {
        guard let data = try? Data(contentsOf: fileURL),
              let dict = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any] else {
            return [:]
        }
        return dict
    }

    @discardableResult
    private func writeRoot(_ dict: [String: Any]) -> Bool {
        guard JSONSerialization.isValidJSONObject(dict),
              let data = try? JSONSerialization.data(withJSONObject: dict, options: [.prettyPrinted]) else {
            return false
        }
        return (try? data.write(to: fileURL, options: .atomic)) != nil
    }

    /// Returns saved window IDs on app launch (migrates legacy single-window sessions automatically).
    func savedWindowIds() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        let root = readRoot()
        if let windows = root["windows"] as? [[String: Any]], !windows.isEmpty {
            return windows.compactMap { $0["windowId"] as? String }
        }
        if let tabs = root["tabs"] as? [[String: Any]], !tabs.isEmpty {
            return ["main"]
        }
        return []
    }

    /// Loads shared preferences (theme, typography, autoSave, sidebar/panel defaults).
    func loadPreferences() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let root = readRoot()
        if let prefs = root["prefs"] as? [String: Any] {
            return prefs
        }
        // Fallback for legacy flat session.json
        var prefs: [String: Any] = [:]
        for key in ["theme", "fontSize", "editorWidth", "autoSaveFiles", "docxFirstLineIndent", "docxStripColors", "language", "sidebarOpen", "formatBarOpen", "immersiveMode", "outlineCollapsed", "filesCollapsed"] {
            if let v = root[key] { prefs[key] = v }
        }
        return prefs
    }

    /// Loads a specific window's session merged with global preferences.
    func loadWindowSession(windowId: String) -> [String: Any]? {
        lock.lock()
        defer { lock.unlock() }
        let root = readRoot()
        var merged = (root["prefs"] as? [String: Any]) ?? [:]

        if let windows = root["windows"] as? [[String: Any]] {
            if let win = windows.first(where: { ($0["windowId"] as? String) == windowId }) {
                for (k, v) in win { merged[k] = v }
                return merged
            }
            return merged.isEmpty ? nil : merged
        }

        // Legacy single-window session migration
        if windowId == "main", root["tabs"] != nil {
            return root
        }
        return nil
    }

    /// Saves a single window's tab state + updates global shared preferences atomically.
    @discardableResult
    func saveWindowSession(windowId: String, payload: [String: Any]) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        var root = readRoot()

        var prefs = (root["prefs"] as? [String: Any]) ?? [:]
        for key in ["theme", "fontSize", "editorWidth", "autoSaveFiles", "docxFirstLineIndent", "docxStripColors", "language", "sidebarOpen", "formatBarOpen", "immersiveMode", "outlineCollapsed", "filesCollapsed"] {
            if let v = payload[key] { prefs[key] = v }
        }
        if let ssh = payload["ssh"] as? [String: Any] { prefs["ssh"] = ssh }
        if let backup = payload["backup"] as? [String: Any] { prefs["backup"] = backup }
        root["prefs"] = prefs

        var windows = (root["windows"] as? [[String: Any]]) ?? []
        var entry: [String: Any] = ["windowId": windowId]
        if let activeTabId = payload["activeTabId"] { entry["activeTabId"] = activeTabId }
        if let tabs = payload["tabs"] as? [[String: Any]] {
            // The session is a locator, never a disk cache of SSH text.
            entry["tabs"] = tabs.map { tab -> [String: Any] in
                guard tab["remote"] is [String: Any] else { return tab }
                var reference = tab
                reference.removeValue(forKey: "content")
                reference.removeValue(forKey: "savedContent")
                reference.removeValue(forKey: "restorePending")
                reference["awaitingRemote"] = true
                return reference
            }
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

        return writeRoot(root)
    }

    /// Removes a closed secondary window from persisted sessions (keeps the last window so relaunch restores it).
    func removeWindowSession(windowId: String) {
        lock.lock()
        defer { lock.unlock() }
        var root = readRoot()
        guard var windows = root["windows"] as? [[String: Any]], windows.count > 1 else { return }
        windows.removeAll { ($0["windowId"] as? String) == windowId }
        root["windows"] = windows
        writeRoot(root)
    }
}
