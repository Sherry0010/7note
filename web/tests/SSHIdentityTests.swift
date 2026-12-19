// Offline. No user SSH config, credentials, servers or live sockets are used.
// swiftc -target "$(uname -m)-apple-macos13.0" macos/Sources/{SSHManager,RemoteVersionStore}.swift web/tests/SSHIdentityTests.swift -o build/ssh-identities
import Foundation

@main
struct SSHIdentityTests {
    static func main() throws {
        var checks = 0
        func check(_ condition: Bool, _ label: String) {
            precondition(condition, label)
            checks += 1
        }

        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }
        let fake = root.appendingPathComponent("ssh")
        let config = root.appendingPathComponent("config")
        let profile = "cfg_lab"
        try "Host lab\n  ProxyJump via\n".write(to: config, atomically: true, encoding: .utf8)
        // Mimic the three OpenSSH contracts: -G effective endpoint, authenticated
        // master's -E log, and data requests routed only by the dedicated -S socket.
        let script = #"""
        #!/usr/bin/python3 -I
        import json, os, subprocess, sys, time
        from pathlib import Path
        root, args = Path(__file__).parent, sys.argv[1:]
        host, user, port, key, policy = (root/'target').read_text().split()
        if '-G' in args:
            print('user',user)
            print('hostname',host)
            print('port',port)
            print('proxyjump via')
            print('stricthostkeychecking',policy)
        elif '-M' in args:
            assert 'StrictHostKeyChecking=' + ('accept-new' if policy == 'accept-new' else 'yes') in args
            trace = Path(args[args.index('-E')+1])
            sock = Path(next(a.split('=',1)[1] for a in args if a.startswith('ControlPath=')))
            assert sock.parent.stat().st_mode & 0o777 == 0o700
            def ask(**env):
                return subprocess.run([os.environ['SSH_ASKPASS']], env=dict(os.environ, **env),
                                      stdout=subprocess.PIPE).stdout
            if os.environ.get('SEVENNOTE_SSH_PW') == 'fixture':
                trace.write_text('')
                assert not ask()  # A proxy asks before any final handshake.
            log = "debug1: Authenticating to %s:%s as '%s'\r\n" % (host,port,user)
            log += 'debug1: Server host key: ssh-ed25519 %s\r\n' % key
            trace.write_text(log)
            if host == 'untrusted': sys.exit(255)
            if host == 'unknown' and policy == 'ask':
                trace.write_text(log + 'Host key verification failed.\n')
                sys.exit(255)
            if os.environ.get('SEVENNOTE_SSH_PW') == 'fixture':
                assert ask() == b'fixture\n'
                assert not ask(SSH_ASKPASS_PROMPT='confirm')
                assert ask(SEVENNOTE_KEY=key) == b'fixture\n'
                assert not ask(SEVENNOTE_KEY='SHA256:wrong')
                assert not ask(SEVENNOTE_TARGET='other host')
                (root/'askpass-checked').touch()
            sock.write_text(host)
        else:
            assert args[:3] == ['-F','/dev/null','-S']
            sock = Path(args[3])
            target = sock.read_text()
            if '-O' in args: sys.exit(0)
            assert 'ProxyCommand=false' in args
            if '$HOME' in args[-1]:
                print('/home/'+user)
            elif '7note-ok' in args[-1]:
                print('7note-ok',end='')
            else:
                body = json.load(sys.stdin)
                if body.get('op') == 'list':
                    assert Path(body['path']).name == 'listing' or Path(body['path']).parent.name == 'listing'
                    sys.exit(subprocess.run(['/bin/sh', '-c', args[-1]], input=json.dumps(body).encode()).returncode)
                with (root/'requests').open('a') as out:
                    out.write(target + '\n')
                if body.get('path') == '/delayed.md':
                    (root/'ready').touch()
                    for i in range(1000):
                        if (root/'release').exists(): break
                        time.sleep(0.01)
                print(json.dumps(dict(ok=True, content='same', revision='same', target=target)))
        """#
        try script.write(to: fake, atomically: true, encoding: .utf8)
        try fm.setAttributes([.posixPermissions:0o700], ofItemAtPath: fake.path)
        let ssh = SSHManager(directory: root, sshExecutable: fake.path, sshConfig: config)
        defer { ssh.disconnectAll() }
        let keyA = "SHA256:" + Data(repeating: 1, count: 32).base64EncodedString().dropLast()
        let keyB = "SHA256:" + Data(repeating: 2, count: 32).base64EncodedString().dropLast()

        func target(_ host: String, _ user: String = "lab", _ port: Int = 22, key: String? = nil,
                    policy: String = "true") throws {
            try [host, user, String(port), key ?? keyA, policy].joined(separator: " ").write(
                to: root.appendingPathComponent("target"), atomically: true, encoding: .utf8)
        }
        func connect() -> (identity: String, channel: String) {
            let res = ssh.connect(hostId: profile)
            precondition(res["connected"] as? Bool == true, String(describing: res))
            return (res["identity"] as! String, res["connectionId"] as! String)
        }
        let endpoint = SSHEndpoint(configuration: "hostname final\nport 22\nuser lab\nproxyjump via")!
        let auth = endpoint.authenticationLine
        let log = auth + "\ndebug1: Server host key: ssh-ed25519 " + keyA
        check(endpoint.fingerprint(log: log) == keyA, "final host verification")
        check(endpoint.fingerprint(log: log + "\n" + log) == nil, "ambiguous handshake refused")
        check(endpoint.fingerprint(log: log + "\n" + auth) == nil, "ambiguous destination refused")
        check(endpoint.fingerprint(log: log.replacingOccurrences(of: "final:22", with: "via:22")) == nil, "wrong hop")
        check(endpoint.fingerprint(log: auth + "\ndebug1: Server host certificate: ssh-rsa-cert " + keyA + ", serial 4") == keyA, "certificate")
        check(SSHEndpoint(configuration: "host lab\nport 22") == nil, "cannot identify incomplete target")

        let bookmarks = root.appendingPathComponent("ssh_hosts.json")
        check(ssh.listHosts()?.count == 1, "a missing profile store does not block SSH config hosts")
        try #"{"customHosts":[],"overrides":{"cfg_lab":{"defaultPath":"/old","pinnedDirs":["/old"]}}}"#
            .write(to: bookmarks, atomically: true, encoding: .utf8)
        try target("final")
        let a = connect()
        check(a.identity == endpoint.identity(fingerprint: keyA), "bind final server, not proxy")
        check(ssh.health(hostId: profile)["connectionId"] as? String == a.channel, "health returns active handle")
        check(ssh.listHosts()?.first?["identity"] as? String == a.identity, "host list carries stable identity")
        check(ssh.listHosts()?.first?["hasKeychainPassword"] == nil, "listing does not request password state")
        let listing = root.appendingPathComponent("listing")
        try fm.createDirectory(at: listing.appendingPathComponent("notes"), withIntermediateDirectories: true)
        try Data().write(to: listing.appendingPathComponent("hello world.md"))
        try Data().write(to: listing.appendingPathComponent("ignored.txt"))
        let entries = ssh.listDirectory(hostId: a.channel, remotePath: listing.path)["entries"] as? [[String: Any]]
        check(entries?.compactMap { $0["name"] as? String } == ["notes", "hello world.md"] &&
              entries?.compactMap { $0["isDir"] as? Bool } == [true, false] &&
              entries?.allSatisfy { $0["mtime"] == nil } == true, "list directories and Markdown without per-file stat")
        let tabbed = listing.appendingPathComponent("set\tv2")
        try fm.createDirectory(at: tabbed, withIntermediateDirectories: false)
        let unusual = tabbed.appendingPathComponent("a\tb.md")
        try Data().write(to: unusual)
        let result = ssh.listDirectory(hostId: a.channel, remotePath: tabbed.path)
        check(result["path"] as? String == tabbed.path &&
              (result["entries"] as? [[String: Any]])?.first?["path"] as? String == unusual.path,
              "preserve directory and filename delimiters over the JSON bridge")
        check(ssh.listDirectory(hostId: a.channel, remotePath: listing.appendingPathComponent("missing").path)["ok"] as? Bool == false,
              "no listing on directory errors")
        check(ssh.createRemoteFile(hostId: a.channel, dirPath: "", fileName: "note")["ok"] as? Bool == false,
              "no create without an absolute directory")
        check(ssh.listHosts()?.first?["pinnedDirs"] as? [String] == ["~"], "alias-only bookmarks stay hidden")
        check(ssh.togglePinnedDir(hostId: profile, dirPath: "/private") == nil, "pins require a live connection")
        check(ssh.togglePinnedDir(hostId: a.channel, dirPath: "/private") == ["~","/private"], "bind pin to identity")
        check(connect().channel == a.channel, "reuse same active master")
        check(ssh.readRemoteFile(hostId: profile, remotePath: "/same.md")["ok"] as? Bool == false, "aliases cannot read")
        check(ssh.readRemoteFile(hostId: a.channel, remotePath: "/same.md")["target"] as? String == "final", "routed read")
        ssh.disconnect(hostId: profile)
        check(ssh.listHosts()?.first?["pinnedDirs"] as? [String] == [], "disconnected profile hides pins")
        check(ssh.connect(hostId: profile, automatic: true)["manualDisconnect"] as? Bool == true, "manual disconnect is sticky")
        let again = connect()
        check(again.identity == a.identity && again.channel != a.channel, "same target fresh master")
        check(!ssh.isCurrent(a.channel), "reconnect invalidates old capability")
        check(ssh.listHosts()?.first?["pinnedDirs"] as? [String] == ["~","/private"], "same server restores pins")

        let delayed = DispatchGroup()
        delayed.enter()
        DispatchQueue.global().async {
            let reply = ssh.readRemoteFile(hostId: again.channel, remotePath: "/delayed.md")
            precondition(reply["ok"] as? Bool == false && reply["content"] == nil, "stale successful reply escaped")
            delayed.leave()
        }
        for _ in 0..<500 {
            if fm.fileExists(atPath: root.appendingPathComponent("ready").path) { break }
            Thread.sleep(forTimeInterval: 0.01)
        }
        check(fm.fileExists(atPath: root.appendingPathComponent("ready").path), "old read is in flight")
        try target("other")
        check(ssh.listHosts()?.first?["connected"] as? Bool == false, "stale host hidden before health check")
        let requests = root.appendingPathComponent("requests")
        let inFlight = try Data(contentsOf: requests)
        let edited = ssh.writeRemoteFile(hostId: again.channel, remotePath: "/same.md",
                                         content: "old", expectedRevision: "same")
        check(edited["disconnected"] as? Bool == true, "target edit blocks writes before the next health check")
        check(try Data(contentsOf: requests) == inFlight, "write not submitted")
        check(ssh.health(hostId: profile)["connected"] as? Bool == false, "changed destination disconnected")
        let other = connect()
        check(ssh.health(hostId: profile)["connectionId"] as? String == other.channel, "health reports the new master")
        check(other.identity != a.identity, "alias with different host and same key is independent")
        check(ssh.listHosts()?.first?["pinnedDirs"] as? [String] == ["~"], "repointed alias has independent pins")
        check(ssh.togglePinnedDir(hostId: again.channel, dirPath: "/another") == nil, "stale pin refused")
        check(ssh.togglePinnedDir(hostId: other.channel, dirPath: "/other") == ["~","/other"], "new host pins isolated")
        try Data().write(to: root.appendingPathComponent("release"))
        check(delayed.wait(timeout: .now()+5) == .success, "old callback discarded")
        check(ssh.readRemoteFile(hostId: other.channel, remotePath: "/same.md")["target"] as? String == "other", "independent current read")
        let before = try Data(contentsOf: requests)
        check(ssh.readRemoteFile(hostId: again.channel, remotePath: "/same.md")["ok"] as? Bool == false, "retired read refused")
        check(ssh.writeRemoteFile(hostId: again.channel, remotePath: "/same.md", content: "old",
                                  expectedRevision: "same")["saved"] as? Bool == false,
              "retired write refused even with matching revision")
        check(ssh.fetchRemoteImageData(hostId: again.channel, remotePath: "/img.png") == nil, "old image refused")
        check(ssh.createRemoteFile(hostId: again.channel, dirPath: "/", fileName: "new")["ok"] as? Bool == false,
              "retired create refused")
        check(ssh.checkFiles(hostId: again.channel, paths: ["/same.md"], images: [])["ok"] as? Bool == false,
              "retired polling refused")
        let remote = RemoteVersionStore { try ssh.runRemoteJSON(hostId: $0, script: $1, payload: $2, timeout: $3) }
        for op in ["list", "read", "create", "documents"] {
            do {
                _ = try remote.handle(["key":"ssh:" + again.channel + ":/same.md", "op":op, "content":"old"])
                preconditionFailure("stale version operation accepted")
            } catch { checks += 1 }
        }
        check(try Data(contentsOf: requests) == before, "no stale requests reach another host")
        try target("final", "someone")
        check(ssh.health(hostId: profile)["connected"] as? Bool == false, "health detects a changed final user")
        check(connect().identity != a.identity, "account isolated")
        try target("final", "lab", 2222)
        check(connect().identity != a.identity, "port isolated")
        ssh.disconnect(hostId: profile)
        try target("final", key:keyB)
        check(connect().identity != a.identity, "rotated key isolated")
        check(ssh.listHosts()?.first?["pinnedDirs"] as? [String] == ["~"], "new key isolates pins")
        ssh.disconnect(hostId: profile)
        try target("final", key:"missing")
        check(ssh.connect(hostId: profile)["connected"] as? Bool == false, "missing fingerprint fails closed")
        try target("untrusted")
        check(ssh.connect(hostId: profile)["connected"] as? Bool == false, "SSH rejection cannot be overridden")
        try target("unknown", policy: "ask")
        let unknown = ssh.connect(hostId: profile, password: "fixture")
        check(unknown["connected"] as? Bool == false && unknown["needsPassword"] == nil &&
              (unknown["error"] as? String)?.contains("终端") == true, "noninteractive ask requires verification")
        try target("final", policy: "accept-new")
        check(connect().identity == a.identity, "honor explicit accept-new policy")
        ssh.disconnect(hostId: profile)
        try target("final", policy: "ask")
        check(ssh.connect(hostId: profile, password: "fixture")["connected"] as? Bool == true,
              "explicit password scoped to final SSH handshake")
        check(fm.fileExists(atPath: root.appendingPathComponent("askpass-checked").path),
              "askpass refuses proxy, wrong key and wrong endpoint")
        check(ssh.listHosts()?.first?["pinnedDirs"] as? [String] == ["~","/private"], "returning to first host restores its pins")
        let custom = ssh.saveCustomHost(["hostName":"final", "user":"lab", "defaultPath":"/work"])!
        let active = ssh.health(hostId: profile)["connectionId"] as! String
        let original = try Data(contentsOf: bookmarks)
        let malformed = Data("{".utf8)
        try malformed.write(to: bookmarks)
        check(ssh.listHosts() == nil && ssh.saveCustomHost(["hostName":"extra"]) == nil &&
              !ssh.removeCustomHost(id:custom.id) && ssh.togglePinnedDir(hostId:active, dirPath:"/other") == nil,
              "do not initialize over malformed profiles")
        check(try Data(contentsOf:bookmarks) == malformed, "retain the original damaged store")
        try original.write(to: bookmarks)
        try fm.setAttributes([.posixPermissions:0o200], ofItemAtPath:bookmarks.path)
        check(ssh.listHosts() == nil && ssh.saveCustomHost(["hostName":"extra"]) == nil, "unreadable profiles are not an empty store")
        try fm.setAttributes([.posixPermissions:0o600], ofItemAtPath:bookmarks.path)
        try fm.setAttributes([.posixPermissions:0o500], ofItemAtPath:root.path)
        check(ssh.saveCustomHost(["hostName":"extra"]) == nil && !ssh.removeCustomHost(id:custom.id) &&
              ssh.togglePinnedDir(hostId:active, dirPath:"/other") == nil, "failed writes do not acknowledge host or pin updates")
        check(ssh.connect(hostId:custom.id)["connected"] as? Bool == false, "do not publish a channel with an uncommitted default")
        try fm.setAttributes([.posixPermissions:0o700], ofItemAtPath:root.path)
        check(try Data(contentsOf:bookmarks) == original, "failed updates preserve profiles and pins")
        check(ssh.connect(hostId: custom.id)["connected"] as? Bool == true &&
              ssh.listHosts()?.last?["defaultPath"] as? String == "/work", "custom default bound after handshake")
        ssh.disconnect(hostId: custom.id)
        try target("other")
        check(ssh.connect(hostId: custom.id)["connected"] as? Bool == true &&
              ssh.listHosts()?.last?["defaultPath"] as? String == "~" &&
              ssh.listHosts()?.last?["pinnedDirs"] as? [String] == ["~"], "custom defaults isolated on identity change")
        let stored = try JSONSerialization.jsonObject(with: Data(contentsOf: bookmarks)) as? [String: Any]
        let overrides = stored?["overrides"] as? [String: [String: Any]]
        check(overrides?[profile]?["pinnedDirs"] as? [String] == ["/old"], "legacy bookmarks retained")
        let beforeRemoval = try Data(contentsOf: bookmarks)
        check(!ssh.removeCustomHost(id: custom.id), "an old delete button cannot disconnect a new channel")
        check(ssh.health(hostId: custom.id)["connected"] as? Bool == true, "delete preserves a live connection")
        check(try Data(contentsOf: bookmarks) == beforeRemoval, "delete preserves live profile and bookmarks")
        ssh.disconnect(hostId: custom.id)
        check(ssh.removeCustomHost(id: custom.id) && ssh.findHost(id: custom.id) == nil, "remove a disconnected custom profile")
        ssh.disconnect(hostId: profile)
        check(!ssh.removeCustomHost(id: profile) && ssh.findHost(id: profile) != nil, "reject deletion of SSH config hosts")
        print("\(checks) SSH identity and stale-channel checks passed")
    }
}
