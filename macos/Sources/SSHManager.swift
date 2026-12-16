import CryptoKit
import Foundation
import Security
import WebKit

struct SSHHostProfile: Codable {
    var id: String
    var alias: String
    var hostName: String
    var user: String
    var port: Int
    var identityFile: String?
    var proxyJump: String?
    var defaultPath: String
    var pinnedDirs: [String]
    var source: String // "ssh_config" | "custom"
    var hasKeychainPassword: Bool?
}

struct SSHDirEntry {
    let name: String
    let path: String
    let isDir: Bool
    let mtime: Int
}

/// Manages OpenSSH ControlMaster multiplexed connections, ~/.ssh/config discovery,
/// custom host profiles, macOS Keychain passwords (via ephemeral SSH_ASKPASS),
/// remote directory browsing, conflict-safe atomic writes, and cached remote images.
final class SSHManager {
    static let shared = SSHManager()

    private let lock = NSLock()
    private let configStoreURL: URL
    private let images = NSCache<NSString, CachedImage>()
    private let revisions = NSCache<NSString, CheckedRevision>()
    private let connectionLock = NSLock()
    private final class HostGate {
        let lock = NSLock()
        var manualDisconnect = false
    }
    private var hostGates: [String: HostGate] = [:]
    private let keychainService = "com.youngzhi.7note.ssh"

    private struct StoredMeta: Codable {
        var customHosts: [SSHHostProfile] = []
        var overrides: [String: HostOverride] = [:]
    }

    private struct HostOverride: Codable {
        var defaultPath: String?
        var pinnedDirs: [String]?
    }

