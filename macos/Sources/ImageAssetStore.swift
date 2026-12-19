import Foundation
import ImageIO
import UniformTypeIdentifiers
import zlib

/// One local save. The editor supplies only newly inserted image ranges on
/// ordinary save and all image ranges on an explicit organize operation.
final class ImageAssetStore {
    typealias Row = [String: Any]
    private struct Ref {
        let src: String
        let raw: String
        let range: NSRange
        let reference: Bool
        let title: String?
        let sourceDirectory: String?

        init(_ item: Row) throws {
            guard let src = item["src"] as? String, !src.isEmpty,
                  let start = item["start"] as? Int, let end = item["end"] as? Int,
                  start >= 0, end >= start else { throw LocalFileError("图片引用无效") }
            self.src = src
            raw = item["raw"] as? String ?? src
            range = NSRange(location: start, length: end - start)
            reference = item["reference"] as? Bool == true
            title = item["title"] as? String
            sourceDirectory = item["sourceDirectory"] as? String
        }

        func relocated(_ path: String) throws -> (src: String, raw: String) {
            let suffix = src.prefix(5).lowercased() == "data:" ? "" : String(src.drop { $0 != "?" && $0 != "#" })
            let href = path + suffix
            if !reference {
                guard !suffix.isEmpty, raw != src else { return (href, href) }
                // Keep the original HTML entities and Markdown escapes, but verify moves with the parsed URL.
                let delimiter = #"\?|(?<!&)#|&(?:quest|num|#0*(?:35|63)|#[xX]0*(?:23|3[fF]));"#
                guard let match = raw.range(of: delimiter, options: .regularExpression) else {
                    throw LocalFileError("无法确定图片参数位置，请检查图片链接")
                }
                return (href, path + raw[match.lowerBound...])
            }
            var destination = href
            if suffix.contains(where: { $0.isWhitespace || "()\\<>".contains($0) }) {
                destination = "<" + href.replacingOccurrences(of: "\\", with: "\\\\")
                    .replacingOccurrences(of: ">", with: "\\>") + ">"
            }
            guard let title, !title.isEmpty else { return (href, "(\(destination))") }
            let escaped = title.replacingOccurrences(of: "\\", with: "\\\\")
                .replacingOccurrences(of: "\"", with: "\\\"")
            return (href, "(\(destination) \"\(escaped)\")")
        }
    }

    private struct Asset {
        let url: URL
        let stamp: LocalFileStamp
        let digest: String

        func unchanged() -> Bool {
            guard let data = try? stamp.read(url) else { return false }
            return LocalFileStore.digest(data) == digest
        }
    }

    private let files = FileManager.default
    private let refs: [Ref]
    private let parent: URL
    private let destination: URL
    private let origin: URL
    private let organizing: Bool
    private let move: Bool
    private let links: [String]
    private let preview: [String: String]?
    private var originals = [URL: LocalFileStamp?]()
    private(set) var imagePaths = [String]()
    private var createdDirectory: String?
    private var destinationID: String?
    private var created = [Asset]()
    private var targets = [String: Asset]()
    private var moves = [URL: Asset]()
    var hasMoves: Bool { !moves.isEmpty }
    private var candidates = [off_t: [URL]]()
    private var nextNumber = [String: Int]()

    init(document: URL, request: Row) throws {
        let options = request["organize"] as? Row
        organizing = options != nil
        move = options?["move"] as? Bool == true
        links = options?["links"] as? [String] ?? []
        preview = options?["preview"] as? [String: String]
        let base = document.deletingLastPathComponent().resolvingSymlinksInPath()
        parent = base
        origin = Self.folder(options?["sourceDirectory"] as? String, base: base) ?? base
        let name = document.deletingPathExtension().lastPathComponent + ".assets"
        destination = Self.folder(options?["directory"] as? String, base: base)
            ?? base.appendingPathComponent(name, isDirectory: true)
        let entries = request["images"] as? [Row] ?? []
        refs = request["forceSaveAs"] as? Bool == true ? [] : try entries.map(Ref.init)
    }

