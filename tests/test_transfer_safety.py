"""File transfers use only loopback SSH and disposable directories."""
import asyncio
import ast
import contextlib
import json
import os
from pathlib import Path
import shlex
import shutil
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock

import asyncssh
from aiohttp import web
from test_storage_tools import session


def reader(data):
    stream = asyncio.StreamReader()
    stream.feed_data(data)
    stream.feed_eof()
    return stream


class LocalServer(asyncssh.SSHServer):
    def begin_auth(self, username):
        return False


class TransferTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.s = session()
        self.s.sftp = AsyncMock()

    async def test_upload_ticket_ownership_progress_and_expiry(self):
        source = Path(__file__).resolve().parents[1] / 'source' / 'main.py'
        tree = ast.parse(source.read_text('utf-8-sig'))
        names = {'_file_session', '_upload_job', 'json_ok', 'json_err'}
        nodes = [n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
                 and (n.name in names or n.name.startswith('api_sftp_upload'))]
        self.s.status = 'connected'
        env = dict(asyncio=asyncio, os=os, web=web, UPLOADS={}, get_session=lambda sid: self.s)
        exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), 'exec'), env)
        req = SimpleNamespace(query={'sid': self.s.sid, 'token': self.s.tool_token, 'path':'/file'},
                              content=reader(b'abc'), content_length=3)
        async def begin():
            response = await env['api_sftp_upload_begin'](req)
            req.query['upload_id'] = json.loads(response.body)['data']['upload_id']
        await begin()
        timer = env['UPLOADS'][req.query['upload_id']]['expiry']
        await env['api_sftp_upload_cancel'](req)
        self.assertTrue(timer.cancelled())
        self.assertFalse(env['UPLOADS'])
        self.assertEqual((await env['api_sftp_upload'](req)).status,409)
        await begin()
        other = SimpleNamespace(query=dict(req.query, sid='other'))
        self.assertEqual((await env['api_sftp_upload_cancel'](other)).status,404)
        stale = SimpleNamespace(query=dict(req.query, token='old'))
        with self.assertRaises(web.HTTPConflict):
            await env['api_sftp_upload'](stale)
        async def upload(path, stream, *, size, progress, cancel_ev):
            self.assertEqual(await stream.read(), b'abc')
            progress(size)
            result = await env['api_sftp_upload_progress'](req)
            self.assertEqual(json.loads(result.body)['data']['written'],3)
            self.assertEqual((await env['api_sftp_upload'](req)).status,409)
            return path, False
        self.s.upload = upload
        self.assertEqual((await env['api_sftp_upload'](req)).status,200)
        self.assertFalse(env['UPLOADS'])

    async def test_real_sftp_binary_collision_empty_and_cancellation(self):
        remote = self.root / 'remote'
        remote.mkdir()
        key = asyncssh.generate_private_key('ssh-ed25519')
        async with asyncssh.listen('127.0.0.1', 0, server_factory=LocalServer, server_host_keys=[key],
                sftp_factory=lambda chan: asyncssh.SFTPServer(chan, chroot=str(remote))) as server:
            async with asyncssh.connect('127.0.0.1', server.get_port(), known_hosts=None) as conn:
                self.s.conn = conn
                async with conn.start_sftp_client() as channel:
                    self.s.sftp = channel
                    data = bytes(range(256)) * 2300
                    (remote / 'file.bin').write_bytes(b'old')
                    progress = []
                    saved = await self.s.upload('/file.bin', reader(data), size=len(data), progress=progress.append)
                    self.assertEqual(saved, ('/file(1).bin', True))
                    self.assertEqual(progress[-1], len(data))
                    self.assertGreater(len(progress), 1)
                    self.assertEqual((remote / 'file.bin').read_bytes(), b'old')
                    await self.s.download_to_local(saved[0], self.root / 'copy')
                    self.assertEqual((self.root / 'copy').read_bytes(), data)
                    await self.s.upload('/empty', reader(b''), size=0)
                    self.assertEqual((remote / 'empty').stat().st_size, 0)
                    cancel = asyncio.Event()
                    with self.assertRaises(asyncio.CancelledError):
                        await self.s.upload('/file.bin', reader(data), cancel, progress=lambda _: cancel.set())
                    self.assertEqual((remote / 'file.bin').read_bytes(), b'old')
                    self.assertFalse(list(remote.glob('*.part')))

    async def test_unreadable_directory_and_early_cancel_never_write(self):
        channel = self.s.sftp
        channel.listdir.side_effect = PermissionError('denied')
        with self.assertRaises(PermissionError):
            await self.s.upload('/original', reader(b'new'))
        cancel = asyncio.Event()
        cancel.set()
        with self.assertRaises(asyncio.CancelledError):
            await self.s.upload('/original', reader(b'new'), cancel)
        channel.open.assert_not_awaited()
        channel.remove.assert_not_awaited()

    async def test_failed_close_or_reconnect_never_publishes(self):
        for failure in ('close', 'reconnect', 'size'):
            channel = self.s.sftp = AsyncMock()
            channel.listdir.return_value = ['original']
            channel.stat.return_value.size = 1
            handle = channel.open.return_value
            if failure == 'close':
                handle.close.side_effect = IOError('disk full')
            if failure == 'reconnect':
                handle.write.side_effect = lambda _: setattr(self.s, 'tool_token', 'new-generation')
            with self.assertRaises(IOError):
                await self.s.upload('/original', reader(b'new'))
            handle.close.assert_awaited_once()
            channel.rename.assert_not_awaited()
            tmp, mode = channel.open.call_args.args
            self.assertEqual(mode, 'xb')
            self.assertTrue(tmp.endswith('.part'))
            channel.remove.assert_awaited_once_with(tmp)

    async def test_collision_after_listing_does_not_overwrite(self):
        channel = self.s.sftp
        channel.listdir.side_effect = [[], ['one.txt']]
        channel.stat.return_value.size = 3
        channel.rename.side_effect = [FileExistsError(), None]
        self.assertEqual(await self.s.upload('/one.txt', reader(b'new')), ('/one(1).txt', True))
        self.assertEqual(channel.rename.call_count, 2)

    async def test_local_original_survives_broken_or_truncated_stream_and_close(self):
        target = self.root / 'original'
        target.write_bytes(b'original')
        for failure in ('disconnect', 'short', 'close'):
            handle = self.s.sftp.open.return_value = AsyncMock()
            handle.stat.return_value.size = 3 if failure == 'close' else 5
            handle.read.side_effect = [b'new', ConnectionError() if failure == 'disconnect' else b'']
            if failure == 'close':
                handle.close.side_effect = IOError('remote close')
            with self.assertRaises(IOError):
                await self.s.download_to_local('/file', target)
            self.assertEqual(target.read_bytes(), b'original')
            handle.close.assert_awaited_once()
            self.assertFalse(list(self.root.glob('*.part')))

    async def test_sftp_initialization_never_waits_for_diagnostic_listing(self):
        channel = AsyncMock()
        self.s.conn.start_sftp_client = AsyncMock(return_value=channel)
        self.assertTrue(await asyncio.wait_for(self.s._start_sftp(), 1))
        channel.listdir.assert_not_awaited()
        channel.realpath.assert_not_awaited()

    async def test_incomplete_service_check_is_not_healthy(self):
        self.s.conn.run.side_effect = TimeoutError('timeout')
        result = await self.s.check_failed_services()
        self.assertFalse(result['complete'])
        self.assertFalse(any(result['checks'].values()))
        self.assertTrue(result['notes'])

    async def test_missing_optional_collectors_are_distinct_from_failures(self):
        for code, complete in [(127, True), (1, False)]:
            self.s.conn.run.side_effect = lambda cmd, **kw: SimpleNamespace(
                stdout='', returncode=0 if 'systemctl' in cmd else code)
            result = await self.s.check_failed_services()
            self.assertEqual(result['complete'], complete)
            self.assertIs(result['checks']['docker'], None if complete else False)
        self.s.conn.run.side_effect = None
        self.s.conn.run.return_value = SimpleNamespace(stdout='', returncode=127)
        self.assertFalse((await self.s.check_failed_services())['complete'])

    async def test_binary_shell_stream_with_and_without_cached_sudo(self):
        bash = 'C:/Program Files/Git/bin/bash.exe' if os.name == 'nt' else shutil.which('bash')
        if not bash or not Path(bash).exists():
            self.skipTest('Bash unavailable')

        @contextlib.asynccontextmanager
        async def process(command, encoding=None):
            script = shlex.split(command)[-1]
            if not cached:
                script = 'IFS= read -r unused\n' + script
            child = await asyncio.create_subprocess_exec(bash, '-c', script, stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            child.wait_closed = child.wait
            try:
                yield child
            finally:
                child.stdin.close()
                await asyncio.wait_for(child.wait(), 8)

        async def run(command, input, **kwargs):
            async with process(command) as child:
                stdout, stderr = await child.communicate(input.encode())
                return SimpleNamespace(returncode=child.returncode, stdout=stdout.decode(), stderr=stderr.decode())

        self.s.conn = SimpleNamespace(create_process=process, run=run)
        target = self.root / "a 'test.bin"
        target.write_bytes(b'original')
        for cached, data in ((True, bytes(range(256))*2048), (False, b'')):
            progress = []
            saved, renamed = await asyncio.wait_for(self.s.shell_upload(target.as_posix(), reader(data),
                size=len(data), progress=progress.append), 20)
            self.assertTrue(renamed)
            self.assertEqual(progress[-1], len(data))
            self.assertEqual(target.read_bytes(), b'original')
            self.assertEqual(Path(saved).read_bytes(), data)
            await self.s.shell_download_to_local(saved, self.root / 'copy')
            self.assertEqual((self.root / 'copy').read_bytes(), data)
            self.assertFalse(list(self.root.glob('*.part')))
