import AppKit
import PDFKit

@main
@MainActor
struct PdfExporterTests {
    static func main() throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        func finish(_ message: String, _ status: Int32 = 1) -> Never {
            print(message)
            try? FileManager.default.removeItem(at: root)
            exit(status)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 55) { finish("PDF export timed out") }
        Task { @MainActor in
            let file = root.appendingPathComponent("result.pdf")
            @MainActor func export(_ html: String, host: String? = nil) async -> (Bool, String?) {
                await withCheckedContinuation { continuation in
                    PdfExporter.export(html: html, remoteHostId: host, to: file) { ok, error in
                        continuation.resume(returning: (ok, error))
                    }
                }
            }
            var checks = 0
            @MainActor func check(_ condition: Bool, _ description: String) {
                if !condition { finish(description) }
                checks += 1
            }
            do {
                let original = Data("existing PDF".utf8)
                try original.write(to: file)
                let prefix = "localimg://file?path=\(root.path)/"
                try Data("broken".utf8).write(to: root.appendingPathComponent("bad.png"))
                let (ok, failure) = await export("""
                    <p><img src="\(prefix)missing.png&amp;key=PrivateToken">
                    <img src="\(prefix)bad.png"><img src="data:image/png;base64,PrivatePayload"></p>
                    """)
                check(!ok, "exported with broken images")
                let message = failure ?? ""
                check(message.contains("missing.png") && message.contains("bad.png"), "incomplete diagnostic: \(message)")
                check(!message.contains("Private") && !message.contains("base64"), "image secrets in error")
                check(try Data(contentsOf: file) == original, "overwrote existing PDF on failure")

                let fonts = """
                    <style>@font-face{font-family:TestFont;src:url(\(prefix)sample.woff2) format("woff2")}</style>
                    <p style="font-family:TestFont">XYZ</p>
                    """
                let (fontOk, fontError) = await export(fonts)
                check(!fontOk && fontError?.contains("字体") == true, "missing font ignored")
                check(try Data(contentsOf: file) == original, "font error damaged existing PDF")
                try FileManager.default.copyItem(at: URL(fileURLWithPath: "web/dist/fonts/KaTeX_Main-Regular.woff2"),
                                                 to: root.appendingPathComponent("sample.woff2"))
                let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 256, pixelsHigh: 256,
                    bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false, isPlanar: false,
                    colorSpaceName: .deviceRGB, bytesPerRow: 768, bitsPerPixel: 24)!
                var seed: UInt32 = 111
                for i in 0..<(bitmap.pixelsHigh * bitmap.bytesPerRow) {
                    seed = seed &* 1664525 &+ 1013904223
                    bitmap.bitmapData![i] = UInt8(truncatingIfNeeded: seed >> 24)
                }
                let bytes = bitmap.representation(using: .png, properties: [:])!
                try bytes.write(to: root.appendingPathComponent("good.png"))
                let (leaked, reason) = await export("<img src=\"\(prefix)good.png\">", host: "test-channel")
                check(!leaked && reason?.contains("good.png") == true, "SSH note embedded a local image")
                let (foreign, _) = await export("<img src=\"remoteimg://file?host=other&amp;path=/foreign.png\">")
                check(!foreign, "local note used an SSH image channel")
                check(try Data(contentsOf: file) == original, "foreign image overwrote PDF")
                // WebKit can decode a partial PNG as an empty rectangle with the correct dimensions.
                try bytes.prefix(bytes.count / 4).write(to: root.appendingPathComponent("partial.png"))
                let middleMissing = bytes.prefix(bytes.count / 4) + bytes.suffix(12)
                var badCRC = bytes
                badCRC[badCRC.count - 13] ^= 1
                // Mirror the binary WebKit archive in memory; the regression suite never fetches URLs.
                let web = "https://example.invalid/photo.png?token=Private"
                let damaged = "http://example.invalid/bad.png"
                let expected = [web:"图片 1", damaged:"图片 2", web + "2":"图片 3"]
                let archive = try PropertyListSerialization.data(fromPropertyList: ["WebSubresources":[
                    ["WebResourceURL":web, "WebResourceData":bytes],
                    ["WebResourceURL":damaged, "WebResourceData":badCRC],
                    ["WebResourceURL":"unrelated", "WebResourceData":Data()]
                ]], format: .binary, options: 0)
                check(PdfExporter.invalidWebImages(archive, expected: expected) == ["图片 2", "图片 3"],
                      "archive must reject corrupt and absent images and omit URL secrets")
                check(PdfExporter.invalidWebImages(Data(), expected: [web:"图片 1"]) == ["图片 1"],
                      "invalid archive must not count as a valid image")
                let (partial, partialError) = await export("""
                    <img src="\(prefix)partial.png">
                    <img src="data:image/png;base64,\(middleMissing.base64EncodedString())">
                    <img src="data:image/png;base64,\(badCRC.base64EncodedString())">
                    """)
                check(!partial, "exported partial image")
                let labels = partialError ?? ""
                check(labels.contains("partial.png") && labels.contains("图片 2（内嵌）") &&
                      labels.contains("图片 3（内嵌）"), "incomplete corrupt PNG list: \(labels)")
                check(try Data(contentsOf: file) == original, "damaged PNG overwrote PDF")

                let (exported, error) = await export(fonts + """
                    <p>First <span class="image-node"><span class="image-frame"><img style="width:32px" src="\(prefix)good.png"></span></span> end</p>
                    <p><span class="image-node"><span class="image-frame"><img style="width:48px" src="data:image/png;base64,\(bytes.base64EncodedString())"></span></span><img class="ProseMirror-separator" alt=""></p>
                    <p>Last</p>
                    """)
                check(exported && error == nil, error ?? "valid export failed")
                guard let pdf = PDFDocument(url: file), let page = pdf.page(at: 0) else { finish("unreadable PDF") }
                let body = page.string ?? ""
                check(pdf.pageCount == 1 && body.contains("First") && body.contains("end") && body.contains("Last"),
                      "incomplete PDF text: \(body)")
                guard let ref = page.pageRef, let dict = ref.dictionary else { finish("missing PDF page") }
                var resources: CGPDFDictionaryRef?
                var objects: CGPDFDictionaryRef?
                check(CGPDFDictionaryGetDictionary(dict, "Resources", &resources) && resources != nil &&
                      CGPDFDictionaryGetDictionary(resources!, "XObject", &objects) && objects != nil &&
                      CGPDFDictionaryGetCount(objects!) > 0, "images missing in PDF")
                let thumbnail = page.thumbnail(of: NSSize(width: 595, height: 842), for: .mediaBox)
                let pixels = NSBitmapImageRep(data: thumbnail.tiffRepresentation!)!
                var colors = 0
                for y in 0..<pixels.pixelsHigh {
                    for x in 0..<pixels.pixelsWide {
                        guard let color = pixels.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB) else { continue }
                        if color.saturationComponent > 0.1 { colors += 1 }
                    }
                }
                check(colors > 100, "PDF image objects did not render in color")