    private static func folder(_ path: String?, base: URL) -> URL? {
        guard let path, !path.isEmpty else { return nil }
        return URL(fileURLWithPath: (path as NSString).expandingTildeInPath, isDirectory: true,
                   relativeTo: base).absoluteURL.standardizedFileURL
    }

    private func localURL(_ href: String, base: URL) -> URL? {
        let src = String(href.prefix { $0 != "#" && $0 != "?" })
        guard !src.isEmpty else { return nil }
        if src.lowercased().hasPrefix("file:") {
            guard let url = URLComponents(string: src), url.path.hasPrefix("/"), !url.path.contains("\0"),
                  (url.host ?? "").isEmpty || url.host?.lowercased() == "localhost" else { return nil }
            return URL(fileURLWithPath: url.path).standardizedFileURL
        }
        guard !src.hasPrefix("//"), URL(string: src)?.scheme == nil else { return nil }
        let decoded = src.removingPercentEncoding ?? src
        guard !decoded.contains("\0") else { return nil }
        return URL(fileURLWithPath: decoded, relativeTo: base).absoluteURL.standardizedFileURL
    }

    private func localURL(_ ref: Ref) -> URL? {
        localURL(ref.src, base: Self.folder(ref.sourceDirectory, base: parent) ?? origin)
    }

    private func destinationKey(_ stamp: LocalFileStamp?) -> String {
        destination.resolvingSymlinksInPath().path + ":" + (stamp?.identity ?? "new")
    }

    private func source(_ url: URL) throws -> (stamp: LocalFileStamp?, bytes: Data?, version: String) {
        let stamp = try LocalFileStamp.at(url)
        guard let stamp, stamp.regular, files.isReadableFile(atPath: url.path) else {
            return (stamp, nil, "missing")
        }
        guard Self.mimeTypes[url.pathExtension.lowercased()] != nil else {
            throw LocalFileError("无法预览该图片格式，请转换为 PNG 或 JPEG 后再试", url)
        }
        let data = try stamp.read(url)
        return (stamp, data, stamp.imageRevision + ":" + LocalFileStore.digest(data))
    }

    /// Preview and commit must agree on the files, including any that were missing.
    static func inspect(_ request: Row) -> Row {
        guard let path = request["filePath"] as? String else { return ["error": "请先保存文档"] }
        do {
            var options = request
            options["organize"] = request
            let store = try ImageAssetStore(document: URL(fileURLWithPath: path), request: options)
            let folder = try store.directoryStamp()
            var preview = ["destination": store.destinationKey(folder)]
            var movePaths = Set<String>()
            var local = 0, embedded = 0, already = 0
            var missing = [String]()
            for ref in store.refs {
                if ref.src.lowercased().hasPrefix("data:image/") { embedded += 1; continue }
                guard let url = store.localURL(ref) else { continue }
                if preview[url.path] == nil { preview[url.path] = try store.source(url).version }
                if preview[url.path] == "missing" {
                    missing.append(ref.src)
                    continue
                }
                local += 1
                if let folder, (try? LocalFileStamp.at(url.deletingLastPathComponent()))?.identity == folder.identity {
                    already += 1
                } else {
                    movePaths.insert(url.resolvingSymlinksInPath().path)
                }
            }
            return ["local": local, "embedded": embedded, "already": already, "missing": missing,
                    "movePaths": movePaths.sorted(), "preview": preview]
        } catch { return ["error": error.localizedDescription] }
    }

