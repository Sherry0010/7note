"""Run with python3 web/tests/test_ssh_files.py. Does not require an SSH server."""

import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest


def script(name):
    source = (Path(__file__).resolve().parents[2] / 'macos/Sources/SSHManager.swift').read_text()
    body = source.split('let ' + name + ' = #"""', 1)[1].split('"""#', 1)[0]
    return textwrap.dedent(body)


def run(code, payload):
    return subprocess.check_output(
        [sys.executable, '-I', '-B', '-X', 'utf8', '-c', code],
        input=json.dumps(payload).encode(), timeout=5)


class RemoteFiles(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.note = Path(d.name) / "文 档's.md"
        self.note.write_bytes('文档\r\n'.encode())

    def rpc(self, op, **args):
        return json.loads(run(script('fileScript'), dict(op=op, path=str(self.note), **args)))

    def test_save(self):
        for mode in [0o600, 0o640, 0o644, 0o660, 0o664, 0o755]:
            with self.subTest(mode=oct(mode)):
                self.note.chmod(mode)
                prev = self.note.stat()
                original = self.rpc('read')
                self.assertEqual(original['revision'], hashlib.sha256(self.note.read_bytes()).hexdigest())
                body = str(mode) + ' 🌟\r\n\n'
                saved = self.rpc('write', expectedRevision=original['revision'], content=body)
                self.assertTrue(saved['saved'])
                self.assertEqual(self.note.read_bytes(), body.encode())
                self.assertEqual(saved['revision'], self.rpc('read')['revision'])
                now = self.note.stat()
                self.assertEqual((stat.S_IMODE(now.st_mode), now.st_uid, now.st_gid),
                                 (mode, prev.st_uid, prev.st_gid))
                self.assertFalse(list(self.note.parent.glob('.7note-*')))

    def test_same_timestamp_and_size(self):
        path = str(self.note)
        current = self.rpc('check', paths=[path], images=[])['files'][path]
        known = {path: [current['identity'], current['revision']]}
        cached = self.rpc('check', paths=[path], images=[], known=known)['files'][path]
        self.assertEqual(cached['revision'], current['revision'])
        self.assertNotIn('identity', cached)
        stamp = self.note.stat().st_mtime_ns
        self.note.write_bytes('外改\r\n'.encode())
        os.utime(self.note, ns=(stamp, stamp))
        changed = self.rpc('check', paths=[path], images=[], known=known)['files'][path]
        self.assertNotEqual(current['revision'], changed['revision'])
        for force in (False, True):
            conflict = self.rpc('write', expectedRevision=current['revision'], force=force, content='local')
            self.assertTrue(conflict['conflict'])
            self.assertEqual(conflict['revision'], changed['revision'])
        self.assertEqual(self.note.read_text(), '外改\n')
        self.assertTrue(self.rpc('write', expectedRevision=changed['revision'], force=True, content='')['saved'])
        self.assertEqual(self.note.read_bytes(), b'')

    def test_moved_or_linked_file(self):
        target = self.note.rename(self.note.with_name('moved.md'))
        self.assertTrue(self.rpc('write', force=True, content='new')['missing'])
        self.assertFalse(self.note.exists())
        self.note.symlink_to(target)
        self.assertFalse(self.rpc('write', force=True, content='new')['saved'])
        self.assertTrue(self.note.is_symlink())
        self.assertEqual(target.read_bytes(), '文档\r\n'.encode())

    def test_write_requires_digest_even_for_explicit_overwrite(self):
        original = self.note.read_bytes()
        for force in (False, True):
            res = self.rpc('write', expectedMtime=int(self.note.stat().st_mtime), force=force, content='stale')
            self.assertTrue(res['conflict'])
            self.assertEqual(res['revision'], hashlib.sha256(original).hexdigest())
            self.assertEqual(self.note.read_bytes(), original)

    def test_external_edit_during_staging(self):
        # Inject a write immediately after flushing the temporary file, then
        # simulate a filesystem whose metadata cannot distinguish the change.
        hook = textwrap.dedent('''\
            import os
            flush = os.fsync
            def external_edit(fd):
                flush(fd)
                with open(request['path'], 'wb') as other:
                    other.write('外改\\r\\n'.encode())
                globals()['stamp'] = lambda _: ()
            os.fsync = external_edit
        ''')
        revision = self.rpc('read')['revision']
        result = json.loads(run(hook + script('fileScript'), dict(
            op='write', path=str(self.note), expectedRevision=revision, content='editor')))
        self.assertTrue(result['conflict'])
        self.assertEqual(result['revision'], hashlib.sha256(self.note.read_bytes()).hexdigest())
        self.assertEqual(self.note.read_bytes(), '外改\r\n'.encode())
        self.assertFalse(list(self.note.parent.glob('.7note-*')))

    def test_create_is_exclusive(self):
        original = self.note.read_bytes()
        self.assertFalse(self.rpc('create')['ok'])
        self.assertEqual(self.note.read_bytes(), original)
        self.note.unlink()
        other = self.note.with_name('another.md')
        self.note.symlink_to(other)
        self.assertFalse(self.rpc('create')['ok'])
        self.assertFalse(other.exists())
        self.note.unlink()
        created = self.rpc('create')
        self.assertTrue(created['ok'])
        self.assertEqual(created['title'], self.note.name)
        self.assertEqual(created['remotePath'], str(self.note))
        self.assertEqual(self.note.read_bytes(), b'')

    def test_image_refresh(self):
        path = self.note.with_suffix('.png')
        path.write_bytes(b'\x89PNG\x00\n1')
        result = self.rpc('check', paths=[str(self.note)], images=[str(path)])
        rev = result['images'][str(path)]['revision']
        fetch = dict(path=str(path), cached=rev)
        self.assertEqual(run(script('imageScript'), fetch), (rev + '\n').encode())
        path.write_bytes(b'\x89PNG\x00\n222')
        header, data = run(script('imageScript'), fetch).split(b'\n', 1)
        self.assertNotEqual(header.decode(), rev)
        self.assertEqual(data, path.read_bytes())
        path.unlink()
        result = self.rpc('check', paths=[str(self.note)], images=[str(path)])
        self.assertTrue(result['images'][str(path)]['missing'])
        self.assertEqual(result['files'][str(self.note)]['revision'], self.rpc('read')['revision'])


if __name__ == '__main__':
    unittest.main()
