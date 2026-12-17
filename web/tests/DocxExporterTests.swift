import Cocoa

@main
struct DocxExporterTests {
    typealias Node = [String: Any]

    static func main() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: root) }
        let dest = root.appendingPathComponent("test.docx")
        var checks = 0
        var failures = [String]()
        func check(_ condition: Bool, _ label: String) {
            checks += 1
            if !condition { failures.append(label) }
        }
        func export(_ children: [Node]) throws {
            try DocxExporter.export(docJSON: ["type": "doc", "content": children], baseDir: root.path, to: dest)
        }
        func part(_ name: String) throws -> Data {
            let process = Process()
            let pipe = Pipe()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/unzip")
            process.arguments = ["-p", dest.path, name]
            process.standardOutput = pipe
            try process.run()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            guard process.terminationStatus == 0 else { throw CocoaError(.fileReadCorruptFile) }
            return data
        }
        func xml(_ name: String) throws -> String {
            let bytes = try part(name)
            _ = try XMLDocument(data: bytes, options: [.nodeLoadExternalEntitiesNever])
            return String(decoding: bytes, as: UTF8.self)
        }
        func image(_ src: String, _ alt: String = "") -> Node {
            ["type": "image", "attrs": ["src": src, "alt": alt]]
        }
        func paragraph(_ nodes: [Node]) -> Node { ["type": "paragraph", "content": nodes] }
        func list(_ node: Node, type: String = "bulletList") -> Node {
            ["type": type, "content": [["type": "listItem", "content": [paragraph([node])]]]]
        }
        func table(_ node: Node) -> Node {
            let cell: Node = ["type": "tableCell", "content": [paragraph([node])]]
            return ["type": "table", "content": [["type": "tableRow", "content": [cell]]]]
        }
        let text: Node = ["type": "text", "text": "文 & <text>"]
        let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")!
        let existing = Data("existing document".utf8)
        try existing.write(to: dest)
        try Data("broken".utf8).write(to: root.appendingPathComponent("broken.jpg"))
        try png.prefix(50).write(to: root.appendingPathComponent("short.png"))
        do {
            try export([image("missing.png"), paragraph([text, image("broken.jpg")]), list(image("short.png")),
                        table(image("not-here.bmp")), image("data:image/png;base64,AAAA", "bad embed")])
            check(false, "failed images must stop export")
        } catch {
            let message = error.localizedDescription
            for label in ["missing.png", "broken.jpg", "short.png", "not-here.bmp", "bad embed"] {
                check(message.contains(label), "missing diagnostic for " + label)
            }
            check(!message.contains("base64"), "do not display embedded bytes")
        }
        check(try Data(contentsOf: dest) == existing, "failed export leaves existing document intact")
        var badCRC = png
        badCRC[badCRC.count - 13] ^= 1 // damaged IDAT checksum, valid IEND
        var shortChunk = png
        shortChunk.removeSubrange(44..<48)
        var invalidLength = png
        invalidLength[33] = 0xff
        // Both are valid zlib streams for a two-row RGB header, but carry one or three rows.
        let tooFew = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAIAAAAW4yFwAAAADElEQVR4nGP45+AAAAO+AX8iaAcQAAAAAElFTkSuQmCC")!
        let tooMany = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAIAAAAW4yFwAAAADklEQVR4nGP45+DAAMUAHSIEe1qPg/oAAAAASUVORK5CYII=")!
        for damaged in [badCRC, shortChunk, invalidLength, tooFew, tooMany] {
            try existing.write(to: dest)
            do {
                try export([image("data:image/png;base64," + damaged.base64EncodedString(), "damaged")])
                check(false, "accepted corrupt PNG with intact end marker")
            } catch {
                check(error.localizedDescription.contains("damaged"), "PNG integrity diagnostic")
            }
            check(try Data(contentsOf: dest) == existing, "corrupt PNG overwrote DOCX")
        }
        let bitmap = NSBitmapImageRep(data: png)!
        for (format, ext) in [(NSBitmapImageRep.FileType.jpeg, "jpg"), (.gif, "gif"), (.bmp, "bmp")] {
            let file = "image." + ext
            let original = bitmap.representation(using: format, properties: [:])!
            try original.write(to: root.appendingPathComponent(file))
            try export([image(file)])
            let intact = try Data(contentsOf: dest)
            try original.dropLast().write(to: root.appendingPathComponent(file))
            do {
                try export([image(file)])
                check(false, "accepted truncated " + ext)
            } catch {
                check(error.localizedDescription.contains(file), "missing diagnostic for " + ext)
            }
            check(try Data(contentsOf: dest) == intact, "truncated \(ext) overwrote DOCX")
        }
        try fm.removeItem(at: dest)
        do {
            try export([image("https://example.invalid/icon.png?token=hidden")])
            check(false, "unsupported URL must not be silently dropped")
        } catch {
            check(error.localizedDescription.contains("icon.png") && !error.localizedDescription.contains("hidden"),
                  "URL error hides query")
        }
        check(!fm.fileExists(atPath: dest.path), "no partial DOCX after a failure")

        try png.write(to: root.appendingPathComponent("截图 #1.png"))
        let tiff = NSBitmapImageRep(data: png)!.tiffRepresentation!
        try tiff.write(to: root.appendingPathComponent("test.tiff"))
        let jpeg = NSBitmapImageRep(data: png)!.representation(using: .jpeg, properties: [:])!
        try jpeg.write(to: root.appendingPathComponent("wrong.png"))
        let inline = "data:image/png;base64," + png.base64EncodedString()
        try export([
            paragraph([text, image("截图%20%231.png", "A & <B> \"C\""), text]),
            list(image(inline)), table(image("test.tiff")), image("wrong.png"),
            image("data:image/tiff;base64," + tiff.base64EncodedString()),
            paragraph([["type": "inlineMath", "attrs": ["latex": #"\frac12"#]]]),
            ["type": "blockMath", "attrs": ["latex": #"\left(x\rightarrow y\right)"#]],
            ["type": "blockMath", "attrs": ["latex": #"\boldsymbol{\alpha}"#]]
        ])
        let body = try xml("word/document.xml")
        let rels = try xml("word/_rels/document.xml.rels")
        let types = try xml(#"\[Content_Types\].xml"#)
        check(body.components(separatedBy: "<w:drawing>").count == 6, "all five images rendered")
        check(body.contains("文 &amp; &lt;text&gt;") && body.contains("A &amp; &lt;B&gt; &quot;C&quot;"), "escaped text and alt")
        check(rels.components(separatedBy: "/relationships/image").count == 6, "five image relationships")
        check(try part("word/media/image1.png") == png, "relative path")
        check(try part("word/media/image2.png") == png, "inline PNG in list")
        check(try part("word/media/image3.png").prefix(8) == png.prefix(8), "table TIFF converted to PNG")
        check(try part("word/media/image5.png").prefix(8) == png.prefix(8), "embedded TIFF converted to PNG")
        check(rels.contains("media/image4.jpg") && types.contains("image/jpeg"), "actual JPEG type wins over file name")
        if rels.contains("media/image4.jpg") {
            check(try part("word/media/image4.jpg") == jpeg, "JPEG bytes preserved")
        }
        check(body.contains(">1</m:t></m:r></m:num>") && body.contains(">2</m:t></m:r></m:den>"), "fraction in exported XML")
        check(body.contains(">→</m:t>") && body.contains(#"<m:endChr m:val=")"/>"#), "arrow in exported XML")
        check(body.contains(">α</m:t>") && body.contains(#"<m:sty m:val="b"/>"#), "bold Greek in exported XML")
        check(body.contains(#"<w:numId w:val="1"/>"#), "image-only bullet kept its marker")

        let tasks: [Node] = [true, false].map { checked in
            ["type":"taskItem", "attrs":["checked":checked], "content":[paragraph([image(inline)])]]
        }
        try export([
            ["type":"taskList", "content":tasks],
            list(image(inline), type: "orderedList"),
            paragraph([image(inline)]),
            paragraph([["type":"inlineMath", "attrs":["latex":#"\mathbf{\alpha_1}"#]]]),
            ["type":"blockMath", "attrs":["latex":#"\left\langle \boldsymbol{\mathrm{\alpha}}\rightarrow y\right\rangle"#]],
            paragraph([["type":"inlineMath", "attrs":["latex":#"\left\lparen x\right\rparen"#]]]),
            ["type":"blockMath", "attrs":["latex":#"\left\lgroup \frac12\right\rgroup"#]],
            ["type":"blockMath", "attrs":["latex":#"\left\unknown x<y\right)"#]]
        ])
        let styled = try xml("word/document.xml")
        let images = styled.components(separatedBy: "<w:p>").filter { $0.contains("<w:drawing>") }
        check(images.count == 4 && images[0].contains("☑ ") && images[1].contains("☐ "), "image-only task states")
        check(images.count == 4 && images[2].contains(#"<w:numId w:val="2"/>"#), "image-only ordered item")
        check(images.count == 4 && images[3].contains(#"<w:jc w:val="center"/>"#), "standalone image still centered")
        check(styled.contains("<m:sSub>") && styled.components(separatedBy: ">α</m:t>").count == 3 &&
              styled.contains(#"<m:sty m:val="b"/>"#), "nested and indexed mathematical symbols")
        check(styled.contains(#"<m:begChr m:val="⟨"/>"#) && styled.contains(#"<m:endChr m:val="⟩"/>"#) &&
              styled.contains(">→</m:t>"), "mathematical delimiters and arrow in exported XML")
        check(styled.contains(#"<m:begChr m:val="("/><m:endChr m:val=")"/>"#) &&
              styled.contains(#"<m:begChr m:val="⟮"/><m:endChr m:val="⟯"/>"#) && styled.contains("<m:f>"),
              "named parentheses and group delimiters in exported XML")
        check(styled.contains(#"\left\unknown x&lt;y\right)"#) && !styled.contains(#"m:val="unknown""#),
              "unknown delimiter remains legible and XML-safe")

        let svg = #"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="red"/></svg>"#
        let imageFile = root.appendingPathComponent("截图 #1.png")
        var local = URLComponents(string: "localimg://file")!
        local.queryItems = [URLQueryItem(name: "path", value: imageFile.path)]
        try export([image(imageFile.absoluteString), image(local.string!),
                    image("data:image/svg+xml;base64," + Data(svg.utf8).base64EncodedString())])
        check(try part("word/media/image1.png") == png, "escaped file URL")
        check(try part("word/media/image2.png") == png, "local image scheme")
        check(try part("word/media/image3.png").prefix(8) == png.prefix(8), "SVG converted to PNG")
        let prior = try Data(contentsOf: dest)
        do {
            let foreign = image("remoteimg://file?host=old&path=/photo.png")
            try DocxExporter.export(docJSON: ["type": "doc", "content": [foreign, image(imageFile.absoluteString)]],
                                    baseDir: root.path, options: .init(remoteHostId: "new"), to: dest)
            check(false, "remote document cannot switch channels or read a local file")
        } catch {
            check(error.localizedDescription.contains("photo.png") && error.localizedDescription.contains("截图 #1.png"),
                  "foreign and local references both rejected")
        }
        check(try Data(contentsOf: dest) == prior, "failed remote export preserves earlier DOCX")
        guard failures.isEmpty else {
            print("Failed DOCX checks", failures)
            exit(1)
        }
        print("\(checks) Word export checks passed")
    }
}