    private init() {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let dir = appSupport.appendingPathComponent("7note", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        self.configStoreURL = dir.appendingPathComponent("ssh_hosts.json")

        images.totalCostLimit = 50 * 1024 * 1024
        revisions.countLimit = 1000
    }

    // MARK: - Host List & Persistence

    private func loadStoredMeta() -> StoredMeta {
        guard let data = try? Data(contentsOf: configStoreURL),
              let meta = try? JSONDecoder().decode(StoredMeta.self, from: data) else {
            return StoredMeta()
        }
        return meta
    }

    private func saveStoredMeta(_ meta: StoredMeta) {
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        if let data = try? enc.encode(meta) {
            try? data.write(to: configStoreURL, options: .atomic)
        }
    }

    func listHosts() -> [[String: Any]] {
        lock.lock()
        let meta = loadStoredMeta()
        lock.unlock()

        var combined: [SSHHostProfile] = []
        let parsed = parseSSHConfig()
        for var h in parsed {
            if let ov = meta.overrides[h.id] {
                if let dp = ov.defaultPath, !dp.isEmpty { h.defaultPath = dp }
                if let pins = ov.pinnedDirs { h.pinnedDirs = pins }
            }
            h.hasKeychainPassword = loadKeychainPassword(hostId: h.id) != nil
            combined.append(h)
        }

        for var c in meta.customHosts {
            c.hasKeychainPassword = loadKeychainPassword(hostId: c.id) != nil
            combined.append(c)
        }

        return combined.map { h in
            [
                "id": h.id,
                "alias": h.alias,
                "hostName": h.hostName,
                "user": h.user,
                "port": h.port,
                "identityFile": h.identityFile ?? "",
                "proxyJump": h.proxyJump ?? "",
                "defaultPath": h.defaultPath,
                "pinnedDirs": h.pinnedDirs,
                "source": h.source,
                "hasKeychainPassword": h.hasKeychainPassword ?? false,
                "connected": isConnected(hostId: h.id),
            ]
        }
    }

    func findHost(id: String) -> SSHHostProfile? {
        lock.lock()
        let meta = loadStoredMeta()
        lock.unlock()

        if let c = meta.customHosts.first(where: { $0.id == id }) {
            return c
        }
        if var p = parseSSHConfig().first(where: { $0.id == id }) {
            if let ov = meta.overrides[p.id] {
                if let dp = ov.defaultPath, !dp.isEmpty { p.defaultPath = dp }
                if let pins = ov.pinnedDirs { p.pinnedDirs = pins }
            }
            return p
        }
        return nil
    }

    func saveCustomHost(_ dict: [String: Any]) -> SSHHostProfile {
        let rawId = (dict["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = (rawId != nil && !rawId!.isEmpty) ? rawId! : "custom_\(UUID().uuidString.prefix(8))"
        let alias = ((dict["alias"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let hostName = ((dict["hostName"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let user = ((dict["user"] as? String) ?? NSUserName()).trimmingCharacters(in: .whitespacesAndNewlines)
        let port = (dict["port"] as? Int) ?? Int((dict["port"] as? String) ?? "") ?? 22
        let identityFile = ((dict["identityFile"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let proxyJump = ((dict["proxyJump"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let defaultPathRaw = ((dict["defaultPath"] as? String) ?? "~").trimmingCharacters(in: .whitespacesAndNewlines)
        let defaultPath = defaultPathRaw.isEmpty ? "~" : defaultPathRaw

        let profile = SSHHostProfile(
            id: id,
            alias: alias.isEmpty ? hostName : alias,
            hostName: hostName,
            user: user.isEmpty ? NSUserName() : user,
            port: port > 0 ? port : 22,
            identityFile: identityFile.isEmpty ? nil : identityFile,
            proxyJump: proxyJump.isEmpty ? nil : proxyJump,
            defaultPath: defaultPath,
            pinnedDirs: [defaultPath],
            source: "custom",
            hasKeychainPassword: nil
        )

        lock.lock()
        var meta = loadStoredMeta()
        if let idx = meta.customHosts.firstIndex(where: { $0.id == id }) {
            var updated = profile
            updated.pinnedDirs = meta.customHosts[idx].pinnedDirs
            meta.customHosts[idx] = updated
        } else {
            meta.customHosts.append(profile)
        }
        saveStoredMeta(meta)
        lock.unlock()

        if let password = dict["password"] as? String, !password.isEmpty {
            saveKeychainPassword(hostId: id, password: password)
        }
        return profile
    }

    func removeCustomHost(id: String) {
        disconnect(hostId: id)
        deleteKeychainPassword(hostId: id)
        lock.lock()
        var meta = loadStoredMeta()
        meta.customHosts.removeAll { $0.id == id }
        meta.overrides.removeValue(forKey: id)
        saveStoredMeta(meta)
        lock.unlock()
    }

    func togglePinnedDir(hostId: String, dirPath: String) -> [String] {
        lock.lock()
        defer { lock.unlock() }
        var meta = loadStoredMeta()
        if let idx = meta.customHosts.firstIndex(where: { $0.id == hostId }) {
            var pins = meta.customHosts[idx].pinnedDirs
            if let existing = pins.firstIndex(of: dirPath) {
                pins.remove(at: existing)
            } else {
                pins.append(dirPath)
            }
            meta.customHosts[idx].pinnedDirs = pins
            saveStoredMeta(meta)
            return pins
        } else {
            var ov = meta.overrides[hostId] ?? HostOverride()
            var pins = ov.pinnedDirs ?? ["~"]
            if let existing = pins.firstIndex(of: dirPath) {
                pins.remove(at: existing)
            } else {
                pins.append(dirPath)
            }
            ov.pinnedDirs = pins
            meta.overrides[hostId] = ov
            saveStoredMeta(meta)
            return pins
        }
    }

    // MARK: - ~/.ssh/config Parser

    private func parseSSHConfig() -> [SSHHostProfile] {
        let cfgURL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".ssh/config")
        guard let raw = try? String(contentsOf: cfgURL, encoding: .utf8) else { return [] }

        var results: [SSHHostProfile] = []
        var currentAliases: [String] = []
        var hostName: String?
        var user: String?
        var port: Int?
        var identityFile: String?
        var proxyJump: String?

        func flush() {
            for alias in currentAliases {
                if alias.contains("*") || alias.contains("?") || alias.hasPrefix("!") { continue }
                let id = "cfg_\(alias)"
                if results.contains(where: { $0.id == id }) { continue }
                results.append(SSHHostProfile(
                    id: id,
                    alias: alias,
                    hostName: hostName ?? alias,
                    user: user ?? "",
                    port: port ?? 22,
                    identityFile: identityFile,
                    proxyJump: proxyJump,
                    defaultPath: "~",
                    pinnedDirs: ["~"],
                    source: "ssh_config",
                    hasKeychainPassword: nil
                ))
            }
        }

        for rawLine in raw.components(separatedBy: .newlines) {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            if line.isEmpty || line.hasPrefix("#") { continue }
            let parts = line.split(maxSplits: 1, whereSeparator: { $0 == " " || $0 == "\t" || $0 == "=" })
            guard parts.count == 2 else { continue }
            let key = parts[0].lowercased()
            let val = parts[1].trimmingCharacters(in: .whitespaces)
            switch key {
            case "host":
                flush()
                currentAliases = val.split(whereSeparator: { $0 == " " || $0 == "\t" }).map(String.init)
                hostName = nil; user = nil; port = nil; identityFile = nil; proxyJump = nil
            case "hostname":
                hostName = val
            case "user":
                user = val
            case "port":
                port = Int(val)
            case "identityfile":
                identityFile = val
            case "proxyjump":
                proxyJump = val
            default:
                break
            }
        }
        flush()
        return results
    }

    // MARK: - Keychain Password Management

    func saveKeychainPassword(hostId: String, password: String) {
        guard let data = password.data(using: .utf8) else { return }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: hostId,
        ]
        SecItemDelete(query as CFDictionary)
        var addQuery = query
        addQuery[kSecValueData as String] = data
        SecItemAdd(addQuery as CFDictionary, nil)
    }

    func loadKeychainPassword(hostId: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: hostId,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    func deleteKeychainPassword(hostId: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: hostId,
        ]
        SecItemDelete(query as CFDictionary)
    }

    // MARK: - ControlMaster Connection Pool

    private func gate(for hostId: String) -> HostGate {
        connectionLock.lock()
        defer { connectionLock.unlock() }
        if let existing = hostGates[hostId] { return existing }
        let value = HostGate()
        hostGates[hostId] = value
        return value
    }

    private func socketPath(for hostId: String) -> String {
        let digest = SHA256.hash(data: Data(hostId.utf8))
        let short = digest.prefix(8).map { String(format: "%02x", $0) }.joined()
        return "/tmp/7n_ssh_\(short)"
    }

    private func targetSpec(for host: SSHHostProfile) -> (args: [String], destination: String) {
        if host.source == "ssh_config" {
            return ([], host.alias)
        }
        var args: [String] = ["-p", String(host.port)]
        if let key = host.identityFile, !key.isEmpty {
            let expanded = (key as NSString).expandingTildeInPath
            args.append(contentsOf: ["-i", expanded])
        }
        if let jump = host.proxyJump, !jump.isEmpty {
            args.append(contentsOf: ["-J", jump])
        }
        let dest = host.user.isEmpty ? host.hostName : "\(host.user)@\(host.hostName)"
        return (args, dest)
    }

    func isConnected(hostId: String) -> Bool {
        let sock = socketPath(for: hostId)
        guard FileManager.default.fileExists(atPath: sock) else { return false }
        let res = runProcess(
            executable: "/usr/bin/ssh",
            arguments: ["-O", "check", "-o", "ControlPath=\(sock)", "placeholder"],
            timeout: 3
        )
        return res.exitCode == 0
    }

    func connect(hostId: String, password: String? = nil, saveToKeychain: Bool = false,
                 automatic: Bool = false) -> [String: Any] {
        // A timer and a user-initiated connect from another window can overlap.
        let state = gate(for: hostId)
        state.lock.lock()
        defer { state.lock.unlock() }
        if automatic && state.manualDisconnect {
            return ["connected": false, "manualDisconnect": true]
        }
        state.manualDisconnect = false
        guard let host = findHost(id: hostId) else {
            return ["connected": false, "error": "未找到该 SSH 主机配置"]
        }

        if isConnected(hostId: hostId), let home = resolveHome(hostId: hostId) {
            return ["connected": true, "homeDir": home]
        }

        let sock = socketPath(for: hostId)
        closeSocket(hostId)

        let effectivePassword = (password?.isEmpty == false) ? password : loadKeychainPassword(hostId: hostId)
        let (hostArgs, destination) = targetSpec(for: host)

        var args: [String] = [
            "-M", "-N", "-f",
            "-o", "ControlMaster=yes",
            "-o", "ControlPath=\(sock)",
            "-o", "ControlPersist=10m",
            "-o", "ServerAliveInterval=30",
            "-o", "ServerAliveCountMax=3",
            "-o", "ConnectTimeout=10",
            "-o", "StrictHostKeyChecking=accept-new",
            "-o", "NumberOfPasswordPrompts=1",
        ]

        var env = ProcessInfo.processInfo.environment
        var askPassURL: URL?

        if let pw = effectivePassword, !pw.isEmpty {
            let scriptURL = FileManager.default.temporaryDirectory.appendingPathComponent("7n_ask_\(UUID().uuidString).sh")
            let script = "#!/bin/sh\nprintf '%s\\n' \"$SEVENNOTE_SSH_PW\"\n"
            try? script.write(to: scriptURL, atomically: true, encoding: .utf8)
            try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: scriptURL.path)
            askPassURL = scriptURL
            env["SSH_ASKPASS"] = scriptURL.path
            env["SSH_ASKPASS_REQUIRE"] = "force"
            env["DISPLAY"] = env["DISPLAY"] ?? ":0"
            env["SEVENNOTE_SSH_PW"] = pw
        } else {
            args.append(contentsOf: ["-o", "BatchMode=yes"])
        }

        args.append(contentsOf: hostArgs)
        args.append(destination)

        let res = runProcess(executable: "/usr/bin/ssh", arguments: args, environment: env, timeout: 15)
        if let u = askPassURL {
            try? FileManager.default.removeItem(at: u)
        }

        if res.exitCode == 0 {
            guard let home = resolveHome(hostId: hostId) else {
                closeSocket(hostId)
                return ["connected": false, "error": "SSH 通道未响应"]
            }
            if let pw = password, !pw.isEmpty, saveToKeychain {
                saveKeychainPassword(hostId: hostId, password: pw)
            }
            return ["connected": true, "homeDir": home]
        }

        let errStr = res.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = errStr.lowercased()
        let needsPw = lower.contains("permission denied") || lower.contains("authentication") || lower.contains("passphrase")
        return [
            "connected": false,
            "needsPassword": needsPw,
            "error": errStr.isEmpty ? "SSH 连接失败（退出码 \(res.exitCode)）" : errStr,
        ]
    }

    func disconnect(hostId: String) {
        let state = gate(for: hostId)
        state.lock.lock()
        defer { state.lock.unlock() }
        state.manualDisconnect = true
        closeSocket(hostId)
    }

    private func closeSocket(_ hostId: String) {
        let sock = socketPath(for: hostId)
        guard FileManager.default.fileExists(atPath: sock) else { return }
        _ = runProcess(
            executable: "/usr/bin/ssh",
            arguments: ["-O", "exit", "-o", "ControlPath=\(sock)", "placeholder"],
            timeout: 3
        )
        try? FileManager.default.removeItem(atPath: sock)
    }

    func disconnectAll() {
        let tmp = URL(fileURLWithPath: "/tmp")
        guard let items = try? FileManager.default.contentsOfDirectory(atPath: tmp.path) else { return }
        for item in items where item.hasPrefix("7n_ssh_") {
            let sock = tmp.appendingPathComponent(item).path
            _ = runProcess(executable: "/usr/bin/ssh", arguments: ["-O", "exit", "-o", "ControlPath=\(sock)", "placeholder"], timeout: 2)
            try? FileManager.default.removeItem(atPath: sock)
        }
    }

    // MARK: - Remote Shell Execution over Multiplexed Socket

    /// A local ControlMaster may still exist after its network link has failed.
    func health(hostId: String) -> [String: Bool] {
        let state = gate(for: hostId)
        state.lock.lock()
        defer { state.lock.unlock() }
        if state.manualDisconnect { return ["connected": false, "manualDisconnect": true] }
        let res = runRemoteCommand(hostId: hostId, remoteShell: "printf 7note-ok", timeout: 5)
        return ["connected": res.exitCode == 0 && res.stdout.hasSuffix("7note-ok")]
    }

    private func runRemoteCommand(
        hostId: String,
        remoteShell: String,
        stdinData: Data? = nil,
        timeout: TimeInterval = 12
    ) -> ProcessResult {
        let sock = socketPath(for: hostId)
        guard FileManager.default.fileExists(atPath: sock) else {
            return ProcessResult(exitCode: 255, stdoutData: Data(), stderr: "未连接到远程主机")
        }
        return runProcess(
            executable: "/usr/bin/ssh",
            arguments: [
                "-o", "ControlPath=\(sock)",
                "-o", "ControlMaster=no",
                "-o", "ProxyCommand=false",
                "-o", "BatchMode=yes",
                "-o", "ConnectTimeout=8",
                "placeholder",
                remoteShell,
            ],
            stdinData: stdinData,
            timeout: timeout
        )
    }

    private func shQuote(_ s: String) -> String {
        "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    private struct RemoteError: LocalizedError {
        let message: String
        let disconnected: Bool
        var errorDescription: String? { message }
    }

    // Only trusted, built-in scripts go on the command line. All document bytes
    // and user-supplied paths travel as JSON via stdin.
    func runRemoteJSON(hostId: String, script: String, payload: [String: Any],
                       timeout: TimeInterval) throws -> [String: Any] {
        let input = try JSONSerialization.data(withJSONObject: payload)
        let res = runRemoteCommand(hostId: hostId, remoteShell: "python3 -I -B -X utf8 -c \(shQuote(script))",
                                   stdinData: input, timeout: timeout)
        guard res.exitCode == 0 else {
            let message = res.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
            throw RemoteError(message: message.isEmpty ? "远程执行失败（\(res.exitCode)）" : message,
                              disconnected: res.exitCode == 255)
        }
        guard let result = try? JSONSerialization.jsonObject(with: res.stdoutData) as? [String: Any] else {
            throw RemoteError(message: "无法解析服务器响应，请检查远程 Python 3 环境", disconnected: false)
        }
        return result
    }

    func resolveHome(hostId: String) -> String? {
        let res = runRemoteCommand(hostId: hostId, remoteShell: "printf '%s' \"$HOME\"", timeout: 6)
        guard res.exitCode == 0 else { return nil }
        let out = res.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        return out.isEmpty ? nil : out
    }

    /// Lists only subdirectories and Markdown files (.md/.markdown/.mdown/.mkd) in remotePath.
    func listDirectory(hostId: String, remotePath: String) -> [String: Any] {
        let rawPath = remotePath.isEmpty ? "~" : remotePath
        let expandedExpr: String
        if rawPath == "~" {
            expandedExpr = "\"$HOME\""
        } else if rawPath.hasPrefix("~/") {
            let sub = String(rawPath.dropFirst(2))
            expandedExpr = "\"$HOME\"/\(shQuote(sub))"
        } else {
            expandedExpr = shQuote(rawPath)
        }

        let cmd = """
        DIR=\(expandedExpr)
        if [ ! -d "$DIR" ]; then echo "__ERR__NOT_DIR"; exit 1; fi
        REALDIR=$(cd "$DIR" 2>/dev/null && pwd)
        printf '__DIR__\\t%s\\n' "$REALDIR"
        for f in "$REALDIR"/*; do
          [ -e "$f" ] || continue
          name="${f##*/}"
          case "$name" in
            node_modules|__pycache__|.git|.venv|venv|dist|build) continue ;;
          esac
          if [ -d "$f" ]; then
            printf 'D\\t%s\\t%s\\t0\\n' "$name" "$f"
          elif [ -f "$f" ]; then
            case "$name" in
              *.md|*.markdown|*.mdown|*.mkd|*.MD)
                mt=$(stat -c %Y -- "$f" 2>/dev/null || stat -f %m -- "$f" 2>/dev/null || echo 0)
                printf 'F\\t%s\\t%s\\t%s\\n' "$name" "$f" "$mt"
                ;;
            esac
          fi
        done
        """

        let res = runRemoteCommand(hostId: hostId, remoteShell: cmd, timeout: 10)
        guard res.exitCode == 0 else {
            return ["ok": false, "error": res.stderr.isEmpty ? "无法读取远程目录" : res.stderr]
        }

        var resolvedDir = rawPath
        var dirs: [[String: Any]] = []
        var files: [[String: Any]] = []

        for line in res.stdout.components(separatedBy: .newlines) where !line.isEmpty {
            let cols = line.components(separatedBy: "\t")
            if cols.count >= 2 && cols[0] == "__DIR__" {
                resolvedDir = cols[1]
            } else if cols.count >= 4 {
                let kind = cols[0]
                let name = cols[1]
                let path = cols[2]
                let mtime = Int(cols[3]) ?? 0
                let item: [String: Any] = [
                    "name": name,
                    "path": path,
                    "isDir": kind == "D",
                    "mtime": mtime,
                ]
                if kind == "D" { dirs.append(item) } else { files.append(item) }
            }
        }

        dirs.sort { (($0["name"] as? String) ?? "").localizedStandardCompare(($1["name"] as? String) ?? "") == .orderedAscending }
        files.sort { (($0["name"] as? String) ?? "").localizedStandardCompare(($1["name"] as? String) ?? "") == .orderedAscending }

        return [
            "ok": true,
            "path": resolvedDir,
            "entries": dirs + files,
        ]
    }

    // Use the exact bytes read to establish the editor's baseline. Second-level
    // modification times are only for display and older clients.
    private static let fileScript = #"""
    import fcntl, hashlib, json, os, stat, sys, tempfile
    request = json.load(sys.stdin.buffer)

    def stamp(s):
        return (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)

    def digest(f):
        h = hashlib.sha256()
        for block in iter(lambda: f.read(256 * 1024), b''):
            h.update(block)
        return h.hexdigest()

    def regular(s):
        if not stat.S_ISREG(s.st_mode):
            raise ValueError('路径不是普通文件')

    def read(path, body=False, image=False):
        try:
            s = os.stat(path)
            regular(s)
            result = dict(mtime=int(s.st_mtime))
            identity = '-'.join(map(str, stamp(s)))
            if image:
                result['revision'] = identity
                return result
            if request['op'] == 'check':
                cached = request.get('known', {}).get(path)
                if cached and cached[0] == identity:
                    return dict(result, revision=cached[1])
                result['identity'] = identity
            with open(path, 'rb') as f:
                if body:
                    data = f.read()
                    result.update(content=data.decode('utf-8'), revision=hashlib.sha256(data).hexdigest())
                else:
                    result['revision'] = digest(f)
            if stamp(os.stat(path)) != stamp(s):
                raise ValueError('读取期间文件已变化，请重试')
            return result
        except FileNotFoundError:
            return dict(missing=True, mtime=-1, error='远程文件不存在或已移动')
        except (ValueError, OSError) as exc:
            return dict(error=str(exc))

    def restore_permissions(src, dest, s):
        old = os.fstat(dest)
        if (s.st_uid, s.st_gid) != (old.st_uid, old.st_gid):
            os.fchown(dest, s.st_uid, s.st_gid)
        os.fchmod(dest, stat.S_IMODE(s.st_mode))
        # POSIX ACLs live in extended attributes on Linux. Also remove an ACL
        # inherited from the destination directory if the original had none.
        if hasattr(os, 'listxattr'):
            source = set(os.listxattr(src))
            for name in set(os.listxattr(dest)) - source:
                os.removexattr(dest, name)
            for name in source:
                data = os.getxattr(src, name)
                if name not in os.listxattr(dest) or os.getxattr(dest, name) != data:
                    os.setxattr(dest, name, data)
        current = os.fstat(dest)
        if (s.st_mode, s.st_uid, s.st_gid) != (current.st_mode, current.st_uid, current.st_gid):
            raise ValueError('无法保留原文件的权限、所有者或所属组')

    def write(path):
        before = os.lstat(path)
        if stat.S_ISLNK(before.st_mode):
            raise ValueError('无法直接覆盖符号链接，请打开目标文件')
        regular(before)
        with os.fdopen(os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as src:
            fd = src.fileno()
            regular(os.fstat(fd))
            # Serialise simultaneous 7note writes, and check the path again
            # after locking in case another client replaced this inode.
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            s = os.fstat(fd)
            if s.st_nlink != 1:
                raise ValueError('文件有多个硬链接，已停止覆盖')
            if not os.access(path, os.W_OK):
                raise PermissionError('远程文件没有写权限')
            current = digest(src)
            revision = request.get('expectedRevision')
            expected = request.get('expectedMtime')
            if (revision is not None and current != revision) or (
                revision is None and not request.get('force') and expected and int(s.st_mtime) != expected
            ):
                return dict(saved=False, conflict=True, revision=current, remoteMtime=int(s.st_mtime))
            raw = request['content'].encode('utf-8')
            new_revision = hashlib.sha256(raw).hexdigest()
            out, tmp = tempfile.mkstemp(prefix='.7note-', dir=os.path.dirname(path))
            try:
                with os.fdopen(out, 'wb') as f:
                    f.write(raw)
                    f.flush()
                    restore_permissions(fd, out, s)
                    os.fsync(out)
                    written = os.fstat(out)
                if stamp(os.lstat(path)) != stamp(s):
                    other = read(path)
                    if 'error' in other:
                        return dict(saved=False, **other)
                    return dict(saved=False, conflict=True, revision=other['revision'], remoteMtime=other['mtime'])
                os.replace(tmp, path)
                tmp = None
                final = os.lstat(path)
                if (written.st_ino, written.st_uid, written.st_gid, written.st_mode) != (
                    final.st_ino, final.st_uid, final.st_gid, final.st_mode
                ):
                    raise ValueError('替换后文件发生变化，请重新检查远程文件')
                return dict(saved=True, revision=new_revision, mtime=int(written.st_mtime))
            finally:
                if tmp:
                    os.unlink(tmp)

    op = request['op']
    if op == 'check':
        result = dict(ok=True, files={p: read(p) for p in request['paths']},
                      images={p: read(p, image=True) for p in request['images']})
    elif op == 'write':
        try:
            result = write(request['path'])
        except FileNotFoundError:
            result = dict(saved=False, missing=True, error='远程文件不存在或已移动，已停止保存')
        except (ValueError, OSError) as exc:
            result = dict(saved=False, error=str(exc))
    else:
        result = read(request['path'], body=op == 'read')
        result['ok'] = 'error' not in result
    print(json.dumps(result, ensure_ascii=False))
    """#

    private func fileCommand(hostId: String, _ request: [String: Any]) -> [String: Any] {
        do {
            return try runRemoteJSON(hostId: hostId, script: Self.fileScript, payload: request, timeout: 15)
        } catch {
            return ["ok": false, "saved": false, "error": error.localizedDescription,
                    "disconnected": (error as? RemoteError)?.disconnected ?? false]
        }
    }

    private final class CheckedRevision {
        let verified = ProcessInfo.processInfo.systemUptime
        let pair: [String]
        init(identity: String, revision: String) {
            pair = [identity, revision]
        }
    }

    // During normal polling hash changed files only. Re-check all bytes at
    // least every 30s, and unconditionally on open, save and reload.
    func checkFiles(hostId: String, paths: [String], images: [String]) -> [String: Any] {
        func key(_ path: String) -> NSString { "\(hostId)\u{0}\(path)" as NSString }
        let now = ProcessInfo.processInfo.systemUptime
        var known: [String: [String]] = [:]
        for path in paths {
            if let cached = revisions.object(forKey: key(path)), now - cached.verified < 30 {
                known[path] = cached.pair
            }
        }
        let result = fileCommand(hostId: hostId, ["op": "check", "paths": paths, "images": images, "known": known])
        if let files = result["files"] as? [String: [String: Any]] {
            for (path, file) in files {
                if let identity = file["identity"] as? String, let revision = file["revision"] as? String {
                    revisions.setObject(CheckedRevision(identity: identity, revision: revision), forKey: key(path))
                } else if file["error"] != nil {
                    revisions.removeObject(forKey: key(path))
                }
            }
        }
        return result
    }

    func readRemoteFile(hostId: String, remotePath: String) -> [String: Any] {
        var result = fileCommand(hostId: hostId, ["op": "read", "path": remotePath])
        result["title"] = URL(fileURLWithPath: remotePath).lastPathComponent
        result["remotePath"] = remotePath
        return result
    }

    func statRemoteFile(hostId: String, remotePath: String) -> [String: Any] {
        fileCommand(hostId: hostId, ["op": "stat", "path": remotePath])
    }

    func writeRemoteFile(hostId: String, remotePath: String, content: String,
                         expectedMtime: Int?, force: Bool, expectedRevision: String? = nil) -> [String: Any] {
        var payload: [String: Any] = ["op": "write", "path": remotePath, "content": content, "force": force]
        payload["expectedMtime"] = expectedMtime
        payload["expectedRevision"] = expectedRevision
        return fileCommand(hostId: hostId, payload)
    }

    func createRemoteFile(hostId: String, dirPath: String, fileName: String) -> [String: Any] {
        let cleanName = fileName.hasSuffix(".md") ? fileName : "\(fileName).md"
        let fullPath = (dirPath as NSString).appendingPathComponent(cleanName)
        let q = shQuote(fullPath)
        let cmd = """
        p=\(q)
        if [ -e "$p" ]; then echo "__EXISTS__"; exit 2; fi
        : > "$p" && (stat -c %Y -- "$p" 2>/dev/null || stat -f %m -- "$p" 2>/dev/null || echo 0)
        """
        let res = runRemoteCommand(hostId: hostId, remoteShell: cmd, timeout: 8)
        if res.exitCode == 2 {
            return ["ok": false, "error": "同名文件已存在"]
        }
        guard res.exitCode == 0 else {
            return ["ok": false, "error": res.stderr.isEmpty ? "无法创建远程文件" : res.stderr]
        }
        let mtime = Int(res.stdout.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
        return ["ok": true, "remotePath": fullPath, "title": cleanName, "mtime": mtime]
    }

    // MARK: - Remote images

    private final class CachedImage {
        let revision: String
        let data: Data
        init(revision: String, data: Data) {
            self.revision = revision
            self.data = data
        }
    }

    // A cache hit transfers just the revision line. Revalidate even on export
    // and on reopen when no editor watcher has been running.
    private static let imageScript = #"""
    import json, os, shutil, stat, sys
    p = json.load(sys.stdin.buffer)
    def stamp(s):
        return (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
    with os.fdopen(os.open(p['path'], os.O_RDONLY | os.O_NONBLOCK), 'rb') as f:
        s = os.fstat(f.fileno())
        if not stat.S_ISREG(s.st_mode) or not s.st_size:
            sys.exit(1)
        revision = '-'.join(map(str, stamp(s)))
        sys.stdout.buffer.write((revision + '\n').encode('ascii'))
        if p.get('cached') != revision:
            shutil.copyfileobj(f, sys.stdout.buffer)
        if stamp(os.stat(p['path'])) != stamp(s):
            sys.exit(1)
    """#

    func fetchRemoteImageData(hostId: String, remotePath: String) -> (data: Data, ext: String)? {
        let ext = URL(fileURLWithPath: remotePath).pathExtension.lowercased()
        guard ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"].contains(ext) else { return nil }

        let key = "\(hostId)\u{0}\(remotePath)" as NSString
        let cached = images.object(forKey: key)
        let payload = ["path": remotePath, "cached": cached?.revision ?? ""]
        guard let input = try? JSONSerialization.data(withJSONObject: payload) else { return nil }
        let res = runRemoteCommand(hostId: hostId, remoteShell: "python3 -I -B -X utf8 -c \(shQuote(Self.imageScript))",
                                   stdinData: input, timeout: 12)
        guard res.exitCode == 0, let split = res.stdoutData.firstIndex(of: 10),
              let revision = String(data: res.stdoutData[..<split], encoding: .ascii), !revision.isEmpty else {
            images.removeObject(forKey: key)
            return nil
        }
        if let cached, cached.revision == revision { return (cached.data, ext) }
        let data = Data(res.stdoutData[(split + 1)...])
        guard !data.isEmpty else { return nil }
        images.setObject(CachedImage(revision: revision, data: data), forKey: key, cost: data.count)
        return (data, ext)
    }

    // MARK: - Subprocess Helper

    private struct ProcessResult {
        let exitCode: Int32
        let stdoutData: Data
        let stderr: String
        var stdout: String { String(data: stdoutData, encoding: .utf8) ?? "" }
    }

    private func runProcess(
        executable: String,
        arguments: [String],
        environment: [String: String]? = nil,
        stdinData: Data? = nil,
        timeout: TimeInterval = 12
    ) -> ProcessResult {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: executable)
        proc.arguments = arguments
        if let env = environment {
            proc.environment = env
        }

        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        var inPipe: Pipe?
        if stdinData != nil {
            let p = Pipe()
            proc.standardInput = p
            inPipe = p
        }

        var outData = Data()
        var errData = Data()
        let group = DispatchGroup()

        do {
            try proc.run()
        } catch {
            return ProcessResult(exitCode: -1, stdoutData: Data(), stderr: error.localizedDescription)
        }

        if let data = stdinData, let p = inPipe {
            DispatchQueue.global(qos: .userInitiated).async {
                // A broken channel can close stdin while a large document is
                // still being written. Report the process error instead of
                // terminating the editor on a broken pipe.
                _ = fcntl(p.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
                try? p.fileHandleForWriting.write(contentsOf: data)
                try? p.fileHandleForWriting.close()
            }
        }

        group.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            outData = outPipe.fileHandleForReading.readDataToEndOfFile()
            group.leave()
        }

        group.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            errData = errPipe.fileHandleForReading.readDataToEndOfFile()
            group.leave()
        }

        let waitRes = group.wait(timeout: .now() + timeout)
        if waitRes == .timedOut {
            if proc.isRunning { proc.terminate() }
            return ProcessResult(exitCode: 124, stdoutData: Data(), stderr: "SSH 操作超时")
        }
        proc.waitUntilExit()
        let errStr = String(data: errData, encoding: .utf8) ?? ""
        return ProcessResult(exitCode: proc.terminationStatus, stdoutData: outData, stderr: errStr)
    }
}

/// Serves remote SSH images over `remoteimg://file?host=<id>&path=<encodedPath>` without persisting response bodies.
final class RemoteImageSchemeHandler: NSObject, WKURLSchemeHandler {
    // WebKit can cancel a task when the tab changes or an image version updates.
    // Both delegate callbacks and all response callbacks are on the main thread.
    private var pending = Set<ObjectIdentifier>()
    private static let mimeMap: [String: String] = [
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "gif": "image/gif",
        "webp": "image/webp",
        "svg": "image/svg+xml",
        "bmp": "image/bmp",
        "avif": "image/avif",
    ]

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let reqURL = urlSchemeTask.request.url,
              let comps = URLComponents(url: reqURL, resolvingAgainstBaseURL: false),
              let hostId = comps.queryItems?.first(where: { $0.name == "host" })?.value,
              let path = comps.queryItems?.first(where: { $0.name == "path" })?.value else {
            urlSchemeTask.didFailWithError(URLError(.badURL))
            return
        }

        let id = ObjectIdentifier(urlSchemeTask)
        pending.insert(id)
        DispatchQueue.global(qos: .userInitiated).async {
            let result = SSHManager.shared.fetchRemoteImageData(hostId: hostId, remotePath: path)
            DispatchQueue.main.async {
                guard self.pending.contains(id) else { return }
                defer { self.pending.remove(id) }
                guard let fetched = result, let mime = Self.mimeMap[fetched.ext],
                      let resp = HTTPURLResponse(url: reqURL, statusCode: 200, httpVersion: nil, headerFields: [
                        "Content-Type": mime, "Content-Length": String(fetched.data.count), "Cache-Control": "no-store"
                      ]) else {
                    urlSchemeTask.didFailWithError(URLError(.fileDoesNotExist))
                    return
                }
                urlSchemeTask.didReceive(resp)
                if self.pending.contains(id) { urlSchemeTask.didReceive(fetched.data) }
                if self.pending.contains(id) { urlSchemeTask.didFinish() }
            }
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        pending.remove(ObjectIdentifier(urlSchemeTask))
    }
}
