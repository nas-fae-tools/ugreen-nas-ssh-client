"""SSH 会话核心：连接串解析、asyncssh 连接管理、交互式 Shell 与 SFTP。"""
from __future__ import annotations

import asyncio
import json
import os
import posixpath
import re
import shlex
import socket
import stat
import time
import uuid
from pathlib import Path
from typing import Any, Optional

import asyncssh

from aiohttp import web

from utils import boot_log
from tools_safety import StorageTools, check_connection, tool_operation
from file_transfer import FileTransfers


# ---------------------------------------------------------------------------
# 连接串解析
# ---------------------------------------------------------------------------
def parse_connection(text: str) -> tuple[str, int]:
    """从用户输入中解析出 (host, port)。

    支持两种形态：
      1) JSON 对象：{"port":42607,"ip":"43.248.128.15"}  （ip 也可为域名）
         兼容键名：ip/host/hostname，port/ports
      2) 纯文本 host:port，例如 43.248.128.15:22 或 nas.example.com:2222
    """
    if text is None:
        raise ValueError("连接信息为空")
    s = text.strip()
    if not s:
        raise ValueError("连接信息为空")

    # 优先尝试抽取 JSON 对象（兼容前后带括号/说明文字的情况）
    start = s.find("{")
    end = s.rfind("}")
    if start != -1 and end > start:
        try:
            obj = json.loads(s[start : end + 1])
        except json.JSONDecodeError as e:
            raise ValueError(f"JSON 解析失败：{e}")
        host = obj.get("ip") or obj.get("host") or obj.get("hostname")
        port = obj.get("port") or obj.get("ports")
        if not host:
            raise ValueError("JSON 中缺少 ip / host 字段")
        if port is None:
            raise ValueError("JSON 中缺少 port 字段")
        return str(host).strip(), int(port)

    # 退化为 host:port
    m = re.match(r"^\s*([^:\s]+)\s*:?\s*(\d{1,5})\s*$", s)
    if m:
        return m.group(1).strip(), int(m.group(2))

    raise ValueError("无法识别连接格式，请使用 {\"ip\":\"...\",\"port\":...} 或 host:port")


