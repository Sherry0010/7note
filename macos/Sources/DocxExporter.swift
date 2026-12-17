import Cocoa
import Foundation
import ImageIO
import UniformTypeIdentifiers

struct DocxExportOptions {
    var firstLineIndent: Bool = false
    var stripColors: Bool = false
    var remoteHostId: String? = nil
}

/// Pure native Swift OOXML (.docx) generator.
/// Maps TipTap JSON AST into clean, standardized Microsoft Word & WPS Office documents:
/// - SimSun (宋体) for East Asian + Times New Roman for Latin/numbers
/// - Unified 12pt (小四) body, 1.5x line spacing, fixed 0pt before/after paragraph spacing
/// - Real Word Heading1–Heading6 styles (outline navigation & auto-TOC ready)
/// - Real Word multi-level bullet & numbered lists (word/numbering.xml)
/// - Clean tables with repeated headers (tblHeader) and non-splitting rows (cantSplit)
/// - Embedded local/base64 images preserving dragged width & aspect ratio
/// - Native editable Word OMML equations (<m:oMath>) for inline and block LaTeX
final class DocxExporter {
    private struct Relationship {
        let id: String
        let type: String
        let target: String
        let targetMode: String?
    }

    private struct MediaItem {
        let fileName: String
        let ext: String
        let data: Data
    }

    private let baseDir: String?
    private let options: DocxExportOptions

    private var relationships: [Relationship] = []
    private var mediaItems: [MediaItem] = []
    private var failedImages: [String] = []
    private var nextRelNum = 1
    private var nextDocPrId = 1
    private var orderedNumIds: [Int] = []
    private var nextOrderedNumId = 2 // 1 is reserved for bullet list

    // A4 printable width: 11906 - 1800*2 = 8306 twips ≈ 5,274,000 EMU
    private let pageContentWidthTwips = 8306
    private let maxImageWidthEmu: Int64 = 5_274_000
    private let maxImageHeightEmu: Int64 = 6_800_000

    private init(baseDir: String?, options: DocxExportOptions) {
        self.baseDir = baseDir
        self.options = options
        // Fixed relationships for styles and numbering
        relationships.append(Relationship(
            id: allocRelId(),
            type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles",
            target: "styles.xml",
            targetMode: nil
        ))
        relationships.append(Relationship(
            id: allocRelId(),
            type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering",
            target: "numbering.xml",
            targetMode: nil
        ))
    }

    static func export(
        docJSON: [String: Any],
        baseDir: String?,
        options: DocxExportOptions = DocxExportOptions(),
        to destURL: URL
    ) throws {
        try export(docJSON: docJSON, baseDir: baseDir, options: options, to: ExportDestination(destURL))
    }

    static func export(docJSON: [String: Any], baseDir: String?, options: DocxExportOptions = DocxExportOptions(),
                       to destination: ExportDestination) throws {
        defer { destination.release() }
        let exporter = DocxExporter(baseDir: baseDir, options: options)
        let data = try exporter.buildDocxData(docJSON: docJSON)
        try destination.write(data)
    }

    private func allocRelId() -> String {
        let id = "rId\(nextRelNum)"
        nextRelNum += 1
        return id
    }

    private func allocDocPrId() -> Int {
        let id = nextDocPrId
        nextDocPrId += 1
        return id
    }