    func prepare(_ text: String) throws -> String {
        if organizing {
            let folder = try directoryStamp()
            guard preview?["destination"] == destinationKey(folder) else {
                throw LocalFileError("图片目录已变化，请重新预览", destination)
            }
        }
        guard !refs.isEmpty else { return text }
        imagePaths = refs.map(\.src)
        let original = text as NSString
        var edits = [(NSRange, String)]()
        var boundary = 0
        // Allocate names in document order. Apply the edits backwards so
        // replacements cannot shift subsequent UTF-16 offsets.
        for (index, ref) in refs.enumerated().sorted(by: { $0.element.range.location < $1.element.range.location }) {
            guard ref.range.location >= boundary, NSMaxRange(ref.range) <= original.length,
                  Range(ref.range, in: text) != nil,
                  original.substring(with: ref.range).utf8.elementsEqual(ref.raw.utf8) else {
                throw LocalFileError("图片位置已变化，请重试")
            }
            boundary = NSMaxRange(ref.range)
            let target: URL
            if ref.src.lowercased().hasPrefix("data:image/") {
                guard let comma = ref.src.firstIndex(of: ",") else { throw LocalFileError("内嵌图片格式无效") }
                let header = ref.src[..<comma].lowercased()
                guard let data = Self.embeddedData(ref.src), Self.isValidForExport(data) else {
                    throw LocalFileError("无法解码内嵌图片")
                }
                let mime = String(header.dropFirst(5).prefix(while: { $0 != ";" }))
                guard let ext = UTType(mimeType: mime)?.preferredFilenameExtension, Self.mimeTypes[ext] != nil else {
                    throw LocalFileError("无法预览该图片格式，请转换为 PNG 或 JPEG 后再试")
                }
                target = try store(data, ext: ext, source: nil).url
            } else {
                guard organizing, let url = localURL(ref) else { continue }
                let input = try source(url)
                guard preview?[url.path] == input.version else {
                    throw LocalFileError("图片已变化，请重新预览", url)
                }
                originals.updateValue(input.stamp, forKey: url)
                guard let stamp = input.stamp, let data = input.bytes else { continue }
                guard Self.isValidForExport(data) else { throw LocalFileError("无法识别图片，已停止整理", url) }
                if let folder = try directoryStamp(),
                   (try? LocalFileStamp.at(url.deletingLastPathComponent()))?.identity == folder.identity {
                    // A Save As can use a different source directory. Rewrite
                    // that path without copying or removing any existing file.
                    target = url
                } else {
                    let asset = try store(data, ext: url.pathExtension, source: url)
                    target = asset.url
                    if move, asset.stamp.identity != stamp.identity {
                        guard stamp.links == 1 else { throw LocalFileError("请使用复制模式整理有多个硬链接的图片", url) }
                        moves[url] = Asset(url: url, stamp: stamp, digest: asset.digest)
                    }
                }
            }
            let link = try ref.relocated(relativePath(target))
            imagePaths[index] = link.src
            if link.src != ref.src { edits.append((ref.range, link.raw)) }
        }
        let output = NSMutableString(string: text)
        for (range, value) in edits.reversed() { output.replaceCharacters(in: range, with: value) }
        return output as String
    }

    static func embeddedData(_ uri: String) -> Data? {
        guard uri.prefix(11).lowercased() == "data:image/", let url = URL(string: uri) else { return nil }
        return try? Data(contentsOf: url)
    }

    static func isValidForExport(_ data: Data) -> Bool {
        imageSource(data) != nil || isSVG(data)
    }

    // Some macOS releases do not recognize SVG in ImageIO.
    static func isSVG(_ data: Data) -> Bool {
        guard String(decoding: data.prefix(1024), as: UTF8.self).contains("<svg"),
              let xml = try? XMLDocument(data: data, options: [.nodeLoadExternalEntitiesNever])
        else { return false }
        return xml.rootElement()?.localName == "svg"
    }

