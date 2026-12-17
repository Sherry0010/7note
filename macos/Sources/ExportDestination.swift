import Foundation

/// Reserve the path when the save panel closes, before any rendering or image I/O.
final class ExportDestination {
    private static let lock = NSLock()
    private static var active = Set<String>()
    private var key: String?
    private let selectedFolder: URL
    private let url: URL
    private let folderID: String
    private let original: LocalFileStamp?

    init(_ url: URL) throws {
        selectedFolder = url.deletingLastPathComponent()
        let parent = selectedFolder.resolvingSymlinksInPath()
        guard url.isFileURL, let folder = try LocalFileStamp.at(parent), folder.directory else {
            throw LocalFileError("导出目录不存在", url)
        }
        self.url = parent.appendingPathComponent(url.lastPathComponent)
        folderID = folder.identity
        original = try LocalFileStamp.at(self.url)
        if let original, !original.regular || original.links != 1 {
            throw LocalFileError("无法替换链接或非普通文件，请另选导出位置", url)
        }
        let sensitive = try? parent.resourceValues(forKeys: [.volumeSupportsCaseSensitiveNamesKey]).volumeSupportsCaseSensitiveNames
        let name = url.lastPathComponent
        let id = folderID + "/" + (sensitive == true ? name : name.lowercased())
        guard Self.lock.withLock({ Self.active.insert(id).inserted }) else {
            throw LocalFileError("该文件正在导出，请稍后重试", url)
        }
        key = id
    }

    func release() {
        Self.lock.withLock {
            if let key { Self.active.remove(key) }
            key = nil
        }
    }

    deinit { release() }

    private func verifyTarget() throws {
        let folder = selectedFolder.resolvingSymlinksInPath()
        guard Self.lock.withLock({ key != nil }),
              folder == url.deletingLastPathComponent(),
              try LocalFileStamp.at(folder)?.identity == folderID,
              try LocalFileStamp.at(url) == original else {
            throw LocalFileError("导出期间目标已变化，请确认后重试", url)
        }
    }

    func write(_ bytes: Data) throws {
        try verifyTarget()
        let parent = url.deletingLastPathComponent()
        let staged = parent.appendingPathComponent(".7note-\(UUID().uuidString)")
        let stamp = try LocalFileStamp.create(bytes, at: staged)
        defer {
            if (try? LocalFileStamp.at(staged))?.identity == stamp.identity { unlink(staged.path) }
        }
        // Keep the slow rendering and staging outside the coordinated replacement.
        var coordinationError: NSError?
        var result: Result<Void, Error>?
        NSFileCoordinator().coordinate(writingItemAt: url, options: .forReplacing, error: &coordinationError) { target in
            result = Result {
                guard target.standardizedFileURL == url.standardizedFileURL, try LocalFileStamp.at(staged) == stamp else {
                    throw LocalFileError("导出期间目标已变化，请确认后重试", url)
                }
                try verifyTarget()
                let status = original == nil ? renamex_np(staged.path, url.path, UInt32(RENAME_EXCL))
                                             : rename(staged.path, url.path)
                guard status == 0 else { throw LocalFileStamp.posixError(url) }
            }
        }
        if let coordinationError { throw coordinationError }
        guard let result else { throw LocalFileError("无法协调导出文件写入", url) }
        try result.get()
    }
}
