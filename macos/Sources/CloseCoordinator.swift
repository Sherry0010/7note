import Cocoa

/// One modal decision for a window or a quit. Only the final session commit
/// removes a window or discards its recovery data.
@MainActor
enum CloseCoordinator {
    struct Document {
        let id: String
        let title: String
        let path: String?
        let backup: Bool
        let images: Bool
    }

    static func documents(_ result: [String: Any]) -> [Document]? {
        guard let rows = result["dirty"] as? [[String: Any]] else { return nil }
        var docs: [Document] = []
        for row in rows {
            guard let id = row["id"] as? String, let title = row["title"] as? String else { return nil }
            docs.append(Document(id: id, title: title, path: row["path"] as? String,
                                 backup: row["backup"] as? Bool == true, images: row["images"] as? Bool == true))
        }
        return docs
    }

    static func run(_ editors: [WebBridge], sessions: SessionStore, keepWindows: Bool,
                    canCommit: @MainActor () -> Bool = { true },
                    prompt: @MainActor ([[Document]], String) -> String = confirm,
                    notify: @MainActor (String, String) -> Void = report) async -> Bool {
        let token = UUID().uuidString
        var groups: [[Document]] = []
        var language = "zh"
        var warnings: [String] = []
        var current: WebBridge?
        var choice = "cancel"

        func abort() async -> Bool {
            for editor in editors {
                _ = try? await editor.closeStep("cancel", token: token, choice: choice)
            }
            current?.window?.makeKeyAndOrderFront(nil)
            if !warnings.isEmpty { notify(warnings.joined(separator: "\n"), language) }
            return false
        }

        do {
            // Suspend automatic writes in every window before waiting on a
            // slow in-flight write in any particular one.
            let checks = editors.map { editor in
                Task { @MainActor in try await editor.closeStep("inspect", token: token) }
            }
            for (editor, check) in zip(editors, checks) {
                current = editor
                let state = try await check.value
                if let lang = state["language"] as? String { language = lang }
                if let warning = state["warning"] as? String { warnings.append(warning) }
                guard state["ok"] as? Bool == true, let docs = documents(state) else { return await abort() }
                groups.append(docs)
            }
            current = nil
            choice = groups.allSatisfy(\.isEmpty) ? "save" : prompt(groups, language)
            guard choice == "save" || choice == "discard" else { return await abort() }

            // Run saves in order so draft panels and conflict dialogs belonging
            // to different windows are never on screen at the same time.
            for (editor, docs) in zip(editors, groups) {
                current = editor
                if choice == "save", !docs.isEmpty { editor.window?.makeKeyAndOrderFront(nil) }
                let applied = try await editor.closeStep("apply", token: token, choice: choice)
                if let warning = applied["warning"] as? String { warnings.append(warning) }
                guard applied["ok"] as? Bool == true else { return await abort() }
            }
            if !warnings.isEmpty {
                notify(warnings.joined(separator: "\n"), language)
                warnings.removeAll()
            }
            var batch: [SessionStore.ClosingWindow] = []
            for (editor, docs) in zip(editors, groups) {
                current = editor
                let verified = try await editor.closeStep("verify", token: token, choice: choice)
                if let warning = verified["warning"] as? String { warnings.append(warning) }
                guard verified["ok"] as? Bool == true, let session = verified["session"] as? [String: Any]
                else { return await abort() }
                let discarded: Set<String> = choice == "discard" ? Set(docs.map(\.id)) : []
                batch.append(.init(windowId: editor.windowId, session: session, discarded: discarded))
            }
            guard canCommit() else { return await abort() }
            guard sessions.finishClose(batch, keepWindows: keepWindows) else {
                warnings.append(language == "en" ? "Could not save the session. The windows will stay open."
                                                 : "无法保存会话，已保留当前窗口。")
                return await abort()
            }
            editors.forEach { $0.sessionClosed = true }
            return true
        } catch {
            warnings.append(language == "en" ? "Could not verify the editor state. The windows will stay open."
                                             : "无法确认编辑器状态，已保留当前窗口。")
            return await abort()
        }
    }

    static func confirm(_ groups: [[Document]], language: String) -> String {
        guard let alert = confirmationAlert(groups, language: language) else { return "cancel" }
        switch alert.runModal() {
        case .alertFirstButtonReturn: return "save"
        case .alertSecondButtonReturn: return "discard"
        default: return "cancel"
        }
    }

    static func confirmationAlert(_ groups: [[Document]], language: String) -> NSAlert? {
        let en = language == "en"
        let docs = groups.flatMap { $0 }
        guard let first = docs.first else { return nil }
        let many = docs.count > 1
        let alert = NSAlert()
        alert.alertStyle = .warning
        if many {
            alert.messageText = en ? "Save changes to \(docs.count) documents?" : "有 \(docs.count) 篇文档尚未保存，是否保存？"
        } else {
            alert.messageText = en ? "Save changes to “\(first.title)”?" : "是否保存对「\(first.title)」的更改？"
        }
        var info = [en ? "Discarding changes leaves the original files unchanged." : "选择不保存将放弃修改，不会写回原文件。"]
        if docs.contains(where: \.backup) {
            info.append(en ? "Close backups will be attempted where enabled. They include text and image links only."
                           : "已启用关闭备份的文档会尝试备份文字和图片链接。")
        }
        if docs.contains(where: \.images) {
            info.append(en ? "Discarding may lose embedded images. Snapshots do not include image data."
                           : "放弃修改可能丢失内嵌图片，版本快照不保留图片数据。")
        }
        if !many, let path = first.path, !path.isEmpty { info.insert(path, at: 0) }
        alert.informativeText = info.joined(separator: "\n")
        if many {
            let lines = groups.enumerated().flatMap { index, group -> [String] in
                guard !group.isEmpty else { return [] }
                var list: [String] = []
                if groups.count > 1 { list.append(en ? "Window \(index + 1)" : "窗口 \(index + 1)") }
                for doc in group {
                    list.append("•  " + doc.title + (doc.images ? (en ? "  (embedded images)" : "（含内嵌图片）") : ""))
                    if let path = doc.path, !path.isEmpty { list.append("    " + path) }
                }
                return list
            }
            let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 380, height: min(240, 22 * (lines.count + 1))))
            scroll.hasVerticalScroller = true
            scroll.borderType = .bezelBorder
            let list = NSTextView(frame: NSRect(origin: .zero, size: scroll.contentSize))
            list.isEditable = false
            list.isVerticallyResizable = true
            list.textContainer?.widthTracksTextView = true
            list.font = .systemFont(ofSize: 12)
            list.textContainerInset = NSSize(width: 6, height: 6)
            list.string = lines.joined(separator: "\n")
            scroll.documentView = list
            alert.accessoryView = scroll
        }
        alert.addButton(withTitle: en ? (many ? "Save All" : "Save") : (many ? "全部保存" : "保存")).keyEquivalent = "\r"
        alert.addButton(withTitle: en ? (many ? "Discard All" : "Don’t Save") : (many ? "全部不保存" : "不保存"))
        alert.addButton(withTitle: en ? "Cancel" : "取消").keyEquivalent = "\u{1b}"
        return alert
    }

    static func report(_ warning: String, language: String) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = warning
        alert.addButton(withTitle: language == "en" ? "OK" : "好")
        alert.runModal()
    }
}