    static func imageSource(_ data: Data) -> CGImageSource? {
        let source: CGImageSource
        if data.starts(with: [0xff, 0xd8]) {
            // Marking an incomplete JPEG final lets ImageIO silently fill missing rows.
            source = CGImageSourceCreateIncremental(nil)
            CGImageSourceUpdateData(source, data as CFData, false)
        } else {
            guard let direct = CGImageSourceCreateWithData(data as CFData, nil),
                  CGImageSourceGetStatus(direct) == .statusComplete else { return nil }
            source = direct
        }
        guard let id = CGImageSourceGetType(source), let type = UTType(id as String),
              type.conforms(to: .image), CGImageSourceGetCount(source) > 0 else { return nil }
        // ImageIO can decode truncated files. Check container boundaries before accepting its result.
        switch type {
        case .png: guard completePNG(data) else { return nil }
        case .jpeg:
            guard completeJPEG(data),
                  CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary) != nil,
                  CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete else { return nil }
        case .gif: guard data.last == 0x3b else { return nil }
        case .bmp:
            guard data.count >= 14 else { return nil }
            let size = data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 2, as: UInt32.self) }
            guard UInt32(littleEndian: size) == data.count else { return nil }
        default: break
        }
        return source
    }

    // Check segment boundaries too: a progressive image can render its first scan
    // even when the tables for later scans end partway through a segment.
    private static func completeJPEG(_ data: Data) -> Bool {
        data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            var pos = 2, scanned = false
            while pos < bytes.count {
                guard bytes[pos] == 0xff else { return false }
                while pos < bytes.count && bytes[pos] == 0xff { pos += 1 }
                guard pos < bytes.count else { return false }
                let marker = bytes[pos]
                pos += 1
                if marker == 0xd9 { return scanned } // EOI
                if marker == 0x01 { continue } // TEM
                guard pos + 2 <= bytes.count else { return false }
                let length = Int(bytes[pos]) * 256 + Int(bytes[pos+1])
                guard length >= 2, pos + length <= bytes.count else { return false }
                pos += length
                if marker == 0xda { // SOS
                    let start = pos
                    while pos + 1 < bytes.count {
                        if bytes[pos] != 0xff { pos += 1; continue }
                        let next = bytes[pos+1]
                        if next != 0 && !(0xd0...0xd7).contains(next) { break }
                        pos += 2 // escaped 0xff or a restart marker
                    }
                    guard pos > start else { return false }
                    scanned = true
                }
            }
            return false
        }
    }

    private static func completePNG(_ data: Data) -> Bool {
        guard data.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]) else { return false }
        return data.withUnsafeBytes { raw in
            func word(_ offset: Int) -> UInt32 {
                UInt32(bigEndian: raw.loadUnaligned(fromByteOffset: offset, as: UInt32.self))
            }
            let bytes = raw.bindMemory(to: UInt8.self).baseAddress!
            // All IDAT chunks form one zlib stream. Missing whole chunks can pass every CRC.
            var stream = z_stream()
            guard inflateInit_(&stream, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else { return false }
            defer { inflateEnd(&stream) }
            var output = [UInt8](repeating: 0, count: 32768)
            var rows = [(count: Int, stride: Int)]()
            var pass = 0, nextFilter = 0, pos = 8
            var finished = false
            while raw.count - pos >= 12 {
                let length = Int(word(pos))
                let type = word(pos + 4)
                guard length <= raw.count - pos - 12,
                      crc32_z(0, bytes + pos + 4, length + 4) == word(pos + length + 8) else { return false }
                if pos == 8 {
                    guard type == 0x49484452, length == 13 else { return false } // IHDR
                    let width = Int(word(16)), height = Int(word(20)), depth = Int(bytes[24])
                    guard width > 0, height > 0, bytes[28] <= 1,
                          let channels = [0: 1, 2: 3, 3: 1, 4: 2, 6: 4][Int(bytes[25])] else { return false }
                    // Each Adam7 pass starts at (x,y) and samples every (dx,dy) pixels.
                    let passes = bytes[28] == 0 ? [(0,0,1,1)] :
                        [(0,0,8,8), (4,0,8,8), (0,4,4,8), (2,0,4,4), (0,2,2,4), (1,0,2,2), (0,1,1,2)]
                    for (x,y,dx,dy) in passes where width > x && height > y {
                        let columns = (width - x + dx - 1) / dx
                        rows.append(((height - y + dy - 1) / dy, 1 + (columns * depth * channels + 7) / 8))
                    }
                } else if type == 0x49444154 && length > 0 { // IDAT
                    guard !finished else { return false }
                    stream.next_in = UnsafeMutablePointer(mutating: bytes + pos + 8)
                    stream.avail_in = UInt32(length)
                    while stream.avail_in > 0 {
                        let base = Int(stream.total_out)
                        let status = output.withUnsafeMutableBufferPointer { buffer in
                            stream.next_out = buffer.baseAddress
                            stream.avail_out = UInt32(buffer.count)
                            return inflate(&stream, Z_NO_FLUSH)
                        }
                        guard status == Z_OK || status == Z_STREAM_END else { return false }
                        while nextFilter < stream.total_out {
                            guard pass < rows.count, output[nextFilter - base] <= 4 else { return false }
                            nextFilter += rows[pass].stride
                            rows[pass].count -= 1
                            if rows[pass].count == 0 { pass += 1 }
                        }
                        if status == Z_STREAM_END {
                            guard stream.avail_in == 0 else { return false }
                            finished = true
                        }
                    }
                } else if type == 0x49454E44 { // IEND
                    return finished && pass == rows.count && nextFilter == stream.total_out &&
                        length == 0 && pos + 12 == raw.count
                }
                pos += length + 12
            }
            return false
        }
    }

    static let mimeTypes = [
        "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif",
        "webp": "image/webp", "svg": "image/svg+xml", "bmp": "image/bmp", "avif": "image/avif",
        "tif": "image/tiff", "tiff": "image/tiff", "heic": "image/heic", "heif": "image/heif"
    ]

    // Older WebKit releases cannot display all the images supported by ImageIO.
    static func previewPNG(_ data: Data) -> Data? {
        guard let source = imageSource(data) else { return nil }
        return previewPNG(source)
    }

    static func previewPNG(_ source: CGImageSource) -> Data? {
        let result = NSMutableData()
        guard let output = CGImageDestinationCreateWithData(result, UTType.png.identifier as CFString, 1, nil)
        else { return nil }
        CGImageDestinationAddImageFromSource(output, source, 0, nil)
        return CGImageDestinationFinalize(output) ? result as Data : nil
    }

    private func directoryStamp() throws -> LocalFileStamp? {
        let folder = try LocalFileStamp.at(destination)
        if folder?.directory == false || (destinationID != nil && destinationID != folder?.identity) {
            throw LocalFileError("图片目录不可用或已变化", destination)
        }
        return folder
    }

    private func prepareDirectory() throws {
        if try directoryStamp() == nil {
            try files.createDirectory(at: destination, withIntermediateDirectories: false)
            createdDirectory = try directoryStamp()?.identity
        }
        guard destinationID == nil else { return }
        guard let folder = try directoryStamp() else { throw LocalFileError("找不到图片目录", destination) }
        destinationID = folder.identity
        for url in try files.contentsOfDirectory(at: destination, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) {
            guard Self.mimeTypes[url.pathExtension.lowercased()] != nil,
                  let stamp = try? LocalFileStamp.at(url), stamp.regular else { continue }
            candidates[stamp.size, default: []].append(url)
        }
    }

    private func store(_ data: Data, ext: String, source: URL?) throws -> Asset {
        let digest = LocalFileStore.digest(data)
        if let existing = targets[digest] { return existing }
        try prepareDirectory()
        // Index by size first so no unrelated image needs to be read or hashed.
        for url in candidates[off_t(data.count)] ?? [] {
            guard let stamp = try? LocalFileStamp.at(url), let bytes = try? stamp.read(url), bytes == data else { continue }
            let existing = Asset(url: url, stamp: stamp, digest: digest)
            targets[digest] = existing
            return existing
        }
        let stem = source?.deletingPathExtension().lastPathComponent ?? "image"
        let key = stem + "." + ext
        while true {
            let n = nextNumber[key] ?? (source == nil ? 1 : 0)
            nextNumber[key] = n == 0 ? 2 : n + 1
            let name = stem + (n == 0 ? "" : "-\(n)") + (ext.isEmpty ? "" : ".\(ext)")
            let url = destination.appendingPathComponent(name)
            if try LocalFileStamp.at(url) != nil { continue }
            // A second process can race the preceding existence check.
            let stamp: LocalFileStamp
            do { stamp = try LocalFileStamp.create(data, at: url) }
            catch let error as NSError where error.domain == NSPOSIXErrorDomain && error.code == EEXIST { continue }
            let asset = Asset(url: url, stamp: stamp, digest: digest)
            created.append(asset)
            targets[digest] = asset
            return asset
        }
    }

    private func relativePath(_ url: URL) -> String {
        let from = parent.pathComponents
        let to = url.resolvingSymlinksInPath().pathComponents
        let shared = zip(from, to).prefix(while: ==).count
        let prefix = shared == from.count ? "./" : String(repeating: "../", count: from.count - shared)
        // Escape Markdown delimiters and HTML attribute separators once.
        let unsafe = CharacterSet(charactersIn: "\"#%&'()*+<=>?[\\]^{}|$~\u{60}")
            .union(.controlCharacters).union(.whitespacesAndNewlines)
        return prefix + to.dropFirst(shared).map { part in
            part.unicodeScalars.map { scalar -> String in
                if unsafe.contains(scalar) {
                    return scalar.utf8.map { String(format: "%%%02X", $0) }.joined()
                }
                return String(scalar)
            }.joined()
        }.joined(separator: "/")
    }

    func verifyDestinations() throws {
        for (url, original) in originals where try LocalFileStamp.at(url) != original {
            throw LocalFileError("图片已变化，请重新预览", url)
        }
        guard !targets.isEmpty else { return }
        _ = try directoryStamp()
        for file in targets.values where !file.unchanged() {
            throw LocalFileError("图片写入后校验失败", file.url)
        }
    }

    func rollback() {
        for file in created where file.unchanged() { unlink(file.url.path) }
        if let createdDirectory, (try? directoryStamp())?.identity == createdDirectory {
            rmdir(destination.path) // Only if our directory is still empty.
        }
    }

    func finishMoves() -> String? {
        // A normal hyperlink can still open the original, including through a
        // different spelling, a symlink or a fragment. Never rewrite such links.
        var linked = Set<String>()
        for href in Set(links + imagePaths) {
            let url: URL?
            if href.prefix(9).lowercased() == "localimg:" {
                guard let path = URLComponents(string: href)?.queryItems?.first(where: { $0.name == "path" })?.value,
                      path.hasPrefix("/"), !path.contains("\0") else { continue }
                url = URL(fileURLWithPath: path)
            } else {
                url = localURL(href, base: parent)
            }
            guard let url,
                  let file = try? LocalFileStamp.at(url.resolvingSymlinksInPath()) else { continue }
            linked.insert(file.identity)
        }
        var retained = [String]()
        for image in moves.values {
            guard !linked.contains(image.stamp.identity),
                  let target = targets[image.digest], target.unchanged(), image.unchanged(),
                  unlink(image.url.path) == 0 else {
                retained.append(image.url.lastPathComponent)
                continue
            }
        }
        return retained.isEmpty ? nil : "以下文件仍被链接引用、发生变化或无法移除，已保留原图 · " + retained.joined(separator: ", ")
    }
}
