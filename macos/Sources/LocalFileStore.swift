import CryptoKit
import Foundation

/// Disk identities survive a spelling change (e.g. different case on APFS).
/// Revisions instead describe the original bytes, before any Markdown transforms.
struct LocalFileStamp: Equatable {
    let identity: String
    let historyIdentity: String
    let mode: mode_t
    let links: nlink_t
    let size: off_t
    private let modifiedSeconds: Int
    private let modifiedNanos: Int
    private let changedSeconds: Int
    private let changedNanos: Int

    init(_ s: stat) {
        identity = "\(s.st_dev):\(s.st_ino)"
        // A recycled inode must not inherit an unrelated document's snapshots.
        historyIdentity = "\(identity):\(s.st_birthtimespec.tv_sec):\(s.st_birthtimespec.tv_nsec)"
        mode = s.st_mode
        links = s.st_nlink
        size = s.st_size
        modifiedSeconds = s.st_mtimespec.tv_sec
        modifiedNanos = s.st_mtimespec.tv_nsec
        changedSeconds = s.st_ctimespec.tv_sec
        changedNanos = s.st_ctimespec.tv_nsec
    }

    static func at(_ url: URL) throws -> LocalFileStamp? {
        var s = stat()
        if lstat(url.path, &s) == 0 { return LocalFileStamp(s) }
        if errno == ENOENT { return nil }
        throw posixError(url)
    }

    static func posixError(_ url: URL) -> NSError {
        NSError(domain: NSPOSIXErrorDomain, code: Int(errno), userInfo: [NSFilePathErrorKey: url.path])
    }

    /// Only unlink files we created. The staging file starts private even when
    /// the enclosing directory normally creates files with broader permissions.
    static func create(_ bytes: Data, at url: URL) throws -> LocalFileStamp {
        let fd = open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw posixError(url) }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? handle.close() }
        var s = stat()
        do {
            try handle.write(contentsOf: bytes)
            try handle.synchronize()
            guard fstat(fd, &s) == 0, let stamp = try at(url), stamp == LocalFileStamp(s) else {
                throw LocalFileError("写入期间文件已变化，请重试", url)
            }
            return stamp
        } catch {
            if fstat(fd, &s) == 0, (try? at(url))?.identity == LocalFileStamp(s).identity {
                unlink(url.path)
            }
            throw error
        }
    }

    var regular: Bool { mode & S_IFMT == S_IFREG }
    var directory: Bool { mode & S_IFMT == S_IFDIR }
    var imageRevision: String {
        "\(identity):\(modifiedSeconds).\(modifiedNanos):\(changedSeconds).\(changedNanos)"
    }

    func read(_ url: URL) throws -> Data {
        guard regular else { throw LocalFileError("无法读写符号链接或非普通文件", url) }
        let fd = open(url.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else { throw Self.posixError(url) }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? handle.close() }
        var s = stat()
        guard fstat(fd, &s) == 0, self == LocalFileStamp(s) else {
            throw LocalFileError("读取期间文件已变化，请重试", url)
        }
        let data = try handle.readToEnd() ?? Data()
        guard data.count == size, self == (try Self.at(url)) else {
            throw LocalFileError("读取期间文件已变化，请重试", url)
        }
        return data
    }
}

struct LocalFileError: LocalizedError {
    let errorDescription: String?
    init(_ reason: String, _ file: URL? = nil) {
        errorDescription = reason + (file.map { " · \($0.path)" } ?? "")
    }
}

enum LocalFileStore {
    typealias Row = [String: Any]
    // All WebBridge instances share one writer. File coordination also protects
    // against other macOS applications that participate in coordinated writes.
    static let queue = DispatchQueue(label: "7note.localFiles", qos: .userInitiated)
    private static let utf8BOM = Data([0xef, 0xbb, 0xbf])

    static func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    static func read(_ url: URL) throws -> Row? {
        guard let stamp = try LocalFileStamp.at(url) else { return nil }
        let bytes = try stamp.read(url)
        guard let text = String(data: bytes, encoding: .utf8) else {
            throw LocalFileError("无法读取 UTF-8 文档", url)
        }
        return ["filePath": url.path, "title": url.lastPathComponent, "content": text, "utf8BOM": bytes.starts(with: utf8BOM),
                "revision": digest(bytes), "fileIdentity": stamp.identity, "historyIdentity": stamp.historyIdentity]
    }

