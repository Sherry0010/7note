import CryptoKit
import Foundation

/// Hosts own their history. Only the connection alias travels in the bridge key.
/// On the server the absolute path identifies a document across SSH aliases.
struct RemoteVersionStore {
    typealias Row = [String: Any]
    typealias Transport = (String, String, Row, TimeInterval) throws -> Row
    let transport: Transport

    init(transport: @escaping Transport = { host, script, payload, timeout in
        try SSHManager.shared.runRemoteJSON(hostId: host, script: script, payload: payload, timeout: timeout)
    }) {
        self.transport = transport
    }

    private static func error(_ message: String) -> Error {
        NSError(domain: "7note.remoteVersions", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }

    func handle(_ request: Row, legacy: VersionStore) throws -> Row {
        guard let key = request["key"] as? String, key.hasPrefix("ssh:"),
              let split = key.dropFirst(4).firstIndex(of: ":"),
              let host = key.dropFirst(4).prefix(while: { $0 != ":" }).removingPercentEncoding, !host.isEmpty,
              let op = request["op"] as? String, ["list", "documents", "read", "create", "migrate"].contains(op)
        else { throw Self.error("无效的 SSH 版本请求") }

        let prefix = String(key[...split])
        let path = String(key[key.index(after: split)...])
        let backupPath = request["backupPath"] as? String ?? "~/Desktop/CODEX/7note/backup"

        func send(_ action: String, path: String, values: Row = [:]) throws -> Row {
            var payload = values
            payload["op"] = action
            payload["path"] = path
            payload["backupPath"] = backupPath
            let reply = try transport(host, Self.script, payload, 30)
            if let message = reply["error"] as? String { throw Self.error(message) }
            return reply
        }

        if op == "migrate" {
            let rows = try legacy.legacyVersions(prefix: prefix)
            let prepared = try send("prepare", path: "", values: ["ids": rows.compactMap { $0["id"] as? String }])
            guard let pending = prepared["pending"] as? [String] else { throw Self.error("无法读取服务器迁移记录") }
            let ids = Set(pending)
            var count = 0
            for var row in rows {
                guard let id = row["id"] as? String, ids.contains(id),
                      let oldKey = row.removeValue(forKey: "key") as? String else { continue }
                let original = try legacy.handle(["op": "read", "key": oldKey, "id": id])
                guard let content = original["content"] as? String else { throw Self.error("旧版本正文损坏") }
                let digest = SHA256.hash(data: Data(content.utf8)).map { String(format: "%02x", $0) }.joined()
                row["content"] = content
                row["expectedDigest"] = digest
                let result = try send("import", path: String(oldKey.dropFirst(prefix.count)), values: row)
                guard result["digest"] as? String == digest else { throw Self.error("服务器迁移校验失败") }
                if result["skipped"] as? Bool == false { count += 1 }
            }
            return ["migrated": count]
        }

        var result = try send(op, path: path, values: request)
        if let docs = result["documents"] as? [Row] {
            result["documents"] = docs.compactMap { doc -> Row? in
                guard let path = doc["path"] as? String, path.hasPrefix("/") else { return nil }
                var mapped = doc
                mapped.removeValue(forKey: "path")
                mapped["key"] = prefix + path
                return mapped
            }
        }
        return result
    }

    // Executed via SSH with a JSON request on stdin. No user-controlled strings
    // are interpolated into the program or the shell command.
    private static let script = #"""
import fcntl, hashlib, json, os, re, stat, sys, tempfile, time, uuid
from pathlib import Path

os.umask(0o077)
request = json.loads(sys.stdin.buffer.read().decode('utf-8'))
op = request['op']
path = request['path']
automatic = ('auto', 'initial')
protected = ('beforeRestore', 'restore', 'beforeReload', 'beforeOverwrite')

def require(ok, message='备份元数据校验失败'):
    if not ok:
        raise ValueError(message)

def digest(data):
    return hashlib.sha256(data).hexdigest()

def folder(directory, private=True):
    directory.mkdir(mode=0o700, exist_ok=True)
    s = directory.lstat()
    require(stat.S_ISDIR(s.st_mode) and s.st_uid == os.geteuid(), '备份目录类型或所有者不正确')
    require(not (s.st_mode & (0o077 if private else 0o022)), '备份目录权限过宽，请使用私有目录')
    return directory

def checked(file):
    s = file.lstat()
    require(stat.S_ISREG(s.st_mode) and s.st_uid == os.geteuid() and not (s.st_mode & 0o077))
    return file.read_bytes()

def atomic(file, value):
    data = value if isinstance(value, bytes) else json.dumps(value, ensure_ascii=False).encode('utf-8')
    fd, tmp = tempfile.mkstemp(dir=str(file.parent), prefix='.writing-')
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
            f.flush()
            os.fsync(fd)
        os.replace(tmp, str(file))
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)

def valid_id(value):
    require(isinstance(value, str) and str(uuid.UUID(value)) == value.lower())
    return value

def doc_id(name):
    return digest(name.encode('utf-8'))

def snapshot(key):
    require(re.fullmatch('[0-9a-f]{64}', key))
    return folder(snapshots/key[:2]) / (key + '.md')

def metadata(directory):
    folder(directory)
    info = json.loads(checked(directory/'document.json').decode('utf-8'))
    require(doc_id(info['path']) == directory.name)
    return info

def records(directory):
    versions = folder(directory/'versions')
    for file in versions.glob('*.json'):
        row = json.loads(checked(file).decode('utf-8'))
        require(file.name == version_filename(row))
        require(re.fullmatch('[0-9a-f]{64}', row['digest']))
        require(row['kind'] in automatic + protected + ('manual',))
        yield row

def version_filename(row):
    return '%d_%s.json' % (row['createdAt'], valid_id(row['id']))

def order(row):
    return row['createdAt'], row['sequence']

def public(row):
    return {k: row[k] for k in ('id','createdAt','kind','name','note','bytes')}

def all_docs():
    for directory in documents.iterdir():
        if re.fullmatch('[0-9a-f]{64}', directory.name):
            yield directory, metadata(directory)

def prune(directory, rows, new):
    # Build the retention plan before writing anything. A protected snapshot
    # keeps its bytes alive even if another path referred to them temporarily.
    limits = request.get('limits', {})
    def limit(key, default):
        n = limits.get(key, default)
        return n if type(n) is int and 0 < n <= 1000000 else default
    days, count = limit('days', 30), limit('count', 100)
    budget = limit('mb', 2048)*1024*1024
    files = {}
    expired = []
    for other, _ in all_docs():
        auto_count = 0
        current = [new] + rows if other == directory else sorted(records(other), key=order, reverse=True)
        for row in current:
            age = new['createdAt'] - row['createdAt']
            auto = row['kind'] in automatic
            if auto:
                auto_count += 1
            entry = (other/'versions'/version_filename(row), row)
            refs = files.setdefault(row['digest'], [])
            if (auto and (auto_count > count or age > days*86400000)) or (
                    row['kind'] in protected and age > max(30, days)*86400000):
                expired.append(entry)
            else:
                refs.append(entry)
    used = sum(refs[0][1]['bytes'] for refs in files.values() if refs)
    if used > budget:
        candidates = [refs for key, refs in files.items() if refs and key != new['digest']
                      and all(row['kind'] in automatic for _, row in refs)]
        for refs in sorted(candidates, key=lambda refs: max(order(row) for _, row in refs)):
            used -= refs[0][1]['bytes']
            expired.extend(refs)
            refs.clear()
            if used <= budget:
                break
    require(used <= budget, '服务器备份空间不足，请提高容量上限')
    return expired, [key for key, refs in files.items() if not refs]

def handle():
    if op == 'prepare':
        return {'pending':[i for i in request['ids'] if not (receipts/valid_id(i)).exists()]}
    if op == 'documents':
        docs = []
        for directory, info in all_docs():
            last = max(records(directory), key=order, default=None)
            if last:
                docs.append(dict(info, createdAt=last['createdAt']))
        return {'documents':sorted(docs, key=lambda d:d['createdAt'], reverse=True)}
    require(path.startswith('/') and chr(0) not in path, '远程文件路径无效')
    directory = documents/doc_id(path)
    info = directory/'document.json'
    rows = []
    if directory.exists() and info.exists():
        require(metadata(directory)['path'] == path)
        rows = sorted(records(directory), key=order, reverse=True)
    if op == 'list':
        return {'versions':[public(row) for row in rows]}
    if op == 'read':
        row = next((r for r in rows if r['id'] == request['id']), None)
        require(row, '未找到此文档的历史版本')
        data = checked(snapshot(row['digest']))
        require(digest(data) == row['digest'], '备份内容校验失败，无法恢复')
        return {'content':data.decode('utf-8'), 'version':public(row)}