# ---------------------------------------------------------------------------
# 会话管理
# ---------------------------------------------------------------------------
class Session(StorageTools, FileTransfers):
    def __init__(self, sid: str, name: str, host: str, port: int,
                 username: str, password: Optional[str],
                 private_key: Optional[str], passphrase: Optional[str],
                 auto_sudo: bool = False, light_mode: bool = False,
                 sftp_auto: bool = True):
        self.sid = sid
        self.name = name
        # Independent of the SSH display name, which may contain an auto label.
        self.recording_label = (name or "").strip()
        self.host = host
        self.port = port
        self.username = username
        self.password = password
        self.private_key = private_key
        self.passphrase = passphrase
        self.auto_sudo = auto_sudo    # 登录后自动 sudo -i 用同密码进入 root
        self.light_mode = light_mode  # v1.44 轻量连接：跳过 SFTP/账号预检，仅终端（测速服务器等菜单型设备）
        # v1.70：SFTP 默认连接开关（设置全局项）。创建会话时从 SETTINGS 快照到此，
        # 之后重连沿用会话自身的取值——设置变更只影响之后新建的连接，已连接会话不受影响。
        self.sftp_auto = sftp_auto

        self.conn: Optional[asyncssh.SSHClientConnection] = None
        self.sftp = None
        self.sftp_available = False   # v1.32: SFTP 子系统是否可用（不可用时降级为终端视图）
        self.stdin = None          # SSHWriter
        self.stdout = None         # SSHReader
        self.stderr = None         # SSHReader
        self.status = "init"       # init | connecting | connected | error | closed
        self.last_error: Optional[str] = None
        self.created_at = time.time()
        self.recording = None  # 临时会话级记录，停止/重连保留，关闭卡片才结束。
        # v1.94：快照还原后台合并任务状态（dm snapshot-merge 进度监视）
        self.restore_job: dict = {}
        self.restore_task = None
        self.tool_token = uuid.uuid4().hex
        self.balance_jobs = {}
        self.volume_scans = {}

    def to_dict(self) -> dict:
        return {
            "sid": self.sid,
            "name": self.name,
            "host": self.host,
            "port": self.port,
            "username": self.username,
            "status": self.status,
            "last_error": self.last_error,
            "sftpAvailable": self.sftp_available,   # v1.32
            "lightMode": self.light_mode,           # v1.44 轻量连接
            "toolToken": self.tool_token,
            "sftpAuto": self.sftp_auto,             # v1.70 该会话创建时是否启用了 SFTP 默认连接
        }

    async def connect(self) -> None:
        self.status = "connecting"
        self.last_error = None
        base_opts: dict[str, Any] = dict(
            port=self.port,
            username=self.username,
            known_hosts=None,           # NAS IP 经常变动，关闭 known_hosts 校验
            connect_timeout=10,         # v1.34: 缩短连接超时，不可达地址约 10s 即出结论（原 30s）
        )
        if self.password:
            base_opts["password"] = self.password
        # 仅当显式提供私钥时才传 client_keys；不传则 asyncssh 不做任何公钥尝试，
        # 仅用上方 password 进行密码认证（避免本机 ~/.ssh 默认密钥造成认证冲突）。
        if self.private_key:
            key_path = self._write_temp_key(self.private_key)
            base_opts["client_keys"] = [key_path]
            if self.passphrase:
                base_opts["passphrase"] = self.passphrase

        # 解析所有候选地址（域名可能解析到多个 IP，relay 场景常见部分 IP 不可达）
        candidates = await self._resolve_host(self.host, self.port)
        # 重试策略：先用默认 AsyncSSH 客户端标识，失败再伪装成 OpenSSH 标识。
        # 部分 relay / 嵌入式 SSH 服务只认 OpenSSH 风格的标识串，遇到
        # "SSH-2.0-AsyncSSH_..." 会在密钥交换阶段直接断开（表现为 banner 之后 0 字节）。
        strategies: list[dict[str, Any]] = [{}, {"client_version": b"SSH-2.0-OpenSSH_8.9"}]

        last_err: Optional[Exception] = None
        for host_ip in candidates:
            for extra in strategies:
                opts = dict(base_opts)
                opts["host"] = host_ip
                opts.update(extra)
                try:
                    self.conn = await asyncssh.connect(**opts)
                    self.tool_token = uuid.uuid4().hex
                    self.volume_scans.clear()
                    if self.light_mode:
                        # v1.44 轻量连接：跳过账号预检与 SFTP。菜单型服务器（如测速跳板机）
                        # 没有 shell/命令通道，预检只会白等 10s；SFTP 请求会被挂起。
                        # 仅建立 SSH 连接供终端使用，秒连。
                        self.sftp_available = False
                        self.status = "connected"
                        self.last_error = None
                        boot_log(f"SSH 连接成功（轻量模式，仅终端）：{host_ip}:{self.port}")
                        return
                    # 认证通过后先检测账号是否真正可用（部分 NAS 普通用户认证能过但无 shell）
                    await self._check_account_available()
                    if self.sftp_auto:
                        await self._start_sftp()
                    else:
                        # v1.70：设置里关闭了「SFTP 默认连接」——跳过 SFTP 通道建立，
                        # 连接本身照常成功（终端可用）；之后可在文件传输面板手动连接。
                        self.sftp_available = False
                        boot_log("SFTP 默认连接已关闭（设置）：跳过 SFTP 通道建立，可稍后手动连接")
                    self.status = "connected"
                    self.last_error = None
                    boot_log(
                        f"SSH 连接成功：{host_ip}:{self.port} "
                        f"(client_version={extra.get('client_version', b'AsyncSSH')!r})"
                    )
                    return
                except Exception as e:  # noqa: BLE001
                    last_err = e
                    boot_log(f"SSH 连接 {host_ip}:{self.port} 失败：{e!r}")
                    # v1.34: TCP 层彻底连不上（Windows 信号灯超时 OSError(22,121) 等）
                    # 直接跳出当前地址的策略循环，跳过 OpenSSH 伪装重试，避免无谓长等待
                    if isinstance(e, OSError):
                        break
                    continue
        # 全部候选地址 / 策略均失败
        self.status = "error"
        tried = "、".join(f"{h}:{self.port}" for h in candidates) or f"{self.host}:{self.port}"
        self.last_error = (
            f"连接失败（已依次尝试 {tried}，并额外伪装 OpenSSH 标识）：{last_err}"
        )
        # 若表现为「连上后被服务器主动关闭」，给出 NAS 终端机本地网络访问限制的排查提示
        hint = self._closed_by_remote_hint(last_err)
        if hint:
            self.last_error += "\n\n" + hint
        raise ConnectionError(self.last_error)

    @staticmethod
    def _closed_by_remote_hint(err: Optional[Exception]) -> Optional[str]:
        """若异常表明 TCP 已连上但被服务端 / 中继主动关闭，返回排查提示。

        典型场景：绿联 NAS 终端机开启「仅允许本地网络访问」后，从公网或非本地网段
        （如 relay 域名）发起的 SSH 会在握手阶段被直接断开。asyncssh 表现为
        Connection lost / ConnectionResetError / BrokenPipeError / EOFError / DisconnectError，
        对应 OpenSSH 客户端的 "Connection closed by <ip> port <port>"。
        """
        if err is None:
            return None
        msg = f"{type(err).__name__}: {err}".lower()
        # 『连接被拒绝』表示端口无 SSH 服务，属另一类问题，不在此提示
        if "connection refused" in msg:
            return None
        signals = (
            "connection closed", "connection lost", "connection reset",
            "broken pipe", "received eof", "eof",
            "remote host closed", "reset by peer", "disconnect",
            "connection was closed",
        )
        if any(s in msg for s in signals):
            return (
                "检测到连接已被服务端关闭（Connection closed）。"
            )
        return None

    @staticmethod
    async def _resolve_host(host: str, port: int) -> list[str]:
        """把 host 解析为候选 IP 列表（去重、优先 IPv4）；若为 IP 字面量直接返回。

        v1.38: 改为事件循环异步解析（loop.getaddrinfo）。此前用同步 socket.getaddrinfo，
        在 async connect() 中直接调用会**阻塞整个事件循环**——DNS 慢/超时期间所有终端冻结、
        本地 HTTP 服务无响应、健康检查超时。
        """
        # IP 字面量直接返回
        for af in (socket.AF_INET, socket.AF_INET6):
            try:
                socket.inet_pton(af, host)
                return [host]
            except OSError:
                pass
        results: list[str] = []
        try:
            loop = asyncio.get_running_loop()
            infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
            for info in infos:
                ip = info[4][0]
                if ip not in results:
                    results.append(ip)
        except Exception:  # noqa: BLE001
            return [host]
        if not results:
            return [host]
        # 优先 IPv4
        results.sort(key=lambda ip: 0 if ":" not in ip else 1)
        return results

    async def _check_account_available(self) -> None:
        """认证通过后检测账号是否真正具备命令执行权限。

        绿联等 NAS 可能关闭普通用户（如 ugreen）的交互式 shell，SSH 认证阶段
        能成功通过，但 open_session/exec 请求会立即返回
        "This account is currently not available." 并关闭通道。
        若在 connect() 阶段不拦截，前端会把会话标记为已连接，随后反复重连刷屏。
        """
        if self.conn is None:
            return
        try:
            result = await self.conn.run("echo __ACCOUNT_OK__", check=False, timeout=10)
            combined = (result.stdout or "") + (result.stderr or "")
            if "currently not available" in combined.lower():
                self.last_error = "当前账号为普通用户，请改为管理员"
                self.status = "error"
                try:
                    self.conn.close()
                    await self.conn.wait_closed()
                except Exception:  # noqa: BLE001
                    pass
                self.conn = None
                raise ConnectionError(self.last_error)
        except ConnectionError:
            raise
        except Exception as e:  # noqa: BLE001
            # 预检命令本身失败（如命令不存在、超时）不阻断连接，
            # 让后续 ensure_shell 自己处理。
            boot_log(f"账号可用性预检异常（不阻断）：{e!r}")

    async def _start_sftp(self) -> bool:
        """启动普通 SFTP 客户端（v1.32 best-effort：远端无 SFTP 子系统时降级，不阻断连接）。

        注意：绿联 NAS 没有独立 root 账号，且 asyncssh 的 `start_sftp_client` 不支持
        直接指定外部 sftp-server 命令（无 `path=` 参数），因此**无法通过 sudo 提升 SFTP
        通道权限**。这里只建立普通用户（ugreen）的 SFTP 通道，用于「普通视图」快速浏览/
        传输；若用户需要看到与 `sudo -i` 终端一致的 root 文件系统，请在右侧文件面板勾选
        「终端视图」——该模式下浏览与上传/下载/新建目录全部通过 sudo shell 执行，与终端
        完全一致（见 shell_list_dir / shell_mkdir / shell_upload / shell_download）。

        部分中继 / 嵌入式 SSH 服务不提供 SFTP 子系统，asyncssh 会抛
        `SFTPConnectionLost('0 bytes read on a total of 4 expected bytes')`。此时仅标记
        sftp_available=False 并记日志，连接本身仍视为成功（终端可用），由前端自动切换为
        「终端视图」。
        """
        self.sftp_available = False
        if self.auto_sudo:
            boot_log("SFTP 仅建立普通用户通道；root 视图请使用右侧「终端视图」(sudo shell)")
        connection = self.conn
        try:
            client = await asyncio.wait_for(connection.start_sftp_client(), timeout=10)
            if self.conn is not connection:
                client.exit()
                return False
            self.sftp = client
        except asyncio.TimeoutError:
            # v1.44: 菜单型/受限型 SSH 服务（如测速跳板机）会接受通道请求但永不响应
            # SFTP 子系统初始化，start_sftp_client 无限挂起 → 整个 connect 卡死在"连接中"。
            # 加 10s 上限，超时按"无 SFTP"降级处理，不阻断连接（与下方异常路径一致）。
            boot_log("SFTP 子系统响应超时（10s，仅终端视图可用）")
            if self.conn is connection:
                self.sftp = None
            return False
        except Exception as e:  # noqa: BLE001
            boot_log(f"SFTP 子系统不可用（仅终端视图可用）：{e!r}")
            if self.conn is connection:
                self.sftp = None
            return False
        self.sftp_available = True
        return True

    async def enable_sftp(self) -> bool:
        """v1.70：手动建立 SFTP 通道（设置里关闭了默认连接时，由文件传输面板按钮触发）。

        已建立则直接返回 True；轻量连接本就不支持 SFTP，返回 False。
        复用 _start_sftp()（10s 超时 + 失败降级），结果反映到 sftp_available。
        """
        if self.light_mode:
            return False
        if self.sftp is not None and self.sftp_available:
            return True
        return await self._start_sftp()

    async def stop_sftp(self) -> dict:
        """v1.97：手动停止 SFTP 通道（文件传输面板「停止 SFTP」按钮）。

        优雅退出 SFTP 子系统会话（exit 超时则强制 close），SSH 连接本身不受影响
        （终端保持在线）。停止后 sftp_available=False，可随时用「连接 SFTP」重建。
        """
        if self.light_mode:
            return {"ok": False, "msg": "轻量连接无 SFTP 通道"}
        if self.sftp is None:
            return {"ok": True, "msg": "SFTP 通道本就未建立"}
        channel, self.sftp = self.sftp, None
        self.sftp_available = False
        channel.exit()
        try:
            await asyncio.wait_for(channel.wait_closed(), timeout=5)
        except asyncio.TimeoutError:
            boot_log('SFTP 通道关闭等待超时')
        boot_log("SFTP 通道已手动停止（SSH 连接保持）")
        return {"ok": True, "msg": "SFTP 通道已停止（终端连接保持，可随时重新连接）"}

    async def shell_list_dir(self, path: str) -> list[dict]:
        """通过非交互式 shell + sudo -i 获取目录列表，与终端视角保持一致。

        部分 NAS（如绿联）的 SFTP 子系统会被隔离到独立文件视图，导致 `list_dir('/')
        与终端 `ll /` 看到的内容不同。此方法复用 SSH 连接的 shell 通道，直接以 root
        执行 `find` 命令，从而绕过 SFTP 隔离。
        """
        if self.conn is None:
            raise RuntimeError("会话未连接")
        if not self.password:
            raise RuntimeError("终端视图需要密码才能执行 sudo")
        import shlex

        quoted = shlex.quote(path)
        cmd = f"sudo -S -i find {quoted} -maxdepth 1 -mindepth 1 -printf '%y\\t%s\\t%T@\\t%p\\n'"
        result = await self.conn.run(
            cmd,
            input=self.password + "\n",
            check=False,
            timeout=20,
        )
        if result.returncode != 0:
            err = result.stderr.strip() or f"exit {result.returncode}"
            raise RuntimeError(f"终端视图获取目录失败：{err}")
        out = []
        for line in result.stdout.splitlines():
            line = line.strip()
            if not line:
                continue
            parts = line.split("\t")
            if len(parts) < 4:
                continue
            ftype, size, mtime_str, fullpath = parts[0], parts[1], parts[2], parts[3]
            name = fullpath.rstrip("/").split("/")[-1] if fullpath else ""
            if not name:
                continue
            try:
                mtime = int(float(mtime_str)) if mtime_str else 0
            except ValueError:
                mtime = 0
            is_dir = ftype == "d"
            out.append({
                "name": name,
                "is_dir": is_dir,
                "size": int(size) if size.isdigit() else 0,
                "mtime": mtime,
                "_fullpath": fullpath,
                "_ftype": ftype,
            })

        # 符号链接需要判断真实目标类型，避免把指向目录的链接显示成文件
        link_paths = [it["_fullpath"] for it in out if it.get("_ftype") == "l"]
        if link_paths and self.password:
            scripts = [f"if [ -d {shlex.quote(p)} ]; then echo {shlex.quote(p)}\tDIR; fi" for p in link_paths]
            check_cmd = "sudo -S -i bash -c '" + "; ".join(scripts) + "'"
            check_res = await self.conn.run(
                check_cmd,
                input=self.password + "\n",
                check=False,
                timeout=20,
            )
            dir_links = set()
            if check_res.returncode == 0:
                for line in check_res.stdout.splitlines():
                    parts = line.strip().rsplit("\t", 1)
                    if len(parts) == 2 and parts[1] == "DIR":
                        dir_links.add(parts[0])
            for it in out:
                if it.get("_ftype") == "l" and it.get("_fullpath") in dir_links:
                    it["is_dir"] = True

        for it in out:
            it.pop("_fullpath", None)
            it.pop("_ftype", None)

        out.sort(key=lambda x: (not x["is_dir"], x["name"].lower()))
        return out

    @staticmethod
    def _write_temp_key(pem: str) -> str:
        d = Path(os.environ.get("TEMP", "."))
        p = d / f"nas_ssh_key_{uuid.uuid4().hex}.pem"
        p.write_text(pem, encoding="utf-8")
        return str(p)

    async def ensure_shell(self, rows: int, cols: int):
        """创建（或重建）交互式 Shell 通道，返回 (stdout, stdin)。

        绿联等 NAS 对普通用户（如 ugreen）可能关闭默认交互式 shell，或对环境变量
        请求较严格。此处依次尝试：
          1) 默认 shell + 标准环境变量
          2) 默认 shell + 无环境变量
          3) /bin/bash -l
          4) /bin/sh
          5) /bin/ash
        只要任一成功即返回，否则抛出异常。
        """
        if self.conn is None:
            self.status = "closed"
            raise RuntimeError("会话未连接")
        # 检测底层 SSH transport 是否已关闭（如 NAS 关机/重启/网络断开）
        try:
            if self.conn.is_closed():
                self.status = "closed"
                raise RuntimeError("SSH 连接已关闭")
        except Exception:  # noqa: BLE001
            pass
        if self.status != "connected":
            raise RuntimeError("会话未连接")
        await self._close_shell()

        env_full = {"TERM": "xterm-256color", "LANG": "C.UTF-8",
                    "COLORTERM": "truecolor"}
        candidates = [
            (None, env_full),
            (None, None),
            ("/bin/bash -l", env_full),
            ("/bin/bash -l", None),
            ("/bin/sh", None),
            ("/bin/ash", None),
        ]
        last_err = None
        for command, env in candidates:
            try:
                kwargs = dict(
                    term_type="xterm-256color",
                    term_size=(cols, rows),
                    encoding=None,            # 二进制通道：避免 asyncssh 强制 UTF-8 解码
                    errors="replace",         # 遇到非法字节（如 gzip 日志）丢弃为 U+FFFD，而非抛 ProtocolError 炸断连接
                )
                if env:
                    kwargs["env"] = env
                if command:
                    kwargs["command"] = command
                # v1.44: open_session 也可能被菜单型/受限型服务器无限挂起
                # （接受会话请求但不返回），每个候选 10s 上限，超时视为该候选失败
                self.stdin, self.stdout, self.stderr = await asyncio.wait_for(
                    self.conn.open_session(**kwargs), timeout=10
                )
                return self.stdout, self.stdin
            except Exception as e:  # noqa: BLE001
                last_err = e
                continue
        raise RuntimeError(f"无法创建交互式 shell：{last_err}")

    async def _close_shell(self) -> None:
        for s in (self.stdin, self.stdout, self.stderr):
            try:
                if s is not None:
                    s.channel.close()
            except Exception:  # noqa: BLE001
                pass
        self.stdin = self.stdout = self.stderr = None

    def resize(self, rows: int, cols: int) -> None:
        if self.stdin is not None:
            try:
                self.stdin.channel.change_terminal_size(cols, rows)
            except Exception:  # noqa: BLE001
                pass

    async def list_dir(self, path: str, use_shell: bool = False) -> list[dict]:
        if use_shell:
            return await self.shell_list_dir(path)
        if self.sftp is None:
            raise RuntimeError("SFTP 未就绪")
        # v1.38: 改用 readdir 单次往返拿「文件名+属性」，替代 listdir(仅名字)+逐文件 stat 的
        # N+1 模式——100 个文件的目录从 ~101 次 SFTP 往返降到 ~1 次（内部分页仍由 asyncssh 处理），
        # 高延迟链路（relay/远程办公）下目录浏览速度提升一个数量级。个别服务器 READDIR 不带
        # 完整属性时，仅对该文件回退单次 stat。
        out = []
        used_readdir = False
        try:
            entries = await self.sftp.readdir(path)
            used_readdir = True
            for entry in entries:
                name = entry.filename
                if name in (".", ".."):
                    continue
                attrs = getattr(entry, "attrs", None)
                if attrs is not None and getattr(attrs, "size", None) is not None \
                        and getattr(attrs, "permissions", None) is not None:
                    out.append({
                        "name": name,
                        "is_dir": bool(stat.S_ISDIR(attrs.permissions)),
                        "size": attrs.size or 0,
                        "mtime": int(attrs.mtime or 0),
                    })
                else:
                    # 属性缺失：仅对该文件回退单次 stat
                    full = (path.rstrip("/") + "/" + name)
                    try:
                        st = await self.sftp.stat(full)
                        out.append({
                            "name": name,
                            "is_dir": bool(stat.S_ISDIR(st.permissions)),
                            "size": st.size,
                            "mtime": int(st.mtime),
                        })
                    except Exception:  # noqa: BLE001
                        out.append({"name": name, "is_dir": False, "size": 0, "mtime": 0})
        except AttributeError:
            # 极老版本 asyncssh 无 readdir：退回原 N+1 模式
            used_readdir = False
        if not used_readdir:
            raw = await self.sftp.listdir(path)
            for name in raw:
                if name in (".", ".."):
                    continue
                full = (path.rstrip("/") + "/" + name)
                try:
                    st = await self.sftp.stat(full)
                    is_dir = stat.S_ISDIR(st.permissions)
                    out.append({
                        "name": name,
                        "is_dir": bool(is_dir),
                        "size": st.size,
                        "mtime": int(st.mtime),
                    })
                except Exception:  # noqa: BLE001
                    out.append({"name": name, "is_dir": False, "size": 0, "mtime": 0})
        out.sort(key=lambda x: (not x["is_dir"], x["name"].lower()))
        return out

    async def mkdir(self, path: str) -> None:
        if self.sftp is None:
            raise RuntimeError("SFTP 未就绪")
        await self.sftp.mkdir(path)

    # ---- 终端视图（sudo shell）下的文件传输，绕过 SFTP 隔离 ----
    async def shell_mkdir(self, path: str) -> None:
        if self.conn is None or not self.password:
            raise RuntimeError("终端视图需要密码才能执行 sudo")
        import shlex
        cmd = f"sudo -S -i mkdir -p {shlex.quote(path)}"
        res = await self.conn.run(cmd, input=self.password + "\n", check=False, timeout=20)
        if res.returncode != 0:
            raise RuntimeError("创建目录失败：" + (res.stderr.strip() or f"exit {res.returncode}"))

    async def close(self) -> None:
        self.status = "closed"
        self.sftp = None
        self.sftp_available = False
        if self.restore_task and not self.restore_task.done():
            self.restore_task.cancel()
            await asyncio.gather(self.restore_task, return_exceptions=True)
        await self._close_shell()
        if self.conn is not None:
            try:
                self.conn.close()
            except Exception:  # noqa: BLE001
                pass
            self.conn = None

    # ------------------------------------------------------------------
    # 设备信息（绿联 NAS）：SN、设备型号、CPU、内存、存储占用、uglink 远程地址
    # ------------------------------------------------------------------
    # v1.38: 设备信息批量采集脚本——所有只读探测命令合并为单次 SSH 往返。
    # 此前 get_device_info 每次刷新要顺序执行 11~26 次 conn.run（每次开新 channel + 提交
    # sudo 密码），而前端每 10 秒轮询一次，远程链路上开销显著。各 section 输出用
    # __NSSH38_<i>__ 分隔，Python 端解析/回退逻辑与逐条执行时保持一致。
    # 注意：dmidecode 这类在异构硬件上可能挂起的命令不进批量脚本（挂在批量里会拖死全部
    # section），保留为 Python 侧条件触发的单独调用（原逻辑本就只在前面候选都失败时才用）。
    _DEVINFO_SCRIPT = "\n".join([
        "echo __NSSH38_0__",
        "uname -sr 2>/dev/null",
        "echo __NSSH38_1__",
        "cat /etc/ugi_sn 2>/dev/null",
        "echo __NSSH38_2__",
        "cat /etc/serial 2>/dev/null",
        "echo __NSSH38_3__",
        "cat /etc/ugreen_sn 2>/dev/null",
        "echo __NSSH38_4__",
        "cat /sys/class/dmi/id/product_serial 2>/dev/null",
        "echo __NSSH38_5__",
        "cat /etc/ugi_product_name 2>/dev/null",
        "echo __NSSH38_6__",
        "cat /etc/ugi_product 2>/dev/null",
        "echo __NSSH38_7__",
        "cat /etc/ugreen/product_name 2>/dev/null",
        "echo __NSSH38_8__",
        "cat /sys/class/dmi/id/product_name 2>/dev/null",
        "echo __NSSH38_9__",
        "cat /proc/device-tree/model 2>/dev/null",
        "echo __NSSH38_10__",
        "cat /sys/firmware/devicetree/base/model 2>/dev/null",
        "echo __NSSH38_11__",
        "cat /proc/cpuinfo 2>/dev/null | grep -m1 -i '^hardware'",
        "echo __NSSH38_12__",
        "hostname 2>/dev/null",
        "echo __NSSH38_13__",
        'f=$(ls -1t /var/ugreen/log/ctl_serv.slog /var/ugreen/log/ctl_serv/* 2>/dev/null | head -n 1); '
        '[ -n "$f" ] && grep -aoE \'"sn":"[^"]*"|"modelName":"[^"]*"|"name":"[^"]*"\' "$f" 2>/dev/null | tail -n 20',
        "echo __NSSH38_14__",
        "lscpu 2>/dev/null",
        "echo __NSSH38_15__",
        "cat /proc/cpuinfo 2>/dev/null | grep -m1 'model name'",
        "echo __NSSH38_16__",
        "free -b 2>/dev/null",
        "echo __NSSH38_17__",
        "df -B1 -PT -x tmpfs -x devtmpfs -x overlay -x squashfs 2>/dev/null",
        "echo __NSSH38_18__",
        "df -B1 -PT /tmp 2>/dev/null",
        "echo __NSSH38_19__",
        'f=$(ls -1t /var/ugreen/log/ctl_serv 2>/dev/null | head -n 1); '
        '[ -n "$f" ] && grep -aoE \'"uglink":"https://ug.link/[^"]*"\' "/var/ugreen/log/ctl_serv/$f" 2>/dev/null | tail -n 1',
        "echo __NSSH38_20__",
        "grep -aoE '^\\s*alias\\s*=' /ugreen/.config/connections/link.ini 2>/dev/null | tail -n 1",
        "echo __NSSH38_21__",
        "grep -aiE 'alias' /ugreen/.config/connections/link.ini 2>/dev/null | tail -n 1",
        "echo __NSSH38_22__",
        "grep -aoE 'server_name[^;]+;' /etc/nginx/ugreen_ssl2.conf 2>/dev/null | head -n 1",
        # v1.43: UPS——绿联系统在 /etc/nut/ups_server.json 维护 UPS 连接状态与型号信息
        # （usb_ups_connected / snmp_ups_connected / ups_info.supplier / product_mode /
        #   battery_capacity / estimate_supply_time），比裸 upsc 更权威。
        "echo __NSSH38_23__",
        # 注意：ups_server.json 末尾无换行，必须补一个 echo，否则下一个分隔标记
        # 会黏在 JSON 结尾，导致 24 段丢失且本段 JSON 解析失败（v1.43 真机踩坑）
        "cat /etc/nut/ups_server.json 2>/dev/null",
        "echo",
        # 回退：NUT 服务启用（ups master/从机模式）时 upsc -l 能列出 UPS 名
        "echo __NSSH38_24__",
        "upsc -l localhost 2>/dev/null || upsc -l 127.0.0.1 2>/dev/null || true",
        # v1.72: 第一台 UPS 的详细变量。NUT upsc 输出以冒号分隔（v1.43 误用等号，
        # .34 真机实锤：upsc ups0 全部变量是 "device.model: US3000" 形态，
        # 等号 grep 匹配不到任何行 → 误报"未连接"），此处同时兼容冒号/等号。
        "echo __NSSH38_25__",
        'n=$(upsc -l localhost 2>/dev/null | head -n 1); '
        '[ -n "$n" ] && upsc "$n" 2>/dev/null | '
        "grep -E '^(device\\.(model|type|mfr|manufacturer)|ups\\.(model|vendor|type)|battery\\.(charge|runtime))[:=]'",
        # v2.12: 固件版本——/etc/os-release 的 OS_VERSION（UGOS 固件号，如 1.20.0.0142）
        "echo __NSSH38_26__",
        "grep -E '^OS_VERSION=' /etc/os-release 2>/dev/null",
        # v2.12: CPU 利用率——/proc/stat 两次采样（间隔 1s）取差值计算占用百分比
        "echo __NSSH38_27__",
        "grep -m1 '^cpu ' /proc/stat 2>/dev/null",
        "sleep 1",
        "echo __NSSH38_28__",
        "grep -m1 '^cpu ' /proc/stat 2>/dev/null",
    ])
    _DEVINFO_MARK_RE = re.compile(r"^__NSSH38_(\d+)__\s*$", re.M)

    async def get_device_info(self) -> dict:
        """采集当前 NAS 的设备硬件与系统信息。

        v1.38: 所有只读探测命令合并为一个 bash 脚本单次往返执行（输出用 __NSSH38_<i>__
        分隔），Python 侧各字段的解析与回退逻辑与此前逐条执行时完全一致。
        通过 sudo shell 执行若干兼容命令，逐项解析：
          - SN      : /etc/ugi_sn 或 dmidecode -s system-serial-number
          - 型号/名称: /etc/ugi_product_name（绿联专用），以及 uname -a 补充
          - CPU     : lscpu 的 Model name / 逻辑核数
          - 内存     : free -b 已用/总量
          - 存储     : df -B1 计算已用/总量（排除 tmpfs/devtmpfs 等伪文件系统）
          - uglineid: 解析 /var/ugreen/log/ctl_serv 下最新日志中的 "uglink":"https://ug.link/..."
        任意命令缺失都会优雅跳过，不会中断整体采集。
        """
        if self.conn is None or not self.password:
            raise RuntimeError("设备信息需要密码才能执行 sudo")
        import shlex
        import re as _re

        # ---- 批量执行：单次往返拿到全部 section 输出 ----
        sections: dict[int, str] = {}
        try:
            raw = await self._sudo_capture(self._DEVINFO_SCRIPT, timeout=30)
            parts = self._DEVINFO_MARK_RE.split(raw)
            # split 带捕获组: [前导, '0', sec0, '1', sec1, ...]
            for i in range(1, len(parts) - 1, 2):
                sections[int(parts[i])] = parts[i + 1]
        except Exception:  # noqa: BLE001
            sections = {}

        # 批量彻底失败（分隔段 < 3 个）时退回逐条模式，保证行为不劣化
        seq_mode = len(sections) < 3

        async def _run(cmd: str) -> str:
            """逐条模式（批量失败时的回退路径）；批量模式下不会用到。"""
            return await self._sudo_capture(cmd)

        def S(i: int) -> str:
            """批量模式：取第 i 段命令输出。"""
            return sections.get(i, "")

        info: dict = {
            "sn": "",
            "model": "",
            "name": "",
            "cpu_model": "",
            "cpu_cores": "",
            "mem_used": 0,
            "mem_total": 0,
            "disk_used": 0,
            "disk_total": 0,
            "disk_mounts": [],
            "uglink": "",
            "uname": "",
            "fw_version": "",
            "cpu_usage": "",
        }

        # --- 内核版本（uname -sr 更简洁）---
        try:
            info["uname"] = (S(0) if not seq_mode else await _run("uname -sr 2>/dev/null")).strip()
        except Exception:  # noqa: BLE001
            pass

        # --- v2.12 固件版本（/etc/os-release 的 OS_VERSION，UGOS 固件号如 1.20.0.0142）---
        try:
            out = (S(26) if not seq_mode
                   else await _run("grep -E '^OS_VERSION=' /etc/os-release 2>/dev/null")).strip()
            m = _re.search(r"^OS_VERSION\s*=\s*(\S+)\s*$", out, _re.M)
            if m:
                info["fw_version"] = m.group(1).strip()
        except Exception:  # noqa: BLE001
            pass

        # --- v2.12 CPU 利用率（/proc/stat 两次采样差值；idle+iowait 计入空闲）---
        try:
            if seq_mode:
                s1 = (await _run("grep -m1 '^cpu ' /proc/stat")).strip()
                await asyncio.sleep(1)
                s2 = (await _run("grep -m1 '^cpu ' /proc/stat")).strip()
            else:
                s1 = S(27).strip()
                s2 = S(28).strip()

            def _cpu_times(line: str) -> list:
                if not line.startswith("cpu"):
                    return []
                return [int(v) for v in line.split()[1:] if v.isdigit()]

            t1, t2 = _cpu_times(s1), _cpu_times(s2)
            if len(t1) >= 4 and len(t2) >= 4:
                d_total = sum(t2) - sum(t1)
                d_idle = (t2[3] + (t2[4] if len(t2) > 4 else 0)) - \
                         (t1[3] + (t1[4] if len(t1) > 4 else 0))
                if d_total > 0:
                    usage = (d_total - d_idle) * 100.0 / d_total
                    info["cpu_usage"] = round(max(0.0, min(100.0, usage)), 1)
        except Exception:  # noqa: BLE001
            pass

        # --- SN ---
        for i, cand in enumerate(("/etc/ugi_sn", "/etc/serial", "/etc/ugreen_sn",
                                  "/sys/class/dmi/id/product_serial")):
            try:
                if seq_mode:
                    out = (await _run(f"cat {shlex.quote(cand)} 2>/dev/null")).strip()
                else:
                    out = S(i + 1).strip()
                if out:
                    info["sn"] = out
                    break
            except Exception:  # noqa: BLE001
                pass
        if not info["sn"]:
            try:
                out = (await _run("sudo -S -i dmidecode -s system-serial-number 2>/dev/null || true")).strip()
                if out and "not found" not in out.lower():
                    info["sn"] = out
            except Exception:  # noqa: BLE001
                pass

        # --- 设备型号 / 名称（绿联专用文件优先，再回退到 dmi / device-tree / cpuinfo）---
        for i, cand in enumerate(("/etc/ugi_product_name", "/etc/ugi_product",
                                  "/etc/ugreen/product_name", "/sys/class/dmi/id/product_name",
                                  "/proc/device-tree/model", "/sys/firmware/devicetree/base/model")):
            try:
                if seq_mode:
                    out = (await _run(f"cat {shlex.quote(cand)} 2>/dev/null")).strip()
                else:
                    out = S(i + 5).strip()
                # device-tree 文件可能含空字节，清理一下
                out = out.replace("\x00", "").strip()
                if out:
                    info["model"] = out
                    break
            except Exception:  # noqa: BLE001
                pass
        if not info["model"]:
            try:
                out = (await _run("dmidecode -s system-product-name 2>/dev/null || true")).strip()
                if out and "not found" not in out.lower():
                    info["model"] = out
            except Exception:  # noqa: BLE001
                pass
        if not info["model"]:
            # ARM 设备常见 Hardware 字段兜底
            try:
                if seq_mode:
                    out = (await _run("cat /proc/cpuinfo 2>/dev/null | grep -m1 -i '^hardware'")).strip()
                else:
                    out = S(11).strip()
                if out and ":" in out:
                    info["model"] = out.split(":", 1)[1].strip()
            except Exception:  # noqa: BLE001
                pass
        # 设备名（hostname 风格）
        try:
            out = (S(12) if not seq_mode else await _run("hostname 2>/dev/null")).strip()
            if out:
                info["name"] = out
        except Exception:  # noqa: BLE001
            pass

        # --- 终极兜底：从 ctl_serv 最新日志（含 .slog）解析 sn / modelName / name ---
        # 绿联 NAS 的 ctl_serv 心跳日志（/var/ugreen/log/ctl_serv.slog 或目录下最新文件）
        # 包含权威的 "sn" / "modelName" / "name" 字段，ARM 机器无 dmidecode 时尤其可靠。
        try:
            if not seq_mode:
                raw = S(13).strip()
            else:
                raw = ""
                slog = (await _run(
                    "ls -1t /var/ugreen/log/ctl_serv.slog /var/ugreen/log/ctl_serv/* 2>/dev/null | head -n 1"
                )).strip()
                if slog:
                    raw = (await _run(
                        f"grep -aoE '\"sn\":\"[^\"]*\"|\"modelName\":\"[^\"]*\"|\"name\":\"[^\"]*\"' {shlex.quote(slog)} 2>/dev/null | tail -n 20"
                    )).strip()
            if raw:
                sn_m = _re.search(r'"sn":"([^"]+)"', raw)
                model_m = _re.search(r'"modelName":"([^"]+)"', raw)
                name_m = _re.search(r'"name":"([^"]+)"', raw)
                if sn_m and not info["sn"]:
                    info["sn"] = sn_m.group(1).strip()
                # slog 的 modelName 是绿联官方型号简称（如 DH2300），最权威，优先作为设备名称
                if model_m:
                    info["vendor_model"] = model_m.group(1).strip()
                    info["name"] = info["vendor_model"]
                    # v2.12: 官方简称同时作为「设备型号」展示值——ARM 机型无绿联专用
                    # 型号文件，device-tree 只给板级长串（如 UGREEN RK3588C DH4300Plus
                    # Board _NSSH38.1.0），可读性差且与官方型号不一致
                    info["model"] = info["vendor_model"]
                if name_m and not info["name"]:
                    info["name"] = name_m.group(1).strip()
        except Exception:  # noqa: BLE001
            pass

        # 如果仍没有绿联型号简称，从设备型号完整字符串里匹配已知型号列表
        if not info.get("vendor_model"):
            KNOWN_NAS_MODELS = (
                "DXP4800", "DXP2800", "DXP480T Plus", "DXP4800 Plus", "DXP6800 Plus",
                "DXP6800 Pro", "DXP8800", "DXP8800 Plus", "DXP8800 Pro", "DXP6800",
                "DXP4800S", "DXP4800 Pro", "DXP6800 Ultra", "DXP8800 Ultra", "DXP4800 GT",
                "DXP2800 GT", "DH2600", "DH2300", "DH4300 Plus", "DX4700+", "DX4700",
                "DX4600 Pro", "DX4600+", "DX4600",
            )

            # v2.12: 归一化匹配——板级/DMI 字符串常见变体：无空格（DH4300Plus）、
            # 下划线（DXP4800_PLUS）、连字符（DXP4800-PLUS），去掉分隔符再比大小写
            def _norm_model(s: str) -> str:
                return _re.sub(r"[\s_\-]+", "", s or "").lower()

            model_full = info.get("model") or ""
            model_norm = _norm_model(model_full)
            # 按长度降序，优先匹配最长最具体的型号（如 DX4700+ 先于 DX4700）
            for cand in sorted(KNOWN_NAS_MODELS, key=len, reverse=True):
                if _norm_model(cand) in model_norm:
                    info["vendor_model"] = cand
                    # 设备名称也优先用绿联型号简称
                    info["name"] = cand
                    # v2.12: 型号展示同步用官方简称，板级长串不再直接暴露
                    info["model"] = cand
                    break

        # Only this model uses the MCU driver/version contract. Probe logs once per
        # refresh; never reuse observations from another connection or boot.
        if _re.sub(r"[\s_-]+", "", info.get("vendor_model") or info.get("model", "")).lower() == "dh4300plus":
            info["mcu_version"] = None
            try:
                import base64
                import zlib
                script = (Path(__file__).parent / "remote" / "mcu_probe.py").read_bytes()
                encoded = base64.b64encode(zlib.compress(script)).decode("ascii")
                launcher = "import base64,zlib;exec(compile(zlib.decompress(base64.b64decode(" + repr(encoded) + ")),'mcu_probe.py','exec'))"
                value = json.loads(await self._sudo_capture("cd / && python3 -c " + shlex.quote(launcher), timeout=12))
                version = value.get("version")
                if type(version) is int and 0 <= version <= 65535:
                    info.update(mcu_version=version, mcu_source=value.get("source", ""),
                                mcu_observed_at=value.get("observed_at", ""))
            except Exception:
                pass

        # --- CPU ---
        try:
            out = (S(14) if not seq_mode else await _run("lscpu 2>/dev/null")).strip()
            cpu_model = ""
            cores_per_socket = 0
            sockets = 1
            threads_per_core = 1
            for line in out.splitlines():
                if line.startswith("Model name:"):
                    cpu_model = line.split(":", 1)[1].strip()
                elif line.startswith("Core(s) per socket:"):
                    try:
                        cores_per_socket = int(line.split(":", 1)[1].strip())
                    except ValueError:
                        pass
                elif line.startswith("Socket(s):"):
                    try:
                        sockets = int(line.split(":", 1)[1].strip())
                    except ValueError:
                        pass
                elif line.startswith("Thread(s) per core:"):
                    try:
                        threads_per_core = int(line.split(":", 1)[1].strip())
                    except ValueError:
                        pass
            if cpu_model:
                info["cpu_model"] = cpu_model
            # 物理核心数 = Core(s) per socket * Socket(s)
            physical_cores = cores_per_socket * sockets
            if physical_cores > 0:
                info["cpu_cores"] = physical_cores
                info["cpu_threads"] = physical_cores * threads_per_core
        except Exception:  # noqa: BLE001
            pass
        if not info["cpu_model"]:
            try:
                out = (S(15) if not seq_mode else await _run("cat /proc/cpuinfo 2>/dev/null | grep -m1 'model name'")).strip()
                if out:
                    info["cpu_model"] = out.split(":", 1)[1].strip()
            except Exception:  # noqa: BLE001
                pass

        # --- 内存 ---
        try:
            out = (S(16) if not seq_mode else await _run("free -b 2>/dev/null")).strip()
            for line in out.splitlines():
                if line.lower().startswith("mem:"):
                    parts = line.split()
                    if len(parts) >= 3:
                        info["mem_total"] = int(parts[1])
                        info["mem_used"] = int(parts[2])
                    break
        except Exception:  # noqa: BLE001
            pass

        # --- 存储（按系统盘 / 存储空间分类）---
        # 系统盘只关心：/tmp、/overlay、/mnt/factory
        # 存储空间包括：/volume1 /volume2 ... 以及 /mnt/@usb /mnt/@ext 等
        try:
            if seq_mode:
                out = (await _run(
                    "df -B1 -PT -x tmpfs -x devtmpfs -x overlay -x squashfs 2>/dev/null"
                )).strip()
            else:
                out = S(17).strip()
            system_mounts = []
            storage_mounts = []
            seen_mounts: set[str] = set()
            system_total = system_used = 0
            storage_total = storage_used = 0
            SYSTEM_SET = {"/tmp", "/overlay", "/mnt/factory"}
            for line in out.splitlines()[1:]:
                parts = line.split()
                # df -PT: Filesystem Type 1B-blocks Used Available Use% Mounted_on
                if len(parts) < 7:
                    continue
                try:
                    t = int(parts[2]); u = int(parts[3])
                except ValueError:
                    continue
                mount = " ".join(parts[6:]).strip()
                if not mount or mount in seen_mounts:
                    continue
                seen_mounts.add(mount)
                item = {"mount": mount, "fstype": parts[1], "used": u, "total": t}
                if mount in SYSTEM_SET:
                    system_mounts.append(item)
                    system_total += t; system_used += u
                elif mount.startswith("/mnt/@remote"):
                    # 远程挂载（云盘 fuse.ugvmnt 等）：不显示、不计入存储统计
                    continue
                elif mount.startswith("/mnt/@iso"):
                    # ISO 光盘镜像挂载（udf，如 /mnt/@iso/影片.ISO）：不显示、不计入存储统计
                    continue
                elif _re.match(r"^/volume\d+$", mount) or mount.startswith("/mnt/@"):
                    storage_mounts.append(item)
                    storage_total += t; storage_used += u
            # 存储空间按 volume 数字排序，其他保持原顺序放后面
            def _sort_key(m):
                vm = _re.match(r"^/volume(\d+)$", m["mount"])
                if vm:
                    return (0, int(vm.group(1)))
                return (1, 0)
            storage_mounts.sort(key=_sort_key)
                # 其他挂载点不显示
            # /tmp 通常是 tmpfs，会被 df -x tmpfs 过滤掉，单独采集
            try:
                if seq_mode:
                    tmp_out = (await _run("df -B1 -PT /tmp 2>/dev/null")).strip()
                else:
                    tmp_out = S(18).strip()
                for line in tmp_out.splitlines()[1:]:
                    parts = line.split()
                    if len(parts) < 7:
                        continue
                    try:
                        t = int(parts[2]); u = int(parts[3])
                    except ValueError:
                        continue
                    mount = " ".join(parts[6:]).strip()
                    if mount == "/tmp":
                        # 插入到系统盘首位
                        system_mounts.insert(0, {"mount": "/tmp", "fstype": parts[1], "used": u, "total": t})
                        system_total += t; system_used += u
                        break
            except Exception:  # noqa: BLE001
                pass

            info["disk_system_mounts"] = system_mounts
            info["disk_storage_mounts"] = storage_mounts
            info["disk_system_total"] = system_total
            info["disk_system_used"] = system_used
            info["disk_storage_total"] = storage_total
            info["disk_storage_used"] = storage_used
            # 兼容保留总字段
            info["disk_total"] = storage_total
            info["disk_used"] = storage_used
            info["disk_mounts"] = storage_mounts
        except Exception:  # noqa: BLE001
            pass

        # --- uglineid（解析 ctl_serv 最新日志中的 uglink 地址）---
        # 日志为 JSON 缩进格式，uglink 的真实值是 https://ug.link/<alias>
        # （形如 "uglink":"https://ug.link/kfnas-8800p"），需要提取该 URL
        try:
            if not seq_mode:
                out = S(19).strip()
            else:
                out = ""
                logdir = "/var/ugreen/log/ctl_serv"
                latest = (await _run(
                    f"ls -1t {shlex.quote(logdir)} 2>/dev/null | head -n 1"
                )).strip()
                if latest:
                    target = f"{logdir}/{latest}"
                    out = (await _run(
                        f"grep -aoE '\"uglink\":\"https://ug.link/[^\"]+\"' {shlex.quote(target)} 2>/dev/null | tail -n 1"
                    )).strip()
            if out:
                m = _re.search(r'"uglink":"(https://ug\.link/[^"]+)"', out)
                if m:
                    info["uglink"] = m.group(1)
        except Exception:  # noqa: BLE001
            pass
        # 兜底 1：/ugreen/.config/connections/link.ini 中 [uglink] alias 字段
        # 形如：alias = kfnas-8800p  →  https://ug.link/kfnas-8800p
        if not info["uglink"]:
            try:
                if seq_mode:
                    out = (await _run(
                        "grep -aoE '^\\s*alias\\s*=' /ugreen/.config/connections/link.ini 2>/dev/null | tail -n 1"
                    )).strip()
                else:
                    out = S(20).strip()
                if out:
                    # 取 alias 后面的空格分隔值
                    if seq_mode:
                        alias = (await _run(
                            "grep -aiE 'alias' /ugreen/.config/connections/link.ini 2>/dev/null | tail -n 1"
                        )).strip()
                    else:
                        alias = S(21).strip()
                    m = _re.search(r"alias\s*=\s*['\"]?([A-Za-z0-9._-]+)", alias)
                    if m:
                        info["uglink"] = "https://ug.link/" + m.group(1)
            except Exception:  # noqa: BLE001
                pass
        # 兜底 2：/etc/nginx/ugreen_ssl2.conf 中 server_name（含 .direct.ug.link）
        # 形如：server_name kfnas-8800p.direct.ug.link *.kfnas-8800p.direct.ug.link;
        if not info["uglink"]:
            try:
                if seq_mode:
                    out = (await _run(
                        "grep -aoE 'server_name[^;]+;' /etc/nginx/ugreen_ssl2.conf 2>/dev/null | head -n 1"
                    )).strip()
                else:
                    out = S(22).strip()
                m = _re.search(r"server_name\s+([A-Za-z0-9._-]+)", out)
                if m:
                    info["uglink"] = "https://" + m.group(1)
            except Exception:  # noqa: BLE001
                pass

        # 清理无效的 uglink：当设备未开启 uglink 时，link.ini 中 alias 可能为 UGREEN
        # 或 ctl_serv 日志写入占位值，统一视为未获取到，让前端提示用户检查功能开关
        uglink = info.get("uglink", "")
        if uglink:
            path = uglink.split("/")[-1].split("?")[0].strip()
            if not path or path.lower() == "ugreen":
                info["uglink"] = ""
                info["uglink_disabled"] = True

        # --- UPS 状态（v1.43 新增）---
        # 主路径：/etc/nut/ups_server.json（绿联系统自身维护的 UPS 状态）。
        #   usb_ups_connected   —— USB 直连 UPS 是否在位
        #   snmp_ups_connected  —— SNMP 网络 UPS 是否在位
        #   ups_master_ip       —— 网络模式（作为 NUT 从机连别的 UPS master）
        #   ups_info.supplier / product_mode —— UPS 品牌 / 型号
        #   ups_info.battery_capacity        —— 电池电量（如 "100"）
        #   ups_info.estimate_supply_time    —— 预估供电时间（绿联 UI 以分钟展示）
        # 回退：upsc -l localhost 有输出说明 NUT 服务在跑且配置了 UPS（ups master 场景），
        #   再单独 upsc <name> 取型号/厂商/电量。
        info["ups_available"] = False    # 是否具备 UPS 检测能力（有 nut 配置或 upsc 可用）
        info["ups_connected"] = False
        info["ups_source"] = ""          # usb / snmp / network / nut
        info["ups_brand"] = ""
        info["ups_model"] = ""
        info["ups_battery"] = ""         # 电量百分比字符串
        info["ups_runtime_min"] = None   # 预估供电时间（分钟）
        # v1.72: nut-scanner 兜底探测——状态文件失真且 NUT 未配置时扫 USB 总线
        info["ups_detected_not_enabled"] = False
        info["ups_serial"] = ""
        try:
            import json as _json
            if seq_mode:
                ups_raw = (await _run("cat /etc/nut/ups_server.json 2>/dev/null")).strip()
            else:
                ups_raw = S(23).strip()
            ups_names = (S(24) if not seq_mode else
                         (await _run("upsc -l localhost 2>/dev/null || upsc -l 127.0.0.1 2>/dev/null || true"))).strip()

            parsed = None
            if ups_raw:
                try:
                    parsed = _json.loads(ups_raw)
                    info["ups_available"] = True
                except Exception:  # noqa: BLE001
                    parsed = None
            if ups_names and "Error" not in ups_names.split("\n")[0]:
                info["ups_available"] = True

            if parsed:
                usb_ok = bool(parsed.get("usb_ups_connected"))
                snmp_ok = bool(parsed.get("snmp_ups_connected"))
                master_ip = str(parsed.get("ups_master_ip") or "").strip()
                if usb_ok or snmp_ok or (parsed.get("nut_server_enable") and master_ip):
                    info["ups_connected"] = True
                    info["ups_source"] = "usb" if usb_ok else ("snmp" if snmp_ok else "network")
                ui = parsed.get("ups_info") or {}
                info["ups_brand"] = str(ui.get("supplier") or "").strip()
                info["ups_model"] = str(ui.get("product_mode") or "").strip()
                info["ups_battery"] = str(ui.get("battery_capacity") or "").strip()
                try:
                    est = int(ui.get("estimate_supply_time") or 0)
                except (TypeError, ValueError):
                    est = 0
                if est > 0:
                    info["ups_runtime_min"] = est

            # upsc 回退：ups_server.json 没给出连接状态时。两种真实场景：
            #   a) NUT ups master/从机模式；b) 绿联状态文件失真——.34 真机实测
            #      ups_server.json 写 usb_ups_connected=false，但 usbhid-ups 驱动
            #      实际在跑（upsc -l 列出 ups0），必须以 NUT 实际状态为准。
            if not info["ups_connected"] and ups_names and "Error" not in ups_names.split("\n")[0]:
                # 过滤掉可能的横幅行（如老版本 upsc 的 "Init SSL without certificate database"）
                first = ""
                for _ln in ups_names.splitlines():
                    _ln = _ln.strip()
                    if _ln and " " not in _ln and "=" not in _ln:
                        first = _ln
                        break
                if first:
                    # v1.72: 批量模式优先用第 25 段（同一次往返）；逐条模式现场取
                    detail = "" if seq_mode else S(25).strip()
                    if not detail:
                        detail = await self._sudo_capture(
                            f"upsc {shlex.quote(first)} 2>/dev/null | "
                            "grep -E '^(device\\.(model|type|mfr|manufacturer)|ups\\.(model|vendor|type)|"
                            "battery\\.(charge|runtime))[:=]' || true",
                            timeout=15,
                        )
                    got = {}
                    for line in detail.splitlines():
                        # NUT 变量输出以冒号分隔（v1.43 误用等号导致解析为空）
                        sep = ":" if ":" in line else "="
                        k, _, v = line.partition(sep)
                        if v.strip():
                            got[k.strip()] = v.strip()
                    model = got.get("device.model") or got.get("ups.model") or ""
                    vendor = (got.get("device.mfr") or got.get("ups.vendor")
                              or got.get("device.manufacturer") or "")
                    if model or vendor:
                        info["ups_connected"] = True
                        info["ups_source"] = "nut"
                        info["ups_brand"] = info["ups_brand"] or vendor
                        info["ups_model"] = info["ups_model"] or model
                        if got.get("battery.charge"):
                            info["ups_battery"] = info["ups_battery"] or got["battery.charge"]
                        try:
                            rt = int(float(got.get("battery.runtime") or 0))
                        except (TypeError, ValueError):
                            rt = 0
                        # NUT battery.runtime 单位为秒；65535 是「未知/未放电」哨兵值
                        # （US3000 市电在位时实测），当 18 小时展示是错的
                        if 0 < rt < 65535 and info["ups_runtime_min"] is None:
                            info["ups_runtime_min"] = max(1, rt // 60)

            # v1.72: nut-scanner -U 兜底——状态文件说没接、NUT 也没配置，但 UPS 物理
            # 在位（如绿联 US3000 直插 USB 但 UGOS「安全-UPS」未启用）。扫描 USB 总线
            # 找到设备后给用户明确提示，而不是笼统的"未连接"。仅在未判定连接时执行，
            # 且用 timeout 硬顶 12s 防挂起（不进批量脚本，遵循 devinfo 的防拖死原则）。
            if not info["ups_connected"]:
                try:
                    scan = (await self._sudo_capture(
                        "timeout 12 nut-scanner -U 2>/dev/null", timeout=16)).strip()
                    if scan and "[" in scan:
                        got = {}
                        for line in scan.splitlines():
                            line = line.strip()
                            if "=" in line:
                                k, _, v = line.partition("=")
                                got[k.strip()] = v.strip().strip('"')
                        if got.get("product") or got.get("vendor"):
                            info["ups_available"] = True
                            info["ups_detected_not_enabled"] = True
                            info["ups_brand"] = info["ups_brand"] or got.get("vendor", "")
                            info["ups_model"] = info["ups_model"] or got.get("product", "")
                            info["ups_serial"] = got.get("serial", "")
                except Exception:  # noqa: BLE001
                    pass
        except Exception:  # noqa: BLE001
            pass

        return info
    async def _sudo_capture(self, cmd: str, timeout: float = 25.0) -> str:
        """通过 sudo -S bash -c 执行命令并捕获 stdout（用于设备信息这类只读采集）。"""
        import shlex
        check_connection(self)
        shell_cmd = f"cd / && sudo -S -p '' bash -c {shlex.quote(cmd)}"
        res = await self.conn.run(
            shell_cmd,
            input=self.password + "\n",
            check=False,
            timeout=timeout,
        )
        return res.stdout or ""

    async def _sudo_capture_rc(self, cmd: str, timeout: float = 25.0) -> tuple:
        """v1.74：同 _sudo_capture，但额外返回 (returncode, stdout)。

        背景（僵尸会话「假成功」根因）：SSH 半开/密码失效时命令执行失败但 stdout
        为空，_sudo_capture 返回 "" 被上层当作合法空结果（如 vgs=[] → ok:true），
        前端于是显示「探测完成」却没有任何 PV/VG/LV。用 returncode 区分
        「命令跑通但结果为空」与「命令根本没跑成」，后者必须报断连。
        """
        import shlex
        check_connection(self)
        shell_cmd = f"cd / && sudo -S -p '' bash -c {shlex.quote(cmd)}"
        res = await self.conn.run(
            shell_cmd,
            input=self.password + "\n",
            check=False,
            timeout=timeout,
        )
        return res.returncode, (res.stdout or "")

    async def check_failed_services(self) -> dict:
        """检测 NAS 上是否有「启动失败 / 异常退出」的服务。

        通过 sudo shell 执行若干兼容性探测，逐项解析失败的服务 / 容器：
          0) 读取 /var/targets/ 识别绿联应用服务名称
          1) systemd 失败单元：systemctl list-units --state=failed
          2) 异常退出的 Docker 容器：docker ps -a --filter "status=exited"
             （含 Restarting / Dead 等异常状态）
          3) Synology 专用（群晖）：synoservice --list 中 failed 的

        正常 stop 的服务不会出现在失败列表中，因此会被忽略。
        任何一项命令不存在（NAS 未使用该系统）都会优雅跳过，不会报错中断。
        返回结构：
          {
            "ok": true,
            "failed_count": int,
            "app_count": int,
            "system_count": int,
            "services": [ {name, type, category, detail}, ... ],
            "notes": [ "systemctl 不可用，已跳过" , ... ]
          }
        """
        if self.conn is None or not self.password:
            raise RuntimeError("服务监控需要密码才能执行 sudo")
        import shlex

        services: list[dict] = []
        notes: list[str] = []
        checks = {'systemd': False, 'docker': False, 'health': False, 'synology': False}
        connection, token = self.conn, self.tool_token

        async def probe(key, command):
            binary = command.split()[0]
            script = f'command -v {binary} >/dev/null || exit 127; exec {command}'
            result = await asyncio.wait_for(connection.run('sudo -S -p "" -- sh -c ' + shlex.quote(script),
                input=self.password + '\n', check=False, timeout=25), 30)
            if result.returncode == 127:
                checks[key] = None
                if key not in ('health', 'synology'):
                    notes.append(f'{binary} 未安装，已跳过')
            return result

        # --- 0) 读取 /var/targets/ 识别应用服务 ---
        app_targets: set[str] = set()
        app_short_names: set[str] = set()
        try:
            res = await self.conn.run(
                "ls -1 /var/targets/ 2>/dev/null",
                input=self.password + "\n", check=False, timeout=10,
            )
            if res.returncode == 0:
                for line in res.stdout.splitlines():
                    name = line.strip()
                    if not name or name in (".", ".."):
                        continue
                    app_targets.add(name)
                    # 去掉 _serv 后缀后的短名，用于匹配 systemd 单元 / 容器
                    short = re.sub(r"(_serv|\.service)$", "", name)
                    if short:
                        app_short_names.add(short)
            else:
                notes.append("无法读取 /var/targets/，应用服务分类可能不生效")
        except Exception as e:  # noqa: BLE001
            notes.append("读取 /var/targets/ 异常：" + str(e))

        def _classify(name: str) -> str:
            """把服务/单元/容器分类为 app（绿联应用）/ system（系统）/ docker（容器）。"""
            base = name
            for suffix in (".service", ".socket", ".target", ".timer",
                           ".mount", ".path", ".slice", ".scope"):
                if base.endswith(suffix):
                    base = base[: -len(suffix)]
                    break
            if base in app_targets:
                return "app"
            short = re.sub(r"(_serv|\.service)$", "", base)
            if short and short in app_short_names:
                return "app"
            if name.startswith("docker") or "docker" in name.lower():
                return "docker"
            return "system"

        # --- 1) systemd 失败单元 ---
        try:
            res = await probe('systemd', 'systemctl list-units --state=failed --no-legend --no-pager')
            if res.returncode == 0:
                checks['systemd'] = True
                for raw in res.stdout.splitlines():
                    raw = raw.strip()
                    if not raw:
                        continue
                    # systemctl 默认会在失败单元前加 ● 符号；--plain 不可靠，这里手动剥离
                    line = raw.lstrip("\u25cf").strip()
                    if not line or line in (".", ".."):
                        continue
                    parts = line.split()
                    if not parts:
                        continue
                    unit = parts[0]
                    services.append({
                        "name": unit,
                        "type": "systemd",
                        "category": _classify(unit),
                        "detail": "systemd 单元处于 failed 状态",
                    })
            elif checks['systemd'] is not None:
                notes.append('systemctl 检查失败')
        except Exception as e:  # noqa: BLE001
            notes.append("systemctl 检查异常：" + str(e))

        # --- 2) Docker 容器（异常退出 / 重启失败 / 死掉）---
        try:
            cmd = ("docker ps -a --format '{{.Names}}\\t{{.Status}}' "
                   "--filter 'status=exited' --filter 'status=restarting' "
                   "--filter 'status=dead' --filter 'status=created'")
            res = await probe('docker', cmd)
            if res.returncode == 0:
                checks['docker'] = True
                for line in res.stdout.splitlines():
                    line = line.strip()
                    if not line:
                        continue
                    parts = line.split("\t")
                    if len(parts) < 2:
                        continue
                    cname, cstatus = parts[0], parts[1]
                    services.append({
                        "name": cname,
                        "type": "docker",
                        "category": "docker",
                        "detail": "容器状态：" + cstatus,
                    })
            elif checks['docker'] is not None:
                notes.append('Docker 容器检查失败')
        except Exception as e:  # noqa: BLE001
            notes.append("docker 检查异常：" + str(e))

        # --- 2b) Docker 容器健康检查失败（v1.39：unhealthy 盲区修复）---
        # 此前只查 status=exited，会漏掉「仍在运行但健康检查失败」的容器——这类
        # 容器恰恰是半死不活、最需要被发现的状态（如 Web 服务持续返回异常）。
        try:
            cmd = ("docker ps --filter 'health=unhealthy' "
                   "--format '{{.Names}}\\t{{.Status}}'")
            res = await probe('health', cmd)
            if res.returncode == 0:
                checks['health'] = True
                for line in res.stdout.splitlines():
                    line = line.strip()
                    if not line:
                        continue
                    parts = line.split("\t")
                    if len(parts) < 2:
                        continue
                    cname, cstatus = parts[0], parts[1]
                    services.append({
                        "name": cname,
                        "type": "docker",
                        "category": "docker",
                        "detail": "容器健康检查失败：" + cstatus,
                    })
            elif checks['health'] is not None:
                notes.append('Docker 健康检查未完成')
        except Exception as e:  # noqa: BLE001
            notes.append("docker unhealthy 检测异常：" + str(e))

        # --- 3) Synology 专用（群晖）：synoservice --list 中 failed 的 ---
        try:
            res = await probe('synology', 'synoservice --list')
            if res.returncode == 0:
                checks['synology'] = True
                for line in res.stdout.splitlines():
                    line = line.strip()
                    if 'fail' not in line.lower():
                        continue
                    services.append({
                        "name": line,
                        "type": "synology",
                        "category": _classify(line),
                        "detail": "群晖 synoservice 标记为异常",
                    })
            elif checks['synology'] is not None:
                notes.append('synoservice 检查失败')
        except Exception as e:  # noqa: BLE001
            notes.append('synoservice 检查异常：' + str(e))

        if self.conn is not connection or self.tool_token != token:
            raise RuntimeError('连接已改变，请重新检测')
        return {
            "ok": True,
            'complete': any(checks.values()) and False not in checks.values(), 'checks': checks,
            "failed_count": len(services),
            "app_count": sum(1 for s in services if s.get("category") == "app"),
            "system_count": sum(1 for s in services if s.get("category") != "app"),
            "services": services,
            "notes": notes,
            "app_targets": sorted(app_targets),
        }

    # =========================================================================
    # SMART 硬盘健康检测（v1.39 新增）
    # =========================================================================
    # 单次 sudo 往返批量采集：smartctl --scan 枚举磁盘，逐盘 smartctl -HiA，
    # 每盘输出用 __NSSH39_DEV__<设备路径> 分隔，Python 端解析。
    # v1.49: 每盘追加 smartctl -l farm（厂商 FARM 可靠性日志），与 SMART 交叉
    # 校验关键参数（通电时间/通电次数/重分配扇区/待定扇区），用于识别翻新盘。
    _SMART_SCRIPT = "\n".join([
        "echo __NSSH39_SMART__",
        "smartctl --scan 2>/dev/null",
        "for dev in $(smartctl --scan 2>/dev/null | awk '{print $1}'); do",
        '  echo "__NSSH39_DEV__${dev}"',
        '  smartctl -HiA "${dev}" 2>/dev/null',
        '  echo "__NSSH39_FARM__"',
        '  smartctl -l farm "${dev}" 2>&1',
        "done",
    ])
    _SMART_DEV_RE = re.compile(r"^__NSSH39_DEV__(\S+)$", re.M)
    _SMART_FARM_SPLIT_RE = re.compile(r"^__NSSH39_FARM__\s*$", re.M)

    # FARM 日志中的「不支持」特征（不同 smartmontools 版本/盘型措辞不一，宽松匹配）
    _FARM_UNSUPPORTED_RE = re.compile(
        r"does not support|not supported|unknown (ata|nvme) log|unsupported|"
        r"read (gp )?log.*failed|unable to read", re.I)

    @staticmethod
    def _farm_row_total(fb: str, label_re: str):
        """FARM 日志取值：优先「label: N」标量行；否则按磁头分列的表格行求和。"""
        m = re.search(label_re + r"[ \t]*:[ \t]*([\d,]+)[ \t]*$", fb, re.I | re.M)
        if m:
            return int(m.group(1).replace(",", ""))
        total, found = 0, False
        for lm in re.finditer(label_re + r"[^\d\n]*((?:[ \t]+\d[\d,]*)+)[ \t]*$", fb, re.I | re.M):
            found = True
            for n in re.findall(r"\d[\d,]*", lm.group(1)):
                total += int(n.replace(",", ""))
        return total if found else None

    @classmethod
    def _parse_farm(cls, farm_body: str) -> dict:
        """解析 smartctl -l farm 输出，提取四项核心字段（解析不到记 None）。"""
        fb = (farm_body or "").strip()
        farm = {"available": False, "reason": "", "fields": {}, "raw": fb}
        if not fb:
            farm["reason"] = "smartctl 未返回 FARM 日志"
            return farm
        if cls._FARM_UNSUPPORTED_RE.search(fb):
            farm["reason"] = "该盘不支持 FARM 日志"
            return farm
        farm["available"] = True
        poh = None
        m = re.search(r"Accumulated power on time:\s*([\d,]+)\s*hours", fb, re.I)
        if m:
            poh = int(m.group(1).replace(",", ""))
        else:
            m = re.search(r"Power[ _]?On[ _]?Hours:?[ \t]*([\d,]+)", fb, re.I)
            if m:
                poh = int(m.group(1).replace(",", ""))
        pc = None
        m = re.search(r"Power[ _]?Cycle[ _]?Count:?[ \t]*([\d,]+)", fb, re.I) \
            or re.search(r"Power[ _]?Cycles:?[ \t]*([\d,]+)", fb, re.I)
        if m:
            pc = int(m.group(1).replace(",", ""))
        farm["fields"] = {
            "power_on_hours": poh,
            "power_cycles": pc,
            "reallocated": cls._farm_row_total(fb, r"Reallocated[ _]?Sectors?\b"),
            "pending": cls._farm_row_total(fb, r"Pending[ _]?Sectors?\b"),
        }
        # 兜底：部分盘（如非希捷 NVMe）不报错也不返回数据，只有 smartctl 通用提示头
        # ——语义上等同「无 FARM 数据」，走中性跳过而非 nodata
        if all(v is None for v in farm["fields"].values()):
            farm["available"] = False
            farm["reason"] = "该盘未返回 FARM 数据（可能不支持）"
        return farm

    @staticmethod
    def _farm_compare(d: dict, farm: dict) -> None:
        """FARM 与 SMART 侧交叉比对，写回 farm["compare"] 与 farm["verdict"]。

        容差规则（用户定 2026-09-12）：通电时间 ±2 小时（两次读取间隔/取整偏差）；
        通电次数 ±1（两次读取间计数器采样偏差）；重分配扇区 / 待定扇区 严格相等
        （仅在真实坏块事件时增长，读取间隔内不可能变化，不等即真异常）。
        verdict: ok | mismatch | nodata | unsupported
        """
        if not farm.get("available"):
            farm["verdict"] = "unsupported"
            farm["compare"] = []
            return
        sn = d.get("smart_nums") or {}
        ff = farm.get("fields") or {}
        rows = []
        for name, skey, fkey, tol in (
            ("通电时间(小时)", "power_on_hours", "power_on_hours", 2),
            ("通电次数", "power_cycles", "power_cycles", 1),
            ("重分配扇区", "reallocated", "reallocated", 0),
            ("待定扇区", "pending", "pending", 0),
        ):
            sv, fv = sn.get(skey), ff.get(fkey)
            if sv is None and fv is None:
                continue
            match = None if (sv is None or fv is None) else (abs(sv - fv) <= tol)
            rows.append({"name": name, "smart": sv, "farm": fv, "match": match})
        farm["compare"] = rows
        if not rows or all(r["match"] is None for r in rows):
            farm["verdict"] = "nodata"
        elif any(r["match"] is False for r in rows):
            farm["verdict"] = "mismatch"
        else:
            farm["verdict"] = "ok"

    @staticmethod
    def _parse_smart_disk(dev: str, body: str) -> dict:
        """解析单个磁盘的 smartctl -HiA 输出（SATA/ATA 属性表 + NVMe 健康信息两种格式）。"""
        d: dict = {
            "device": dev,
            "interface": "NVMe" if "nvme" in dev.lower() else "SATA",
            "model": "", "serial": "", "capacity": "",
            "health": "", "temperature": "", "power_on_hours": "",
            "warnings": [],
        }
        m = re.search(r"Device Model:\s+(.+)", body) or re.search(r"Model Number:\s+(.+)", body)
        if m:
            d["model"] = m.group(1).strip()
        m = re.search(r"Serial Number:\s+(.+)", body)
        if m:
            d["serial"] = m.group(1).strip()
        m = re.search(r"User Capacity:\s+(.+)", body)
        if m:
            cap = m.group(1).strip()
            # "4,000,787,030,016 bytes [4.00 TB]" 优先取括号里的人类可读值
            m2 = re.search(r"\[([^\]]+)\]", cap)
            d["capacity"] = (m2.group(1).strip() if m2 else cap)
        m = re.search(r"SMART overall-health self-assessment test result:\s*(\S+)", body)
        if m:
            d["health"] = m.group(1)
            if m.group(1).upper() != "PASSED":
                d["warnings"].append("SMART 整体自检结果：" + m.group(1))

        if d["interface"] == "NVMe":
            # NVMe 健康信息段：Temperature / Percentage Used / Critical Warning / Power On Hours ...
            m = re.search(r"^Temperature:\s+(\d+)\s+Celsius", body, re.M)
            if m:
                d["temperature"] = m.group(1) + " °C"
            m = re.search(r"Power On Hours:\s+([\d,]+)", body)
            if m:
                d["power_on_hours"] = m.group(1).replace(",", "")
            m = re.search(r"Critical Warning:\s+(0x[0-9A-Fa-f]+)", body)
            if m and m.group(1).lower() != "0x00":
                d["warnings"].append("NVMe Critical Warning = " + m.group(1))
            m = re.search(r"Media and Data Integrity Errors:\s+([\d,]+)", body)
            if m and int(m.group(1).replace(",", "")) > 0:
                d["warnings"].append("介质/数据完整性错误 " + m.group(1) + " 次")
            m = re.search(r"Percentage Used:\s+(\d+)%", body)
            if m:
                d["pct_used"] = m.group(1) + "%"
                if int(m.group(1)) >= 90:
                    d["warnings"].append("磨损度已达 " + m.group(1) + "%")
            # v1.49: NVMe SMART 侧数值（与 FARM 交叉比对用；NVMe 无重分配/待定扇区标准字段）
            _poh = int(d["power_on_hours"]) if d["power_on_hours"] else None
            _pc = None
            m = re.search(r"Power Cycles:\s*([\d,]+)", body)
            if m:
                _pc = int(m.group(1).replace(",", ""))
            d["smart_nums"] = {"power_on_hours": _poh, "power_cycles": _pc,
                               "reallocated": None, "pending": None}
            # v1.40: NVMe 详细参数——把 SMART/Health Information 段所有「key: value」行收集
            # 成列表（与 SATA 属性表不同的展示风格，但同为前端展开表格用）
            _claimed = {"Model Number", "Serial Number",
                        "SMART overall-health self-assessment test result"}
            nvme_attrs: list[dict] = []
            for line in body.splitlines():
                lm = re.match(r"^([A-Za-z][A-Za-z0-9 _./()-]+):\s+(.+?)\s*$", line)
                if not lm:
                    continue
                name, value = lm.group(1).strip(), lm.group(2)
                if name in _claimed:
                    continue
                nvme_attrs.append({"name": name, "value": value})
            d["attributes"] = nvme_attrs
        else:
            # SATA/ATA 属性表：ID# ATTRIBUTE_NAME FLAG VALUE WORST THRESH TYPE UPDATED WHEN_FAILED RAW
            # v1.40: 之前只按 name→raw 收集关键字段，现在额外保存完整行供前端展开查看
            sata_attrs: list[dict] = []
            attr_name_to_raw: dict[str, str] = {}
            for line in body.splitlines():
                m = re.match(r"^\s*(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+?)\s*$", line)
                if m:
                    row = {
                        "id": m.group(1),
                        "name": m.group(2),
                        "flag": m.group(3),
                        "value": m.group(4),
                        "worst": m.group(5),
                        "thresh": m.group(6),
                        "type": m.group(7),
                        "updated": m.group(8),
                        "when_failed": m.group(9),
                        "raw": m.group(10),
                    }
                    sata_attrs.append(row)
                    attr_name_to_raw[m.group(2)] = m.group(10).strip()
            d["attributes"] = sata_attrs
            def _raw_int(name: str) -> int:
                v = attr_name_to_raw.get(name, "")
                m = re.match(r"^(\d+)", v)
                return int(m.group(1)) if m else 0
            temp = attr_name_to_raw.get("Temperature_Celsius", "")
            m = re.match(r"^(\d+)", temp)
            if m:
                d["temperature"] = m.group(1) + " °C"
            po = attr_name_to_raw.get("Power_On_Hours", "")
            m = re.match(r"^(\d+)", po)
            if m:
                d["power_on_hours"] = m.group(1)
            if _raw_int("Reallocated_Sector_Ct") > 0:
                d["warnings"].append(f"重分配扇区 {attr_name_to_raw['Reallocated_Sector_Ct']}")
            if _raw_int("Current_Pending_Sector") > 0:
                d["warnings"].append(f"待定扇区 {attr_name_to_raw['Current_Pending_Sector']}")
            if _raw_int("Offline_Uncorrectable") > 0:
                d["warnings"].append(f"离线无法纠正扇区 {attr_name_to_raw['Offline_Uncorrectable']}")
            if _raw_int("Spin_Retry_Count") > 0:
                d["warnings"].append(f"主轴重试 {attr_name_to_raw['Spin_Retry_Count']}")
            # v1.49: SMART 侧数值（与 FARM 交叉比对用）
            def _raw_or_none(name: str):
                v = attr_name_to_raw.get(name, "")
                m = re.match(r"^(\d+)", v)
                return int(m.group(1)) if m else None
            d["smart_nums"] = {
                "power_on_hours": int(d["power_on_hours"]) if d["power_on_hours"] else None,
                "power_cycles": _raw_or_none("Power_Cycle_Count"),
                "reallocated": _raw_or_none("Reallocated_Sector_Ct"),
                "pending": _raw_or_none("Current_Pending_Sector"),
            }
        # 高温告警（SATA 与 NVMe 通用）
        m = re.match(r"^(\d+)", d.get("temperature", ""))
        if m and int(m.group(1)) >= 60:
            d["warnings"].append("温度过高：" + d["temperature"])
        return d

    async def get_smart_info(self) -> dict:
        """SMART 硬盘健康检测（v1.39 新增）。

        单次 sudo 批量往返：smartctl --scan 枚举磁盘 → 逐盘 smartctl -HiA，
        解析出健康状态 / 型号 / 容量 / 温度 / 通电时间 / 关键预失败指标。
        smartctl 不存在时返回 unavailable 提示（前端友好降级）。
        """
        if self.conn is None or not self.password:
            raise RuntimeError("硬盘健康检测需要密码才能执行 sudo")
        out = await self._sudo_capture(self._SMART_SCRIPT, timeout=45)
        scan_line = ""
        m = re.search(r"__NSSH39_SMART__(.*?)__NSSH39_DEV__", out, re.S)
        if m:
            scan_line = m.group(1).strip()
        if "smartctl" not in out and "__NSSH39_DEV__" not in out:
            return {"ok": True, "smartctl_available": False,
                    "disks": [],
                    "hint": "远端未安装 smartctl（smartmontools），无法检测硬盘健康。"}
        parts = self._SMART_DEV_RE.split(out)
        disks = []
        for i in range(1, len(parts) - 1, 2):
            dev, body = parts[i], parts[i + 1]
            if not body.strip():
                continue
            # v1.49: body = SMART 段 + __NSSH39_FARM__ 标记 + FARM 段
            chunks = self._SMART_FARM_SPLIT_RE.split(body, maxsplit=1)
            smart_body = chunks[0]
            farm_body = chunks[1] if len(chunks) > 1 else ""
            dk = self._parse_smart_disk(dev, smart_body)
            farm = self._parse_farm(farm_body)
            self._farm_compare(dk, farm)
            dk["farm"] = farm
            disks.append(dk)
        return {"ok": True, "smartctl_available": True,
                "scan": scan_line, "disks": disks}

    # =========================================================================
    # LVM 快照管理（自动打快照工具）
    # =========================================================================
    @tool_operation()
    async def get_lvm_info(self) -> dict:
        """探测远端 LVM 拓扑，供前端选择给哪个 LV 创建快照，并列出已有快照。

        返回结构：
          {
            "ok": bool,
            "vgs": [
              { "name": "ug_xxx_pool1", "size": "xxG", "free": "xxG",
                "lvs": [ { "name": "lv_data", "size": "xxG", "origin": "", "attr": "..." } ] }
            ],
            "snaps": [                            # 已有快照（可用于删除/还原）
              { "vg": "ug_xxx_pool1", "name": "lv_data-snap", "size": "xxG",
                "origin": "lv_data", "attr": "..." }
            ],
            "used_loops": ["/dev/loop0", ...],   # 已占用的 loop 设备
            "free_loops": ["/dev/loop5", ...],   # 可用（未占用）的 loop 设备
            "overlay_free": "xxG",               # /overlay 剩余空间（镜像文件存放处）
            "msg": "..."                          # 错误信息（ok=false 时）
          }
        """
        if self.conn is None or not self.password:
            return {"ok": False, "msg": "需已连接且提供密码（sudo）才能探测 LVM"}
        import shlex
        try:
            # --- VG 列表（含空闲空间）---
            # 字段：vg_name, vg_size, vg_free（人类可读，单位已带）
            # v1.74：首条命令是连接/密码的「试金石」——rc≠0 且输出为空说明命令根本
            # 没跑成（半开连接 / sudo 密码失效），必须报断连而不是按空拓扑假成功
            vg_rc, vg_out = await self._sudo_capture_rc(
                "vgs --noheadings --separator='|' -o vg_name,vg_size,vg_free 2>/dev/null")
            if vg_rc != 0:
                return {"ok": False, "msg": "远程命令执行失败，SSH 连接可能已断开或已过期，请重新连接会话后再探测"}
            vgs = []
            for line in vg_out.splitlines():
                line = line.strip()
                if not line:
                    continue
                parts = [p.strip() for p in line.split("|")]
                if len(parts) < 3:
                    continue
                vgs.append({"name": parts[0], "size": parts[1], "free": parts[2], "lvs": []})

            # --- 每个 VG 下的 LV（同时收集快照，用于删除/还原）---
            snaps = []
            lv_out = await self._tool_run(
                "lvs --noheadings --separator='|' -o vg_name,lv_name,lv_size,origin,lv_attr,data_percent")
            for line in lv_out.splitlines():
                line = line.strip()
                if not line:
                    continue
                parts = [p.strip() for p in line.split("|")]
                if len(parts) < 5:
                    continue
                vg_name, lv_name, lv_size, origin, lv_attr = parts[:5]
                # 判断快照：origin 非空，或 lv_attr 第 1 位为快照类型字符
                snap_type_chars = {"s", "S", "i", "I"}
                is_snap = bool(origin) or (lv_attr and lv_attr[0] in snap_type_chars)
                if is_snap:
                    snap_entry = {
                        "vg": vg_name,
                        "name": lv_name,
                        "size": lv_size,
                        "origin": origin,
                        "attr": lv_attr,
                        "data_percent": parts[5] if len(parts) > 5 else "",
                        "invalid": len(lv_attr) > 4 and lv_attr[4] in ("I", "S"),
                        "origin_mounted": False,
                    }
                    # 标注源 LV 是否挂载：还原前需先卸载
                    if origin:
                        try:
                            mounted, _ = await self._is_lv_mounted(vg_name, origin)
                            snap_entry["origin_mounted"] = mounted
                        except Exception:  # noqa: BLE001
                            snap_entry["origin_mounted"] = None
                            snap_entry["mount_error"] = "挂载状态未知，重新探测后再还原"
                    snaps.append(snap_entry)
                    continue
                for v in vgs:
                    if v["name"] == vg_name:
                        v["lvs"].append({
                            "name": lv_name,
                            "size": lv_size,
                            "origin": origin,
                            "attr": lv_attr,
                        })
                        break

            # --- loop 设备占用情况 ---
            loop_out = await self._sudo_capture("losetup -a 2>/dev/null || true")
            used_loops = []
            for line in loop_out.splitlines():
                m = re.match(r"(\s*)(/dev/loop\d+)", line)
                if m:
                    used_loops.append(m.group(2))
            # 探测 /dev/loop0..loop31 哪些可用（losetup -f 给出第一个空闲，但我们要全列）
            free_loops = []
            probe = await self._sudo_capture(
                "for i in $(seq 0 31); do dev=/dev/loop$i; "
                "losetup $dev >/dev/null 2>&1 && continue; "
                "[ -b $dev ] && free_loops=\"$free_loops $dev\"; done; echo $free_loops")
            for tok in probe.split():
                tok = tok.strip()
                if tok.startswith("/dev/loop") and tok not in used_loops:
                    free_loops.append(tok)

            # --- /overlay 剩余空间（镜像文件存放处）---
            overlay_free = ""
            try:
                ov = await self._sudo_capture("df -h /overlay 2>/dev/null | awk 'NR==2{print $4}'")
                overlay_free = ov.strip()
            except Exception:  # noqa: BLE001
                pass

            return {
                "ok": True,
                "vgs": vgs,
                "snaps": snaps,
                "used_loops": used_loops,
                "free_loops": free_loops,
                "overlay_free": overlay_free,
                "msg": "",
            }
        except asyncio.TimeoutError:
            # v1.74：僵尸会话撞 25s 超时，报人话而不是原始 TimeoutError
            return {"ok": False, "msg": "SSH 命令执行超时（25s），远程连接可能已中断，请重新连接会话后再探测"}
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "msg": f"LVM 探测失败：{e}"}









    async def _unique_img_path(self, img_path: str) -> str:
        """若 img_path 在远端已存在，自动追加 _1 / _2 ... 后缀，避免覆盖。"""
        import shlex
        # 按 .img 后缀处理；没有后缀时直接把序号加在最后
        if img_path.lower().endswith(".img"):
            base, ext = img_path[:-4], ".img"
        else:
            base, ext = img_path, ""
        candidate = img_path
        for i in range(1, 1000):
            chk = await self._sudo_run(
                f"test -e {shlex.quote(candidate)} && echo yes || echo no")
            if (chk.stdout or "").strip() != "yes":
                return candidate
            candidate = f"{base}_{i}{ext}"
        return img_path


    # =========================================================================
    # bcache 缓存卸载（v1.54 新增，完整官方卸载序列）
    # =========================================================================
    # 流程参照 UGOS storage_serv 的 RemoveCache（从其二进制逆向确认）：
    #   备份数据库 → 等脏数据刷回 → umount → detach 缓存集 → 停 bcache 设备
    #   → dmsetup remove 数据映射 → 停缓存集 → lvremove 缓存 LV
    #   → 删除 storage_db.db 中 cache_pool / cache_volume 对应条目
    _STORAGE_DB = "/etc/nas_storage/storage_db.db"
    _UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)

    async def _bcache_topology(self) -> dict:
        """只读探测 bcache 拓扑。返回 {sets:[uuid], devices:[{...}], cache_vg, cache_lvs, tools:{}}"""
        import shlex
        sets_raw = await self._sudo_capture("ls /sys/fs/bcache/ 2>/dev/null || true")
        sets = [t.strip() for t in sets_raw.split() if self._UUID_RE.match(t.strip())]
        devs_raw = await self._sudo_capture("ls /sys/block/ 2>/dev/null | grep '^bcache' || true")
        devices = []
        for dev in [t.strip() for t in devs_raw.split() if t.strip().startswith("bcache")]:
            base = f"/sys/block/{dev}/bcache"
            d = {"dev": dev, "state": "", "cache_mode": "", "dirty_data": "",
                 "uuid": "", "mount": "", "fstype": "", "dm_name": "", "lv": "", "chain": [],
                 "mounts": [], "scheme": "", "concat_table": [], "data_dev": "", "header_dev": ""}
            for key in ("state", "cache_mode", "dirty_data"):
                try:
                    out = await self._sudo_capture(f"cat {base}/{key} 2>/dev/null")
                    d[key] = out.strip().splitlines()[0] if out.strip() else ""
                except Exception:  # noqa: BLE001
                    pass
            try:
                out = await self._sudo_capture(f"readlink -f {base}/cache 2>/dev/null || true")
                m = re.search(r"/sys/fs/bcache/([0-9a-f-]{36})", out)
                if m:
                    d["uuid"] = m.group(1)
            except Exception:  # noqa: BLE001
                pass
            # 链路 + 挂载点：lsblk 反向遍历（bcache0 ← dm ← lvm ← md）
            try:
                out = await self._sudo_capture(
                    f"lsblk -s -n -o NAME,TYPE,FSTYPE,MOUNTPOINT {shlex_quote('/dev/' + dev)} 2>/dev/null || true")
                for line in out.splitlines():
                    parts = line.split()
                    if not parts:
                        continue
                    d["chain"].append(line.strip())
                    if d["fstype"] == "" and len(parts) >= 3 and parts[2] != "":
                        d["fstype"] = parts[2]
                    if d["mount"] == "" and len(parts) >= 4 and parts[3] not in ("", "[SWAP]"):
                        d["mount"] = parts[3]
                    if d["dm_name"] == "" and len(parts) >= 2 and parts[1] == "dm":
                        d["dm_name"] = parts[0]
                    if d["lv"] == "" and len(parts) >= 2 and parts[1] == "lvm":
                        d["lv"] = parts[0]
            except Exception:  # noqa: BLE001
                pass
            # findmnt 兜底（lsblk 有时拿不到 MOUNTPOINT/FSTYPE）
            try:
                out = await self._sudo_capture(
                    f"findmnt -n -o TARGET,FSTYPE -S {shlex.quote('/dev/' + dev)} 2>/dev/null || true")
                if out.strip():
                    parts = out.strip().splitlines()[0].split()
                    if len(parts) >= 1 and not d["mount"]:
                        d["mount"] = parts[0]
                    if len(parts) >= 2 and not d["fstype"]:
                        d["fstype"] = parts[1]
            except Exception:  # noqa: BLE001
                pass
            # 全部挂载点（含 bind 挂载），记录原始参数供卸载后原样恢复
            try:
                out = await self._sudo_capture(
                    f"findmnt -n -o TARGET,SOURCE,FSTYPE,OPTIONS -S "
                    f"{shlex.quote('/dev/' + dev)} 2>/dev/null || true")
                for line in out.splitlines():
                    parts = line.split(None, 3)
                    if not parts:
                        continue
                    rec = {"target": parts[0],
                           "source": parts[1] if len(parts) > 1 else "",
                           "fstype": parts[2] if len(parts) > 2 else "",
                           "opts": parts[3] if len(parts) > 3 else ""}
                    d["mounts"].append(rec)
                    if not d["mount"]:
                        d["mount"] = rec["target"]
                    if not d["fstype"] and rec["fstype"]:
                        d["fstype"] = rec["fstype"]
            except Exception:  # noqa: BLE001
                pass
            # dm 映射识别：bcache0 的 slaves 里，数据包装层名字以 _bcache_data 结尾
            # （缓存侧 bdata/bmeta 与数据 LV 的节点也是 dm 设备，但属于 LVM 自身节点，不可 dmsetup remove）。
            # dmsetup info 单查在此类系统上不可靠，用 dmsetup ls 全表 + major:minor 精确匹配。
            try:
                slaves_raw = await self._sudo_capture(
                    f"for s in /sys/block/{dev}/slaves/*; do "
                    f"echo \"$(basename \"$s\") $(cat \"$s/dev\" 2>/dev/null)\"; done")
                slave_mm = {}  # major:minor -> knode名
                for line in slaves_raw.splitlines():
                    toks = line.split()
                    if len(toks) == 2 and ":" in toks[1]:
                        slave_mm[toks[1]] = toks[0]
                ls_out = await self._sudo_capture("dmsetup ls 2>/dev/null || true")
                dm_names = {}  # major:minor -> dm Name
                for line in ls_out.splitlines():
                    if "\t" in line:
                        name, mm = line.split("\t", 1)
                    else:
                        parts = line.rsplit(None, 1)
                        if len(parts) != 2:
                            continue
                        name, mm = parts
                    dm_names[mm.strip("()")] = name.strip()
                for mm, knode in slave_mm.items():
                    name = dm_names.get(mm, "")
                    if not name:
                        continue
                    if not d["dm_name"] and name.endswith("-bcache"):
                        # bcache-v1（新方案）：8K 头 LV + 数据卷 LV 的 dm linear 拼接设备
                        d["dm_name"] = name
                        d["scheme"] = "bcache-v1"
                    if not d["dm_name"] and name.endswith("_bcache_data"):
                        # 旧方案（lvmcache）：数据侧 dm 包装层
                        d["dm_name"] = name
                        d["scheme"] = "lvmcache"
                    if not d["lv"] and name.endswith(("_bdata", "_bmeta")):
                        d["lv"] = name  # 缓存侧 LV 节点（仅记录展示用）
            except Exception:  # noqa: BLE001
                pass
            # bcache-v1：解析拼接设备的 dm table，取出 8K 头设备与数据卷设备
            if d["scheme"] == "bcache-v1" and d["dm_name"]:
                try:
                    out = await self._sudo_capture(
                        f"dmsetup table {shlex_quote('/dev/mapper/' + d['dm_name'])} 2>/dev/null || true")
                    lins = []
                    for line in out.strip().splitlines():
                        m = re.match(
                            r"^\s*(\d+)\s+(\d+)\s+linear\s+(\S+)\s+(\d+)\s*$", line)
                        if m:
                            lins.append({"start": int(m.group(1)),
                                         "size": int(m.group(2)),
                                         "dev": m.group(3),
                                         "offset": int(m.group(4))})
                    d["concat_table"] = lins
                    if lins:
                        d["header_dev"] = lins[0]["dev"]
                        d["data_dev"] = lins[1]["dev"] if len(lins) > 1 else ""
                        # /dev/dm-N 形式时还原为 /dev/mapper/<名字>
                        async def _resolve_dm(devp):
                            if not devp.startswith("/dev/dm-"):
                                return devp
                            mm = await self._sudo_capture(
                                f"cat /sys/block/{devp.rsplit('/', 1)[-1]}/dev 2>/dev/null")
                            mm = (mm or "").strip()
                            name = dm_names.get(mm, "") if mm else ""
                            return "/dev/mapper/" + name if name else devp
                        d["header_dev"] = await _resolve_dm(d["header_dev"])
                        d["data_dev"] = await _resolve_dm(d["data_dev"])
                except Exception:  # noqa: BLE001
                    pass
            devices.append(d)
        # 缓存 VG / 缓存 LV：
        #   旧方案（lvmcache）：vg 名以 _bcache 结尾，lv 名以 _bmeta/_bdata 结尾
        #   新方案（bcache-v1）：vg 名 bcache_pool，lv 名以 _cache_data/_cache_header 结尾
        cache_vg, cache_lvs = "", []
        try:
            out = await self._sudo_capture(
                "lvs --noheadings --separator='|' -o vg_name,lv_name,lv_size 2>/dev/null || true")
            for line in out.splitlines():
                parts = [p.strip() for p in line.split("|")]
                if len(parts) < 2:
                    continue
                vg, lv = parts[0], parts[1]
                if lv.endswith(("_bmeta", "_bdata", "_cache_data", "_cache_header")):
                    if not cache_vg:
                        cache_vg = vg
                    if vg == cache_vg:
                        cache_lvs.append({"name": lv, "size": parts[2] if len(parts) > 2 else ""})
        except Exception:  # noqa: BLE001
            pass
        tools = {"bcache_cli": False, "python3_sqlite": False}
        try:
            out = await self._sudo_capture("which bcache >/dev/null 2>&1 && echo y || echo n")
            tools["bcache_cli"] = (out or "").strip().startswith("y")
        except Exception:  # noqa: BLE001
            pass
        try:
            out = await self._sudo_capture("python3 -c 'import sqlite3' >/dev/null 2>&1 && echo y || echo n")
            tools["python3_sqlite"] = (out or "").strip().startswith("y")
        except Exception:  # noqa: BLE001
            pass
        scheme = ""
        if any(x.get("scheme") == "bcache-v1" for x in devices):
            scheme = "bcache-v1"
        elif any(x.get("scheme") == "lvmcache" for x in devices):
            scheme = "lvmcache"
        elif any(l["name"].endswith(("_cache_data", "_cache_header")) for l in cache_lvs):
            scheme = "bcache-v1"
        elif cache_lvs:
            scheme = "lvmcache"
        return {"sets": sets, "devices": devices, "cache_vg": cache_vg,
                "cache_lvs": cache_lvs, "tools": tools, "scheme": scheme}

    async def _db_dump(self) -> dict:
        """只读 dump storage_db.db 的 cache_pool / cache_volume 表（设备端 python3 sqlite3）。"""
        import json as _json
        import shlex
        py = (
            "import json,sqlite3,os\n"
            f"db={self._STORAGE_DB!r}\n"
            "out={'exists': os.path.exists(db)}\n"
            "try:\n"
            "    c=sqlite3.connect('file:'+db+'?mode=ro',uri=True); cur=c.cursor()\n"
            "    for t in ('cache_pool','cache_volume'):\n"
            "        try:\n"
            "            cols=[r[1] for r in cur.execute('PRAGMA table_info('+t+')')]\n"
            "            rows=[[str(x) for x in r] for r in cur.execute('SELECT * FROM '+t)]\n"
            "            out[t]={'cols':cols,'rows':rows}\n"
            "        except Exception as e:\n"
            "            out[t]={'err':str(e)}\n"
            "    c.close()\n"
            "except Exception as e:\n"
            "    out['err']=str(e)\n"
            "print('NSDBJSON:'+json.dumps(out))\n"
        )
        cmd = f"python3 -c {shlex.quote(py)} 2>/dev/null || true"
        out = await self._sudo_capture(cmd, timeout=30)
        for line in (out or "").splitlines():
            if line.startswith("NSDBJSON:"):
                try:
                    return _json.loads(line[len("NSDBJSON:"):])
                except Exception:  # noqa: BLE001
                    break
        return {"exists": False, "err": "设备端 python3/sqlite3 读取失败或无输出"}

    async def get_bcache_info(self) -> dict:
        """探测 bcache 缓存拓扑 + 存储数据库条目（只读），供前端 bcache 卸载模块展示。"""
        if self.conn is None or not self.password:
            return {"ok": False, "msg": "需已连接且提供密码（sudo）才能探测 bcache"}
        try:
            # v1.74：连接试金石——半开连接/密码失效时拓扑命令全是 `|| true`，会把
            # 空结果假成功成 ok:true，先用一条探针命令确认链路真的可用
            rc, out = await self._sudo_capture_rc("echo __probe_ok__")
            if rc != 0 or "__probe_ok__" not in out:
                return {"ok": False, "msg": "远程连接无响应，SSH 连接可能已断开或已过期，请重新连接会话后再探测"}
            topo = await self._bcache_topology()
            db = await self._db_dump()
            return {"ok": True, "msg": "", "topo": topo, "db": db,
                    "db_path": self._STORAGE_DB}
        except asyncio.TimeoutError:
            # v1.74：僵尸会话撞超时报人话
            return {"ok": False, "msg": "SSH 命令执行超时（25s），远程连接可能已中断，请重新连接会话后再探测"}
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "msg": f"bcache 探测失败：{e}"}

    # =====================================================================
    # v1.79：BTRFS 平衡（balance）
    #   扫描 /volume* 的 btrfs 挂载点（同设备多挂载点如 /home 去重）→
    #   btrfs fi us 解析 Data/Metadata 分配 vs 实用 + Unallocated 余量 →
    #   setsid nohup 后台 balance（客户端断开不影响 NAS 端继续执行）→
    #   btrfs balance status 轮询（含 chunks 进度）/ cancel 取消。
    # =====================================================================

    @tool_operation()
    async def get_btrfs_volumes(self) -> dict:
        """扫描 /volume* 挂载点，仅保留 btrfs 文件系统（同一设备挂多点多去重）。"""
        if self.conn is None or not self.password:
            return {"ok": False, "msg": "需已连接且提供密码（sudo）才能扫描存储卷"}
        try:
            rc, out = await self._sudo_capture_rc(
                "awk '$3==\"btrfs\" && $2 ~ /^\\/volume[0-9]+$/ {print $1\"|\"$2}' /proc/mounts")
            if (rc is None or rc != 0) and not out.strip():
                return {"ok": False, "msg": "远程命令执行失败，SSH 连接可能已断开或已过期，请重新连接会话后再扫描"}
            pairs, seen = [], set()
            for line in out.splitlines():
                line = line.strip()
                if "|" not in line:
                    continue
                dev, mp = line.split("|", 1)
                if dev in seen:
                    continue  # 同一设备挂载多个点（如 /home）只取第一个 /volumeN
                seen.add(dev)
                pairs.append((dev, mp))
            pairs.sort(key=lambda x: x[1])
            volumes = []
            for dev, mp in pairs:
                n = re.search(r"/volume(\d+)$", mp)
                num = n.group(1) if n else "?"
                rc2, df_out = await self._sudo_capture_rc(f"df -h {shlex.quote(mp)} | tail -n1")
                size = used = avail = pct = "—"
                if rc2 == 0 and df_out.strip():
                    parts = df_out.split()
                    if len(parts) >= 5:
                        size, used, avail, pct = parts[1], parts[2], parts[3], parts[4]
                volumes.append({
                    "mount": mp,
                    "name": f"存储空间 {num} / Storage {num}",
                    "device": dev,
                    "size": size, "used": used, "avail": avail, "use_pct": pct,
                })
            return {"ok": True, "msg": "", "volumes": volumes}
        except asyncio.TimeoutError:
            return {"ok": False, "msg": "SSH 命令执行超时（25s），远程连接可能已中断，请重新连接会话后再扫描"}
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "msg": f"BTRFS 存储卷扫描失败：{e}"}





    async def _btrfs_volume_pairs(self) -> list:
        """扫描 /volume* btrfs 挂载点（同设备去重），返回 [(device, mount)]（v1.81）。"""
        rc, out = await self._sudo_capture_rc(
            "awk '$3==\"btrfs\" && $2 ~ /^\\/volume[0-9]+$/ {print $1\"|\"$2}' /proc/mounts")
        if (rc is None or rc != 0) and not out.strip():
            raise RuntimeError("远程命令执行失败，SSH 连接可能已断开或已过期")
        pairs, seen = [], set()
        for line in out.splitlines():
            line = line.strip()
            if "|" not in line:
                continue
            dev, mp = line.split("|", 1)
            if dev in seen:
                continue
            seen.add(dev)
            pairs.append((dev, mp))
        pairs.sort(key=lambda x: x[1])
        return pairs





    async def _graceful_release(self, mp: str) -> tuple:
        """释放挂载点占用（v1.57 优雅停服务，v1.61 扩展 scope，v1.63 扩展 kill SSH 会话）。

        - *.service 单元：systemctl stop（跳过 storage_serv 自身与 ssh/systemd- 基础服务）；
        - session-*.scope：系统应用账号（uid < 1000，如 postgres 跑的相册数据库）一并
          优雅 stop——systemctl stop 对 scope = 向其全部进程发 SIGTERM（postgres 为
          智能关库，安全）；
        - SSH 会话进程（sftp-server / 用户 shell，v1.63 用户拍板）：出现在 fuser 占用
          清单中的直接 kill（先 TERM，1.5 秒存活再 KILL -9）——断掉的终端/SFTP 重新
          连接即可，不再列入中止原因。
        返回 (已停单元名列表, 已 kill 的进程名列表)。
        """
        out = await self._sudo_run(f"cd /; fuser -m {shlex.quote(mp)} 2>/dev/null || true")
        pids = [p for p in (out.stdout or "").split() if p.isdigit()][:60]
        units, killed = [], []
        ssh_pids = []
        for pid in pids:
            comm = await self._sudo_capture(f"cat /proc/{pid}/comm 2>/dev/null")
            comm = (comm or "").strip()
            cg = await self._sudo_capture(f"tail -1 /proc/{pid}/cgroup 2>/dev/null")
            cg = (cg or "").strip()
            m = re.search(r"/([A-Za-z0-9_@.-]+\.service)\s*$", cg)
            if m:
                u = m.group(1)
                if u == "storage_serv.service" or u.startswith(("ssh", "systemd-")):
                    continue  # 基础服务不碰
                if u not in units:
                    units.append(u)
                continue
            m = re.search(
                r"/user\.slice/user-(\d+)\.slice/(session-[^\s/]+\.scope)\s*$", cg)
            if m and int(m.group(1)) < 1000:  # 系统应用账号（app 数据库等）
                u = m.group(2)
                if u not in units:
                    units.append(u)
                continue
            # SSH 会话进程（sftp-server / shell）：占用挂载点直接 kill（v1.63）
            if comm and re.fullmatch(r"sftp-server|bash|sh|dash|zsh|ash", comm):
                ssh_pids.append((pid, comm))
        for u in units:
            await self._sudo_run(f"systemctl stop {shlex.quote(u)}")
        for pid, comm in ssh_pids:
            await self._sudo_run(f"kill {pid} 2>/dev/null || true")
        if units or ssh_pids:
            await asyncio.sleep(1.5)
        for pid, comm in ssh_pids:  # TERM 后仍存活则强杀
            alive = await self._sudo_run(f"test -d /proc/{pid} && echo y || echo n")
            if (alive.stdout or "").strip() == "y":
                await self._sudo_run(f"kill -9 {pid} 2>/dev/null || true")
            if comm not in killed:
                killed.append(comm)
        if killed:
            await asyncio.sleep(1)
        return units, killed

    async def bcache_unload(self) -> dict:
        """按完整官方序列卸载 bcache 缓存（不可逆，前端需二次确认后调用）。

        v1.57 序列：备份DB → 等脏数据 → detach → 卸载全部挂载点（占用时优雅停服务，失败回滚）
        → stop → dm --retry remove → 停缓存集 → lvremove(bmeta先) → vgremove(空VG)
        → 删DB条目 → 按原参数重挂全部挂载点（含 bind）→ 停缓存md+zero-superblock → 重启 storage_serv。
        返回 {ok, steps:[...], msg}
        """
        if self.conn is None or not self.password:
            return {"ok": False, "msg": "需已连接且提供密码（sudo）"}
        import json as _json
        import shlex
        steps = []
        try:
            topo = await self._bcache_topology()
            if not topo["devices"]:
                return {"ok": False, "steps": steps,
                        "msg": "未检测到 bcache 设备（/sys/block 下无 bcache*），无需卸载"}
            dev = topo["devices"][0]
            # bcache-v1（新方案：8K 头拼接）走专用删除序列；旧 lvmcache 流程保持不变
            if (dev.get("scheme") or "") == "bcache-v1":
                return await self._bcache_unload_v1(topo, dev)
            dev_name = dev["dev"]
            uuid = dev["uuid"]
            steps.append(f"目标：/dev/{dev_name}（state={dev['state'] or '未知'}, "
                         f"mode={dev['cache_mode'] or '未知'}, dirty={dev['dirty_data'] or '未知'}）")

            # 1) 备份数据库（原路径 + 时间戳后缀）
            db_exists = await self._sudo_run(
                f"test -f {shlex.quote(self._STORAGE_DB)} && echo yes || echo no")
            if (db_exists.stdout or "").strip() == "yes":
                ts_out = await self._sudo_capture("date +%Y%m%d-%H%M%S")
                ts = (ts_out or "").strip() or "unknown"
                bak = f"{self._STORAGE_DB}.{ts}"
                res = await self._sudo_run(f"cp -a {shlex.quote(self._STORAGE_DB)} {shlex.quote(bak)}")
                if res.returncode != 0:
                    raise RuntimeError("数据库备份失败，已中止卸载：" + (res.stderr or res.stdout)[-300:])
                sz = await self._sudo_capture(f"stat -c %s {shlex.quote(bak)} 2>/dev/null || echo 0")
                if (sz or "").strip().rstrip() .lstrip() in ("", "0"):
                    raise RuntimeError("数据库备份后大小为 0，已中止卸载")
                steps.append(f"已备份数据库 → {bak}（{sz.strip()} 字节）")
            else:
                steps.append("未找到 storage_db.db，跳过备份（继续卸载）")

            # 2) 等脏数据刷回（storage_serv 同款：writeback dirty block done）
            clean = False
            for i in range(60):
                out = await self._sudo_capture(f"cat /sys/block/{dev_name}/bcache/dirty_data 2>/dev/null")
                val = (out or "").strip().splitlines()[0] if (out or "").strip() else "0.0k"
                try:
                    if float(val.rstrip("kK").strip() or 0) == 0.0:
                        clean = True
                        break
                except ValueError:  # noqa: PERF203
                    clean = True  # 读取不到视为无脏数据
                    break
                steps.append(f"脏数据 {val}，等待刷回（第 {i + 1}/60 次）…")
                await asyncio.sleep(2)
            if not clean:
                raise RuntimeError("脏数据 120 秒内未刷回，已中止卸载（避免丢缓存数据）")
            steps.append("脏数据已刷回（dirty_data=0）")

            # 3) detach 缓存集（官方序列：先 detach 再 umount；已 detach 会报错，容忍）
            if uuid:
                res = await self._sudo_run(
                    f"echo {uuid} > /sys/block/{dev_name}/bcache/detach 2>&1 || true")
                st = await self._sudo_capture(f"cat /sys/block/{dev_name}/bcache/state 2>/dev/null || true")
                steps.append(f"已 detach 缓存集 {uuid[:13]}…（当前 state={st.strip() or '未知'}）")
            else:
                steps.append("未识别到缓存集 UUID，跳过 detach")

            # 4) 卸载全部挂载点（bind 挂载先卸；占用时优雅停服务后重试一次；再失败回滚并中止）
            mounts = dev.get("mounts") or (
                [{"target": dev["mount"], "source": "", "fstype": dev.get("fstype") or "",
                  "opts": ""}] if dev["mount"] else [])
            # fs 根挂载点（source 不带 [path]），供 bind 挂载回卷时定位源路径
            fsroot_mp = next((m["target"] for m in mounts if "[" not in (m["source"] or "")),
                             mounts[0]["target"] if mounts else "")
            data_path = ("/dev/mapper/" + dev["dm_name"][:-len("_bcache_data")]
                         ) if (dev["dm_name"] or "").endswith("_bcache_data") else ""

            async def _remount_one(mrec):
                """按卸载前记录的参数把单个挂载点挂回去（bind 挂载用 --bind）。"""
                mp2, fst, opts = mrec["target"], mrec.get("fstype") or "", mrec.get("opts") or ""
                if "[" in (mrec["source"] or "") and fsroot_mp:
                    sub = (mrec["source"] or "").split("[", 1)[1].split("]", 1)[0]
                    src = fsroot_mp.rstrip("/") + sub
                    cmd = f"mount --bind {shlex.quote(src)} {shlex.quote(mp2)}"
                else:
                    cmd = "mount"
                    if fst:
                        cmd += f" -t {shlex.quote(fst)}"
                    if opts:
                        cmd += f" -o {shlex.quote(opts)}"
                    cmd += f" {shlex.quote(data_path)} {shlex.quote(mp2)}"
                return await self._sudo_run(f"cd /; {cmd}")

            unmounted = []
            ordered = sorted(mounts,
                             key=lambda m: ("[" not in (m["source"] or ""), -len(m["target"])))
            for mrec in ordered:
                mp = mrec["target"]
                res = await self._sudo_run(f"cd /; umount {shlex.quote(mp)}")
                if res.returncode != 0:
                    units, killed = await self._graceful_release(mp)
                    rel_msgs = []
                    if units:
                        rel_msgs.append("已优雅停止服务：" + ", ".join(units))
                    if killed:
                        rel_msgs.append("已结束 SSH 会话进程：" + ", ".join(killed) + "（对应终端/SFTP 需重新连接）")
                    if rel_msgs:
                        steps.append(f"{mp} 占用已释放：" + "；".join(rel_msgs))
                        res = await self._sudo_run(f"cd /; umount {shlex.quote(mp)}")
                if res.returncode != 0:
                    occ = await self._sudo_capture(
                        f"cd /; fuser -vm {shlex.quote(mp)} 2>&1; "
                        f"lsof +f -- {shlex.quote(mp)} 2>/dev/null | head -25; true")
                    # 回滚：把已卸载的挂载点按相反顺序挂回去，避免数据卷半卸载状态
                    for m2 in reversed(unmounted):
                        r2 = await _remount_one(m2)
                        steps.append(("已回滚挂载 " if r2.returncode == 0 else "⚠️ 回滚挂载失败 ")
                                     + m2["target"])
                    unmounted = []
                    raise RuntimeError(
                        f"umount {mp} 失败（仍有非 SSH 会话占用，已尝试停服务/结束会话进程），已中止并回滚。占用进程：\n"
                        f"{(occ or '').strip()[:800]}")
                steps.append(f"已卸载挂载点 {mp}")
                unmounted.append(mrec)
            if not mounts:
                steps.append("该 bcache 设备无挂载点，跳过 umount")

            # 5) 停 bcache 设备（umount 后内核通常会自动 stop，此处兜底）
            res = await self._sudo_run(f"echo 1 > /sys/block/{dev_name}/bcache/stop")
            if res.returncode != 0:
                raise RuntimeError("停止 bcache 设备失败：" + (res.stderr or res.stdout)[-300:])
            gone = await self._sudo_run(f"test -e /sys/block/{dev_name} && echo yes || echo no")
            steps.append("已停止 /dev/" + dev_name
                         + ("" if (gone.stdout or "").strip() == "no" else "（设备仍在，需复查）"))

            # 6) dmsetup remove 数据映射（--retry：短暂占用时等待重试，官方同款）
            if dev["dm_name"]:
                dm_path = "/dev/mapper/" + dev["dm_name"]
                res = await self._sudo_run(f"dmsetup --retry remove {shlex.quote(dm_path)}")
                if res.returncode != 0:
                    raise RuntimeError("dmsetup remove 失败：" + (res.stderr or res.stdout)[-300:])
                steps.append("已移除 dm 映射 " + dev["dm_name"])
            else:
                steps.append("未识别到 dm 映射名，跳过 dmsetup remove")

            # 7) 停缓存集（可能已被 detach+stop 拆除，容忍失败）
            if uuid:
                res = await self._sudo_run(f"echo {uuid} > /sys/fs/bcache/{uuid}/stop 2>&1 || true")
                left = await self._sudo_run(f"test -e /sys/fs/bcache/{uuid} && echo yes || echo no")
                steps.append("已停止缓存集 " + uuid
                             + ("" if (left.stdout or "").strip() == "no" else "（仍存在，需复查）"))

            # 8) 删除缓存 LV（官方顺序：bmeta 先删；探测到底层设备则加 --devices）
            cache_vg = topo["cache_vg"]
            lv_dev = ""  # 缓存 VG 所在底层设备（如 /dev/md5），供第 11 步停用 md 用
            if cache_vg and topo["cache_lvs"]:
                lvs_sorted = sorted(topo["cache_lvs"],
                                    key=lambda x: 0 if x["name"].endswith("_bmeta") else 1)
                lv_dev = ""
                try:
                    out = await self._sudo_capture(
                        f"lvs --noheadings -o devices "
                        f"{shlex.quote(cache_vg + '/' + lvs_sorted[0]['name'])} 2>/dev/null || true")
                    m = re.match(r"\s*(/dev/\S+?)\(", (out or "").strip())
                    if m:
                        lv_dev = m.group(1)
                except Exception:  # noqa: BLE001
                    lv_dev = ""
                for lv in lvs_sorted:
                    if lv_dev:
                        cmd = (f"lvremove --force -y --devices {shlex.quote(lv_dev)} "
                               f"{shlex.quote(cache_vg + '/' + lv['name'])}")
                    else:
                        cmd = f"lvremove -y {shlex.quote(cache_vg + '/' + lv['name'])}"
                    res = await self._sudo_run(cmd)
                    if res.returncode != 0:
                        raise RuntimeError(
                            f"lvremove {cache_vg}/{lv['name']} 失败：" + (res.stderr or res.stdout)[-300:])
                    steps.append(f"已删除缓存 LV {cache_vg}/{lv['name']}")
            else:
                steps.append("未识别到缓存 LV（bmeta/bdata），跳过 lvremove")

            # 8b) 清空缓存 VG（确认 LV 已删光才执行 vgremove）
            if cache_vg:
                out = await self._sudo_capture(
                    f"lvs --noheadings -o lv_name {shlex.quote(cache_vg)} 2>/dev/null || true")
                left = [t.strip() for t in (out or "").split() if t.strip()]
                if left:
                    steps.append(f"缓存 VG {cache_vg} 仍有 LV（{','.join(left[:5])}），跳过 vgremove")
                else:
                    res = await self._sudo_run(f"vgremove -y {shlex.quote(cache_vg)}")
                    if res.returncode != 0:
                        raise RuntimeError("vgremove 失败：" + (res.stderr or res.stdout)[-300:])
                    steps.append(f"已删除空缓存 VG {cache_vg}")

            # 9) 删除数据库条目（cache_volume / cache_pool 按 vg_name 匹配）
            if cache_vg and topo["tools"].get("python3_sqlite"):
                py = (
                    "import json,sqlite3\n"
                    f"db={self._STORAGE_DB!r}; vg={cache_vg!r}\n"
                    "c=sqlite3.connect(db); cur=c.cursor()\n"
                    "n1=cur.execute('DELETE FROM cache_volume WHERE vg_name=?',(vg,)).rowcount\n"
                    "n2=cur.execute('DELETE FROM cache_pool WHERE vg_name=?',(vg,)).rowcount\n"
                    "c.commit(); c.close()\n"
                    "print('NSDBDEL:'+json.dumps({'cache_volume':n1,'cache_pool':n2}))\n"
                )
                out = await self._sudo_capture(f"python3 -c {shlex.quote(py)} 2>/dev/null || true", timeout=30)
                deleted = None
                for line in (out or "").splitlines():
                    if line.startswith("NSDBDEL:"):
                        try:
                            deleted = _json.loads(line[len("NSDBDEL:"):])
                        except Exception:  # noqa: BLE001
                            pass
                if deleted is not None:
                    steps.append(f"已删除数据库条目：cache_volume {deleted['cache_volume']} 行、"
                                 f"cache_pool {deleted['cache_pool']} 行（vg_name={cache_vg}）")
                else:
                    steps.append("数据库条目删除未确认（python3 执行无输出），请手动检查 cache_pool/cache_volume 表")
            elif not topo["tools"].get("python3_sqlite"):
                steps.append("设备端无 python3/sqlite3，跳过数据库条目删除（请手动处理）")
            else:
                steps.append("未识别到缓存 VG，跳过数据库条目删除")

            # 10) 重新挂载全部原挂载点（先 fs 根挂载，后 bind 挂载；按卸载前记录的参数恢复）
            if unmounted and data_path:
                for mrec in reversed(unmounted):
                    mp = mrec["target"]
                    chk = await self._sudo_run(
                        f"mountpoint -q {shlex.quote(mp)} 2>/dev/null && echo yes || echo no")
                    if (chk.stdout or "").strip() == "yes":
                        steps.append(f"{mp} 已在挂载，跳过")
                        continue
                    res = await _remount_one(mrec)
                    if res.returncode == 0:
                        steps.append(f"已重新挂载 → {mp}（原参数）")
                    else:
                        err = (res.stderr or res.stdout or "").strip()[-200:]
                        steps.append(f"⚠️ 重新挂载 {mp} 失败（{err}），请手动恢复")
            elif unmounted:
                steps.append("未识别到数据侧 dm 映射，跳过重新挂载（请手动挂回原挂载点）")

            # 11) 停用缓存 md 阵列并抹除元数据（避免重启存储服务/机器后被拉起当外部存储）
            if lv_dev and re.match(r"^/dev/md\d+$", lv_dev):
                md_name = lv_dev.rsplit("/", 1)[-1]
                out = await self._sudo_capture(
                    f"for s in /sys/block/{md_name}/slaves/*; do basename $s; done 2>/dev/null || true")
                members = [t.strip() for t in (out or "").split() if t.strip()]
                res = await self._sudo_run(f"mdadm --stop {shlex.quote(lv_dev)}")
                if res.returncode != 0:
                    raise RuntimeError("mdadm --stop 失败（缓存阵列仍被占用？）："
                                       + (res.stderr or res.stdout)[-300:])
                steps.append(f"已停用缓存阵列 {lv_dev}")
                zfail = []
                for mem in members:
                    res = await self._sudo_run(f"mdadm --zero-superblock /dev/{mem}")
                    if res.returncode != 0:
                        zfail.append(mem)
                if members and not zfail:
                    steps.append("已抹除 md 元数据：" + ", ".join("/dev/" + m for m in members))
                elif members:
                    steps.append("⚠️ 部分成员元数据抹除失败：" + ", ".join(zfail)
                                 + "（盘上 md 元数据仍在，重启机器后可能重组）")
                else:
                    steps.append("未识别到阵列成员，跳过 zero-superblock")
            elif lv_dev:
                steps.append(f"缓存底层设备 {lv_dev} 不是 md 阵列，跳过 md 停用")
            else:
                steps.append("未识别到缓存底层设备，跳过 md 停用")

            # 12) 重启存储服务（刷新 UI 挂载状态；无 systemd 的旧系统跳过）
            has_sd = await self._sudo_run(
                "which systemctl >/dev/null 2>&1 && echo y || echo n")
            if (has_sd.stdout or "").strip() == "y":
                res = await self._sudo_run("systemctl restart storage_serv")
                if res.returncode != 0:
                    steps.append("⚠️ 重启 storage_serv 失败：" + (res.stderr or res.stdout)[-200:]
                                 + "（可手动 systemctl restart storage_serv 刷新 UI）")
                else:
                    await asyncio.sleep(3)
                    st = await self._sudo_capture(
                        "systemctl is-active storage_serv 2>/dev/null || true")
                    steps.append(f"已重启存储服务 storage_serv（state={st.strip() or '未知'}）")
            else:
                steps.append("设备无 systemctl，跳过存储服务重启（请手动重启以刷新 UI）")

            return {"ok": True, "steps": steps,
                    "msg": "bcache 缓存已完整卸载（数据库备份已保留在同目录，可按需恢复）"}
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "steps": steps, "msg": str(e)}

    async def _bcache_unload_v1(self, topo: dict, dev: dict) -> dict:
        """bcache-v1（8K 头拼接，新方案）的官方删除序列。

        研发方案文档《Bcache方案》删除流程：删除 bcache 设备（detach、unregister）
        → 删除拼接设备 → 删除缓存卷、8K 缓存卷 → 最后一个缓存则删除缓存池。
        本实现在官方序列基础上加保守收尾：备份 DB、等脏数据刷回、占用优雅停服务、
        失败回滚、数据卷按原参数挂回、删除 DB 条目、重启存储服务刷新 UI。
        """
        import json as _json
        import shlex
        steps = []
        try:
            dev_name = dev["dev"]
            uuid = dev["uuid"]
            concat_dm = dev["dm_name"] or ""
            data_path = dev.get("data_dev") or ""
            cache_vg = topo["cache_vg"]
            cache_lvs = [l for l in topo["cache_lvs"] if l["name"].endswith(
                ("_cache_data", "_cache_header"))]
            steps.append(f"目标：/dev/{dev_name}（bcache-v1，state={dev['state'] or '未知'}, "
                         f"mode={dev['cache_mode'] or '未知'}, dirty={dev['dirty_data'] or '未知'}）")
            steps.append(f"拼接设备：{concat_dm or '未知'}；数据卷：{data_path or '未知'}；"
                         f"8K头：{dev.get('header_dev') or '未知'}")

            # 1) 备份数据库（原路径 + 时间戳后缀）
            db_exists = await self._sudo_run(
                f"test -f {shlex.quote(self._STORAGE_DB)} && echo yes || echo no")
            if (db_exists.stdout or "").strip() == "yes":
                ts_out = await self._sudo_capture("date +%Y%m%d-%H%M%S")
                ts = (ts_out or "").strip() or "unknown"
                bak = f"{self._STORAGE_DB}.{ts}"
                res = await self._sudo_run(f"cp -a {shlex.quote(self._STORAGE_DB)} {shlex.quote(bak)}")
                if res.returncode != 0:
                    raise RuntimeError("数据库备份失败，已中止卸载：" + (res.stderr or res.stdout)[-300:])
                sz = await self._sudo_capture(f"stat -c %s {shlex.quote(bak)} 2>/dev/null || echo 0")
                if (sz or "").strip() in ("", "0"):
                    raise RuntimeError("数据库备份后大小为 0，已中止卸载")
                steps.append(f"已备份数据库 → {bak}（{sz.strip()} 字节）")
            else:
                steps.append("未找到 storage_db.db，跳过备份（继续删除）")

            # 2) 等脏数据刷回（writeback 模式下 detach 前必须保证脏数据落盘）
            clean = False
            for i in range(60):
                out = await self._sudo_capture(f"cat /sys/block/{dev_name}/bcache/dirty_data 2>/dev/null")
                val = (out or "").strip().splitlines()[0] if (out or "").strip() else "0.0k"
                try:
                    if float(val.rstrip("kK").strip() or 0) == 0.0:
                        clean = True
                        break
                except ValueError:  # noqa: PERF203
                    clean = True  # 读取不到视为无脏数据
                    break
                steps.append(f"脏数据 {val}，等待刷回（第 {i + 1}/60 次）…")
                await asyncio.sleep(2)
            if not clean:
                raise RuntimeError("脏数据 120 秒内未刷回，已中止删除（避免丢缓存数据）")
            steps.append("脏数据已刷回（dirty_data=0）")

            # 3) detach 缓存集（官方：删除 bcache 设备 = detach + unregister）
            if uuid:
                res = await self._sudo_run(
                    f"echo {uuid} > /sys/block/{dev_name}/bcache/detach 2>&1 || true")
                st = await self._sudo_capture(f"cat /sys/block/{dev_name}/bcache/state 2>/dev/null || true")
                steps.append(f"已 detach 缓存集 {uuid[:13]}…（当前 state={st.strip() or '未知'}）")
            else:
                steps.append("未识别到缓存集 UUID，跳过 detach")

            # 4) 卸载全部挂载点（bind 先卸；占用优雅停服务后重试；再失败回滚中止）
            mounts = dev.get("mounts") or (
                [{"target": dev["mount"], "source": "", "fstype": dev.get("fstype") or "",
                  "opts": ""}] if dev["mount"] else [])
            fsroot_mp = next((m["target"] for m in mounts if "[" not in (m["source"] or "")),
                             mounts[0]["target"] if mounts else "")

            async def _remount_one(mrec):
                mp2, fst, opts = mrec["target"], mrec.get("fstype") or "", mrec.get("opts") or ""
                if "[" in (mrec["source"] or "") and fsroot_mp:
                    sub = (mrec["source"] or "").split("[", 1)[1].split("]", 1)[0]
                    src = fsroot_mp.rstrip("/") + sub
                    cmd = f"mount --bind {shlex.quote(src)} {shlex.quote(mp2)}"
                else:
                    cmd = "mount"
                    if fst:
                        cmd += f" -t {shlex.quote(fst)}"
                    if opts:
                        cmd += f" -o {shlex.quote(opts)}"
                    cmd += f" {shlex.quote(data_path)} {shlex.quote(mp2)}"
                return await self._sudo_run(f"cd /; {cmd}")

            unmounted = []
            ordered = sorted(mounts,
                             key=lambda m: ("[" not in (m["source"] or ""), -len(m["target"])))
            for mrec in ordered:
                mp = mrec["target"]
                res = await self._sudo_run(f"cd /; umount {shlex.quote(mp)}")
                if res.returncode != 0:
                    units, killed = await self._graceful_release(mp)
                    rel_msgs = []
                    if units:
                        rel_msgs.append("已优雅停止服务：" + ", ".join(units))
                    if killed:
                        rel_msgs.append("已结束 SSH 会话进程：" + ", ".join(killed) + "（对应终端/SFTP 需重新连接）")
                    if rel_msgs:
                        steps.append(f"{mp} 占用已释放：" + "；".join(rel_msgs))
                        res = await self._sudo_run(f"cd /; umount {shlex.quote(mp)}")
                if res.returncode != 0:
                    occ = await self._sudo_capture(
                        f"cd /; fuser -vm {shlex.quote(mp)} 2>&1; "
                        f"lsof +f -- {shlex.quote(mp)} 2>/dev/null | head -25; true")
                    for m2 in reversed(unmounted):
                        r2 = await _remount_one(m2)
                        steps.append(("已回滚挂载 " if r2.returncode == 0 else "⚠️ 回滚挂载失败 ")
                                     + m2["target"])
                    unmounted = []
                    raise RuntimeError(
                        f"umount {mp} 失败（仍有非 SSH 会话占用，已尝试停服务/结束会话进程），已中止并回滚。占用进程：\n"
                        f"{(occ or '').strip()[:800]}")
                steps.append(f"已卸载挂载点 {mp}")
                unmounted.append(mrec)
            if not mounts:
                steps.append("该 bcache 设备无挂载点，跳过 umount")

            # 5) 停 bcache 设备（umount 后内核通常自动 stop，此处兜底）
            res = await self._sudo_run(f"echo 1 > /sys/block/{dev_name}/bcache/stop")
            if res.returncode != 0:
                raise RuntimeError("停止 bcache 设备失败：" + (res.stderr or res.stdout)[-300:])
            gone = await self._sudo_run(f"test -e /sys/block/{dev_name} && echo yes || echo no")
            steps.append("已停止 /dev/" + dev_name
                         + ("" if (gone.stdout or "").strip() == "no" else "（设备仍在，需复查）"))

            # 6) 停缓存集（unregister；可能已被拆除，容忍失败）
            if uuid:
                res = await self._sudo_run(f"echo {uuid} > /sys/fs/bcache/{uuid}/stop 2>&1 || true")
                left = await self._sudo_run(f"test -e /sys/fs/bcache/{uuid} && echo yes || echo no")
                steps.append("已注销缓存集 " + uuid
                             + ("" if (left.stdout or "").strip() == "no" else "（仍存在，需复查）"))

            # 7) 数据卷按原参数挂回（fs 在数据卷 0 扇区，原位可挂；先根挂载后 bind）
            if unmounted and data_path:
                for mrec in reversed(unmounted):
                    mp = mrec["target"]
                    chk = await self._sudo_run(
                        f"mountpoint -q {shlex.quote(mp)} 2>/dev/null && echo yes || echo no")
                    if (chk.stdout or "").strip() == "yes":
                        steps.append(f"{mp} 已在挂载，跳过")
                        continue
                    res = await _remount_one(mrec)
                    if res.returncode == 0:
                        steps.append(f"已重新挂载 {data_path} → {mp}（原参数）")
                    else:
                        err = (res.stderr or res.stdout or "").strip()[-200:]
                        steps.append(f"⚠️ 重新挂载 {mp} 失败（{err}），请手动恢复")
            elif unmounted:
                steps.append("未识别到数据卷设备，跳过重新挂载（请手动挂回原挂载点）")

            # 8) 删除拼接设备（官方序列第 2 步；--retry 对短暂占用等待）
            if concat_dm:
                res = await self._sudo_run(
                    f"dmsetup --retry remove {shlex.quote('/dev/mapper/' + concat_dm)}")
                if res.returncode != 0:
                    raise RuntimeError("dmsetup remove 拼接设备失败："
                                       + (res.stderr or res.stdout)[-300:])
                steps.append("已删除拼接设备 " + concat_dm)
            else:
                steps.append("未识别到拼接设备名，跳过 dmsetup remove")

            # 9) 删除缓存 LV（官方顺序：先缓存卷 _cache_data，再 8K 卷 _cache_header）
            if cache_vg and cache_lvs:
                lvs_sorted = sorted(
                    cache_lvs,
                    key=lambda x: 0 if x["name"].endswith("_cache_data")
                    else (1 if x["name"].endswith("_cache_header") else 2))
                for lv in lvs_sorted:
                    res = await self._sudo_run(
                        f"lvremove --force -y {shlex.quote(cache_vg + '/' + lv['name'])}")
                    if res.returncode != 0:
                        raise RuntimeError(
                            f"lvremove {cache_vg}/{lv['name']} 失败："
                            + (res.stderr or res.stdout)[-300:])
                    steps.append(f"已删除缓存 LV {cache_vg}/{lv['name']}")
            else:
                steps.append("未识别到缓存 LV（_cache_data/_cache_header），跳过 lvremove")

            # 10) 最后一个缓存 → 删除缓存池（确认 VG 已空才执行）；池在 md 上时停用阵列
            if cache_vg and cache_lvs:
                out = await self._sudo_capture(
                    f"lvs --noheadings -o lv_name {shlex.quote(cache_vg)} 2>/dev/null || true")
                left = [t.strip() for t in (out or "").split() if t.strip()]
                if left:
                    steps.append(f"缓存池 {cache_vg} 仍有 LV（{','.join(left[:5])}），保留缓存池")
                else:
                    pvs_out = await self._sudo_capture(
                        f"pvs --noheadings -o pv_name -S vg_name={shlex.quote(cache_vg)} "
                        f"2>/dev/null || true")
                    pvs = [t.strip() for t in pvs_out.split() if t.startswith("/dev/")]
                    res = await self._sudo_run(f"vgremove -y {shlex.quote(cache_vg)}")
                    if res.returncode != 0:
                        raise RuntimeError("vgremove 缓存池失败：" + (res.stderr or res.stdout)[-300:])
                    steps.append(f"缓存池 {cache_vg} 已空，已删除（最后一个缓存）")
                    md_devs = [p for p in pvs if re.match(r"^/dev/md\d+$", p)]
                    if md_devs and len(pvs) == len(md_devs):
                        md_name = md_devs[0].rsplit("/", 1)[-1]
                        out = await self._sudo_capture(
                            f"for s in /sys/block/{md_name}/slaves/*; do basename $s; done "
                            f"2>/dev/null || true")
                        members = [t.strip() for t in (out or "").split() if t.strip()]
                        res = await self._sudo_run(f"mdadm --stop {shlex.quote(md_devs[0])}")
                        if res.returncode != 0:
                            steps.append("⚠️ mdadm --stop " + md_devs[0] + " 失败（缓存阵列可能被占用）")
                        else:
                            steps.append(f"已停用缓存阵列 {md_devs[0]}")
                            zfail = []
                            for mem in members:
                                r2 = await self._sudo_run(f"mdadm --zero-superblock /dev/{mem}")
                                if r2.returncode != 0:
                                    zfail.append(mem)
                            if members and not zfail:
                                steps.append("已抹除 md 元数据：" + ", ".join("/dev/" + m for m in members))
                            elif members:
                                steps.append("⚠️ 部分成员元数据抹除失败：" + ", ".join(zfail))
                    elif pvs:
                        steps.append(f"缓存池底层设备 {', '.join(pvs[:3])} 非 md 阵列，跳过阵列停用")

            # 11) 删除数据库条目（cache_volume / cache_pool按 vg_name 匹配）
            if cache_vg and topo["tools"].get("python3_sqlite"):
                py = (
                    "import json,sqlite3\n"
                    f"db={self._STORAGE_DB!r}; vg={cache_vg!r}\n"
                    "c=sqlite3.connect(db); cur=c.cursor()\n"
                    "n1=cur.execute('DELETE FROM cache_volume WHERE vg_name=?',(vg,)).rowcount\n"
                    "n2=cur.execute('DELETE FROM cache_pool WHERE vg_name=?',(vg,)).rowcount\n"
                    "c.commit(); c.close()\n"
                    "print('NSDBDEL:'+json.dumps({'cache_volume':n1,'cache_pool':n2}))\n"
                )
                out = await self._sudo_capture(f"python3 -c {shlex.quote(py)} 2>/dev/null || true", timeout=30)
                deleted = None
                for line in (out or "").splitlines():
                    if line.startswith("NSDBDEL:"):
                        try:
                            deleted = _json.loads(line[len("NSDBDEL:"):])
                        except Exception:  # noqa: BLE001
                            pass
                if deleted is not None:
                    steps.append(f"数据库条目删除：cache_volume {deleted['cache_volume']} 行、"
                                 f"cache_pool {deleted['cache_pool']} 行（vg_name={cache_vg}）")
                else:
                    steps.append("数据库条目删除未确认（python3 执行无输出），请手动检查 cache_pool/cache_volume 表")
            elif not topo["tools"].get("python3_sqlite"):
                steps.append("设备端无 python3/sqlite3，跳过数据库条目删除（请手动处理）")
            else:
                steps.append("未识别到缓存池，跳过数据库条目删除")

            # 12) 重启存储服务（刷新 UI 挂载状态；无 systemd 的旧系统跳过）
            has_sd = await self._sudo_run(
                "which systemctl >/dev/null 2>&1 && echo y || echo n")
            if (has_sd.stdout or "").strip() == "y":
                res = await self._sudo_run("systemctl restart storage_serv")
                if res.returncode != 0:
                    steps.append("⚠️ 重启 storage_serv 失败：" + (res.stderr or res.stdout)[-200:]
                                 + "（可手动 systemctl restart storage_serv 刷新 UI）")
                else:
                    await asyncio.sleep(3)
                    st = await self._sudo_capture(
                        "systemctl is-active storage_serv 2>/dev/null || true")
                    steps.append(f"已重启存储服务 storage_serv（state={st.strip() or '未知'}）")
            else:
                steps.append("设备无 systemctl，跳过存储服务重启（请手动重启以刷新 UI）")

            return {"ok": True, "steps": steps,
                    "msg": "bcache 缓存已完整删除（数据卷已挂回原位，数据库备份保留在同目录；"
                           "如需恢复缓存请按 SOP 重新创建）"}
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "steps": steps, "msg": str(e)}

    async def _sudo_run(self, cmd: str):
        """通过 sudo -S bash -c 执行命令并返回 CompletedProcess（含 returncode）。"""
        import shlex
        check_connection(self)
        shell_cmd = f"cd / && sudo -S -p '' bash -c {shlex.quote(cmd)}"
        return await self.conn.run(
            shell_cmd,
            input=self.password + "\n",
            check=False,
            timeout=60,
        )


