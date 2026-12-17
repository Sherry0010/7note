import Cocoa
import WebKit

/// Renders cleaned Markdown prose HTML into a crisp, paginated A4 PDF using an offscreen WKWebView.
final class PdfExporter: NSObject, WKNavigationDelegate {
    private static var activeExporters: [PdfExporter] = []

    // Embedded images bypass the local and SSH URL handlers.
    private final class EmbeddedImages: NSObject, WKScriptMessageHandlerWithReply {
        private let queue = DispatchQueue(label: "7note.pdfEmbedded", qos: .userInitiated)

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                                   replyHandler: @escaping (Any?, String?) -> Void) {
            guard let uri = message.body as? String else { replyHandler(false, nil); return }
            queue.async {
                let valid = ImageAssetStore.embeddedData(uri).map(ImageAssetStore.isValidForExport) ?? false
                DispatchQueue.main.async { replyHandler(valid, nil) }
            }
        }
    }

    private let offscreenWindow: NSWindow
    private let webView: WKWebView
    private let destination: ExportDestination
    private let printURL = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).pdf")
    private let completion: (Bool, String?) -> Void
    private var printing = false
    private var finished = false

    private init(html: String, accentColor: String, remoteHostId: String?, destination: ExportDestination,
                 completion: @escaping (Bool, String?) -> Void) {
        self.destination = destination
        self.completion = completion

        // Exact A4 printable area at WebKit's 96 CSS px/inch (72 pt/inch):
        // width = (595.28 - 92) * 96 / 72 = 671.04px, height = (841.89 - 92) * 96 / 72 = 999.85px
        let frame = NSRect(x: 0, y: 0, width: 671, height: 1000)
        self.offscreenWindow = NSWindow(
            contentRect: NSRect(x: -10000, y: -10000, width: frame.width, height: frame.height),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )

        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        cfg.userContentController.addScriptMessageHandler(EmbeddedImages(), contentWorld: .defaultClient, name: "checkEmbedded")
        cfg.setURLSchemeHandler(LocalImageSchemeHandler(fontsOnly: remoteHostId != nil, exporting: true), forURLScheme: "localimg")
        if let remoteHostId {
            cfg.setURLSchemeHandler(RemoteImageSchemeHandler(exportHost: remoteHostId, validate: ImageAssetStore.isValidForExport),
                                    forURLScheme: "remoteimg")
        }
        self.webView = WKWebView(frame: frame, configuration: cfg)
        self.offscreenWindow.contentView = self.webView

        super.init()
        self.webView.navigationDelegate = self
        self.webView.loadHTMLString(Self.wrapPrintDocument(bodyHTML: html, accentColor: accentColor), baseURL: nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 35) { [weak self] in
            guard let self, !self.printing else { return }
            self.finish(success: false, error: "PDF 资源加载或排版超时")
        }
    }

    static func export(html: String, accentColor: String = "#4B2546", remoteHostId: String? = nil,
                       to destURL: URL, completion: @escaping (Bool, String?) -> Void) {
        do {
            activeExporters.append(PdfExporter(html: html, accentColor: accentColor, remoteHostId: remoteHostId,
                                               destination: try ExportDestination(destURL), completion: completion))
        } catch {
            completion(false, error.localizedDescription)
        }
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        // Start after parsing, without waiting indefinitely for the page's load event.
        let prepareJS = #"""
        if (document.readyState === 'loading') {
          await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, {once:true}));
        }
        document.querySelectorAll('img.ProseMirror-separator:not([src])').forEach(img => img.remove());
        function imageLabel(img, index) {
          const label = '图片 ' + (index + 1);
          try {
            const url = new URL(img.currentSrc || img.src);
            if (url.protocol === 'data:') return label + '（内嵌）';
            const path = ['localimg:', 'remoteimg:'].includes(url.protocol)
              ? url.searchParams.get('path')
              : ['file:', 'https:', 'http:'].includes(url.protocol) ? decodeURIComponent(url.pathname) : '';
            const name = path?.split(/[?#]/)[0].split('/').pop();
            if (name) return label + ' · ' + name.slice(0, 180);
          } catch {}
          return label;
        }
        const embedded = new Map();
        const webImages = {};
        async function checkResources() {
          const images = Array.from(document.images);
          const pending = new Set(images);
          const decoded = images.map(async (img, index) => {
            img.loading = 'eager';
            try {
              await img.decode();
              const src = img.currentSrc || img.src;
              if (/^https?:/i.test(src)) webImages[src.split('#')[0]] ??= imageLabel(img, index);
              if (/^data:/i.test(src)) {
                if (!embedded.has(src)) embedded.set(src, window.webkit.messageHandlers.checkEmbedded.postMessage(src));
                if (!await embedded.get(src)) return;
              }
              if (img.naturalWidth && img.naturalHeight) pending.delete(img);
            } catch {}
          });
          // Force style calculation so fonts used by this document are requested.
          void document.body.offsetHeight;
          let timer;
          await Promise.race([
            Promise.all([...decoded, document.fonts.ready]),
            new Promise(resolve => { timer = setTimeout(resolve, 15000); })
          ]);
          clearTimeout(timer);
          const errors = images.flatMap((img, i) => pending.has(img) ? [imageLabel(img, i)] : []);
          if (document.fonts.status !== 'loaded' || [...document.fonts].some(font => font.status === 'error')) {
            errors.push('字体加载失败');
          }
          if (document.querySelector('.katex') && !document.getElementById('katex-css').textContent.trim()) {
            errors.push('KaTeX 公式样式');
          }
          return errors;
        }
        function paginate() {
          // WebKit A4 printable height at 671px width with 42pt top/bottom margins is ~945px;
          // packing to 855px leaves ~90px safety cushion for CoreText PDF font metric differences so no page ever spills.
          const PAGE_H = 855;
          const doc = document.querySelector('article.doc');
          if (!doc) throw Error('missing document');

          const blocks = Array.from(doc.children);
          if (blocks.length === 0) return;

          // Pre-lock exact percentage column widths on every table BEFORE moving nodes so all split segments align identically
          for (const el of blocks) {
            if (el.tagName !== 'TABLE') continue;
            const thead = el.querySelector('thead');
            if (!thead || !thead.rows[0]) continue;
            const totalW = el.getBoundingClientRect().width;
            if (totalW <= 0) continue;
            const pcts = Array.from(thead.rows[0].cells).map(
              (cell) => ((cell.getBoundingClientRect().width / totalW) * 100).toFixed(2) + '%'
            );
            const colgroup = document.createElement('colgroup');
            Array.from(thead.rows[0].cells).forEach((cell, idx) => {
              cell.style.width = pcts[idx];
              const col = document.createElement('col');
              col.style.width = pcts[idx];
              colgroup.appendChild(col);
            });
            el.insertBefore(colgroup, el.firstChild);
            el.style.tableLayout = 'fixed';
            el.style.width = '100%';
          }

          doc.innerHTML = '';

          const pages = [];
          function createPage() {
            const p = document.createElement('section');
            p.className = 'pdf-page';
            doc.appendChild(p);
            pages.push(p);
            return p;
          }

          let page = createPage();
          const isHeading = (el) => /^H[1-4]$/.test(el.tagName);

          function moveTrailingHeadingsToNewPage() {
            const trailing = [];
            while (page.lastElementChild && isHeading(page.lastElementChild)) {
              trailing.unshift(page.lastElementChild);
              page.lastElementChild.remove();
            }
            page = createPage();
            for (const h of trailing) {
              page.appendChild(h);
            }
          }

          function placeList(listEl) {
            page.appendChild(listEl);
            if (page.offsetHeight <= PAGE_H) return;
            listEl.remove();

            const items = Array.from(listEl.children);
            if (items.length <= 1) {
              if (page.children.length > 0) moveTrailingHeadingsToNewPage();
              page.appendChild(listEl);
              return;
            }

            let orderedIndex = parseInt(listEl.getAttribute('start') || '1', 10) || 1;
            const makeListShell = () => {
              const shell = document.createElement(listEl.tagName);
              for (const attr of Array.from(listEl.attributes)) {
                shell.setAttribute(attr.name, attr.value);
              }
              if (listEl.tagName === 'OL' && orderedIndex > 1) {
                shell.setAttribute('start', String(orderedIndex));
              }
              return shell;
            };

            let currentList = makeListShell();
            page.appendChild(currentList);

            for (const item of items) {
              currentList.appendChild(item);
              if (page.offsetHeight > PAGE_H) {
                if (currentList.children.length === 1) {
                  // Even first item doesn't fit on remaining page space
                  if (page.children.length > 1) {
                    currentList.remove();
                    moveTrailingHeadingsToNewPage();
                    currentList = makeListShell();
                    page.appendChild(currentList);
                    currentList.appendChild(item);
                  }
                } else {
                  item.remove();
                  page = createPage();
                  currentList = makeListShell();
                  page.appendChild(currentList);
                  currentList.appendChild(item);
                }
              }
              orderedIndex++;
            }
          }

          function placeTable(tableEl) {
            const thead = tableEl.querySelector('thead');
            const tbody = tableEl.querySelector('tbody');
            if (!thead || !tbody || tbody.rows.length === 0) {
              page.appendChild(tableEl);
              if (page.offsetHeight > PAGE_H && page.children.length > 1) {
                tableEl.remove();
                moveTrailingHeadingsToNewPage();
                page.appendChild(tableEl);
              }
              return;
            }

            const rows = Array.from(tbody.rows);
            const colgroup = tableEl.querySelector('colgroup');

            const makeTableShell = (isContinuation) => {
              const t = document.createElement('table');
              t.className = tableEl.className;
              t.style.tableLayout = 'fixed';
              t.style.width = '100%';
              if (isContinuation) t.style.marginTop = '0';
              if (colgroup) t.appendChild(colgroup.cloneNode(true));
              t.appendChild(thead.cloneNode(true));
              const tb = document.createElement('tbody');
              t.appendChild(tb);
              return { table: t, tbody: tb };
            };

            let cur = makeTableShell(false);
            page.appendChild(cur.table);

            for (let i = 0; i < rows.length; i++) {
              const row = rows[i];
              cur.tbody.appendChild(row);
              if (page.offsetHeight > PAGE_H) {
                if (cur.tbody.rows.length === 1) {
                  // Header + first row doesn't fit on current page: move table (+ any trailing heading) to fresh page
                  if (page.children.length > 1) {
                    cur.table.remove();
                    moveTrailingHeadingsToNewPage();
                    cur = makeTableShell(false);
                    page.appendChild(cur.table);
                    cur.tbody.appendChild(row);
                  }
                } else {
                  // Move overflow row to a fresh page with repeated <thead>
                  row.remove();
                  page = createPage();
                  cur = makeTableShell(true);
                  page.appendChild(cur.table);
                  cur.tbody.appendChild(row);
                }
              }
            }
          }

          for (const el of blocks) {
            if (el.tagName === 'TABLE') {
              placeTable(el);
            } else if (el.tagName === 'UL' || el.tagName === 'OL') {
              placeList(el);
            } else {
              page.appendChild(el);
              if (page.offsetHeight > PAGE_H && page.children.length > 1) {
                el.remove();
                moveTrailingHeadingsToNewPage();
                page.appendChild(el);
              }
            }
          }

          // Remove any accidental empty trailing page
          if (pages.length > 1 && pages[pages.length - 1].children.length === 0) {
            pages.pop().remove();
          }

        }
        let errors = await checkResources();
        if (!errors.length) {
          paginate();
          errors = await checkResources(); // Table headings can contain cloned images.
        }
        return {errors, webImages};
        """#
        webView.callAsyncJavaScript(prepareJS, arguments: [:], in: nil, in: .defaultClient) { [weak self] result in
            guard let self, !self.finished, !self.printing else { return }
            guard case let .success(value) = result, let resources = value as? [String: Any],
                  let missing = resources["errors"] as? [String], let web = resources["webImages"] as? [String: String] else {
                self.finish(success: false, error: "PDF 排版失败")
                return
            }
            guard !web.isEmpty else { self.printIfReady(missing); return }
            // Verify exactly what WebKit downloaded, without fetching it again or writing a cache.
            webView.createWebArchiveData { snapshot in
                DispatchQueue.global(qos: .userInitiated).async {
                    let invalid = Self.invalidWebImages(try? snapshot.get(), expected: web)
                    DispatchQueue.main.async { self.printIfReady(missing + invalid) }
                }
            }
        }
    }

    nonisolated static func invalidWebImages(_ archive: Data?, expected: [String: String]) -> [String] {
        var pending = expected
        if let archive, let plist = try? PropertyListSerialization.propertyList(from: archive, format: nil) as? [String: Any],
           let resources = plist["WebSubresources"] as? [[String: Any]] {
            for item in resources {
                guard let url = item["WebResourceURL"] as? String, pending[url] != nil,
                      let bytes = item["WebResourceData"] as? Data, ImageAssetStore.isValidForExport(bytes) else { continue }
                pending.removeValue(forKey: url)
            }
        }
        return pending.values.sorted()
    }

    private func printIfReady(_ missing: [String]) {
        guard !finished, !printing else { return }
        guard missing.isEmpty else {
            finish(success: false, error: "PDF 资源无法加载\n" + missing.joined(separator: "\n"))
            return
        }
        printing = true
        runPrintOperation()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finish(success: false, error: "PDF 文档加载失败")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        finish(success: false, error: "PDF 文档加载失败")
    }

    private func runPrintOperation() {
        let printInfo = NSPrintInfo()
        printInfo.paperSize = NSSize(width: 595.28, height: 841.89) // ISO A4
        printInfo.topMargin = 42
        printInfo.bottomMargin = 42
        printInfo.leftMargin = 46
        printInfo.rightMargin = 46
        printInfo.scalingFactor = 1.0
        printInfo.horizontalPagination = .fit
        printInfo.verticalPagination = .automatic
        printInfo.isHorizontallyCentered = false
        printInfo.isVerticallyCentered = false
        printInfo.jobDisposition = .save
        printInfo.dictionary()[NSPrintInfo.AttributeKey.jobSavingURL] = printURL
        printInfo.dictionary()[NSPrintInfo.AttributeKey.headerAndFooter] = false

        let op = webView.printOperation(with: printInfo)
        op.showsPrintPanel = false
        op.showsProgressPanel = false
        op.runModal(
            for: offscreenWindow,
            delegate: self,
            didRun: #selector(printOperationDidRun(_:success:contextInfo:)),
            contextInfo: nil
        )
    }

    @objc private func printOperationDidRun(_ op: NSPrintOperation, success: Bool, contextInfo: UnsafeMutableRawPointer?) {
        guard success, let pdf = CGPDFDocument(printURL as CFURL), pdf.numberOfPages > 0 else {
            finish(success: false, error: "PDF 生成失败")
            return
        }
        DispatchQueue.global(qos: .userInitiated).async { [destination, printURL] in
            do {
                try destination.write(Data(contentsOf: printURL, options: .mappedIfSafe))
                DispatchQueue.main.async { self.finish(success: true, error: nil) }
            } catch {
                DispatchQueue.main.async { self.finish(success: false, error: error.localizedDescription) }
            }
        }
    }

    private func finish(success: Bool, error: String?) {
        guard !finished else { return }
        finished = true
        destination.release()
        webView.navigationDelegate = nil
        webView.stopLoading()
        try? FileManager.default.removeItem(at: printURL)
        completion(success, error)
        DispatchQueue.main.async {
            self.offscreenWindow.orderOut(nil)
            Self.activeExporters.removeAll { $0 === self }
        }
    }

    private static func loadKatexPrintCSS(for bodyHTML: String) -> String {
        guard bodyHTML.contains("katex"),
              let webDir = Bundle.main.resourceURL?.appendingPathComponent("web") else {
            return ""
        }
        let cssURL = webDir.appendingPathComponent("katex-print.css")
        guard let raw = try? String(contentsOf: cssURL, encoding: .utf8) else {
            return ""
        }
        let fontsPrefix = webDir.appendingPathComponent("fonts").path
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&+=?")
        let encodedPrefix = fontsPrefix.addingPercentEncoding(withAllowedCharacters: allowed) ?? fontsPrefix
        return raw.replacingOccurrences(of: "url(fonts/", with: "url(localimg://file?path=\(encodedPrefix)/")
    }

    private static func wrapPrintDocument(bodyHTML: String, accentColor: String) -> String {
        let safeAccent = accentColor.range(of: #"^#[0-9A-Fa-f]{6}$"#, options: .regularExpression) != nil ? accentColor : "#4B2546"
        let katexCSS = loadKatexPrintCSS(for: bodyHTML)
        return """
        <!DOCTYPE html>
        <html lang="zh-CN">
        <head>
        <meta charset="UTF-8" />
        <style id="katex-css">
          \(katexCSS)
        </style>
        <style>
          :root {
            --pdf-accent: \(safeAccent);
          }
          * {
            box-sizing: border-box;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          html, body {
            margin: 0;
            padding: 0;
            background: #FFFFFF;
            color: #1F1F1F;
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Helvetica Neue", sans-serif;
            font-size: 13.5px;
            line-height: 1.72;
            -webkit-font-smoothing: antialiased;
          }
          .doc {
            width: 100%;
          }
          .pdf-page {
            width: 100%;
            display: flow-root;
            break-after: page;
            page-break-after: always;
          }
          .pdf-page:last-child {
            break-after: auto;
            page-break-after: auto;
          }
          .pdf-page > :first-child {
            margin-top: 0 !important;
          }
          .pdf-page > :last-child {
            margin-bottom: 0 !important;
          }
          h1, h2, h3, h4 {
            color: #1F1F1F;
            break-after: avoid;
            page-break-after: avoid;
          }
          h1 { font-size: 24px; font-weight: 650; letter-spacing: -0.02em; line-height: 1.3; margin: 0 0 12px; }
          h2 { font-size: 18px; font-weight: 600; letter-spacing: -0.01em; line-height: 1.38; margin: 22px 0 8px; }
          h3 { font-size: 15px; font-weight: 600; line-height: 1.42; margin: 16px 0 6px; }
          h4 { font-size: 13.5px; font-weight: 600; margin: 14px 0 5px; color: #444746; }
          p { margin: 0 0 10px; orphans: 3; widows: 3; }
          strong { font-weight: 650; }
          u { text-decoration: underline; text-underline-offset: 3px; text-decoration-thickness: 1.4px; }
          s { text-decoration: line-through; opacity: 0.78; }
          mark { color: inherit; padding: 1px 4px; border-radius: 4px; }
          a { color: var(--pdf-accent); text-decoration: underline; text-underline-offset: 2px; }
          code:not(pre code) {
            font-family: "SF Mono", ui-monospace, Menlo, monospace;
            font-size: 12px;
            background: color-mix(in srgb, var(--pdf-accent) 9%, #F7F7F8);
            color: var(--pdf-accent);
            padding: 1.5px 5.5px;
            border-radius: 5px;
          }
          blockquote {
            background: color-mix(in srgb, var(--pdf-accent) 5%, #FAFAFB);
            border-left: 3px solid var(--pdf-accent);
            padding: 9px 14px;
            border-radius: 0 10px 10px 0;
            margin: 12px 0;
            color: #444746;
            break-inside: avoid;
          }
          blockquote p:last-child { margin-bottom: 0; }
          hr { border: none; border-top: 1px solid #E1E3E1; margin: 18px 0; }
          ul:not([data-type="taskList"]), ol { padding-left: 20px; margin: 6px 0 12px; }
          li { margin: 3px 0; }
          li p { margin-bottom: 3px; }

          /* Task Lists */
          ul[data-type="taskList"] { list-style: none; padding-left: 0; margin: 8px 0 12px; }
          ul[data-type="taskList"] li { display: flex; align-items: flex-start; gap: 8px; margin: 5px 0; }
          ul[data-type="taskList"] li > label { flex: 0 0 auto; margin-top: 3px; display: inline-flex; }
          ul[data-type="taskList"] li > div { flex: 1 1 auto; min-width: 0; }
          ul[data-type="taskList"] li[data-checked="true"] > div { color: #5F6368; text-decoration: line-through; }

          /* Gemini Code Block Cards */
          .code-card {
            background: #F4F7FC;
            border: 1px solid rgba(31, 31, 31, 0.08);
            border-radius: 12px;
            overflow: hidden;
            margin: 12px 0;
            break-inside: avoid;
          }
          .code-card-header {
            padding: 5px 12px;
            background: #E9EEF6;
            font-family: "SF Mono", ui-monospace, Menlo, monospace;
            font-size: 10.5px;
            color: #5F6368;
          }
          .code-card pre {
            margin: 0;
            padding: 10px 13px;
            font-family: "SF Mono", ui-monospace, Menlo, monospace;
            font-size: 11.5px;
            line-height: 1.6;
            color: #1F1F1F;
            white-space: pre-wrap;
            word-break: break-word;
          }
          .code-card pre code { background: none; padding: 0; color: inherit; font-size: inherit; }
          .hljs-keyword, .hljs-selector-tag, .hljs-literal, .hljs-section, .hljs-link { color: #0B57D0; }
          .hljs-string, .hljs-regexp, .hljs-addition, .hljs-attribute { color: #137333; }
          .hljs-type, .hljs-class .hljs-title, .hljs-title.class_, .hljs-built_in { color: #7627BB; }
          .hljs-number, .hljs-symbol, .hljs-bullet, .hljs-meta { color: #B06000; }
          .hljs-comment, .hljs-quote, .hljs-deletion { color: #747775; font-style: italic; }
          .hljs-title.function_, .hljs-function .hljs-title { color: #1967D2; }

          /* Tables (no overflow:hidden wrapper so WebKit repeats <thead> and avoids splitting rows across pages) */
          .tableWrapper { margin: 12px 0; overflow: visible; }
          table {
            width: 100%;
            border-collapse: collapse;
            margin: 12px 0;
            font-size: 12.5px;
          }
          thead { display: table-header-group; }
          tbody { display: table-row-group; }
          tr { break-inside: avoid; page-break-inside: avoid; }
          th, td {
            padding: 7px 11px;
            border: 1px solid #DFE3E8;
            text-align: left;
            vertical-align: top;
            break-inside: avoid;
            page-break-inside: avoid;
          }
          th { background: #F0F4F9; color: #444746; font-weight: 600; }
          th p, td p { margin: 0; }

          /* Images */
          .image-node { display: inline-block; max-width: 100%; vertical-align: middle; break-inside: avoid; }
          .image-frame { display: inline-block; max-width: 100%; }
          img { display: block; max-width: 100%; max-height: 820px; height: auto; border-radius: 10px; }

          /* LaTeX Math */
          .math-inline { display: inline-block; vertical-align: baseline; }
          .math-inline .katex { font-size: 1.03em; }
          .math-block { display: block; margin: 12px 0; text-align: center; break-inside: avoid; page-break-inside: avoid; }
          .math-block .katex-display { margin: 0; }
        </style>
        </head>
        <body><article class="doc">\(bodyHTML)</article></body>
        </html>
        """
    }
}