                // Adam7 9x13 PNG with three IDAT chunks. Drop the middle chunk, leaving all CRCs intact.
                var lostChunk = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAkAAAANCAIAAAGDZePHAAAABUlEQVR4nGNgGE64KlMAAAAFSURBVAUDAgAB4lqdrwAAAANJREFUeQAB1e0t6wAAAABJRU5ErkJggg==")!
                check(ImageAssetStore.isValidForExport(lostChunk), "valid multi-chunk interlaced PNG")
                lostChunk.removeSubrange(50..<67)
                let jpeg = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.9])!
                let earlyEnd = jpeg.prefix(992) + jpeg.suffix(2)
                let progressive = bitmap.representation(using: .jpeg, properties: [.progressive: true])!
                check(ImageAssetStore.isValidForExport(progressive), "valid progressive JPEG")
                let cutTable = progressive.dropLast(2) + Data([0xff, 0xc4, 0, 31, 0, 0xff, 0xd9])
                check(!ImageAssetStore.isValidForExport(cutTable), "truncated JPEG table after a complete scan")
                let goodPDF = try Data(contentsOf: file)
                let word = root.appendingPathComponent("result.docx")
                func docx(_ name: String) throws {
                    let image: [String: Any] = ["type": "image", "attrs": ["src": name]]
                    try DocxExporter.export(docJSON: ["type": "doc", "content": [image]], baseDir: root.path, to: word)
                }
                try jpeg.write(to: root.appendingPathComponent("good.jpg"))
                try docx("good.jpg")
                let goodWord = try Data(contentsOf: word)
                for (name, data) in [("missing-chunk.png", lostChunk), ("early-end.jpg", earlyEnd)] {
                    try data.write(to: root.appendingPathComponent(name))
                    let (ok, error) = await export("<img src=\"\(prefix)\(name)\">")
                    check(!ok && error?.contains(name) == true, "PDF accepted \(name)")
                    check(try Data(contentsOf: file) == goodPDF, "PDF changed after \(name)")
                    do {
                        try docx(name)
                        check(false, "Word accepted \(name)")
                    } catch {
                        check(error.localizedDescription.contains(name), "missing Word diagnostic for \(name)")
                    }
                    check(try Data(contentsOf: word) == goodWord, "DOCX changed after \(name)")
                }

                let rows = String(repeating: "<tr><td>row</td></tr>", count: 60)
                let (paginated, pageError) = await export("""
                    <table><thead><tr><th>Repeating <img src="\(prefix)good.png"></th></tr></thead>
                    <tbody>\(rows)</tbody></table><p>After table</p>
                    """)
                check(paginated, pageError ?? "failed to paginate")
                guard let multi = PDFDocument(url: file), let text = multi.string else { finish("unreadable table") }
                check(multi.pageCount > 1 && text.components(separatedBy: "Repeating").count > 2 &&
                      text.components(separatedBy: "row").count == 61 && text.contains("After table"), "incomplete table")
                finish("\(checks) PDF resource and output checks passed", 0)
            } catch { finish(error.localizedDescription) }
        }
        app.run()
    }
}
