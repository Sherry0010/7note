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
        config.userContentController.addUserScript(WKUserScript(source: """
            addEventListener('error', e => {
              if (e.message || e.target instanceof HTMLScriptElement)
                window.bootError = e.message ? e.message + ' ' + (e.error?.stack || e.lineno) : e.target.src;
            }, true);
            addEventListener('unhandledrejection', e => { window.bootError = String(e.reason); });
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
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
            webView.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
                switch result {
                case .failure(let error): print((error as NSError).userInfo)
                case .success(let value):
                    guard let message = value as? String else { exit(1) }
                    print(message)
                    exit(0)
                }
                exit(1)
            }
        } catch {
            print(error)
            exit(1)
        }
    }
}
