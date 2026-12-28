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
}

/// Resolve the final destination with OpenSSH (-G), including configuration
/// inheritance, canonicalization, and ProxyJump. Never use the UI alias as proof.
struct SSHEndpoint: Codable, Equatable {
    let host: String
    let user: String
    let port: Int
    let strict: Bool

    init?(configuration: String) {
        var options: [String: String] = [:]
        for line in configuration.split(whereSeparator: \.isNewline) {
            let fields = line.split(maxSplits: 1, whereSeparator: \.isWhitespace)
            if fields.count == 2 { options[fields[0].lowercased()] = String(fields[1]) }
        }
        guard let host = options["hostname"], !host.isEmpty,
              let user = options["user"], !user.isEmpty,
              let port = Int(options["port"] ?? ""), (1...65535).contains(port) else { return nil }
        self.host = host
        self.port = port
        self.user = user
        // No interactive trust prompt in 7note. Unknown keys under "ask" require prior verification.
        strict = !["accept-new", "false", "no", "off"].contains(options["stricthostkeychecking"])
    }

    var authenticationLine: String { "debug1: Authenticating to \(host):\(port) as '\(user)'" }

    /// Only trust the authenticated master's private OpenSSH log (-E). Output
    /// from a proxy, a jump host or the remote shell never goes to that file.
    func fingerprint(log: String) -> String? {
        let lines = log.split(whereSeparator: \.isNewline)
        let targets = lines.filter { $0.hasPrefix("debug1: Authenticating to ") }
        guard targets.count == 1, targets.first == Substring(authenticationLine) else { return nil }
        let keys = lines.filter {
            $0.hasPrefix("debug1: Server host key: ") || $0.hasPrefix("debug1: Server host certificate: ")
        }
        guard keys.count == 1, let line = keys.first else { return nil }
        let fields = line.split(whereSeparator: { $0 == " " || $0 == "," })
        guard fields.count >= 6, fields[5].hasPrefix("SHA256:") else { return nil }
        let hash = String(fields[5].dropFirst(7))
        guard hash.count == 43, Data(base64Encoded: hash + "=")?.count == 32 else { return nil }
        return String(fields[5])
    }

    func identity(fingerprint: String) -> String {
        let key = [host.lowercased(), String(port), user, fingerprint].joined(separator: "\0")
        return SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
    }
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
    // Profile IDs are only for connection management. All data operations
    // (including image URLs and version keys) must supply a live channel ID.
    // A new master always has a new socket, even on the same verified server.
    private struct Channel {
        let id: String
        let profile: String
        let endpoint: SSHEndpoint
        let identity: String
        let directory: URL
        // All windows share the master's session limit. Leave room for health
        // checks, saves and directory reads when a whole note reconnects.
        let imageQueue: OperationQueue = {
            let queue = OperationQueue()
            queue.name = "7note.remoteImages"
            queue.qualityOfService = .userInitiated
            queue.maxConcurrentOperationCount = 2
            return queue
        }()
        var directoryKey: String { "verified:\(profile):\(identity)" }
        var socket: String { directory.appendingPathComponent("socket").path }
        var fields: [String: Any] {
            ["connected": true, "identity": identity, "connectionId": id]
        }
    }
    private struct SavedLogin: Codable {
        var endpoint: SSHEndpoint
        var fingerprint: String
        var password: String
    }
    private let sshExecutable: String
    private let sshConfig: URL?
    private let keychainService: String?
    private var active: [String: Channel] = [:]

    private struct StoredMeta: Codable {
        var customHosts: [SSHHostProfile] = []
        var overrides: [String: HostOverride] = [:]
    }

    private struct HostOverride: Codable {
        var defaultPath: String?
        var pinnedDirs: [String]?
    }