    private func buildDocxData(docJSON: [String: Any]) throws -> Data {
        let contentNodes = (docJSON["content"] as? [[String: Any]]) ?? []
        var bodyXML = ""
        for node in contentNodes {
            bodyXML.append(renderBlockNode(node, listContext: nil))
        }
        guard failedImages.isEmpty else {
            let message = "以下图片无法读取或转换，已停止导出\n" + failedImages.joined(separator: "\n")
            throw NSError(domain: "7note.docx", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
        }
        if bodyXML.isEmpty {
            bodyXML = "<w:p><w:pPr><w:pStyle w:val=\"Normal\"/></w:pPr></w:p>"
        }

        let documentXML = buildDocumentXML(bodyXML: bodyXML)
        let stylesXML = buildStylesXML()
        let numberingXML = buildNumberingXML()
        let relsXML = buildDocumentRelsXML()
        let contentTypesXML = buildContentTypesXML()

        let zip = MiniZipWriter()
        zip.addFile(path: "[Content_Types].xml", text: contentTypesXML)
        zip.addFile(path: "_rels/.rels", text: Self.rootRelsXML)
        zip.addFile(path: "word/document.xml", text: documentXML)
        zip.addFile(path: "word/styles.xml", text: stylesXML)
        zip.addFile(path: "word/numbering.xml", text: numberingXML)
        zip.addFile(path: "word/_rels/document.xml.rels", text: relsXML)

        for item in mediaItems {
            zip.addFile(path: "word/media/\(item.fileName)", data: item.data, compress: item.ext == "bmp")
        }

        return zip.finalize()
    }

    // MARK: - Block Node Rendering

    private struct ListContext {
        let numId: Int
        let level: Int
        let isTask: Bool
        let checked: Bool
    }

    private func renderBlockNode(_ node: [String: Any], listContext: ListContext?) -> String {
        guard let type = node["type"] as? String else { return "" }
        let attrs = (node["attrs"] as? [String: Any]) ?? [:]
        let children = (node["content"] as? [[String: Any]]) ?? []

        switch type {
        case "heading":
            let rawLevel = (attrs["level"] as? Int) ?? (attrs["level"] as? NSNumber)?.intValue ?? 1
            let level = min(max(rawLevel, 1), 6)
            let runs = renderInlineNodes(children)
            return """
            <w:p>
              <w:pPr>
                <w:pStyle w:val="Heading\(level)"/>
                <w:ind w:firstLine="0" w:firstLineChars="0"/>
              </w:pPr>
              \(runs)
            </w:p>
            """

        case "paragraph":
            return renderParagraph(children: children, listContext: listContext, inQuote: false, inTableCell: false)

        case "bulletList":
            let nextLevel = (listContext?.level ?? -1) + 1
            let clampedLevel = min(nextLevel, 8)
            var out = ""
            for item in children {
                let ctx = ListContext(numId: 1, level: clampedLevel, isTask: false, checked: false)
                out.append(renderListItem(item, context: ctx))
            }
            return out

        case "orderedList":
            let nextLevel = (listContext?.level ?? -1) + 1
            let clampedLevel = min(nextLevel, 8)
            let numId: Int
            if let existing = listContext, !existing.isTask, existing.numId >= 2 {
                numId = existing.numId
            } else {
                numId = nextOrderedNumId
                nextOrderedNumId += 1
                orderedNumIds.append(numId)
            }
            var out = ""
            for item in children {
                let ctx = ListContext(numId: numId, level: clampedLevel, isTask: false, checked: false)
                out.append(renderListItem(item, context: ctx))
            }
            return out

        case "taskList":
            let nextLevel = (listContext?.level ?? -1) + 1
            let clampedLevel = min(nextLevel, 8)
            var out = ""
            for item in children {
                let itemAttrs = (item["attrs"] as? [String: Any]) ?? [:]
                let checked = (itemAttrs["checked"] as? Bool) ?? false
                let ctx = ListContext(numId: 0, level: clampedLevel, isTask: true, checked: checked)
                out.append(renderListItem(item, context: ctx))
            }
            return out

        case "blockquote":
            return renderBlockquote(children: children)

        case "codeBlock":
            return renderCodeBlock(children: children)

        case "table":
            return renderTable(rows: children)

        case "image":
            return renderImageParagraph(attrs: attrs)

        case "blockMath":
            let latex = (attrs["latex"] as? String) ?? ""
            let omml = LatexToOmml.convert(latex, displayMode: true)
            guard !omml.isEmpty else { return "" }
            return """
            <w:p>
              <w:pPr>
                <w:spacing w:before="120" w:after="120" w:line="360" w:lineRule="auto"/>
                <w:ind w:firstLine="0" w:firstLineChars="0"/>
                <w:jc w:val="center"/>
              </w:pPr>
              \(omml)
            </w:p>
            """

        case "horizontalRule":
            return """
            <w:p>
              <w:pPr>
                <w:pBdr><w:bottom w:val="single" w:sz="6" w:space="4" w:color="CCCCCC"/></w:pBdr>
                <w:spacing w:before="120" w:after="120" w:line="240" w:lineRule="auto"/>
                <w:ind w:firstLine="0" w:firstLineChars="0"/>
              </w:pPr>
            </w:p>
            """

        default:
            var out = ""
            for child in children {
                out.append(renderBlockNode(child, listContext: listContext))
            }
            return out
        }
    }

    private func renderListItem(_ itemNode: [String: Any], context: ListContext) -> String {
        let children = (itemNode["content"] as? [[String: Any]]) ?? []
        var out = ""
        var emittedPrimaryParagraph = false

        for child in children {
            let childType = (child["type"] as? String) ?? ""
            if childType == "paragraph" {
                let inlineChildren = (child["content"] as? [[String: Any]]) ?? []
                if !emittedPrimaryParagraph {
                    out.append(renderParagraph(children: inlineChildren, listContext: context, inQuote: false, inTableCell: false))
                    emittedPrimaryParagraph = true
                } else {
                    // Continuation paragraph inside same list item (aligned with item text, no duplicate bullet)
                    let indentLeft = 420 * (context.level + 1)
                    let runs = renderInlineNodes(inlineChildren)
                    out.append("""
                    <w:p>
                      <w:pPr>
                        <w:pStyle w:val="Normal"/>
                        <w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="auto"/>
                        <w:ind w:left="\(indentLeft)" w:firstLine="0" w:firstLineChars="0"/>
                      </w:pPr>
                      \(runs)
                    </w:p>
                    """)
                }
            } else {
                out.append(renderBlockNode(child, listContext: context))
            }
        }
        return out
    }

    private func renderParagraph(
        children: [[String: Any]],
        listContext: ListContext?,
        inQuote: Bool,
        inTableCell: Bool,
        isHeaderCell: Bool = false
    ) -> String {
        // Standalone image inside a paragraph renders cleanly without firstLineIndent
        if listContext == nil, children.count == 1, (children[0]["type"] as? String) == "image" {
            let attrs = (children[0]["attrs"] as? [String: Any]) ?? [:]
            return renderImageParagraph(attrs: attrs, inTableCell: inTableCell)
        }

        var pPr = ""
        var prefixRuns = ""

        if let lc = listContext {
            if lc.isTask {
                let left = 420 * (lc.level + 1)
                pPr = """
                <w:pPr>
                  <w:pStyle w:val="Normal"/>
                  <w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="auto"/>
                  <w:ind w:left="\(left)" w:hanging="300" w:firstLineChars="0"/>
                </w:pPr>
                """
                let box = lc.checked ? "☑ " : "☐ "
                prefixRuns = makeTextRun(box, bold: false, italic: false, underline: false, strike: false, code: false, colorHex: lc.checked ? "555555" : nil, bgHex: nil)
            } else {
                pPr = """
                <w:pPr>
                  <w:pStyle w:val="ListParagraph"/>
                  <w:numPr><w:ilvl w:val="\(lc.level)"/><w:numId w:val="\(lc.numId)"/></w:numPr>
                  <w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="auto"/>
                </w:pPr>
                """
            }
        } else if inQuote {
            pPr = """
            <w:pPr>
              <w:pStyle w:val="Quote"/>
              <w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="auto"/>
              <w:ind w:left="360" w:firstLine="0" w:firstLineChars="0"/>
            </w:pPr>
            """
        } else if inTableCell {
            let jc = isHeaderCell ? "<w:jc w:val=\"center\"/>" : "<w:jc w:val=\"left\"/>"
            pPr = """
            <w:pPr>
              <w:pStyle w:val="Normal"/>
              <w:spacing w:before="0" w:after="0" w:line="300" w:lineRule="auto"/>
              <w:ind w:firstLine="0" w:firstLineChars="0"/>
              \(jc)
            </w:pPr>
            """
        } else {
            let ind = options.firstLineIndent
                ? "<w:ind w:firstLineChars=\"200\" w:firstLine=\"480\"/>"
                : "<w:ind w:firstLine=\"0\" w:firstLineChars=\"0\"/>"
            pPr = """
            <w:pPr>
              <w:pStyle w:val="Normal"/>
              <w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="auto"/>
              \(ind)
            </w:pPr>
            """
        }

        let runs = renderInlineNodes(children, forceBold: isHeaderCell, defaultColorHex: inQuote ? "555555" : nil)
        return "<w:p>\(pPr)\(prefixRuns)\(runs)</w:p>"
    }

    private func renderBlockquote(children: [[String: Any]]) -> String {
        var out = ""
        for child in children {
            let type = (child["type"] as? String) ?? ""
            if type == "paragraph" {
                let inline = (child["content"] as? [[String: Any]]) ?? []
                out.append(renderParagraph(children: inline, listContext: nil, inQuote: true, inTableCell: false))
            } else {
                out.append(renderBlockNode(child, listContext: nil))
            }
        }
        return out
    }

    private func renderCodeBlock(children: [[String: Any]]) -> String {
        let rawText = children.compactMap { $0["text"] as? String }.joined()
        let lines = rawText.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var runs = ""
        let rPr = """
        <w:rPr>
          <w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="宋体" w:cs="Consolas"/>
          <w:sz w:val="20"/><w:szCs w:val="20"/>
          <w:color w:val="24292F"/>
        </w:rPr>
        """
        for (i, line) in lines.enumerated() {
            if i > 0 {
                runs.append("<w:r>\(rPr)<w:br/></w:r>")
            }
            if !line.isEmpty {
                runs.append("<w:r>\(rPr)<w:t xml:space=\"preserve\">\(LatexToOmml.escapeXML(line))</w:t></w:r>")
            }
        }
        return """
        <w:p>
          <w:pPr>
            <w:pStyle w:val="CodeBlock"/>
            <w:spacing w:before="80" w:after="80" w:line="280" w:lineRule="auto"/>
            <w:ind w:left="120" w:right="120" w:firstLine="0" w:firstLineChars="0"/>
          </w:pPr>
          \(runs)
        </w:p>
        """
    }

    private func renderTable(rows: [[String: Any]]) -> String {
        guard !rows.isEmpty else { return "" }

        // Determine max column count across all rows
        var colCount = 1
        for row in rows {
            let cells = (row["content"] as? [[String: Any]]) ?? []
            var count = 0
            for cell in cells {
                let attrs = (cell["attrs"] as? [String: Any]) ?? [:]
                let colspan = (attrs["colspan"] as? Int) ?? 1
                count += max(1, colspan)
            }
            colCount = max(colCount, count)
        }

        let colWidth = max(600, pageContentWidthTwips / colCount)
        let colPct = max(200, 5000 / colCount)
        let gridCols = (0..<colCount).map { _ in "<w:gridCol w:w=\"\(colWidth)\"/>" }.joined()

        var rowsXML = ""
        for (rowIdx, row) in rows.enumerated() {
            let cells = (row["content"] as? [[String: Any]]) ?? []
            let isHeaderRow = !cells.isEmpty && cells.allSatisfy { ($0["type"] as? String) == "tableHeader" }
            let trPr = isHeaderRow
                ? "<w:trPr><w:cantSplit/><w:tblHeader/></w:trPr>"
                : "<w:trPr><w:cantSplit/></w:trPr>"

            var cellsXML = ""
            for cell in cells {
                let isHeaderCell = (cell["type"] as? String) == "tableHeader" || (rowIdx == 0 && isHeaderRow)
                let attrs = (cell["attrs"] as? [String: Any]) ?? [:]
                let colspan = max(1, (attrs["colspan"] as? Int) ?? 1)
                let cellPct = colPct * colspan
                let gridSpanXML = colspan > 1 ? "<w:gridSpan w:val=\"\(colspan)\"/>" : ""
                let shdXML = isHeaderCell ? "<w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"F2F4F7\"/>" : ""

                let cellChildren = (cell["content"] as? [[String: Any]]) ?? []
                var cellBody = ""
                for blk in cellChildren {
                    let bType = (blk["type"] as? String) ?? ""
                    if bType == "paragraph" {
                        let inline = (blk["content"] as? [[String: Any]]) ?? []
                        cellBody.append(renderParagraph(children: inline, listContext: nil, inQuote: false, inTableCell: true, isHeaderCell: isHeaderCell))
                    } else {
                        cellBody.append(renderBlockNode(blk, listContext: nil))
                    }
                }
                if cellBody.isEmpty {
                    cellBody = "<w:p><w:pPr><w:spacing w:before=\"0\" w:after=\"0\" w:line=\"300\" w:lineRule=\"auto\"/><w:ind w:firstLine=\"0\" w:firstLineChars=\"0\"/></w:pPr></w:p>"
                }

                cellsXML.append("""
                <w:tc>
                  <w:tcPr>
                    <w:tcW w:w="\(cellPct)" w:type="pct"/>
                    \(gridSpanXML)
                    \(shdXML)
                    <w:vAlign w:val="center"/>
                  </w:tcPr>
                  \(cellBody)
                </w:tc>
                """)
            }
            rowsXML.append("<w:tr>\(trPr)\(cellsXML)</w:tr>")
        }

        return """
        <w:tbl>
          <w:tblPr>
            <w:tblW w:w="5000" w:type="pct"/>
            <w:tblLayout w:type="fixed"/>
            <w:tblBorders>
              <w:top w:val="single" w:sz="6" w:space="0" w:color="8C8C8C"/>
              <w:bottom w:val="single" w:sz="6" w:space="0" w:color="8C8C8C"/>
              <w:left w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>
              <w:right w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>
              <w:insideH w:val="single" w:sz="4" w:space="0" w:color="D0D0D0"/>
              <w:insideV w:val="single" w:sz="4" w:space="0" w:color="D0D0D0"/>
            </w:tblBorders>
            <w:tblCellMar>
              <w:top w:w="80" w:type="dxa"/>
              <w:bottom w:w="80" w:type="dxa"/>
              <w:left w:w="120" w:type="dxa"/>
              <w:right w:w="120" w:type="dxa"/>
            </w:tblCellMar>
          </w:tblPr>
          <w:tblGrid>\(gridCols)</w:tblGrid>
          \(rowsXML)
        </w:tbl>
        """
    }

    // MARK: - Inline Node Rendering

    private func renderInlineNodes(_ nodes: [[String: Any]], forceBold: Bool = false, defaultColorHex: String? = nil) -> String {
        var out = ""
        for node in nodes {
            guard let type = node["type"] as? String else { continue }
            switch type {
            case "text":
                let text = (node["text"] as? String) ?? ""
                let marks = (node["marks"] as? [[String: Any]]) ?? []
                out.append(renderMarkedText(text, marks: marks, forceBold: forceBold, defaultColorHex: defaultColorHex))

            case "hardBreak":
                out.append("<w:r><w:br/></w:r>")

            case "inlineMath":
                let attrs = (node["attrs"] as? [String: Any]) ?? [:]
                let latex = (attrs["latex"] as? String) ?? ""
                out.append(LatexToOmml.convert(latex, displayMode: false))

            case "image":
                let attrs = (node["attrs"] as? [String: Any]) ?? [:]
                if let drawing = buildImageDrawingRun(attrs: attrs, maxWidthEmu: maxImageWidthEmu) {
                    out.append(drawing)
                }

            default:
                break
            }
        }
        return out
    }

    private func renderMarkedText(_ text: String, marks: [[String: Any]], forceBold: Bool, defaultColorHex: String?) -> String {
        var bold = forceBold
        var italic = false
        var underline = false
        var strike = false
        var code = false
        var colorHex: String? = defaultColorHex
        var bgHex: String? = nil
        var linkHref: String? = nil

        for mark in marks {
            guard let mType = mark["type"] as? String else { continue }
            let attrs = (mark["attrs"] as? [String: Any]) ?? [:]
            switch mType {
            case "bold": bold = true
            case "italic": italic = true
            case "underline": underline = true
            case "strike": strike = true
            case "code": code = true
            case "textColor":
                if !options.stripColors, let raw = attrs["color"] as? String, let hex = parseColorToHex(raw) {
                    colorHex = hex
                }
            case "textHighlight":
                if !options.stripColors, let raw = attrs["color"] as? String, let hex = parseHighlightToHex(raw) {
                    bgHex = hex
                }
            case "link":
                if let href = attrs["href"] as? String, !href.isEmpty {
                    linkHref = href
                }
            default:
                break
            }
        }

        if let href = linkHref {
            let relId = allocRelId()
            relationships.append(Relationship(
                id: relId,
                type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
                target: href,
                targetMode: "External"
            ))
            let run = makeTextRun(
                text,
                bold: bold,
                italic: italic,
                underline: true,
                strike: strike,
                code: code,
                colorHex: options.stripColors ? nil : (colorHex ?? "0563C1"),
                bgHex: bgHex
            )
            return "<w:hyperlink r:id=\"\(relId)\">\(run)</w:hyperlink>"
        }

        return makeTextRun(
            text,
            bold: bold,
            italic: italic,
            underline: underline,
            strike: strike,
            code: code,
            colorHex: colorHex,
            bgHex: bgHex
        )
    }

    private func makeTextRun(
        _ text: String,
        bold: Bool,
        italic: Bool,
        underline: Bool,
        strike: Bool,
        code: Bool,
        colorHex: String?,
        bgHex: String?
    ) -> String {
        guard !text.isEmpty else { return "" }
        var props = ""
        if code {
            props.append("<w:rFonts w:ascii=\"Consolas\" w:hAnsi=\"Consolas\" w:eastAsia=\"宋体\" w:cs=\"Consolas\"/>")
            props.append("<w:sz w:val=\"21\"/><w:szCs w:val=\"21\"/>")
            props.append("<w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"F3F4F6\"/>")
        }
        if bold { props.append("<w:b/><w:bCs/>") }
        if italic { props.append("<w:i/><w:iCs/>") }
        if underline { props.append("<w:u w:val=\"single\"/>") }
        if strike { props.append("<w:strike/>") }
        if let hex = colorHex { props.append("<w:color w:val=\"\(hex)\"/>") }
        if let fill = bgHex, !code {
            props.append("<w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"\(fill)\"/>")
        }

        let rPr = props.isEmpty ? "" : "<w:rPr>\(props)</w:rPr>"
        return "<w:r>\(rPr)<w:t xml:space=\"preserve\">\(LatexToOmml.escapeXML(text))</w:t></w:r>"
    }

    // MARK: - Image Resolution & DrawingML

    private func renderImageParagraph(attrs: [String: Any], inTableCell: Bool = false) -> String {
        let maxW = inTableCell ? (maxImageWidthEmu / 2) : maxImageWidthEmu
        guard let drawingRun = buildImageDrawingRun(attrs: attrs, maxWidthEmu: maxW) else {
            return ""
        }
        return """
        <w:p>
          <w:pPr>
            <w:spacing w:before="80" w:after="80" w:line="240" w:lineRule="auto"/>
            <w:ind w:firstLine="0" w:firstLineChars="0"/>
            <w:jc w:val="center"/>
          </w:pPr>
          \(drawingRun)
        </w:p>
        """
    }

    private func buildImageDrawingRun(attrs: [String: Any], maxWidthEmu: Int64) -> String? {
        let rawSrc = attrs["src"] as? String ?? ""
        guard let bytes = loadImageData(rawSrc: rawSrc), let resolved = normalizeImageForWord(bytes) else {
            let number = mediaItems.count + failedImages.count + 1
            let label = imageLabel(rawSrc, alt: attrs["alt"] as? String ?? "")
            failedImages.append("• \(number)  \(label)")
            return nil
        }

        let aspect = Double(resolved.height) / Double(resolved.width)

        // Respect user-dragged width attribute (CSS px -> EMU: 9525 EMU/px), capped to page width
        let requestedPx: Double? = {
            if let num = attrs["width"] as? NSNumber { return num.doubleValue }
            if let s = attrs["width"] as? String, let d = Double(s) { return d }
            return nil
        }()

        let width = requestedPx.flatMap { $0.isFinite && $0 > 10 ? $0 : nil } ?? Double(resolved.width)
        var cx = Int64(min(width * 9525.0, Double(maxWidthEmu)))
        var cy = Int64(Double(cx) * aspect)
        if cy > maxImageHeightEmu {
            cy = maxImageHeightEmu
            cx = Int64(Double(cy) / max(0.01, aspect))
        }
        cx = max(cx, 190_500) // min 20px
        cy = max(cy, 190_500)

        let mediaIdx = mediaItems.count + 1
        let fileName = "image\(mediaIdx).\(resolved.ext)"
        mediaItems.append(MediaItem(fileName: fileName, ext: resolved.ext, data: resolved.data))

        let relId = allocRelId()
        relationships.append(Relationship(
            id: relId,
            type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
            target: "media/\(fileName)",
            targetMode: nil
        ))

        let docPrId = allocDocPrId()
        let alt = LatexToOmml.escapeXML((attrs["alt"] as? String) ?? "image\(mediaIdx)")

        return """
        <w:r>
          <w:drawing>
            <wp:inline distT="0" distB="0" distL="0" distR="0">
              <wp:extent cx="\(cx)" cy="\(cy)"/>
              <wp:effectExtent l="0" t="0" r="0" b="0"/>
              <wp:docPr id="\(docPrId)" name="\(alt)"/>
              <wp:cNvGraphicFramePr>
                <a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/>
              </wp:cNvGraphicFramePr>
              <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
                <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
                  <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
                    <pic:nvPicPr>
                      <pic:cNvPr id="\(docPrId)" name="\(fileName)"/>
                      <pic:cNvPicPr/>
                    </pic:nvPicPr>
                    <pic:blipFill>
                      <a:blip r:embed="\(relId)"/>
                      <a:stretch><a:fillRect/></a:stretch>
                    </pic:blipFill>
                    <pic:spPr>
                      <a:xfrm><a:off x="0" y="0"/><a:ext cx="\(cx)" cy="\(cy)"/></a:xfrm>
                      <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
                    </pic:spPr>
                  </pic:pic>
                </a:graphicData>
              </a:graphic>
            </wp:inline>
          </w:drawing>
        </w:r>
        """
    }

    private func imageLabel(_ src: String, alt: String) -> String {
        if src.isEmpty || src.prefix(5).lowercased() == "data:" { return alt.isEmpty ? "内嵌图片" : alt }
        if let url = URLComponents(string: src), let scheme = url.scheme {
            if ["remoteimg", "localimg"].contains(scheme),
               let path = url.queryItems?.first(where: { $0.name == "path" })?.value { return path }
            return (url.host ?? "") + url.path
        }
        return src.removingPercentEncoding ?? src
    }

    private func loadImageData(rawSrc: String) -> Data? {
        guard !rawSrc.isEmpty, !rawSrc.hasPrefix("//") else { return nil }
        if rawSrc.prefix(11).lowercased() == "data:image/" {
            return ImageAssetStore.embeddedData(rawSrc)
        }

        let url = URLComponents(string: rawSrc)
        let path: String
        let scheme = url?.scheme?.lowercased()
        switch scheme {
        case "remoteimg", "localimg":
            if scheme == "remoteimg" {
                guard let host = options.remoteHostId, url?.queryItems?.first(where: { $0.name == "host" })?.value == host else { return nil }
            } else if options.remoteHostId != nil { return nil }
            guard let p = url?.queryItems?.first(where: { $0.name == "path" })?.value else { return nil }
            path = p
        case "file":
            guard options.remoteHostId == nil, let url, (url.host ?? "").isEmpty || url.host == "localhost" else { return nil }
            path = url.path
        case nil:
            let decoded = rawSrc.removingPercentEncoding ?? rawSrc
            if decoded.hasPrefix("/") {
                path = decoded
            } else if let dir = baseDir, !dir.isEmpty {
                path = URL(fileURLWithPath: dir).appendingPathComponent(decoded).standardizedFileURL.path
            } else {
                return nil
            }
        default: return nil
        }
        guard path.hasPrefix("/"), !path.contains("\0") else { return nil }
        if let host = options.remoteHostId {
            return SSHManager.shared.fetchRemoteImageData(hostId: host, remotePath: path)?.data
        }
        let file = URL(fileURLWithPath: path)
        guard (try? file.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true else { return nil }
        return try? Data(contentsOf: file)
    }

    private func normalizeImageForWord(_ data: Data) -> (data: Data, ext: String, width: Int, height: Int)? {
        var bytes = data
        // ImageIO on some versions of macOS cannot open SVG directly.
        if ImageAssetStore.isSVG(data), let tiff = NSImage(data: data)?.tiffRepresentation {
            bytes = tiff
        }
        guard let source = ImageAssetStore.imageSource(bytes),
              let id = CGImageSourceGetType(source), let type = UTType(id as String),
              let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary),
              CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete else { return nil }
        let ext: String
        switch type {
        case .png: ext = "png"
        case .jpeg: ext = "jpg"
        case .gif: ext = "gif"
        case .bmp: ext = "bmp"
        default:
            guard let png = ImageAssetStore.previewPNG(source) else { return nil }
            bytes = png
            ext = "png"
        }
        return (bytes, ext, image.width, image.height)
    }

    // MARK: - Color Helpers

    private func parseColorToHex(_ raw: String) -> String? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if s.hasPrefix("#") {
            let hex = String(s.dropFirst())
            if hex.count == 6, hex.allSatisfy({ $0.isHexDigit }) { return hex.uppercased() }
            if hex.count == 3, hex.allSatisfy({ $0.isHexDigit }) {
                return hex.map { "\($0)\($0)" }.joined().uppercased()
            }
        }
        if let nums = extractRgbNumbers(s), nums.count >= 3 {
            return String(format: "%02X%02X%02X", clampByte(nums[0]), clampByte(nums[1]), clampByte(nums[2]))
        }
        return nil
    }