    static func save(_ request: Row, to url: URL, selectedInPanel: Bool = false,
                     onMove: ((ImageAssetStore) -> Void)? = nil,
                     beforeOrganize: ((Row) throws -> Void)? = nil) -> Row {
        let coordinator = NSFileCoordinator(filePresenter: nil)
        var coordinationError: NSError?
        var response: Row?
        coordinator.coordinate(writingItemAt: url, options: .forReplacing, error: &coordinationError) { target in
            do {
                guard target.standardizedFileURL == url.standardizedFileURL else {
                    throw LocalFileError("原文档已移动，请重新打开或另存为", url)
                }
                response = try write(request, to: url, selectedInPanel: selectedInPanel,
                                     onMove: onMove, beforeOrganize: beforeOrganize)
            } catch {
                response = ["saved": false, "error": error.localizedDescription]
            }
        }
        return response ?? ["saved": false, "error": coordinationError?.localizedDescription ?? "无法协调文件写入"]
    }

    private static func write(_ request: Row, to url: URL, selectedInPanel: Bool,
                              onMove: ((ImageAssetStore) -> Void)?, beforeOrganize: ((Row) throws -> Void)?) throws -> Row {
        guard let content = request["content"] as? String, url.isFileURL else {
            throw LocalFileError("保存参数不完整")
        }
        let selectingTarget = selectedInPanel || request["isSaveAsTarget"] as? Bool == true
        let expected = selectedInPanel ? "missing" : request["expectedRevision"] as? String
        let expectedID = selectedInPanel ? nil : request["fileIdentity"] as? String
        var preserveBOM = false
        // Require a new check after preparing any resources. A user-confirmed
        // overwrite only authorizes the exact revision they saw.
        func check() throws -> Row? {
            let stamp = try LocalFileStamp.at(url)
            if selectingTarget && LocalFileWatch.isOpen(url, identity: stamp?.identity) {
                throw LocalFileError("目标文档已在 7note 中打开，请选择其他保存位置", url)
            }
            guard let stamp else {
                if expected == "missing" { return nil }
                return ["saved": false, "missing": true, "filePath": url.path,
                        "error": "找不到原始文件，请另存为"]
            }
            guard stamp.regular, stamp.links == 1 else {
                throw LocalFileError("无法直接替换链接或非普通文件，请另存为", url)
            }
            guard var disk = try read(url) else { throw LocalFileError("原文档已移动，请重试", url) }
            if expected == nil || disk["revision"] as? String != expected ||
                (expectedID != nil && expectedID != disk["fileIdentity"] as? String) {
                disk["saved"] = false
                disk["conflict"] = true
                return disk
            }
            guard access(url.path, W_OK) == 0 else { throw LocalFileStamp.posixError(url) }
            preserveBOM = disk["utf8BOM"] as? Bool == true
            return nil
        }
        if let conflict = try check() { return conflict }
        let assets = try ImageAssetStore(document: url, request: request)
        var committed = false
        defer { if !committed { assets.rollback() } }
        let text = try assets.prepare(content)
        var bytes = Data(text.utf8)
        if preserveBOM && !bytes.starts(with: utf8BOM) { bytes.insert(contentsOf: utf8BOM, at: 0) }
        let staging = url.deletingLastPathComponent().appendingPathComponent(".7note-\(UUID().uuidString)")
        let staged = try LocalFileStamp.create(bytes, at: staging)
        func isStagedWrite(_ path: URL) -> Bool {
            guard let current = try? LocalFileStamp.at(path), current.identity == staged.identity else { return false }
            return (try? current.read(path)) == bytes
        }
        defer {
            if !committed, (try? LocalFileStamp.at(staging))?.identity == staged.identity { unlink(staging.path) }
        }
        if expected != "missing" {
            // Preserve the original permissions, ACL and xattrs. Reset mtime
            // because COPYFILE_STAT copies the old modification time too.
            guard copyfile(url.path, staging.path, nil, copyfile_flags_t(COPYFILE_METADATA | COPYFILE_NOFOLLOW)) == 0,
                  utimes(staging.path, nil) == 0 else { throw LocalFileStamp.posixError(url) }
        }
        try assets.verifyDestinations()
        if let conflict = try check() { return conflict }
        if let options = request["organize"] as? Row {
            guard !selectingTarget, let beforeOrganize else { throw LocalFileError("无法创建整理前版本") }
            try beforeOrganize(options)
            try assets.verifyDestinations()
            if let conflict = try check() { return conflict }
        }
        var displaced: LocalFileStamp?
        if expected == "missing" {
            guard renamex_np(staging.path, url.path, UInt32(RENAME_EXCL)) == 0 else {
                throw LocalFileStamp.posixError(url)
            }
        } else if renamex_np(staging.path, url.path, UInt32(RENAME_SWAP)) == 0 {
            // An uncoordinated editor could still write after our final check.
            // Verify the exact file displaced by this swap before removing it.
            committed = true
            displaced = try LocalFileStamp.at(staging)
            let old = try? read(staging)
            guard let old, old["revision"] as? String == expected,
                  expectedID == nil || old["fileIdentity"] as? String == expectedID else {
                // Another writer can change the same inode between our check and the rollback.
                if isStagedWrite(url), renamex_np(staging.path, url.path, UInt32(RENAME_SWAP)) == 0,
                   isStagedWrite(staging) {
                    committed = false
                    if let conflict = try check() { return conflict }
                    throw LocalFileError("提交期间文档已变化，请重试", url)
                }
                throw LocalFileError("提交期间文档已变化，另一份文件保留在", staging)
            }
        } else {
            // A plain rename could silently overwrite a concurrent edit or recreate a moved file.
            guard errno == ENOTSUP || errno == EINVAL else { throw LocalFileStamp.posixError(url) }
            throw LocalFileError("此位置不支持安全替换，原文件未覆盖，请另存为新文件", url)
        }
        committed = true // A later failure must never remove referenced images.
        guard var saved = try? read(url), saved["revision"] as? String == digest(bytes) else {
            if displaced != nil { throw LocalFileError("保存后校验失败，原文档保留在", staging) }
            throw LocalFileError("保存后的文件校验失败，请重新检查", url)
        }
        saved["saved"] = true
        if request["organize"] == nil && !assets.imagePaths.isEmpty { saved["imagePaths"] = assets.imagePaths }
        var warnings = [String]()
        if let displaced, (try? LocalFileStamp.at(staging)) != displaced || unlink(staging.path) != 0 {
            warnings.append("已保存，原文档保留在 · \(staging.path)")
        }
        if assets.hasMoves {
            if let onMove { onMove(assets) }
            else { warnings.append("无法核对图片引用，已保留原图") }
        }
        if !warnings.isEmpty { saved["warning"] = warnings.joined(separator: "\n") }
        return saved
    }
}

