"""Bounded-memory transfers. Only publish a fully closed, verified staging file."""
import asyncio
import contextlib
import os
import posixpath
import shlex
import tempfile
import uuid

import asyncssh


CHUNK = 128 * 1024


def _target(path, existing):
    root, ext = posixpath.splitext(path)
    candidate = path
    i = 0
    while posixpath.basename(candidate) in existing:
        i += 1
        candidate = f'{root}({i}){ext}'
    return candidate


def _temporary(path):
    return posixpath.join(posixpath.dirname(path), '.nssh-' + uuid.uuid4().hex + '.part')


def _check_size(expected, actual):
    if expected is not None and expected != actual:
        raise IOError(f'文件长度不符：预计 {expected} 字节，实际 {actual} 字节')


class FileTransfers:
    def _guard_transfer(self, cancel=None, *, shell=False):
        token, conn, channel = self.tool_token, self.conn, self.sftp
        def check():
            if cancel is not None and cancel.is_set():
                raise asyncio.CancelledError()
            if self.tool_token != token or self.conn is not conn or (not shell and self.sftp is not channel):
                raise ConnectionError('连接已改变，传输已停止')
        check()
        if shell and (conn is None or not self.password):
            raise RuntimeError('终端视图需要密码才能执行 sudo')
        if not shell and channel is None:
            raise RuntimeError('SFTP 未就绪')
        return check

    async def upload(self, remotepath, reader, cancel_ev=None, *, size=None, progress=None):
        check = self._guard_transfer(cancel_ev)
        channel = self.sftp
        directory = posixpath.dirname(remotepath) or '/'
        # A failed listing is not an empty directory. Never open the user's target for writing.
        names = set(await channel.listdir(directory))
        check()
        tmp = _temporary(remotepath)
        remote = await channel.open(tmp, 'xb')
        published = False
        try:
            total = 0
            try:
                while True:
                    check()
                    data = await reader.read(CHUNK)
                    check()
                    if not data:
                        break
                    await remote.write(data)
                    total += len(data)
                    if progress:
                        progress(total)
            finally:
                await remote.close()
            _check_size(size, total)
            _check_size(total, (await channel.stat(tmp)).size)
            for _ in range(32):
                check()
                target = _target(remotepath, names)
                try:
                    # Standard SFTP rename, not posix_rename: never replace an existing path.
                    await channel.rename(tmp, target)
                    published = True
                    return target, target != remotepath
                except (asyncssh.SFTPFailure, asyncssh.SFTPFileAlreadyExists, FileExistsError):
                    names = set(await channel.listdir(directory))
                    if posixpath.basename(target) not in names:
                        raise
            raise IOError('同名冲突过多，请重试')
        finally:
            if not published:
                with contextlib.suppress(Exception):
                    await channel.remove(tmp)

    async def shell_upload(self, remotepath, reader, cancel_ev=None, *, size=None, progress=None):
        check = self._guard_transfer(cancel_ev, shell=True)
        conn, password = self.conn, self.password
        tmp = _temporary(remotepath)
        q = shlex.quote
        directory = posixpath.dirname(remotepath) or '/'
        marker = uuid.uuid4().hex

        async def run(script):
            result = await conn.run('sudo -S -p "" -- bash -c ' + q(script),
                                    input=password + '\n', check=False, timeout=30)
            if result.returncode:
                raise IOError(result.stderr.strip() or '远程文件操作失败')
            return result.stdout

        # sudo can either consume the password or use cached authentication. The
        # marker keeps both cases separate from the binary stream (including NULs).
        script = f'''set -euC
umask 077
while IFS= read -r line; do [ "$line" != {marker} ] || break; done
[ "$line" = {marker} ]
tmp={q(tmp)}
exec 3>"$tmp"
trap 'rm -f -- "$tmp"' EXIT
echo READY
exec 4<&0
cat <&4 >&3 &
writer=$!
while kill -0 "$writer" 2>/dev/null; do stat -c %s -- "$tmp"; sleep 0.4; done
wait "$writer"
exec 3>&-
stat -c %s -- "$tmp"
trap - EXIT'''
        command = 'sudo -S -p "" -- bash -c ' + q(script)
        names = set((await run('find ' + q(directory) + " -maxdepth 1 -mindepth 1 -printf '%f\\0'")).split('\0'))
        check()
        owned = False
        try:
            async with conn.create_process(command, encoding=None) as proc:
                proc.stdin.write((password + '\n' + marker + '\n').encode())
                if await asyncio.wait_for(proc.stdout.readline(), 30) != b'READY\n':
                    raise IOError('无法创建远程临时文件')
                owned = True

                async def acknowledgements():
                    count = None
                    async for line in proc.stdout:
                        count = int(line)
                        if progress:
                            progress(count)
                    return count

                ack = asyncio.create_task(acknowledgements())
                total = 0
                try:
                    while True:
                        check()
                        data = await reader.read(CHUNK)
                        check()
                        if not data:
                            break
                        proc.stdin.write(data)
                        await asyncio.wait_for(proc.stdin.drain(), 60)
                        total += len(data)
                    proc.stdin.write_eof()
                    written = await asyncio.wait_for(ack, 60)
                    await asyncio.wait_for(proc.wait_closed(), 30)
                    if proc.returncode:
                        raise IOError('远端写入失败')
                    _check_size(size, total)
                    _check_size(total, written)
                finally:
                    ack.cancel()
                    await asyncio.gather(ack, return_exceptions=True)
            for _ in range(32):
                check()
                target = _target(remotepath, names)
                # Linking is atomic and never replaces a file or follows a directory symlink.
                result = await run(f'if ln -T -- {q(tmp)} {q(target)} 2>/dev/null; then echo OK; '
                                   f'elif [ -e {q(target)} ] || [ -L {q(target)} ]; then echo EXISTS; else exit 1; fi')
                if result.strip() == 'OK':
                    return target, target != remotepath
                if result.strip() != 'EXISTS':
                    raise IOError('远端提交结果未知，请刷新目录')
                names.add(posixpath.basename(target))
            raise IOError('同名冲突过多，请重试')
        finally:
            if owned:
                with contextlib.suppress(Exception):
                    await run('rm -f -- ' + q(tmp))

    async def _read_file(self, path, write, shell):
        check = self._guard_transfer(shell=shell)
        total = 0

        async def consume(stream):
            nonlocal total
            while True:
                chunk = await asyncio.wait_for(stream.read(CHUNK), 120)
                check()
                if not chunk:
                    break
                await write(chunk)
                total += len(chunk)

        if shell:
            script = 'set -e; file=' + shlex.quote(path) + '; test -f "$file"; stat -Lc %s -- "$file"; cat -- "$file"'
            command = 'sudo -S -p "" -- bash -c ' + shlex.quote(script)
            async with self.conn.create_process(command, encoding=None) as proc:
                proc.stdin.write((self.password + '\n').encode())
                proc.stdin.write_eof()
                header = await asyncio.wait_for(proc.stdout.readline(), 30)
                if not header.strip().isdigit():
                    raise IOError('无法读取远端文件，请检查文件类型和权限')
                expected = int(header)
                await consume(proc.stdout)
                await asyncio.wait_for(proc.wait_closed(), 30)
                if proc.returncode:
                    raise IOError('远端文件读取失败')
        else:
            remote = await self.sftp.open(path, 'rb')
            try:
                expected = (await remote.stat()).size
                await consume(remote)
            finally:
                await remote.close()
        check()
        _check_size(expected, total)
        return total

    async def _save_file(self, path, destination, shell):
        check = self._guard_transfer(shell=shell)
        directory = os.path.dirname(os.path.abspath(destination))
        output = tempfile.NamedTemporaryFile(dir=directory, prefix='.nssh-', suffix='.part', delete=False)
        tmp = output.name
        try:
            with output as stream:
                async def write(data):
                    stream.write(data)
                total = await self._read_file(path, write, shell)
                stream.flush()
                os.fsync(stream.fileno())
            check()
            os.replace(tmp, destination)
            return total
        finally:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(tmp)

    async def download_to_local(self, remotepath, localpath):
        return await self._save_file(remotepath, localpath, False)

    async def shell_download_to_local(self, remotepath, localpath):
        return await self._save_file(remotepath, localpath, True)

    async def download(self, remotepath, resp):
        return await self._read_file(remotepath, resp.write, False)

    async def shell_download(self, remotepath, resp):
        return await self._read_file(remotepath, resp.write, True)
