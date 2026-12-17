// After building web/dist, run from the project root on macOS:
// mkdir -p build
// swiftc -target "$(uname -m)-apple-macos13.0" macos/Sources/[[:upper:]]*.swift web/tests/HistoryRunner.swift -o build/history-runner
// ./build/history-runner
import AppKit
import WebKit

@main
final class HistoryRunner: NSObject, WKNavigationDelegate {
    @MainActor static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let runner = HistoryRunner()
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let root = URL(fileURLWithPath: "web/dist", isDirectory: true)
        config.setURLSchemeHandler(AppSchemeHandler(webRoot: root), forURLScheme: "app")
        let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 1100, height: 780), configuration: config)
        view.navigationDelegate = runner
        view.load(URLRequest(url: URL(string: "app://7note/index.html")!))
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) {
            print("Timed out waiting for tab history checks")
            exit(1)
        }
        withExtendedLifetime((runner, view)) { app.run() }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        do {
            let script = try String(contentsOfFile: "web/tests/tab-history.js", encoding: .utf8)
            webView.evaluateJavaScript(script) { value, error in
                if let error = error as NSError? {
                    print(error.userInfo)
                    exit(1)
                }
                guard let result = value as? String else { exit(1) }
                print(result)
                exit(0)
            }
        } catch {
            print(error)
            exit(1)
        }
    }
}