/// Watch both file and parent. A rename-over invalidates the original file
/// descriptor, and an absent file needs its parent to notice re-creation.
final class LocalFileWatch {
    private static let lock = NSLock()
    private static var openByWindow: [UUID: Set<String>] = [:]
    private let id = UUID()
    private var stamps: [String: LocalFileStamp] = [:]
    private var paths = Set<String>()
    private var sources: [String: DispatchSourceFileSystemObject] = [:]
    private var pending: DispatchWorkItem?
    private var written = Set<String>()
    var onChange: (([String]) -> Void)?

    static func isOpen(_ url: URL, identity: String?) -> Bool {
        lock.lock()
        let open = openByWindow.values.flatMap { $0 }
        lock.unlock()
        let resolved = url.resolvingSymlinksInPath().standardizedFileURL
        return open.contains { path in
            let file = URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL
            if file == resolved { return true }
            return identity != nil && (try? LocalFileStamp.at(file))?.identity == identity
        }
    }

    func update(_ files: [String], enabled: Bool) {
        Self.lock.lock()
        Self.openByWindow[id] = Set(files)
        Self.lock.unlock()
        let previous = paths
        paths = enabled ? Set(files) : []
        refresh(excluding: paths.subtracting(previous))
    }

    private func refresh(excluding newPaths: Set<String> = []) {
        let all = paths.union(paths.map { ($0 as NSString).deletingLastPathComponent })
        var changed = [String]()
        for path in sources.keys where !all.contains(path) {
            sources.removeValue(forKey: path)?.cancel()
        }
        var next = [String: LocalFileStamp]()
        for path in all {
            let stamp = try? LocalFileStamp.at(URL(fileURLWithPath: path))
            next[path] = stamp
            if paths.contains(path), !newPaths.contains(path), written.contains(path) || stamps[path] != stamp {
                changed.append(path)
            }
            if stamps[path]?.identity != stamp?.identity { sources.removeValue(forKey: path)?.cancel() }
            guard sources[path] == nil, stamp != nil else { continue }
            let fd = open(path, O_EVTONLY | O_CLOEXEC | O_NOFOLLOW)
            guard fd >= 0 else { continue }
            let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd,
                eventMask: [.write, .extend, .attrib, .rename, .delete, .revoke, .link], queue: .main)
            source.setCancelHandler { close(fd) }
            source.setEventHandler { [weak self] in
                guard let self else { return }
                // Coarse-timestamp volumes can report unchanged metadata for
                // distinct writes of the same length. Still recheck the bytes.
                if self.paths.contains(path), self.sources[path]?.data.contains(.write) == true {
                    self.written.insert(path)
                }
                guard self.pending == nil else { return }
                let work = DispatchWorkItem { [weak self] in
                    self?.pending = nil
                    self?.refresh()
                }
                self.pending = work
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(100), execute: work)
            }
            sources[path] = source
            source.resume()
        }
        stamps = next
        written.removeAll()
        if !changed.isEmpty { onChange?(changed) }
    }

    deinit {
        Self.lock.lock()
        Self.openByWindow.removeValue(forKey: id)
        Self.lock.unlock()
        pending?.cancel()
        sources.values.forEach { $0.cancel() }
    }
}