    /// Blends semi-transparent rgba(...) highlight onto pure white paper (#FFFFFF) for clean Word shading.
    private func parseHighlightToHex(_ raw: String) -> String? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if s.hasPrefix("#") { return parseColorToHex(s) }
        if let nums = extractRgbNumbers(s), nums.count >= 3 {
            let a = nums.count >= 4 ? min(max(nums[3], 0.0), 1.0) : 1.0
            let r = nums[0] * a + 255.0 * (1.0 - a)
            let g = nums[1] * a + 255.0 * (1.0 - a)
            let b = nums[2] * a + 255.0 * (1.0 - a)
            return String(format: "%02X%02X%02X", clampByte(r), clampByte(g), clampByte(b))
        }
        return "FFF3BF"
    }

    private func extractRgbNumbers(_ s: String) -> [Double]? {
        guard let l = s.firstIndex(of: "("), let r = s.lastIndex(of: ")"), l < r else { return nil }
        let inner = s[s.index(after: l)..<r]
        let parts = inner.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
        return parts.isEmpty ? nil : parts
    }

    private func clampByte(_ v: Double) -> Int {
        min(255, max(0, Int(v.rounded())))
    }

    // MARK: - OOXML Part Builders

    private func buildDocumentXML(bodyXML: String) -> String {
        """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                    xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                    xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
                    xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
          <w:body>
            \(bodyXML)
            <w:sectPr>
              <w:pgSz w:w="11906" w:h="16838"/>
              <w:pgMar w:top="1440" w:right="1800" w:bottom="1440" w:left="1800" w:header="851" w:footer="992" w:gutter="0"/>
            </w:sectPr>
          </w:body>
        </w:document>
        """
    }

    private func buildStylesXML() -> String {
        let headingSpecs: [(Int, Int, Int, Int)] = [
            // (level, halfPtSize, beforeTwips, afterTwips)
            (1, 32, 200, 100), // 三号 16pt
            (2, 28, 160, 80),  // 四号 14pt
            (3, 24, 140, 60),  // 小四 12pt
            (4, 24, 120, 60),
            (5, 24, 120, 60),
            (6, 24, 120, 60),
        ]
        var headingsXML = ""
        for (lvl, sz, before, after) in headingSpecs {
            headingsXML.append("""
              <w:style w:type="paragraph" w:styleId="Heading\(lvl)">
                <w:name w:val="heading \(lvl)"/>
                <w:basedOn w:val="Normal"/>
                <w:next w:val="Normal"/>
                <w:qFormat/>
                <w:pPr>
                  <w:keepNext/>
                  <w:keepLines/>
                  <w:spacing w:before="\(before)" w:after="\(after)" w:line="360" w:lineRule="auto"/>
                  <w:ind w:firstLine="0" w:firstLineChars="0"/>
                  <w:outlineLvl w:val="\(lvl - 1)"/>
                </w:pPr>
                <w:rPr>
                  <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体" w:cs="Times New Roman"/>
                  <w:b/><w:bCs/>
                  <w:color w:val="111111"/>
                  <w:sz w:val="\(sz)"/><w:szCs w:val="\(sz)"/>
                </w:rPr>
              </w:style>
            """)
        }

        return """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:docDefaults>
            <w:rPrDefault>
              <w:rPr>
                <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体" w:cs="Times New Roman"/>
                <w:color w:val="1A1A1A"/>
                <w:sz w:val="24"/><w:szCs w:val="24"/>
                <w:lang w:val="en-US" w:eastAsia="zh-CN"/>
              </w:rPr>
            </w:rPrDefault>
            <w:pPrDefault>
              <w:pPr>
                <w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="auto"/>
              </w:pPr>
            </w:pPrDefault>
          </w:docDefaults>
          <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
            <w:name w:val="Normal"/>
            <w:qFormat/>
            <w:pPr>
              <w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="auto"/>
              <w:jc w:val="both"/>
            </w:pPr>
          </w:style>
          <w:style w:type="paragraph" w:styleId="ListParagraph">
            <w:name w:val="List Paragraph"/>
            <w:basedOn w:val="Normal"/>
            <w:qFormat/>
            <w:pPr>
              <w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="auto"/>
              <w:ind w:firstLine="0" w:firstLineChars="0"/>
            </w:pPr>
          </w:style>
          \(headingsXML)
          <w:style w:type="paragraph" w:styleId="Quote">
            <w:name w:val="Quote"/>
            <w:basedOn w:val="Normal"/>
            <w:pPr>
              <w:pBdr><w:left w:val="single" w:sz="18" w:space="12" w:color="B4B8C0"/></w:pBdr>
              <w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="auto"/>
              <w:ind w:left="360" w:firstLine="0" w:firstLineChars="0"/>
            </w:pPr>
            <w:rPr>
              <w:color w:val="555555"/>
            </w:rPr>
          </w:style>
          <w:style w:type="paragraph" w:styleId="CodeBlock">
            <w:name w:val="Code Block"/>
            <w:basedOn w:val="Normal"/>
            <w:pPr>
              <w:pBdr>
                <w:top w:val="single" w:sz="4" w:space="6" w:color="E1E4E8"/>
                <w:bottom w:val="single" w:sz="4" w:space="6" w:color="E1E4E8"/>
                <w:left w:val="single" w:sz="4" w:space="8" w:color="E1E4E8"/>
                <w:right w:val="single" w:sz="4" w:space="8" w:color="E1E4E8"/>
              </w:pBdr>
              <w:shd w:val="clear" w:color="auto" w:fill="F6F8FA"/>
              <w:jc w:val="left"/>
            </w:pPr>
          </w:style>
        </w:styles>
        """
    }

    private func buildNumberingXML() -> String {
        // Use WPS / Chinese Word standard large solid round bullet (Wingdings &#xF06C;) for primary levels
        // and solid square (Wingdings &#xF06E;) for secondary levels.
        var bulletLevels = ""
        for lvl in 0..<9 {
            let left = 420 * (lvl + 1)
            let isSquare = (lvl % 2 == 1)
            let glyph = isSquare ? "&#xF06E;" : "&#xF06C;"
            bulletLevels.append("""
              <w:lvl w:ilvl="\(lvl)">
                <w:start w:val="1"/>
                <w:numFmt w:val="bullet"/>
                <w:lvlText w:val="\(glyph)"/>
                <w:lvlJc w:val="left"/>
                <w:pPr><w:ind w:left="\(left)" w:hanging="420"/></w:pPr>
                <w:rPr><w:rFonts w:ascii="Wingdings" w:hAnsi="Wingdings" w:hint="default"/></w:rPr>
              </w:lvl>
            """)
        }

        let orderedSpecs: [(String, String)] = [
            ("decimal", "%1."),
            ("lowerLetter", "%2."),
            ("lowerRoman", "%3."),
            ("decimal", "(%4)"),
            ("lowerLetter", "(%5)"),
            ("lowerRoman", "(%6)"),
            ("decimal", "%7."),
            ("lowerLetter", "%8."),
            ("lowerRoman", "%9."),
        ]
        var orderedLevels = ""
        for lvl in 0..<9 {
            let left = 420 * (lvl + 1)
            let (fmt, text) = orderedSpecs[lvl]
            orderedLevels.append("""
              <w:lvl w:ilvl="\(lvl)">
                <w:start w:val="1"/>
                <w:numFmt w:val="\(fmt)"/>
                <w:lvlText w:val="\(text)"/>
                <w:lvlJc w:val="left"/>
                <w:pPr><w:ind w:left="\(left)" w:hanging="300"/></w:pPr>
                <w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体"/></w:rPr>
              </w:lvl>
            """)
        }

        var numInstances = """
          <w:num w:numId="1">
            <w:abstractNumId w:val="0"/>
          </w:num>
        """
        for numId in orderedNumIds {
            numInstances.append("""
              <w:num w:numId="\(numId)">
                <w:abstractNumId w:val="1"/>
                <w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride>
              </w:num>
            """)
        }

        return """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:abstractNum w:abstractNumId="0">
            <w:multiLevelType w:val="hybridMultilevel"/>
            \(bulletLevels)
          </w:abstractNum>
          <w:abstractNum w:abstractNumId="1">
            <w:multiLevelType w:val="hybridMultilevel"/>
            \(orderedLevels)
          </w:abstractNum>
          \(numInstances)
        </w:numbering>
        """
    }

    private func buildDocumentRelsXML() -> String {
        var rels = ""
        for rel in relationships {
            let modeAttr = rel.targetMode.map { " TargetMode=\"\($0)\"" } ?? ""
            rels.append("  <Relationship Id=\"\(rel.id)\" Type=\"\(rel.type)\" Target=\"\(LatexToOmml.escapeXML(rel.target))\"\(modeAttr)/>\n")
        }
        return """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        \(rels)</Relationships>
        """
    }

    private func buildContentTypesXML() -> String {
        var extraExts = Set<String>()
        for m in mediaItems { extraExts.insert(m.ext) }
        var mediaDefaults = ""
        for ext in extraExts.sorted() {
            if let mime = ImageAssetStore.mimeTypes[ext] {
                mediaDefaults.append("  <Default Extension=\"\(ext)\" ContentType=\"\(mime)\"/>\n")
            }
        }
        return """
        <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
          <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
          <Default Extension="xml" ContentType="application/xml"/>
        \(mediaDefaults)  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
          <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
          <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
        </Types>
        """
    }

    private static let rootRelsXML = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>
    """
}
