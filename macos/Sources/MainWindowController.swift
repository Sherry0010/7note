import Cocoa
import WebKit

/// WKWebView subclass that accepts dragged `.md` / `.txt` files from Finder.
final class DroppableWebView: WKWebView {
    var onFilesDropped: (([URL]) -> Void)?

    private static let supportedExts: Set<String> = ["md", "markdown", "mdown", "mkd", "txt"]

    override init(frame: CGRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        registerForDraggedTypes([.fileURL])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        if !Self.extractMarkdownURLs(from: sender).isEmpty {
            return .copy
        }
        return super.draggingEntered(sender)
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        let urls = Self.extractMarkdownURLs(from: sender)
        if !urls.isEmpty {
            onFilesDropped?(urls)
            return true
        }
        return super.performDragOperation(sender)
    }

    private static func extractMarkdownURLs(from info: NSDraggingInfo) -> [URL] {
        guard let urls = info.draggingPasteboard.readObjects(forClasses: [NSURL.self]) as? [URL] else {
            return []
        }
        return urls.filter { $0.isFileURL && supportedExts.contains($0.pathExtension.lowercased()) }
    }
}

final class MainWindowController: NSWindowController, NSWindowDelegate {
    let windowId: String
    let bridge: WebBridge
    var onThemeSynced: ((String) -> Void)?
    var onWindowClosed: ((MainWindowController) -> Void)?
    var onBecameKey: ((MainWindowController) -> Void)?

    private let webView: DroppableWebView
    private var isWebReady = false
    private var isClosing = false
    private var pendingClose: ((Bool) -> Void)?
    private var pendingURLs: [URL] = []

    init(
        windowId: String = "win_\(UUID().uuidString.prefix(8))",
        initialFrame: NSRect? = nil,
        autosaveFrame: Bool = false,
        initialSessionOverride: [String: Any]? = nil
    ) {
        self.windowId = windowId
        self.bridge = WebBridge(windowId: windowId, initialSessionOverride: initialSessionOverride)

        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let width: CGFloat = min(1160, screenFrame.width * 0.82)
        let height: CGFloat = min(740, screenFrame.height * 0.84)
        let defaultRect = NSRect(
            x: screenFrame.midX - width / 2,
            y: screenFrame.midY - height / 2,
            width: width,
            height: height
        )

        let win = NSWindow(
            contentRect: initialFrame ?? defaultRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        win.title = "7note"
        win.titlebarAppearsTransparent = true
        win.titleVisibility = .hidden
        win.isMovableByWindowBackground = false
        win.minSize = NSSize(width: 680, height: 460)
        win.backgroundColor = Self.color(fromHex: "#F3EFEA")

        let toolbar = NSToolbar(identifier: "7noteTitlebar_\(windowId)")
        win.toolbar = toolbar
        win.toolbarStyle = .unifiedCompact

        let config = WKWebViewConfiguration()
        // SSH resources are memory-only. No persistent WebKit cache.
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(bridge, name: "sevenNote")
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")

        if let webDir = Bundle.main.resourceURL?.appendingPathComponent("web", isDirectory: true) {
            config.setURLSchemeHandler(AppSchemeHandler(webRoot: webDir), forURLScheme: "app")
        }
        config.setURLSchemeHandler(LocalImageSchemeHandler(), forURLScheme: "localimg")
        config.setURLSchemeHandler(RemoteImageSchemeHandler(), forURLScheme: "remoteimg")

        self.webView = DroppableWebView(frame: win.contentLayoutRect, configuration: config)
        self.webView.autoresizingMask = [.width, .height]
        self.webView.setValue(false, forKey: "drawsBackground")

        super.init(window: win)

        win.delegate = self
        win.contentView = webView
        if autosaveFrame && initialFrame == nil {
            win.setFrameAutosaveName("7noteMainWindow")
        }

        bridge.webView = webView
        bridge.window = win
        bridge.onReady = { [weak self] in
            self?.handleWebReady()
        }
        bridge.onThemeChanged = { [weak self] theme, appearance, chromeHex in
            self?.applyNativeTheme(theme: theme, appearance: appearance, chromeHex: chromeHex)
        }

        webView.onFilesDropped = { [weak self] urls in
            self?.openFiles(urls)
        }

        if let url = URL(string: "app://7note/index.html") {
            webView.load(URLRequest(url: url))
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func openFiles(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        if !isWebReady {
            pendingURLs.append(contentsOf: urls)
            return
        }
        let files = urls.compactMap { WebBridge.readMarkdownFile(at: $0) }
        if !files.isEmpty {
            bridge.sendCommand(type: "openFiles", payload: files)
        }
    }

    private func handleWebReady() {
        isWebReady = true
        if !pendingURLs.isEmpty {
            let queued = pendingURLs
            pendingURLs.removeAll()
            openFiles(queued)
        }
    }

    func windowDidBecomeKey(_ notification: Notification) {
        onBecameKey?(self)
    }

    func windowDidResignKey(_ notification: Notification) {
        guard isWebReady, !isClosing else { return }
        bridge.sendCommand(type: "flushSession")
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard !isClosing else { return false }
        guard isWebReady else { return true }
        prepareForClose { [weak self] flushed in
            guard let self else { return }
            if flushed || Self.confirmCloseWithoutBackup(quitting: false) {
                self.window?.close()
            } else {
                self.cancelClose()
            }
        }
        return false
    }

    // Quit can take over an in-flight window close. Only the latest completion
    // may decide whether to close, and we never request the same flush twice.
    func prepareForClose(_ completion: @escaping (Bool) -> Void) {
        isClosing = true
        guard isWebReady else {
            completion(true)
            return
        }
        let alreadyWaiting = pendingClose != nil
        pendingClose = completion
        guard !alreadyWaiting else { return }
        bridge.requestCloseFlush { [weak self] success in
            guard let self else { return }
            let finish = self.pendingClose
            self.pendingClose = nil
            finish?(success)
        }
    }

    func cancelClose() {
        isClosing = false
    }

    static func confirmCloseWithoutBackup(quitting: Bool) -> Bool {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "未能确认最新修改已备份"
        alert.informativeText = "SSH 正文不会保存在这台 Mac 的会话中。继续操作可能丢失尚未保存的内容。你可以取消，手动保存文档后重试。"
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: quitting ? "仍然退出" : "仍然关闭")
        return alert.runModal() == .alertSecondButtonReturn
    }

    func windowWillClose(_ notification: Notification) {
        isClosing = true
        // Don't let a delayed beforeunload save recreate a removed window.
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "sevenNote")
        onWindowClosed?(self)
    }

    private func applyNativeTheme(theme: String, appearance: String, chromeHex: String) {
        guard let win = window else { return }
        win.appearance = NSAppearance(named: appearance == "dark" ? .darkAqua : .aqua)
        win.backgroundColor = Self.color(fromHex: chromeHex)
        onThemeSynced?(theme)
    }

    private static func color(fromHex hex: String) -> NSColor {
        let cleaned = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        var rgb: UInt64 = 0
        guard cleaned.count == 6, Scanner(string: cleaned).scanHexInt64(&rgb) else {
            return NSColor(calibratedRed: 0.953, green: 0.937, blue: 0.918, alpha: 1.0)
        }
        return NSColor(
            calibratedRed: CGFloat((rgb >> 16) & 0xFF) / 255.0,
            green: CGFloat((rgb >> 8) & 0xFF) / 255.0,
            blue: CGFloat(rgb & 0xFF) / 255.0,
            alpha: 1.0
        )
    }
}
