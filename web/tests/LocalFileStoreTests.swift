// Offline. Run outside sandboxes that block macOS file coordination:
// swiftc -target "$(uname -m)-apple-macos13.0" macos/Sources/{LocalFileStore,ImageAssetStore}.swift web/tests/LocalFileStoreTests.swift -o build/local-files
// ./build/local-files
import Foundation
import ImageIO
import UniformTypeIdentifiers

// Intercept only the two swap calls under test. Other operations use Darwin unchanged.
private var onSwap: ((String) -> Int32?)?
func renamex_np(_ from: String, _ to: String, _ flag: UInt32) -> Int32 {
    if flag == UInt32(RENAME_SWAP), let result = onSwap?(to) { return result }
    return Darwin.renamex_np(from, to, flag)
}

@main
struct LocalFileStoreTests {
    typealias Row = [String: Any]
    static func main() throws {
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: root) }
        func url(_ path: String) -> URL { root.appendingPathComponent(path) }
        func exists(_ path: String) -> Bool { files.fileExists(atPath: url(path).path) }
        func seed(_ path: String, _ text: String) throws {
            try files.createDirectory(at: url(path).deletingLastPathComponent(), withIntermediateDirectories: true)
            try text.write(to: url(path), atomically: true, encoding: .utf8)
        }
        func read(_ path: String) throws -> String { try String(contentsOf: url(path), encoding: .utf8) }
        var checks = 0
        func check(_ ok: Bool, _ message: String, _ result: Row = [:]) {
            precondition(ok, "\(message): \(result)")
            checks += 1
        }
        func baseline(_ path: String) throws -> Row {
            let file = try LocalFileStore.read(url(path))!
            return ["expectedRevision": file["revision"]!, "fileIdentity": file["fileIdentity"]!]
        }
        func references(_ text: String, _ urls: [String]) -> [Row] {
            let source = text as NSString
            var offset = 0
            return urls.map { src in
                let span = source.range(of: src, options: .literal, range: NSRange(location: offset, length: source.length - offset))
                precondition(span.location != NSNotFound)
                offset = NSMaxRange(span)
                return ["src":src, "raw":src, "start":span.location, "end":offset]
            }
        }
        func approved(_ path: String, _ refs: [Row], _ options: Row) -> Row {
            var input = options
            input["filePath"] = url(path).path
            input["images"] = refs
            let result = ImageAssetStore.inspect(input)
            precondition(result["error"] == nil, String(describing: result))
            var output = options
            output["preview"] = result["preview"]
            return output
        }
        @discardableResult
        func save(_ path: String, _ text: String, _ refs: [Row] = [], _ organize: Row? = nil) throws -> Row {
            var request = try baseline(path)
            request["content"] = text
            request["images"] = refs
            request["organize"] = organize.map { approved(path, refs, $0) }
            var pending: ImageAssetStore?
            let result = LocalFileStore.save(request, to: url(path), onMove: { pending = $0 }) { _ in }
            if let pending {
                check(exists("a/x.svg") && pending.imagePaths == ["./new.assets/x-2.svg"], "defer deletion until rewritten Markdown is verified")
                check(pending.finishMoves() == nil, "complete verified move")
            }
            check(result["saved"] as? Bool == true, "save \(path)", result)
            return result
        }

        let note = "记录.md"
        let original = "正文 🌊\r\n\r\n&nbsp;\r\n"
        try seed(note, original)
        try seed("记录/记录.md", "different document")
        let disk = try LocalFileStore.read(url(note))!
        check(disk["revision"] as? String == LocalFileStore.digest(Data(original.utf8)), "raw revision")
        try seed("bom.md", "\u{feff}# Heading\r\n")
        try save("bom.md", "# New heading\r\n")
        check(try Data(contentsOf: url("bom.md")) == Data("\u{feff}# New heading\r\n".utf8), "keep original UTF-8 byte order mark")
        try files.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url(note).path)
        try save(note, "ordinary edit")
        check(try read(note) == "ordinary edit" && !exists("记录.assets"), "no assets for plain text")
        check(try files.attributesOfItem(atPath: url(note).path)[.posixPermissions] as? Int == 0o600, "permissions")
        let image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        let pasted = image.replacingOccurrences(of: ";base64", with: ";7note=ab123;base64")
        let unchanged = "📘 \u{0060}\(image)\u{0060}\n\n![old](\(image))\n\n![link](./figures/x.png)\n\n"
        let body = unchanged + "![p](\(pasted))"
        var paste = references(body, [pasted])
        paste[0]["src"] = image
        let result = try save(note, body, paste)
        let first = unchanged + "![p](./记录.assets/image-1.png)"
        check(result["filePath"] as? String == url(note).path, "MD stays in place")
        check(result["imagePaths"] as? [String] == ["./记录.assets/image-1.png"], "paths for undo-safe updates")
        check(try read(note) == first, "only newly pasted image changed")
        check(try read("记录/记录.md") == "different document", "other note untouched")
        let bytes = Data(base64Encoded: String(image.split(separator: ",").last!))!
        check(try Data(contentsOf: url("记录.assets/image-1.png")) == bytes, "image bytes")
        for ext in ["heic", "heif", "tif", "tiff"] {
            check(ImageAssetStore.mimeTypes[ext] != nil, "preview type for \(ext)")
        }
        let tiff = NSMutableData()
        let out = CGImageDestinationCreateWithData(tiff, UTType.tiff.identifier as CFString, 1, nil)!
        CGImageDestinationAddImageFromSource(out, CGImageSourceCreateWithData(bytes as CFData, nil)!, 0, nil)
        check(CGImageDestinationFinalize(out), "test TIFF")
        let inline = "data:image/tiff;base64," + (tiff as Data).base64EncodedString()
        try seed("tiff.md", "")
        let tagged = try save("tiff.md",inline,references(inline,[inline]))
        let file = url((tagged["imagePaths"] as! [String])[0])
        check(try Data(contentsOf:file) == tiff as Data, "TIFF original preserved")
        check(ImageAssetStore.previewPNG(tiff as Data)?.prefix(8) == bytes.prefix(8), "WebKit-compatible preview")
        try save(note, body, paste)
        check(try files.contentsOfDirectory(atPath: url("记录.assets").path).count == 1, "dedup across saves")
        let copy = LocalFileStore.save(["content":unchanged, "forceSaveAs":true, "images":references(unchanged,[image])],
                                       to:url("副本.md"), selectedInPanel:true)
        check(copy["saved"] as? Bool == true, "Save As", copy)
        check(try read("副本.md") == unchanged && !exists("副本.assets"), "Save As only writes Markdown")
        try seed("blocked.md", "uncommitted")
        try seed("blocked.assets", "keep")
        var blocked = try baseline("blocked.md")
        blocked["content"] = body
        blocked["images"] = paste
        let denied = LocalFileStore.save(blocked, to: url("blocked.md"))
        check(denied["saved"] as? Bool == false && denied["error"] != nil, "asset failure surfaces")
        check(try read("blocked.md") == "uncommitted" && read("blocked.assets") == "keep", "failed write leaves source intact")
        try files.removeItem(at:url("blocked.assets"))
        try files.createSymbolicLink(at:url("blocked.assets"), withDestinationURL:url("记录.assets"))
        check(LocalFileStore.save(blocked, to:url("blocked.md"))["saved"] as? Bool == false, "no write through symlink directory")
        try seed("invalid.md", "untouched")
        var bad = try baseline("invalid.md")
        let invalid = body + "![bad](bad)"
        bad["content"] = invalid
        bad["images"] = paste + [["start":(invalid as NSString).length-4,"end":(invalid as NSString).length-1,"src":"wrong"]]
        check(LocalFileStore.save(bad,to:url("invalid.md"))["saved"] as? Bool == false, "stale offsets refused")
        check(try read("invalid.md") == "untouched" && !exists("invalid.assets"), "remove only staged images")
        let corrupt = "data:image/png;base64,bm90LWFuLWltYWdl"
        bad["content"] = "![broken](\(corrupt))"
        bad["images"] = references(bad["content"] as! String, [corrupt])
        check(LocalFileStore.save(bad,to:url("invalid.md"))["saved"] as? Bool == false && !exists("invalid.assets"),
              "invalid image bytes do not replace the document")

        // Organize relative, absolute, reference-style and HTML sources. Other
        // occurrences of the same name and shared link definitions must survive.
        func svg(_ fill: String) -> String {
            "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"2\" height=\"2\"><rect width=\"2\" height=\"2\" fill=\"\(fill)\"/></svg>"
        }
        try seed("a/x.svg",svg("red"))
        try seed("b/x.svg",svg("blue"))
        try seed("a/a b(1).svg",svg("orange"))
        let abs = url("b/x.svg").path
        let html = "a/a%20b%281%29.svg"
        let source = "![a](a/x.svg) ![b](\(abs)) ![x](a/x.svg)\n<img src=\"\(html)\" width=\"20\" />\n![z][def]\n[def]: a/x.svg\n![gone](gone.png)\n![net](https://example.org/i.png)"
        var refs = references(source, ["a/x.svg", abs, "a/x.svg", html, "[def]", "gone.png", "https://example.org/i.png"])
        refs[4]["reference"] = true
        refs[4]["src"] = "a/x.svg"
        refs[4]["title"] = "the red one"
        let chosen: Row = ["directory":"./images", "move":false]
        let stats = ImageAssetStore.inspect(["filePath":url(note).path,"images":refs,"directory":"./images"])
        check(stats["local"] as? Int == 5 && stats["missing"] as? [String] == ["gone.png"], "inspection", stats)
        check((stats["movePaths"] as? [String])?.count == 3, "preview names unique local sources only")
        check(!exists("images"), "inspection only")
        try save(note,source,refs,chosen)
        let organized = try read(note)
        check(organized.contains("![a](./images/x.svg) ![b](./images/x-2.svg) ![x](./images/x.svg)"), "collision and dedup")
        check(organized.contains("<img src=\"./images/a%20b%281%29.svg\" width=\"20\" />"), "HTML width and single path encoding")
        check(organized.contains("![z](./images/x.svg \"the red one\")\n[def]: a/x.svg"), "shared reference")
        check(organized.contains("![gone](gone.png)\n![net](https://example.org/i.png)"), "missing and web links")
        check(try read("a/x.svg") == read("images/x.svg") && read("b/x.svg") == read("images/x-2.svg"), "copy keeps originals")
        let repeated = references(organized, ["./images/x.svg","./images/x-2.svg","./images/x.svg"])
        let again = ImageAssetStore.inspect(["filePath":url(note).path,"images":repeated,"directory":"./images"])
        check(again["already"] as? Int == 3, "images already in destination counted")
        try save(note,organized,repeated,chosen)
        check(try read(note) == organized && files.contentsOfDirectory(atPath:url("images").path).count == 3, "idempotent organize")

        try seed("a/plot?#.svg", svg("purple"))
        let encoded = "a/plot%3F%23.svg?size=2#detail"
        let fileURL = url("images/x.svg").absoluteString + "?v=1"
        let attribute = "a/x.s&#118;g&#63;v=2&amp;q=&quot;ok&quot;#icon"
        let queryText = "![a](\(encoded)) ![b](\(abs)#b) ![c](\(fileURL))\n<img src=\"\(attribute)\">\n![d][ref]\n\n[ref]: <a/x.svg?x=a b#d> \"title\""
        var queryRefs = references(queryText, [encoded, abs + "#b", fileURL, attribute, "[ref]"])
        queryRefs[3]["src"] = "a/x.svg?v=2&q=\"ok\"#icon"
        queryRefs[4]["reference"] = true
        queryRefs[4]["src"] = "a/x.svg?x=a b#d"
        queryRefs[4]["title"] = "title"
        let queryStore = try ImageAssetStore(document:url(note), request:[
            "organize":approved(note, queryRefs, chosen), "images":queryRefs])
        let rewritten = try queryStore.prepare(queryText)
        check(exists("images/plot?#.svg") && rewritten.hasPrefix("![a](./images/plot%3F%23.svg?size=2#detail) ![b](./images/x-2.svg#b) ![c](./images/x.svg?v=1)"),
              "resolve relative, absolute and file URLs before decoding the filename")
        check(rewritten.contains("<img src=\"./images/x.svg&#63;v=2&amp;q=&quot;ok&quot;#icon\">") &&
              queryStore.imagePaths[3] == "./images/x.svg?v=2&q=\"ok\"#icon", "preserve raw HTML escapes and verify the decoded URL")
        check(rewritten.hasSuffix("![d](<./images/x.svg?x=a b#d> \"title\")\n\n[ref]: <a/x.svg?x=a b#d> \"title\""), "query on shared reference")

        try seed("项目 1#50%.md","")
        try save("项目 1#50%.md",body,paste)
        check(try read("项目 1#50%.md").contains("./项目%201%2350%25.assets/image-1.png"),"encoded destination")
        check(exists("项目 1#50%.assets/image-1.png"),"literal directory")

        let vector = "data:image/svg+xml," + svg("red").addingPercentEncoding(withAllowedCharacters:.alphanumerics)!
        let embedded = "![v](\(vector)) ![r](\(image))"
        try seed("inline.md", embedded)
        try save("inline.md",embedded,references(embedded,[vector,image]),chosen)
        check(try read("inline.md") == "![v](./images/x.svg) ![r](./images/image-1.png)",
              "only explicit organize extracts existing SVG and PNG, reusing identical files")

        try seed("archive/new.md","")
        let fromOld: Row = ["directory":url("archive/new.assets").path,"sourceDirectory":root.path,"move":true]
        let linked = "![file](a/x.svg)"
        let linkRefs = references(linked, ["a/x.svg"])
        let staged = try ImageAssetStore(document:url("archive/new.md"), request:[
            "organize":approved("archive/new.md", linkRefs, fromOld), "images":linkRefs])
        _ = try staged.prepare(linked)
        check(exists("a/x.svg") && exists("archive/new.assets/x.svg"), "move starts with verified copy")
        try seed("a/x.svg",svg("green"))
        check(staged.finishMoves() != nil && exists("a/x.svg"),"changed source retained")
        staged.rollback()
        let raced = try ImageAssetStore(document:url("archive/new.md"), request:[
            "organize":approved("archive/new.md", linkRefs, fromOld), "images":linkRefs])
        _ = try raced.prepare(linked)
        try seed("archive/new.assets/x.svg",svg("yellow"))
        check((try? raced.verifyDestinations()) == nil && raced.finishMoves() != nil && exists("a/x.svg"),
              "changed destination blocks source deletion")
        raced.rollback()
        check(try read("archive/new.assets/x.svg") == svg("yellow"),"rollback leaves another writer's file alone")
        try save("archive/new.md",linked,linkRefs,fromOld)
        check(try read("archive/new.md") == "![file](./new.assets/x-2.svg)" && !exists("a/x.svg"), "verified source removed last")
        check(try read("archive/new.assets/x-2.svg") == svg("green"),"source directory override")
        try seed("fake.png","not an image")
        var moveRequest = try baseline(note)
        moveRequest["content"] = "![a](fake.png)"
        let fakeRefs = references("![a](fake.png)", ["fake.png"])
        moveRequest["images"] = fakeRefs
        moveRequest["organize"] = approved(note, fakeRefs, fromOld)
        var backups = 0
        check(LocalFileStore.save(moveRequest,to:url(note), beforeOrganize:{ _ in backups += 1 })["saved"] as? Bool == false && exists("fake.png") && backups == 0,
              "moving non-image refused")

        try seed("plan.md","untouched")
        try seed("present.svg",svg("red"))
        let planText = "![p](present.svg) ![m](missing.svg)"
        let planRefs = references(planText, ["present.svg", "missing.svg"])
        let choice: Row = ["directory":"./plan.assets", "move":true]
        var plan = try baseline("plan.md")
        plan["content"] = planText
        plan["images"] = planRefs
        func expectStale(_ label: String) throws {
            let result = LocalFileStore.save(plan,to:url("plan.md"), beforeOrganize: { _ in backups += 1 })
            check(try result["saved"] as? Bool == false && backups == 0 && read("plan.md") == "untouched" &&
                  !exists("plan.assets"), label, result)
        }
        plan["organize"] = choice
        try expectStale("unpreviewed moves rejected")
        plan["organize"] = approved("plan.md",planRefs,choice)
        try files.createDirectory(at:url("plan.assets"),withIntermediateDirectories:false)
        let replaced = LocalFileStore.save(plan,to:url("plan.md"), beforeOrganize: { _ in backups += 1 })
        check(replaced["saved"] as? Bool == false && backups == 0 && exists("present.svg"), "destination changed")
        try files.removeItem(at:url("plan.assets"))
        var wrongSource = approved("plan.md",planRefs,choice)
        wrongSource["sourceDirectory"] = url("b").path
        plan["organize"] = wrongSource
        try expectStale("changed source directory requires a fresh preview")
        plan["organize"] = approved("plan.md",planRefs,choice)
        try seed("missing.svg",svg("green"))
        try expectStale("missing file appeared after preview")
        check(exists("present.svg") && exists("missing.svg"), "neither source removed")
        plan["organize"] = approved("plan.md",planRefs,choice)
        try seed("present.svg",svg("red"))
        try expectStale("same bytes on a different inode")
        plan["organize"] = approved("plan.md",planRefs,choice)
        try svg("black").write(to:url("present.svg"),atomically:false,encoding:.utf8)
        try expectStale("source bytes changed")
        plan["organize"] = approved("plan.md",planRefs,choice)
        try files.removeItem(at:url("missing.svg"))
        try expectStale("source disappeared")
        plan["organize"] = approved("plan.md",planRefs,choice)
        let deniedBackup = LocalFileStore.save(plan,to:url("plan.md"), beforeOrganize: { _ in
            backups += 1
            throw LocalFileError("simulated version failure")
        })
        check(try deniedBackup["saved"] as? Bool == false && backups == 1 && read("plan.md") == "untouched" &&
              exists("present.svg") && !exists("plan.assets"), "backup failure rolls back staged images")
        let concurrent = LocalFileStore.save(plan,to:url("plan.md"), beforeOrganize: { _ in try seed("present.svg",svg("yellow")) })
        check(try concurrent["saved"] as? Bool == false && read("present.svg") == svg("yellow") &&
              !exists("plan.assets"), "source rechecked after backup")

        // Reproduce two stale windows, changed-again confirmation, same time
        // and size, missing file, Save As into an open file and unsafe links.
        try seed("other.md","aaaa")
        let modified = (try files.attributesOfItem(atPath:url("other.md").path)[.modificationDate])!
        var old = try baseline("other.md")
        old["content"] = "unsaved"
        try "bbbb".write(to:url("other.md"),atomically:false,encoding:.utf8)
        try files.setAttributes([.modificationDate:modified], ofItemAtPath:url("other.md").path)
        let conflict = LocalFileStore.save(old,to:url("other.md"))
        check(conflict["conflict"] as? Bool == true && conflict["content"] as? String == "bbbb", "same time and size")
        let retry: Row = ["expectedRevision":conflict["revision"]!,"fileIdentity":conflict["fileIdentity"]!,"content":"old"]
        try save("other.md","next")
        check(LocalFileStore.save(retry,to:url("other.md"))["conflict"] as? Bool == true, "changed again")
        check(try read("other.md") == "next","no stale overwrite")
        try files.setAttributes([.modificationDate:Date()], ofItemAtPath:url("other.md").path)
        try save("other.md","resumed")
        let watcher = LocalFileWatch()
        watcher.update([url("other.md").path], enabled:false)
        let saveAs = LocalFileStore.save(["content":"draft"],to:url("other.md"),selectedInPanel:true)
        check(saveAs["saved"] as? Bool == false && saveAs["error"] != nil, "open target blocked even with watching disabled")
        watcher.update([],enabled:false)
        let chosenConflict = LocalFileStore.save(["content":"draft"],to:url("other.md"),selectedInPanel:true)
        check(chosenConflict["conflict"] as? Bool == true && chosenConflict["content"] as? String == "resumed",
              "existing target requires explicit review")
        var replace = try baseline("other.md")
        replace["isSaveAsTarget"] = true
        replace["content"] = "draft"
        watcher.update([url("other.md").path],enabled:true)
        check(LocalFileStore.save(replace,to:url("other.md"))["saved"] as? Bool == false, "opened during Save As review")
        watcher.update([],enabled:false)
        check(LocalFileStore.save(replace,to:url("other.md"))["saved"] as? Bool == true, "reviewed Save As retry")
        check(try read("other.md") == "draft", "target replaced only after confirmation")
        try files.moveItem(at:url("other.md"),to:url("moved.md"))
        check(LocalFileStore.save(old,to:url("other.md"))["missing"] as? Bool == true && !exists("other.md"),"missing never recreated")
        try files.createSymbolicLink(at:url("other.md"),withDestinationURL:url("moved.md"))
        check(LocalFileStore.save(old,to:url("other.md"))["saved"] as? Bool == false, "no symlink overwrite")
        try files.linkItem(at:url("moved.md"),to:url("hard.md"))
        check(LocalFileStore.save(old,to:url("hard.md"))["saved"] as? Bool == false, "no hardlink replacement")
        check(try read("moved.md") == "draft","link target unchanged")

        // Two windows can submit writes before the first save returns to JS.
        // Run both on the shared WebBridge queue with the same baseline.
        try seed("race.md","baseline")
        let originalVersion = try baseline("race.md")
        let destination = url("race.md")
        final class Responses { var results = [Row]() }
        let pending = Responses()
        for value in ["first", "second"] {
            LocalFileStore.queue.async {
                var request = originalVersion
                request["content"] = value
                pending.results.append(LocalFileStore.save(request,to:destination))
            }
        }
        let results = LocalFileStore.queue.sync { pending.results }
        check(results.first?["saved"] as? Bool == true && results.last?["conflict"] as? Bool == true,
              "queued writes from a stale window never overwrite the first")
        check(try read("race.md") == "first", "first confirmed save preserved")

        var change = try baseline("race.md")
        change["content"] = "mine"
        onSwap = { _ in errno = ENOTSUP; return -1 }
        let unsupported = LocalFileStore.save(change, to: destination)
        onSwap = nil
        check(try unsupported["saved"] as? Bool == false && read("race.md") == "first" &&
              (unsupported["error"] as? String)?.contains("另存") == true, "no destructive fallback on unsupported volumes")
        var swaps = 0
        onSwap = { path in
            precondition(path == destination.path)
            swaps += 1
            try! Data((swaps == 1 ? "other" : "third").utf8).write(to: destination)
            return nil
        }
        let rollback = LocalFileStore.save(change, to: destination)
        onSwap = nil
        check(try swaps == 2 && rollback["saved"] as? Bool == false && read("race.md") == "other",
              "rollback restores the displaced file")
        let recovery = try files.contentsOfDirectory(atPath: root.path).first { $0.hasPrefix(".7note-") }
        check(try recovery.map { try read($0) == "third" && (rollback["error"] as? String)?.contains($0) == true } == true,
              "in-place edit during rollback has a reported recovery file")

        // A watcher must re-arm after an external editor performs atomic rename.
        var changed = Set<String>()
        let observed = url("watch.md")
        try seed("watch.md","a")
        watcher.onChange = { changed.formUnion($0) }
        watcher.update([observed.path], enabled:true)
        func waitForEvent(_ message: String) {
            let deadline = Date().addingTimeInterval(2)
            while changed.isEmpty && Date() < deadline {
                RunLoop.current.run(until:Date().addingTimeInterval(0.05))
            }
            check(changed == [observed.path],message)
            changed.removeAll()
        }
        try seed("watch.md","b")
        waitForEvent("atomic replacement")
        try "again".write(to:observed,atomically:false,encoding:.utf8)
        waitForEvent("in-place external edit after replacement")
        let timestamp = try files.attributesOfItem(atPath:observed.path)[.modificationDate]!
        try "other".write(to:observed,atomically:false,encoding:.utf8)
        try files.setAttributes([.modificationDate:timestamp], ofItemAtPath:observed.path)
        waitForEvent("same-size rewrite with restored modification time")
        try files.removeItem(at:observed)
        waitForEvent("removal")
        try seed("watch.md","new")
        waitForEvent("reappearance")
        watcher.update([],enabled:false)
        print("\(checks) local file and image checks passed")
    }
}