def _parse_gb(size_str: str) -> int:
    """把 '9G' / '9' / '9.5G' 解析为整数 GB（向上取整）。"""
    s = size_str.strip().upper().rstrip("G").strip()
    try:
        val = float(s)
    except ValueError:
        val = 1.0
    return max(1, int(val) if val == int(val) else int(val) + 1)


class SessionManager:
    def __init__(self):
        self._sessions: dict[str, Session] = {}

    def create(self, name: str, host: str, port: int, username: str,
               password: Optional[str], private_key: Optional[str],
               passphrase: Optional[str], auto_sudo: bool = False,
               light_mode: bool = False, sftp_auto: bool = True) -> Session:
        sid = uuid.uuid4().hex
        s = Session(sid, name, host, port, username, password, private_key,
                    passphrase, auto_sudo=auto_sudo, light_mode=light_mode,
                    sftp_auto=sftp_auto)
        self._sessions[sid] = s
        return s

    def get(self, sid: str) -> Optional[Session]:
        return self._sessions.get(sid)

    def list(self) -> list[dict]:
        return [s.to_dict() for s in self._sessions.values()]

    def active_count(self) -> int:
        """统计当前处于「已连接」状态的会话数量。"""
        return sum(1 for s in self._sessions.values() if s.status == "connected")

    async def stop(self, sid: str) -> Optional[Session]:
        """仅断开 SSH 连接并保留会话记录，供用户后续查看或重连。"""
        s = self._sessions.get(sid)
        if s:
            await s.close()
        return s

    async def reconnect(self, sid: str) -> Optional[Session]:
        """使用原有连接信息重新建立 SSH 连接（保留 sid 与记录）。"""
        s = self._sessions.get(sid)
        if not s:
            return None
        if s.status == "connected":
            return s
        s.status = "connecting"
        s.last_error = None
        await s.connect()
        return s

    async def edit_and_reconnect(self, sid: str, host: str, port: int,
                                 username: str, password: Optional[str]) -> tuple:
        """v1.90：用编辑后的连接信息重建会话（连接成功才替换，失败原会话原样保留）。

        流程：先建新 Session 用新信息连接 → 成功才断开旧连接、用新对象顶替旧记录；
        沿用旧 sid（终端 WS / 文件面板 / 右键复制 SSH 信息等全部无感切换到新连接）。
        密码/密钥等凭据只在内存，不落盘；saved_connections 完全不受影响。
        返回 (新 Session, None)；失败返回 (None, 错误消息)。
        """
        old = self._sessions.get(sid)
        if not old:
            return None, "会话不存在"
        new = Session(uuid.uuid4().hex, old.name, host, port, username, password,
                      old.private_key, old.passphrase,
                      auto_sudo=old.auto_sudo, light_mode=old.light_mode,
                      sftp_auto=old.sftp_auto)
        new.recording_label = old.recording_label
        new.status = "connecting"
        try:
            await new.connect()
        except asyncio.CancelledError:
            await new.close()
            raise
        except Exception as e:  # noqa: BLE001
            await new.close()
            new.status = "error"
            new.last_error = str(e)
            return None, f"连接失败：{e}"
        if self._sessions.get(sid) is not old:
            await new.close()
            return None, "会话已关闭或连接信息已更新"
        try:
            await old.close()
        except Exception:  # noqa: BLE001
            pass
        if self._sessions.get(sid) is not old:
            await new.close()
            return None, "会话已关闭或连接信息已更新"
        new.recording = old.recording
        self._sessions[sid] = new
        new.sid = sid   # 沿用旧 sid：前端终端/面板/右键复制全部无感切换
        return new, None

    async def remove(self, sid: str) -> None:
        s = self._sessions.pop(sid, None)
        if s:
            await s.close()
            if s.recording is not None:
                s.recording.finish()

    async def close_all(self) -> None:
        for s in list(self._sessions.values()):
            await s.close()
            if s.recording is not None:
                s.recording.finish()
        self._sessions.clear()


async def probe(host: str, port: int, timeout: float = 5.0) -> dict:
    """TCP 连通性探测，用于判断目标服务是否可达。"""
    try:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(host, port), timeout=timeout
        )
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:  # noqa: BLE001
            pass
        return {"reachable": True, "host": host, "port": port}
    except asyncio.TimeoutError:
        return {"reachable": False, "host": host, "port": port,
                "reason": f"连接超时（>{timeout}s）"}
    except Exception as e:  # noqa: BLE001
        return {"reachable": False, "host": host, "port": port, "reason": str(e)}
