import AppKit

@main
@MainActor
struct ExportDestinationTests {
    static func main() throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try files.createDirectory(at: root, withIntermediateDirectories: false)
        var checks = 0
        func finish(_ error: String? = nil) -> Never {
            try? files.removeItem(at: root)
            print(error ?? "\(checks) export destination checks passed")
            exit(error == nil ? 0 : 1)
        }
        func check(_ ok: Bool, _ label: String) {
            if !ok { finish(label) }
            checks += 1
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 30) { finish("Export test timed out") }
        Task { @MainActor in
            do {
                let pdf = root.appendingPathComponent("out.pdf")
                let alias = root.appendingPathComponent("alias")
                try files.createSymbolicLink(at: alias, withDestinationURL: root)
                let other = alias.appendingPathComponent("out.pdf")
                let original = Data("saved by another app".utf8)
                try Data("existing".utf8).write(to: pdf)
                // Both requests arrive before printing can complete.
                var duplicateRejected = false
                let saved: Bool = await withCheckedContinuation { done in
                    PdfExporter.export(html: "<p>older</p>", to: pdf) { ok, _ in done.resume(returning: ok) }
                    PdfExporter.export(html: "<p>newer</p>", to: other) { ok, _ in duplicateRejected = !ok }
                    do { try original.write(to: pdf, options: .atomic) }
                    catch { finish(error.localizedDescription) }
                }
                check(duplicateRejected, "duplicate PDF via aliased folder accepted")
                check(!saved, "external change not detected")
                check(try Data(contentsOf: pdf) == original, "PDF replaced other writer's bytes")
                let retry: Bool = await withCheckedContinuation { done in
                    PdfExporter.export(html: "<p>current</p>", to: pdf) { ok, _ in done.resume(returning: ok) }
                }
                check(retry, "failed export left destination busy")

                let docx = root.appendingPathComponent("out.docx")
                func exportWord(_ file: URL) throws {
                    try DocxExporter.export(docJSON: ["type": "doc"], baseDir: root.path, to: file)
                }
                func rejected(_ operation: () throws -> Void) -> Bool {
                    do { try operation(); return false } catch { return true }
                }
                let pending = try ExportDestination(docx)
                check(rejected { try exportWord(alias.appendingPathComponent("out.docx")) }, "Word export bypassed reservation")
                if try root.resourceValues(forKeys: [.volumeSupportsCaseSensitiveNamesKey]).volumeSupportsCaseSensitiveNames == false {
                    check(rejected { try exportWord(root.appendingPathComponent("OUT.docx")) }, "case alias bypassed reservation")
                }
                check(!files.fileExists(atPath: docx.path), "second request wrote an uncommitted destination")
                try exportWord(root.appendingPathComponent("unrelated.docx"))
                try original.write(to: docx)
                check(rejected { try DocxExporter.export(docJSON: [:], baseDir: nil, to: pending) }, "overwrote new file")
                check(try Data(contentsOf: docx) == original, "lost external creation")
                let inPlace = try ExportDestination(docx)
                let changed = Data(repeating: 65, count: original.count)
                try changed.write(to: docx)
                check(rejected { try DocxExporter.export(docJSON: [:], baseDir: nil, to: inPlace) }, "overwrote same-size edit")
                check(try Data(contentsOf: docx) == changed, "lost in-place edit")
                let deleted = try ExportDestination(docx)
                try files.removeItem(at: docx)
                check(rejected { try DocxExporter.export(docJSON: [:], baseDir: nil, to: deleted) }, "recreated deleted file")
                try exportWord(docx)
                check(try Data(contentsOf: docx).starts(with: [0x50, 0x4b]), "retry did not export DOCX")
                let viaAlias = try ExportDestination(alias.appendingPathComponent("shared.docx"))
                let folder = root.appendingPathComponent("other")
                try files.createDirectory(at: folder, withIntermediateDirectories: false)
                try files.removeItem(at: alias)
                try files.createSymbolicLink(at: alias, withDestinationURL: folder)
                check(rejected { try DocxExporter.export(docJSON: [:], baseDir: nil, to: viaAlias) }, "changed folder link was used")
                check(!files.fileExists(atPath: root.appendingPathComponent("shared.docx").path) &&
                      !files.fileExists(atPath: alias.appendingPathComponent("shared.docx").path), "changed folder was written")
                let link = root.appendingPathComponent("link.docx")
                try files.createSymbolicLink(at: link, withDestinationURL: docx)
                check(rejected { try exportWord(link) }, "export replaced symbolic link")
                try files.removeItem(at: link)
                try files.linkItem(at: docx, to: link)
                check(rejected { try exportWord(link) }, "export split hard links")
                check(try files.contentsOfDirectory(atPath: root.path).allSatisfy { !$0.hasPrefix(".7note") },
                      "staging file leaked")
                finish()
            } catch { finish(error.localizedDescription) }
        }
        app.run()
    }
}