    private convenience init() {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let dir = appSupport.appendingPathComponent("7note", isDirectory: true)
        self.init(directory: dir, sshExecutable: "/usr/bin/ssh",
                  sshConfig: FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".ssh/config"),
                  keychainService: "com.youngzhi.7note.ssh" + ".verified")
    }

    // The offline test client uses an isolated profile file and no Keychain.
    init(directory dir: URL, sshExecutable: String, sshConfig: URL? = nil, keychainService: String? = nil) {
        self.sshExecutable = sshExecutable
        self.sshConfig = sshConfig
        self.keychainService = keychainService
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        self.configStoreURL = dir.appendingPathComponent("ssh_hosts.json")

        images.totalCostLimit = 50 * 1024 * 1024
        revisions.countLimit = 1000
    }

    // MARK: - Host List & Persistence

    private func loadStoredMeta() -> StoredMeta? {
        // Only an absent file is a new store. Never replace unreadable or malformed profiles.
        var info = stat()
        guard lstat(configStoreURL.path, &info) == 0 else { return errno == ENOENT ? StoredMeta() : nil }
        guard info.st_mode & S_IFMT == S_IFREG, let data = try? Data(contentsOf: configStoreURL) else { return nil }
        return try? JSONDecoder().decode(StoredMeta.self, from: data)
    }

    private func saveStoredMeta(_ meta: StoredMeta) -> Bool {
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? enc.encode(meta) else { return false }
        return (try? data.write(to: configStoreURL, options: .atomic)) != nil
    }

    func listHosts() -> [[String: Any]]? {
        guard let meta = lock.withLock({ loadStoredMeta() }) else { return nil }

        return (parseSSHConfig() + meta.customHosts).map { h in
            var result: [String: Any] = [
                "id": h.id,
                "alias": h.alias,
                "hostName": h.hostName,
                "user": h.user,
                "port": h.port,
                "identityFile": h.identityFile ?? "",
                "proxyJump": h.proxyJump ?? "",
                "defaultPath": "~",
                "pinnedDirs": [String](),
                "source": h.source,
                "connected": false,
            ]
            if let current = channel(profile: h.id), resolve(h) == current.endpoint, masterIsRunning(current) {
                result.merge(current.fields) { _, new in new }
                result["hostName"] = current.endpoint.host
                result["user"] = current.endpoint.user
                result["port"] = current.endpoint.port
                // Alias-only bookmarks have no verified owner. Keep them on disk only.
                let settings = meta.overrides[current.directoryKey]
                result["defaultPath"] = settings?.defaultPath ?? "~"
                result["pinnedDirs"] = settings?.pinnedDirs ?? ["~"]
            }
            return result
        }
    }

    func findHost(id: String) -> SSHHostProfile? {
        let custom = lock.withLock { loadStoredMeta()?.customHosts.first { $0.id == id } }
        return custom ?? parseSSHConfig().first { $0.id == id }
    }

    func saveCustomHost(_ dict: [String: Any]) -> SSHHostProfile? {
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
            source: "custom"
        )

        lock.lock()
        defer { lock.unlock() }
        guard var meta = loadStoredMeta() else { return nil }
        if let idx = meta.customHosts.firstIndex(where: { $0.id == id }) {
            var updated = profile
            updated.pinnedDirs = meta.customHosts[idx].pinnedDirs
            meta.customHosts[idx] = updated
        } else {
            meta.customHosts.append(profile)
        }
        meta.overrides["pending:" + id] = HostOverride(defaultPath: defaultPath, pinnedDirs: [defaultPath])
        return saveStoredMeta(meta) ? profile : nil
    }

    func removeCustomHost(id: String) -> Bool {
        // Another window may have started reconnecting since this menu opened.
        let state = gate(for: id)
        guard state.lock.try() else { return false }
        defer { state.lock.unlock() }
        guard channel(profile: id) == nil else { return false }
        let removed = lock.withLock {
            guard var meta = loadStoredMeta(),
                  let index = meta.customHosts.firstIndex(where: { $0.id == id }) else { return false }
            meta.customHosts.remove(at: index)
            meta.overrides.removeValue(forKey: id)
            meta.overrides.removeValue(forKey: "pending:" + id)
            meta.overrides = meta.overrides.filter { !$0.key.hasPrefix("verified:\(id):") }
            return saveStoredMeta(meta)
        }
        guard removed else { return false }
        state.manualDisconnect = true
        deleteKeychainPassword(hostId: id)
        return true
    }

    private func bindDefaultDirectory(_ channel: Channel) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard var meta = loadStoredMeta() else { return false }
        guard let pending = meta.overrides.removeValue(forKey: "pending:" + channel.profile) else { return true }
        meta.overrides[channel.directoryKey] = pending
        return saveStoredMeta(meta)
    }

    func togglePinnedDir(hostId: String, dirPath: String) -> [String]? {
        guard let current = channel(handle: hostId) else { return nil }
        lock.lock()
        defer { lock.unlock() }
        guard var meta = loadStoredMeta() else { return nil }
        var settings = meta.overrides[current.directoryKey] ?? HostOverride()
        var pins = settings.pinnedDirs ?? ["~"]
        if let existing = pins.firstIndex(of: dirPath) {
            pins.remove(at: existing)
        } else {
            pins.append(dirPath)
        }
        settings.pinnedDirs = pins
        meta.overrides[current.directoryKey] = settings
        return saveStoredMeta(meta) ? pins : nil
    }

    // MARK: - ~/.ssh/config Parser

    private func parseSSHConfig() -> [SSHHostProfile] {
        guard let cfgURL = sshConfig, let raw = try? String(contentsOf: cfgURL, encoding: .utf8) else { return [] }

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
                    source: "ssh_config"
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

    private func saveLogin(hostId: String, login: SavedLogin) {
        guard let keychainService, let data = try? JSONEncoder().encode(login) else { return }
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

    private func loadLogin(hostId: String) -> SavedLogin? {
        guard let keychainService else { return nil }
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
        return try? JSONDecoder().decode(SavedLogin.self, from: data)
    }

    private func deleteKeychainPassword(hostId: String) {
        guard let keychainService else { return }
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

    private func channel(profile: String) -> Channel? {
        connectionLock.lock()
        defer { connectionLock.unlock() }
        return active[profile]
    }

    private func channel(handle: String) -> Channel? {
        connectionLock.lock()
        defer { connectionLock.unlock() }
        return active.values.first { $0.id == handle }
    }

    func isCurrent(_ handle: String) -> Bool { channel(handle: handle) != nil }

    private func setChannel(_ value: Channel?, profile: String) {
        connectionLock.lock()
        active[profile] = value
        connectionLock.unlock()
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

    private func resolve(_ host: SSHHostProfile) -> SSHEndpoint? {
        let spec = targetSpec(for: host)
        let result = runProcess(executable: sshExecutable,
                                arguments: ["-G", "-T"] + spec.args + ["--", spec.destination],
                                timeout: 6)
        guard result.exitCode == 0 else { return nil }
        return SSHEndpoint(configuration: result.stdout)
    }

    private func masterIsRunning(_ channel: Channel) -> Bool {
        guard FileManager.default.fileExists(atPath: channel.socket) else { return false }
        return runProcess(executable: sshExecutable,
                          arguments: ["-F", "/dev/null", "-S", channel.socket, "-O", "check", "placeholder"],
                          timeout: 3).exitCode == 0 && isCurrent(channel.id)
    }

    func connect(hostId: String, password: String? = nil, saveToKeychain: Bool = false,
                 automatic: Bool = false) -> [String: Any] {
        let state = gate(for: hostId)
        state.lock.lock()
        defer { state.lock.unlock() }
        if automatic && state.manualDisconnect {
            return ["connected": false, "manualDisconnect": true]
        }
        state.manualDisconnect = false
        guard let host = findHost(id: hostId), let endpoint = resolve(host) else {
            retire(profile: hostId)
            return ["connected": false, "error": "无法核验 SSH 连接目标"]
        }

        if let current = channel(profile: hostId), current.endpoint == endpoint,
           masterIsRunning(current), let home = resolveHome(current.socket) {
            return current.fields.merging(["homeDir": home]) { _, new in new }
        }
        retire(profile: hostId)

        // The socket must fit in sockaddr_un, including OpenSSH's temporary suffix.
        let id = UUID().uuidString
        let directory = URL(fileURLWithPath: "/tmp/7note-\(id)", isDirectory: true)
        let sock = directory.appendingPathComponent("socket").path
        let log = directory.appendingPathComponent("handshake")
        let ask = directory.appendingPathComponent("ask")
        let fm = FileManager.default
        do {
            try fm.createDirectory(at: directory, withIntermediateDirectories: false,
                                   attributes: [.posixPermissions: 0o700])
        } catch {
            return ["connected": false, "error": error.localizedDescription]
        }
        var published = false
        defer {
            try? fm.removeItem(at: ask)
            try? fm.removeItem(at: log)
            if !published { closeSocket(in: directory) }
        }

        let (hostArgs, destination) = targetSpec(for: host)
        let explicit = password.flatMap { $0.isEmpty ? nil : $0 }
        // Legacy alias-only passwords are never sent to an unverified target.
        let saved = explicit == nil ? loadLogin(hostId: hostId) : nil
        let login = saved?.endpoint == endpoint ? saved : nil
        var args = [
            "-M", "-N", "-f", "-E", log.path,
            "-o", "LogLevel=DEBUG1",
            "-o", "FingerprintHash=sha256",
            "-o", "ControlPath=\(sock)",
            "-o", "ControlPersist=10m",
            "-o", "ServerAliveInterval=30",
            "-o", "ServerAliveCountMax=3",
            "-o", "ConnectTimeout=10",
            "-o", "StrictHostKeyChecking=\(endpoint.strict || login != nil ? "yes" : "accept-new")",
            "-o", "NumberOfPasswordPrompts=1",
        ]

        var env = ProcessInfo.processInfo.environment
        if let pw = explicit ?? login?.password {
            // Askpass may also be invoked by a jump host. Never release a saved
            // password before the final host and its verified key both match.
            let script = #"""
            #!/bin/sh
            [ "$SSH_ASKPASS_PROMPT" != confirm ] || exit 1
            /usr/bin/awk '
              { sub(/\r$/, "") }
              /^debug1: Authenticating to / { targets++; target = $0 }
              /^debug1: Server host (key|certificate): / { keys++; key = $6; sub(/,$/, "", key) }
              END {
                if (targets != 1 || target != ENVIRON["SEVENNOTE_TARGET"] || keys != 1 ||
                    length(key) != 50 || key !~ /^SHA256:[A-Za-z0-9+\/]+$/ ||
                    (ENVIRON["SEVENNOTE_KEY"] != "" && key != ENVIRON["SEVENNOTE_KEY"])) exit 1
              }
            ' "$SEVENNOTE_LOG" || exit 1
            printf '%s\n' "$SEVENNOTE_SSH_PW"
            """#
            do {
                try script.write(to: ask, atomically: true, encoding: .utf8)
                try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: ask.path)
            } catch {
                return ["connected": false, "error": error.localizedDescription]
            }
            env["SSH_ASKPASS"] = ask.path
            env["SSH_ASKPASS_REQUIRE"] = "force"
            env["DISPLAY"] = env["DISPLAY"] ?? ":0"
            env["SEVENNOTE_TARGET"] = endpoint.authenticationLine
            env["SEVENNOTE_LOG"] = log.path
            env["SEVENNOTE_KEY"] = login?.fingerprint ?? ""
            env["SEVENNOTE_SSH_PW"] = pw
        } else {
            args.append(contentsOf: ["-o", "BatchMode=yes"])
        }
        args += hostArgs + ["--", destination]
        let res = runProcess(executable: sshExecutable, arguments: args, environment: env,
                             timeout: 18, launchesMaster: true)
        let handshake = (try? String(contentsOf: log, encoding: .utf8)) ?? ""
        guard res.exitCode == 0 else {
            let summary = (handshake + "\n" + res.stderr).split(whereSeparator: \.isNewline)
                .filter { !$0.hasPrefix("debug") }.suffix(3).joined(separator: "\n")
            let lower = summary.lowercased()
            if lower.contains("host key verification failed") || lower.contains("remote host identification has changed") {
                return ["connected": false, "error": "SSH 主机密钥未通过验证。请先在终端核实目标主机及其指纹，再重新连接。\n" + summary]
            }
            let needsPassword = lower.contains("permission denied") || lower.contains("authentication") || lower.contains("passphrase")
            return ["connected": false, "needsPassword": needsPassword,
                    "error": summary.isEmpty ? "SSH 连接失败（退出码 \(res.exitCode)）" : summary]
        }
        guard let fingerprint = endpoint.fingerprint(log: handshake) else {
            return ["connected": false, "error": "无法确认 SSH 服务器身份，已停止连接"]
        }
        guard let home = resolveHome(sock) else {
            return ["connected": false, "error": "SSH 通道未响应"]
        }
        let channel = Channel(id: id, profile: hostId, endpoint: endpoint,
                              identity: endpoint.identity(fingerprint: fingerprint), directory: directory)
        if host.source == "custom" && !bindDefaultDirectory(channel) {
            return ["connected": false, "error": "无法保存 SSH 默认目录，请检查 ssh_hosts.json 和目录权限"]
        }
        if let pw = explicit, saveToKeychain {
            saveLogin(hostId: hostId, login: SavedLogin(endpoint: endpoint, fingerprint: fingerprint, password: pw))
        }
        setChannel(channel, profile: hostId)
        published = true
        return channel.fields.merging(["homeDir": home]) { _, new in new }
    }

    func disconnect(hostId: String) {
        let state = gate(for: hostId)
        state.lock.lock()
        defer { state.lock.unlock() }
        state.manualDisconnect = true
        retire(profile: hostId)
    }

    private func retire(profile: String) {
        guard let old = channel(profile: profile) else { return }
        setChannel(nil, profile: profile)
        closeSocket(in: old.directory)
    }

    private func closeSocket(in directory: URL) {
        let socket = directory.appendingPathComponent("socket").path
        if FileManager.default.fileExists(atPath: socket) {
            _ = runProcess(executable: sshExecutable,
                           arguments: ["-F", "/dev/null", "-S", socket, "-O", "exit", "placeholder"],
                           timeout: 3)
        }
        try? FileManager.default.removeItem(at: directory)
    }

    func disconnectAll() {
        connectionLock.lock()
        let profiles = Array(active.keys)
        connectionLock.unlock()
        profiles.forEach { disconnect(hostId: $0) }
    }

    // MARK: - Remote Shell Execution over Multiplexed Socket

    // Called with the profile gate held. An alias can be edited between health
    // checks. Stop writes to the previous master even before the next check.
    private func verifiedChannel(profile: String) -> Channel? {
        guard let current = channel(profile: profile) else { return nil }
        guard let host = findHost(id: profile), resolve(host) == current.endpoint else {
            retire(profile: profile)
            return nil
        }
        return current
    }

    func health(hostId: String) -> [String: Any] {
        let state = gate(for: hostId)
        state.lock.lock()
        defer { state.lock.unlock() }
        if state.manualDisconnect { return ["connected": false, "manualDisconnect": true] }
        guard let current = verifiedChannel(profile: hostId) else { return ["connected": false] }
        let res = runRemoteCommand(hostId: current.id, remoteShell: "printf 7note-ok", timeout: 5)
        guard res.exitCode == 0, res.stdout.hasSuffix("7note-ok") else {
            retire(profile: hostId)
            return ["connected": false]
        }
        return current.fields
    }

    private func useMaster(_ socket: String, command: String, input: Data? = nil, timeout: TimeInterval) -> ProcessResult {
        guard FileManager.default.fileExists(atPath: socket) else { return .disconnected }
        // No implicit fallback to user configuration or a different master.
        return runProcess(
            executable: sshExecutable,
            arguments: [
                "-F", "/dev/null", "-S", socket,
                "-o", "ControlMaster=no",
                "-o", "ProxyCommand=false",
                "-o", "BatchMode=yes",
                "-o", "ConnectTimeout=8",
                "placeholder", command,
            ],
            stdinData: input, timeout: timeout
        )
    }

    private func resolveHome(_ socket: String) -> String? {
        let result = useMaster(socket, command: "printf '%s' \"$HOME\"", timeout: 6)
        let path = result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        return result.exitCode == 0 && path.hasPrefix("/") ? path : nil
    }

    private func runRemoteCommand(
        hostId: String,
        remoteShell: String,
        stdinData: Data? = nil,
        writing: Bool = false,
        timeout: TimeInterval = 12
    ) -> ProcessResult {
        guard let current = channel(handle: hostId) else { return .disconnected }
        if writing {
            let state = gate(for: current.profile)
            state.lock.lock()
            defer { state.lock.unlock() }
            guard verifiedChannel(profile: current.profile)?.id == hostId else { return .disconnected }
        }
        let result = useMaster(current.socket, command: remoteShell, input: stdinData, timeout: timeout)
        return isCurrent(current.id) ? result : .disconnected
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
        let op = payload["op"] as? String
        let res = runRemoteCommand(hostId: hostId, remoteShell: "python3 -I -B -X utf8 -c \(shQuote(script))",
                                   stdinData: input, writing: op == "write" || op == "create", timeout: timeout)
        guard res.exitCode == 0 else {
            let message = res.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
            throw RemoteError(message: message.isEmpty ? "远程执行失败（\(res.exitCode)）" : message,
                              disconnected: res.exitCode == 255)
        }
        guard let result = try? JSONSerialization.jsonObject(with: res.stdoutData) as? [String: Any] else {
            throw RemoteError(message: "无法解析服务器响应，请检查远程 Python 3 环境", disconnected: false)
        }
        guard isCurrent(hostId) else { throw RemoteError(message: ProcessResult.disconnected.stderr, disconnected: true) }
        return result
    }

    /// Lists only subdirectories and Markdown files (.md/.markdown/.mdown/.mkd) in remotePath.
    func listDirectory(hostId: String, remotePath: String) -> [String: Any] {
        let result = fileCommand(hostId: hostId, ["op": "list", "path": remotePath.isEmpty ? "~" : remotePath])
        guard result["ok"] as? Bool == true else { return result }
        guard let path = result["path"] as? String, path.hasPrefix("/"),
              var entries = result["entries"] as? [[String: Any]] else {
            return ["ok": false, "error": "无法确认远程目录"]
        }
        entries.sort {
            let a = $0["isDir"] as? Bool == true, b = $1["isDir"] as? Bool == true
            return a != b ? a : ($0["name"] as? String ?? "").localizedStandardCompare($1["name"] as? String ?? "") == .orderedAscending
        }
        return ["ok": true, "path": path, "entries": entries]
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
        if sys.platform == 'darwin':
            # macOS Python lacks os.listxattr. Copy ACLs and xattrs, never the original data.
            try:
                import ctypes
                copy = ctypes.CDLL(None, use_errno=True).fcopyfile
            except (ImportError, AttributeError):
                raise ValueError('服务器无法保留原文件属性，已停止覆盖')
            if copy(src, dest, None, 1 | 4):  # COPYFILE_ACL | COPYFILE_XATTR
                code = ctypes.get_errno()
                raise OSError(code, os.strerror(code))
        elif hasattr(os, 'listxattr'):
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

    def exchange(a, b):
        # Exchange requires both names to exist. A plain rename would recreate
        # a moved note and discard a competing editor's last-moment write.
        unsupported = '服务器不支持原子交换，已停止覆盖。请检查 Python ctypes 和文件系统支持'
        try:
            import ctypes, errno
            libc = ctypes.CDLL(None, use_errno=True)
            a, b = os.fsencode(a), os.fsencode(b)
            if sys.platform == 'linux':
                rc = libc.renameat2(-100, a, -100, b, 2)  # AT_FDCWD, RENAME_EXCHANGE
            elif sys.platform == 'darwin':
                rc = libc.renamex_np(a, b, 2)  # RENAME_SWAP
            else:
                raise ValueError(unsupported)
        except (ImportError, AttributeError):
            raise ValueError(unsupported)
        if rc:
            code = ctypes.get_errno()
            if code in (errno.EINVAL, errno.ENOTSUP, errno.ENOSYS):
                raise ValueError(unsupported)
            raise OSError(code, os.strerror(code))

    def matches(f, before, after, revision):
        # The exchange itself changes ctime. Check the inode and its bytes
        # through the still-open descriptor, never through a replaced path.
        def properties(s):
            return s.st_dev, s.st_ino, s.st_nlink, s.st_uid, s.st_gid, s.st_mode, s.st_size, s.st_mtime_ns
        if properties(before) != properties(after):
            return False
        f.seek(0)
        return digest(f) == revision

    def conflict(path):
        regular(os.lstat(path))
        other = read(path)
        if 'error' in other:
            return dict(saved=False, **other)
        return dict(saved=False, conflict=True, revision=other['revision'], remoteMtime=other['mtime'])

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
            # Explicit overwrite still requires the exact bytes the user reviewed.
            if current != request.get('expectedRevision'):
                return dict(saved=False, conflict=True, revision=current, remoteMtime=int(s.st_mtime))
            raw = request['content'].encode('utf-8')
            new_revision = hashlib.sha256(raw).hexdigest()
            out, tmp = tempfile.mkstemp(prefix='.7note-', dir=os.path.dirname(path))
            cleanup = os.fstat(out)
            try:
                with os.fdopen(out, 'w+b') as f:
                    fcntl.flock(out, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    f.write(raw)
                    f.flush()
                    restore_permissions(fd, out, s)
                    os.fsync(out)
                    written = os.fstat(out)
                    src.seek(0)
                    if digest(src) != current or stamp(os.lstat(path)) != stamp(s):
                        return conflict(path)
                    exchange(tmp, path)
                    cleanup = None  # tmp now holds someone else's file.
                    try:
                        old, final = os.lstat(tmp), os.lstat(path)
                        accepted = matches(src, s, old, current)
                        if (not matches(f, written, final, new_revision) or
                                stamp(os.lstat(path)) != stamp(final) or stamp(os.lstat(tmp)) != stamp(old)):
                            raise ValueError('交换后文件发生变化')
                        if not accepted:
                            exchange(tmp, path)
                            # Another writer may have won the race to rollback.
                            staged = os.lstat(tmp)
                            if not matches(f, written, staged, new_revision) or stamp(os.lstat(tmp)) != stamp(staged):
                                raise ValueError('回滚期间文件发生变化')
                        os.unlink(tmp)
                    except (ValueError, OSError) as exc:
                        raise ValueError('无法确认远程保存结果，请检查原路径和恢复文件 %s · %s' % (tmp, exc))
                    if not accepted:
                        return conflict(path)
                    return dict(saved=True, revision=new_revision, mtime=int(written.st_mtime))
            finally:
                if cleanup and os.path.samestat(cleanup, os.lstat(tmp)):
                    os.unlink(tmp)

    op = request['op']
    if op == 'check':
        result = dict(ok=True, files={p: read(p) for p in request['paths']},
                      images={p: read(p, image=True) for p in request['images']})
    elif op == 'list':
        try:
            path = os.path.abspath(os.path.expanduser(request['path']))
            os.chdir(path)  # Fail before enumerating if the directory cannot be entered.
            entries = []
            with os.scandir('.') as items:
                for item in items:
                    name = item.name
                    if name.startswith('.') or name in ('node_modules', '__pycache__', 'venv', 'dist', 'build'):
                        continue
                    directory = item.is_dir()
                    if directory or (name.lower().endswith(('.md', '.markdown', '.mdown', '.mkd')) and item.is_file()):
                        entries.append(dict(name=name, isDir=directory, path=os.path.join(path, name)))
            result = dict(ok=True, path=path, entries=entries)
        except (ValueError, OSError) as exc:
            result = dict(ok=False, error=str(exc))
    elif op == 'create':
        try:
            # Atomically refuse existing files, including dangling symlinks.
            path = request['path']
            with open(path, 'xb') as f:
                result = dict(ok=True, remotePath=path, title=os.path.basename(path),
                              mtime=int(os.fstat(f.fileno()).st_mtime))
        except FileExistsError:
            result = dict(ok=False, error='同名文件已存在')
        except (ValueError, OSError) as exc:
            result = dict(ok=False, error=str(exc))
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

    func writeRemoteFile(hostId: String, remotePath: String, content: String,
                         expectedRevision: String) -> [String: Any] {
        fileCommand(hostId: hostId, ["op": "write", "path": remotePath, "content": content,
                                     "expectedRevision": expectedRevision])
    }

    func createRemoteFile(hostId: String, dirPath: String, fileName: String) -> [String: Any] {
        guard dirPath.hasPrefix("/") else { return ["ok": false, "error": "无法确认远程目录"] }
        guard !fileName.isEmpty, !fileName.contains("/") else {
            return ["ok": false, "error": "文件名无效"]
        }
        let cleanName = fileName.hasSuffix(".md") ? fileName : "\(fileName).md"
        let fullPath = (dirPath as NSString).appendingPathComponent(cleanName)
        return fileCommand(hostId: hostId, ["op": "create", "path": fullPath])
    }

    // MARK: - Remote images

    fileprivate func imageQueue(for handle: String) -> OperationQueue? {
        channel(handle: handle)?.imageQueue
    }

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

    func fetchRemoteImageData(hostId: String, remotePath: String, checkedRevision: String? = nil) -> (data: Data, ext: String)? {
        let ext = URL(fileURLWithPath: remotePath).pathExtension.lowercased()
        guard isCurrent(hostId), ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"].contains(ext) else { return nil }

        let key = "\(hostId)\u{0}\(remotePath)" as NSString
        let cached = images.object(forKey: key)
        // The editor's batched stat can arrive just after the first load.
        // Reuse only bytes for that exact revision on the same live channel.
        if let cached, cached.revision == checkedRevision { return (cached.data, ext) }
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
        static let disconnected = ProcessResult(exitCode: 255, stdoutData: Data(), stderr: "SSH 连接已失效，请重新连接并确认服务器身份")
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
        timeout: TimeInterval = 12,
        launchesMaster: Bool = false
    ) -> ProcessResult {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: executable)
        proc.arguments = arguments
        if let env = environment {
            proc.environment = env
        }

        let outPipe = Pipe()
        let errPipe = Pipe()
        // A long-lived ProxyJump helper can inherit stderr. For the master,
        // use its private -E log and wait for the foreground process only.
        if launchesMaster {
            proc.standardOutput = FileHandle.nullDevice
            proc.standardError = FileHandle.nullDevice
        } else {
            proc.standardOutput = outPipe
            proc.standardError = errPipe
        }

        var inPipe: Pipe?
        if stdinData != nil {
            let p = Pipe()
            proc.standardInput = p
            inPipe = p
        }

        var outData = Data()
        var errData = Data()
        let group = DispatchGroup()
        group.enter()
        proc.terminationHandler = { _ in group.leave() }

        do {
            try proc.run()
        } catch {
            group.leave()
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

        if !launchesMaster {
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
    private let exportHost: String?
    private let validate: ((Data) -> Bool)?

    init(exportHost: String? = nil, validate: ((Data) -> Bool)? = nil) {
        self.exportHost = exportHost
        self.validate = validate
    }

    // WebKit can cancel a task when the tab changes or an image version updates.
    // Both delegate callbacks and all response callbacks are on the main thread.
    private var pending: [ObjectIdentifier: Operation] = [:]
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
              exportHost == nil || exportHost == hostId,
              let path = comps.queryItems?.first(where: { $0.name == "path" })?.value else {
            urlSchemeTask.didFailWithError(URLError(.badURL))
            return
        }

        guard let queue = SSHManager.shared.imageQueue(for: hostId) else {
            urlSchemeTask.didFailWithError(URLError(.notConnectedToInternet))
            return
        }
        let revision = exportHost == nil ? comps.queryItems?.first(where: { $0.name == "rev" })?.value : nil
        let id = ObjectIdentifier(urlSchemeTask)
        let operation = BlockOperation {
            let result = SSHManager.shared.fetchRemoteImageData(hostId: hostId, remotePath: path, checkedRevision: revision).flatMap {
                self.validate?($0.data) == false ? nil : $0
            }
            DispatchQueue.main.async {
                guard self.pending[id] != nil else { return }
                defer { self.pending[id] = nil }
                guard SSHManager.shared.isCurrent(hostId), let fetched = result, let mime = Self.mimeMap[fetched.ext],
                      let resp = HTTPURLResponse(url: reqURL, statusCode: 200, httpVersion: nil, headerFields: [
                        "Content-Type": mime, "Content-Length": String(fetched.data.count), "Cache-Control": "no-store"
                      ]) else {
                    urlSchemeTask.didFailWithError(URLError(.fileDoesNotExist))
                    return
                }
                urlSchemeTask.didReceive(resp)
                if self.pending[id] != nil { urlSchemeTask.didReceive(fetched.data) }
                if self.pending[id] != nil { urlSchemeTask.didFinish() }
            }
        }
        pending[id] = operation
        queue.addOperation(operation)
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        pending.removeValue(forKey: ObjectIdentifier(urlSchemeTask))?.cancel()
    }
}