    require(op in ('create', 'import'))
    kind = request['kind']
    require(kind in automatic + protected + ('manual',), '无效的版本类型')
    data = request['content'].encode('utf-8')
    key = digest(data)
    blob = snapshot(key)
    folder(directory)
    versions = folder(directory/'versions')
    if not info.exists():
        atomic(info, {'path':path, 'title':request.get('title') or os.path.basename(path)})
    importing = op == 'import'
    existing = None
    if importing:
        require(key == request['expectedDigest'], '迁移正文校验失败')
        identifier = valid_id(request['id'])
        created = int(request['createdAt'])
        existing = next((r for r in rows if r['id'] == identifier), None)
        require(not existing or existing['digest'] == key, '旧版本标识冲突')
    else:
        identifier = str(uuid.uuid4())
        created = int(time.time()*1000)
        if rows:
            created = max(created, rows[0]['createdAt']+1)
            if kind in automatic and rows[0]['digest'] == key:
                existing = rows[0]
    row = existing or dict(id=identifier, createdAt=created, kind=kind, name=request.get('name',''),
                           note=request.get('note',''), bytes=len(data), digest=key,
                           sequence=max((r['sequence'] for r in rows), default=0)+1)
    expired, unused = ([], []) if existing or importing else prune(directory, rows, row)
    if not blob.exists() or checked(blob) != data:
        atomic(blob, data)
    require(digest(checked(blob)) == key, '服务器快照写入校验失败')
    if not existing:
        atomic(versions/version_filename(row), row)
    if importing:
        # Keep migration receipts after expiry, so reconnect never resurrects pruned history.
        atomic(receipts/identifier, key.encode('ascii'))
    for file, _ in expired:
        file.unlink()
    for old in unused:
        file = snapshot(old)
        if file.exists() and digest(checked(file)) == old:
            file.unlink()
    return {'version':public(row), 'skipped':bool(existing), 'digest':key}

try:
    raw = request['backupPath']
    require(raw.startswith(('~/','/')) and not any(ord(c)<32 for c in raw)
            and not set(raw.split('/')).intersection(('.', '..')), '无效的服务器备份目录')
    root = Path(os.path.expanduser(raw))
    require(root not in (Path.home(), Path('/')), '请指定单独的备份目录')
    root.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    folder(root, private=False)
    # Lock the directory across client processes, including readers and garbage collection.
    lock = os.open(str(root), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    fcntl.flock(lock, fcntl.LOCK_EX)
    marker = root/'.7note-v1'
    if not marker.exists():
        require(not any((root/name).exists() for name in ('documents','snapshots','imports')),
                '目录中已有同名数据，请指定独立的服务器备份目录')
        atomic(marker, b'7note')
    require(checked(marker) == b'7note')
    documents, snapshots, receipts = (folder(root/name) for name in ('documents','snapshots','imports'))
    answer = handle()
except (OSError, ValueError, KeyError, TypeError) as exc:
    answer = {'error':'SSH 版本备份失败：' + str(exc)}
print(json.dumps(answer, ensure_ascii=True))
"""#
}
