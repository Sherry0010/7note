import Cocoa
import UniformTypeIdentifiers

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var windowControllers: [MainWindowController] = []
    private weak var lastActiveController: MainWindowController?
    private var pendingLaunchURLs: [URL] = []
    private var launched = false
    private var themeMenuItems: [String: NSMenuItem] = [:]
    private var isTerminating = false
    private var closeInProgress = false

    private var activeController: MainWindowController? {
        if let keyWin = NSApp.keyWindow,
           let match = windowControllers.first(where: { $0.window === keyWin }) {
            return match
        }
        if let last = lastActiveController, windowControllers.contains(where: { $0 === last }) {
            return last
        }
        return windowControllers.last
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()

        let savedIds = SessionStore.shared.savedWindowIds()
        if savedIds.isEmpty {
            _ = createWindow(windowId: "main", autosaveFrame: true)
        } else {
            for (idx, winId) in savedIds.enumerated() {
                let offsetFrame = idx == 0 ? nil : cascadedFrame(from: windowControllers.last?.window?.frame)
                _ = createWindow(windowId: winId, initialFrame: offsetFrame, autosaveFrame: idx == 0)
            }
        }

        launched = true
        if !pendingLaunchURLs.isEmpty {
            let urls = pendingLaunchURLs
            pendingLaunchURLs.removeAll()
            activeController?.openFiles(urls)
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !isTerminating else { return .terminateLater }
        guard !windowControllers.isEmpty else { return .terminateNow }
        guard !closeInProgress, windowControllers.allSatisfy(\.isWebReady) else {
            cancelUpdateRestart()
            NSSound.beep()
            return .terminateCancel
        }
        coordinateClose(windowControllers, quitting: true)
        return .terminateLater
    }

    private func coordinateClose(_ targets: [MainWindowController], quitting: Bool) {
        closeInProgress = true
        isTerminating = quitting
        targets.forEach { $0.isClosing = true }
        Task { @MainActor in
            let authorized = await CloseCoordinator.run(
                targets.map(\.bridge), sessions: .shared, keepWindows: quitting || windowControllers.count == 1,
                canCommit: { self.pendingLaunchURLs.isEmpty }
            )
            if !authorized {
                targets.forEach { $0.isClosing = false }
                isTerminating = false
                if quitting { cancelUpdateRestart() }
            }
            if quitting {
                NSApp.reply(toApplicationShouldTerminate: authorized)
            } else if authorized {
                targets.first?.window?.close()
            }
            closeInProgress = false
            if !authorized {
                if !pendingLaunchURLs.isEmpty {
                    let urls = pendingLaunchURLs
                    pendingLaunchURLs.removeAll()
                    application(NSApp, open: urls)
                }
            }
        }
    }

    @MainActor private func cancelUpdateRestart() {
        guard let owner = UpdateManager.shared.cancelStagedRestart() else { return }
        windowControllers.first { $0.windowId == owner }?.bridge.sendCommand(type: "updateRestartCancelled")
    }

    func applicationWillTerminate(_ notification: Notification) {
        isTerminating = true
        SSHManager.shared.disconnectAll()
        UpdateManager.shared.launchStagedRestart()
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        // Finder can deliver open events before restored windows exist.
        // Avoid creating two editors with the same session identifier.
        if !launched || closeInProgress || isTerminating {
            pendingLaunchURLs.append(contentsOf: urls)
            return
        }
        let controller = activeController ?? createWindow(windowId: SessionStore.shared.savedWindowIds().first ?? "main",
                                                           autosaveFrame: true)
        controller.showWindow(nil)
        NSApp.activate(ignoringOtherApps: true)
        controller.openFiles(urls)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag, launched, !closeInProgress, !isTerminating {
            if let existing = windowControllers.first {
                existing.showWindow(nil)
            } else {
                let savedIds = SessionStore.shared.savedWindowIds()
                _ = createWindow(windowId: savedIds.first ?? "main", autosaveFrame: true)
            }
        }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return false
    }

    // MARK: - Window Creation & Multi-Window Coordination

    @discardableResult
    private func createWindow(
        windowId: String? = nil,
        initialFrame: NSRect? = nil,
        autosaveFrame: Bool = false,
        initialSessionOverride: [String: Any]? = nil
    ) -> MainWindowController {
        let id = windowId ?? "win_\(UUID().uuidString.prefix(8))"
        let controller = MainWindowController(
            windowId: id,
            initialFrame: initialFrame,
            autosaveFrame: autosaveFrame,
            initialSessionOverride: initialSessionOverride
        )

        controller.onThemeSynced = { [weak self, weak controller] themeId in
            guard let self = self, let controller = controller else { return }
            if self.activeController === controller {
                self.syncThemeMenuCheckmarks(activeThemeId: themeId)
            }
        }

        controller.onBecameKey = { [weak self] ctrl in
            self?.lastActiveController = ctrl
        }

        controller.onCloseRequested = { [weak self] window in
            guard let self, !self.closeInProgress, !self.isTerminating else { return }
            guard window.isWebReady else { NSSound.beep(); return }
            self.coordinateClose([window], quitting: false)
        }

        controller.onWindowClosed = { [weak self] closed in
            guard let self = self else { return }
            if !self.isTerminating { UpdateManager.shared.cancelDownload(owner: closed.windowId) }
            self.windowControllers.removeAll { $0 === closed }
            if self.lastActiveController === closed {
                self.lastActiveController = self.windowControllers.last
            }
        }

        controller.bridge.getWindowCount = { [weak self] in
            self?.windowControllers.count ?? 1
        }

        controller.bridge.onRequestNewWindow = { [weak self] in
            self?.openFreshWindow()
        }

        controller.bridge.onRequestCloseWindow = { [weak controller] in
            controller?.window?.performClose(nil)
        }

        controller.bridge.onDetachTab = { [weak self] payload in
            self?.openDetachedTabWindow(from: id, payload: payload) ?? false
        }

        controller.bridge.onPreferencesUpdated = { [weak self] prefs in
            guard let self else { return }
            // The sender can also be behind a concurrent edit from a different window.
            for other in self.windowControllers {
                other.bridge.sendCommand(type: "syncPreferences", payload: prefs)
            }
        }

        windowControllers.append(controller)
        lastActiveController = controller
        controller.showWindow(nil)
        NSApp.activate(ignoringOtherApps: true)
        return controller
    }

    private func openFreshWindow() {
        guard !closeInProgress, !isTerminating else { return }
        let frame = cascadedFrame(from: activeController?.window?.frame)
        let override: [String: Any] = ["freshWindow": true]
        _ = createWindow(initialFrame: frame, autosaveFrame: false, initialSessionOverride: override)
    }

    private func openDetachedTabWindow(from source: String, payload: [String: Any]) -> Bool {
        let id = "win_\(UUID().uuidString)"
        guard !closeInProgress, !isTerminating,
              let tab = payload["tab"] as? [String: Any], let tabId = tab["id"] as? String,
              let remaining = payload["remaining"] as? [String: Any],
              SessionStore.shared.saveWindowSession(windowId: source, payload: remaining, detached: (id, tab))
        else { return false }
        let sourceFrame = activeController?.window?.frame
        let width = sourceFrame?.width ?? 1080
        let height = sourceFrame?.height ?? 700

        // Position new window naturally near the user's actual drop cursor (multi-monitor aware)
        let mouse = NSEvent.mouseLocation
        let targetScreen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main
        let visible = targetScreen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)

        let clampedW = min(width, visible.width * 0.92)
        let clampedH = min(height, visible.height * 0.92)
        let rawX = mouse.x - min(180, clampedW * 0.25)
        let rawY = mouse.y - clampedH + 24
        let finalX = max(visible.minX, min(rawX, visible.maxX - clampedW))
        let finalY = max(visible.minY, min(rawY, visible.maxY - clampedH))

        let dropFrame = NSRect(x: finalX, y: finalY, width: clampedW, height: clampedH)
        let override: [String: Any] = [
            "activeTabId": tabId,
            "tabs": [tab],
        ]
        _ = createWindow(windowId: id, initialFrame: dropFrame, autosaveFrame: false, initialSessionOverride: override)
        return true
    }

    private func cascadedFrame(from base: NSRect?) -> NSRect {
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        guard let base = base else {
            let w = min(1160, screen.width * 0.82)
            let h = min(740, screen.height * 0.84)
            return NSRect(x: screen.midX - w / 2, y: screen.midY - h / 2, width: w, height: h)
        }
        let nextX = min(base.origin.x + 28, screen.maxX - base.width)
        let nextY = max(base.origin.y - 28, screen.minY)
        return NSRect(x: nextX, y: nextY, width: base.width, height: base.height)
    }

    private func syncThemeMenuCheckmarks(activeThemeId: String) {
        for (id, item) in themeMenuItems {
            item.state = (id == activeThemeId) ? .on : .off
        }
    }

    // MARK: - Native Menu Bar

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        // 1. App Menu
        let appItem = NSMenuItem()
        let appMenu = NSMenu(title: "7note")
        appMenu.addItem(withTitle: "关于 7note", action: #selector(cmdShowAbout), keyEquivalent: "")
        appMenu.addItem(withTitle: "检查更新...", action: #selector(cmdCheckUpdates), keyEquivalent: "")
        appMenu.addItem(withTitle: "设置...", action: #selector(cmdOpenSettings), keyEquivalent: ",")
        appMenu.addItem(withTitle: "设为默认 Markdown 编辑器", action: #selector(cmdSetDefaultMarkdownApp), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 7note", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "全部显示", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 7note", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        // 2. File Menu
        let fileItem = NSMenuItem()
        let fileMenu = NSMenu(title: "文件")
        fileMenu.addItem(withTitle: "新建随手记标签", action: #selector(cmdNewTab), keyEquivalent: "t")
        fileMenu.addItem(withTitle: "新建窗口", action: #selector(cmdNewWindow), keyEquivalent: "n")
        fileMenu.addItem(withTitle: "打开...", action: #selector(cmdOpenFile), keyEquivalent: "o")
        fileMenu.addItem(.separator())
        fileMenu.addItem(withTitle: "保存", action: #selector(cmdSave), keyEquivalent: "s")
        let saveAs = fileMenu.addItem(withTitle: "另存为...", action: #selector(cmdSaveAs), keyEquivalent: "S")
        saveAs.keyEquivalentModifierMask = [.command, .shift]
        fileMenu.addItem(withTitle: "整理图片目录…", action: #selector(cmdOrganizeImages), keyEquivalent: "")
        let quickBackup = fileMenu.addItem(withTitle: "快速备份", action: #selector(cmdQuickBackup), keyEquivalent: "s")
        quickBackup.keyEquivalentModifierMask = [.command, .option]
        let versions = fileMenu.addItem(withTitle: "版本历史…", action: #selector(cmdShowVersionHistory), keyEquivalent: "h")
        versions.keyEquivalentModifierMask = [.command, .control]
        fileMenu.addItem(.separator())
        let exportPdf = fileMenu.addItem(withTitle: "导出 PDF...", action: #selector(cmdExportPdf), keyEquivalent: "E")
        exportPdf.keyEquivalentModifierMask = [.command, .shift]
        let exportDocx = fileMenu.addItem(withTitle: "导出标准 Word (.docx)...", action: #selector(cmdExportDocx), keyEquivalent: "e")
        exportDocx.keyEquivalentModifierMask = [.command, .option]
        fileMenu.addItem(.separator())
        fileMenu.addItem(withTitle: "设置默认保存目录...", action: #selector(cmdChooseDefaultDir), keyEquivalent: "")
        fileMenu.addItem(withTitle: "设置默认 PDF 导出目录...", action: #selector(cmdChooseDefaultPdfDir), keyEquivalent: "")
        fileMenu.addItem(withTitle: "设置默认 Word 导出目录...", action: #selector(cmdChooseDefaultDocxDir), keyEquivalent: "")
        fileMenu.addItem(.separator())
        fileMenu.addItem(withTitle: "关闭标签", action: #selector(cmdCloseTab), keyEquivalent: "w")
        let closeWin = fileMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "W")
        closeWin.keyEquivalentModifierMask = [.command, .shift]
        fileItem.submenu = fileMenu
        mainMenu.addItem(fileItem)

        // 3. Edit Menu
        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: #selector(cmdUndo), keyEquivalent: "z")
        let redo = editMenu.addItem(withTitle: "重做", action: #selector(cmdRedo), keyEquivalent: "Z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "查找", action: #selector(cmdFind), keyEquivalent: "f")
        let insertTable = editMenu.addItem(withTitle: "插入表格", action: #selector(cmdInsertTable), keyEquivalent: "t")
        insertTable.keyEquivalentModifierMask = [.command, .option]
        let taskItem = editMenu.addItem(withTitle: "待办事项", action: #selector(cmdToggleTaskList), keyEquivalent: "L")
        taskItem.keyEquivalentModifierMask = [.command, .shift]
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        // 4. View Menu
        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "视图")
        viewMenu.addItem(withTitle: "收起/展开大纲栏", action: #selector(cmdToggleSidebar), keyEquivalent: "\\")
        let formatBarItem = viewMenu.addItem(withTitle: "显示/隐藏右侧格式栏", action: #selector(cmdToggleFormatBar), keyEquivalent: "\\")
        formatBarItem.keyEquivalentModifierMask = [.command, .option]
        let immersiveItem = viewMenu.addItem(withTitle: "沉浸模式", action: #selector(cmdToggleImmersive), keyEquivalent: "F")
        immersiveItem.keyEquivalentModifierMask = [.command, .shift]
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "切换渲染 / 源码", action: #selector(cmdToggleMode), keyEquivalent: "/")
        let themeItem = viewMenu.addItem(withTitle: "切换昼夜主题", action: #selector(cmdToggleTheme), keyEquivalent: "D")
        themeItem.keyEquivalentModifierMask = [.command, .shift]

        let themeSubmenuItem = NSMenuItem(title: "外观主题", action: nil, keyEquivalent: "")
        let themeSubmenu = NSMenu(title: "外观主题")
        let themeEntries: [(String, String)] = [
            ("editorial-light", "纸墨梅（品牌浅色）"),
            ("light", "晴空蓝（经典浅色）"),
            ("sage-light", "雾林绿（护眼浅色）"),
            ("-", ""),
            ("editorial-dark", "墨韵梅（品牌深色）"),
            ("dark", "星夜黑（经典深色）"),
            ("nord-dark", "深海蓝（静谧深色）"),
        ]
        for (id, title) in themeEntries {
            if id == "-" {
                themeSubmenu.addItem(.separator())
                continue
            }
            let item = themeSubmenu.addItem(withTitle: title, action: #selector(cmdSelectTheme(_:)), keyEquivalent: "")
            item.representedObject = id
            themeMenuItems[id] = item
        }
        themeSubmenuItem.submenu = themeSubmenu
        viewMenu.addItem(themeSubmenuItem)

        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)

        // 5. Window Menu
        let winItem = NSMenuItem()
        let winMenu = NSMenu(title: "窗口")
        winMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        winItem.submenu = winMenu
        mainMenu.addItem(winItem)

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = winMenu
    }

    // MARK: - Command Routing

    @objc private func cmdShowAbout() {
        NSApp.orderFrontStandardAboutPanel(options: [.version: ""])
    }

    @objc private func cmdOpenSettings() {
        activeController?.bridge.sendCommand(type: "openSettings")
    }

    @objc private func cmdCheckUpdates() {
        guard launched, !closeInProgress, !isTerminating else { NSSound.beep(); return }
        let controller = activeController ?? createWindow(windowId: SessionStore.shared.savedWindowIds().first ?? "main",
                                                          autosaveFrame: true)
        controller.showWindow(nil)
        controller.checkUpdates()
    }

    @objc private func cmdSetDefaultMarkdownApp() {
        let mdType = UTType("net.daringfireball.markdown") ?? UTType(filenameExtension: "md")
        guard let type = mdType else { return }
        NSWorkspace.shared.setDefaultApplication(at: Bundle.main.bundleURL, toOpen: type) { error in
            DispatchQueue.main.async {
                let alert = NSAlert()
                if let error = error {
                    alert.messageText = "设置失败"
                    alert.informativeText = error.localizedDescription
                    alert.alertStyle = .warning
                } else {
                    alert.messageText = "已将 7note 设为默认 Markdown 编辑器"
                    alert.informativeText = "之后在访达、微信等应用里打开 .md 文件都会默认使用 7note。"
                    alert.alertStyle = .informational
                }
                alert.addButton(withTitle: "好")
                if let win = self.activeController?.window {
                    alert.beginSheetModal(for: win)
                } else {
                    alert.runModal()
                }
            }
        }
    }

    @objc private func cmdNewTab() { activeController?.bridge.sendCommand(type: "newTab") }
    @objc private func cmdNewWindow() { openFreshWindow() }
    @objc private func cmdOpenFile() { activeController?.bridge.sendCommand(type: "openFile") }
    @objc private func cmdSave() { activeController?.bridge.sendCommand(type: "save") }
    @objc private func cmdSaveAs() { activeController?.bridge.sendCommand(type: "saveAs") }
    @objc private func cmdOrganizeImages() { activeController?.bridge.sendCommand(type: "organizeImages") }
    @objc private func cmdQuickBackup() { activeController?.bridge.sendCommand(type: "quickBackup") }
    @objc private func cmdShowVersionHistory() { activeController?.bridge.sendCommand(type: "showVersionHistory") }
    @objc private func cmdExportPdf() { activeController?.bridge.sendCommand(type: "exportPdf") }
    @objc private func cmdExportDocx() { activeController?.bridge.sendCommand(type: "exportDocx") }
    @objc private func cmdChooseDefaultDir() { activeController?.bridge.chooseDefaultDirectory() }
    @objc private func cmdChooseDefaultPdfDir() { activeController?.bridge.chooseDefaultPdfDirectory() }
    @objc private func cmdChooseDefaultDocxDir() { activeController?.bridge.chooseDefaultDocxDirectory() }
    @objc private func cmdCloseTab() { activeController?.bridge.sendCommand(type: "closeTab") }
    @objc private func cmdUndo() { activeController?.bridge.sendCommand(type: "undo") }
    @objc private func cmdRedo() { activeController?.bridge.sendCommand(type: "redo") }
    @objc private func cmdFind() { activeController?.bridge.sendCommand(type: "toggleFind") }
    @objc private func cmdInsertTable() { activeController?.bridge.sendCommand(type: "insertTable") }
    @objc private func cmdToggleTaskList() { activeController?.bridge.sendCommand(type: "toggleTaskList") }
    @objc private func cmdToggleSidebar() { activeController?.bridge.sendCommand(type: "toggleSidebar") }
    @objc private func cmdToggleFormatBar() { activeController?.bridge.sendCommand(type: "toggleFormatBar") }
    @objc private func cmdToggleImmersive() { activeController?.bridge.sendCommand(type: "toggleImmersive") }
    @objc private func cmdToggleMode() { activeController?.bridge.sendCommand(type: "toggleMode") }
    @objc private func cmdToggleTheme() { activeController?.bridge.sendCommand(type: "toggleTheme") }
    @objc private func cmdSelectTheme(_ sender: NSMenuItem) {
        if let themeId = sender.representedObject as? String {
            activeController?.bridge.sendCommand(type: "setTheme", payload: themeId)
        }
    }
}
