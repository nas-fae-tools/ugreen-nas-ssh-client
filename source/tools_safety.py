"""Device-bound operations for the three storage tools.

An unknown remote state is never evidence that a destructive operation succeeded.
Only resources with a matching ownership record may be automatically removed.
"""
from __future__ import annotations

import asyncio
import contextvars
import functools
import hashlib
import json
import math
import posixpath
import re
import shlex
import time
import uuid

_context = contextvars.ContextVar("nas_tool_connection", default=None)
_busy = {}
q = shlex.quote


def _without_home_warning(value):
    return "".join(line for line in (value or "").splitlines(keepends=True)
        if not re.fullmatch(r"Could not chdir to home directory .+: No such file or directory", line.strip()))

# These units keep remote access, NAS control and storage management available.
# Keep them visible in scans, but never stop them to release a mounted volume.
VOLUME_PROTECTED_SERVICES = {
    "ssh.service": "SSH 连接",
    "sshd.service": "SSH 连接",
    "nginx.service": "网页与管理入口",
    "gateway_serv.service": "网页与管理入口",
    "entry_serv.service": "网页与管理入口",
    "nasagent_serv.service": "UGLink 远程连接",
    "net_serv.service": "网络管理",
    "ctl_serv.service": "NAS 控制服务",
    "ugos_serv.service": "系统基础服务",
    "ugbus.service": "系统共享依赖",
    "redis-server.service": "网关共享依赖",
    "redis.service": "网关共享依赖",
    "storage_serv.service": "存储管理",
}


def volume_service_protection(unit):
    if unit.startswith("ssh"):
        return "SSH 连接"
    if unit.startswith("systemd-"):
        return "系统基础服务"
    # Protect instantiated forms too, e.g. redis-server@cache.service.
    base = unit.split("@", 1)[0] + ".service" if "@" in unit and unit.endswith(".service") else unit
    return VOLUME_PROTECTED_SERVICES.get(base, "")


def check_connection(session):
    ctx = _context.get()
    if ctx and ctx[0] is session and (session.conn is not ctx[1] or session.tool_token != ctx[2]):
        raise RuntimeError("连接已改变，已停止后续命令；请重新探测原设备")


def tool_operation(mutating=False, timeout=120):
    def decorate(fn):
        @functools.wraps(fn)
        async def call(self, *args, **kwargs):
            current = _context.get()
            if current and current[0] is self:
                check_connection(self)
                return await fn(self, *args, **kwargs)
            if self.conn is None or not self.password:
                return {"ok": False, "msg": "需已连接且提供密码（sudo）"}
            key = (self.host.lower(), self.port)
            if mutating and key in _busy:
                return {"ok": False, "msg": "该设备还有工具操作正在执行，请等待完成后重试", "busy": True}
            task = {"id": uuid.uuid4().hex, "device": f"{self.host}:{self.port}",
                    "operation": fn.__name__, "target": "/".join(str(x) for x in args[:2]),
                    "started_at": time.time(), "status": "running", "token": self.tool_token}
            token = _context.set((self, self.conn, self.tool_token))
            if mutating:
                _busy[key] = task
            try:
                result = await asyncio.wait_for(fn(self, *args, **kwargs), timeout)
                check_connection(self)
                task.update(status="merging" if task.get("background") else ("done" if result.get("ok") else "error"), ended_at=time.time())
                result.setdefault("task", task)
                return result
            except (asyncio.TimeoutError, TimeoutError):
                task.update(status="unknown", ended_at=time.time())
                return {"ok": False, "task": task, "msg": "操作超时，远端结果未知。请重新探测状态后操作；未自动清理磁盘资源。"}
            except Exception as exc:
                task.update(status="error", ended_at=time.time())
                return {"ok": False, "task": task, "msg": str(exc) or type(exc).__name__}
            finally:
                if mutating and _busy.get(key) is task and not task.get("background"):
                    _busy.pop(key, None)
                _context.reset(token)
        return call
    return decorate


class StorageTools:
    @tool_operation()
    async def btdu_info(self):
        import btdu_tool
        arch = (await self._tool_run("uname -m")).strip()
        info, _ = btdu_tool.asset(arch)
        result = await self._sudo_run("findmnt -J -t btrfs -o TARGET,FSTYPE")
        check_connection(self)
        raw = _without_home_warning(result.stdout)
        errors = _without_home_warning(result.stderr).strip()
        if result.returncode not in (0, 1) or errors or (result.returncode == 1 and raw.strip()):
            raise RuntimeError("无法查询 BTRFS 挂载点：" + (errors or raw)[-1000:])
        mounts = []
        def visit(rows):
            for row in rows:
                target = row.get("target", "")
                # The personal directory is also covered by its storage volume.
                normalized = posixpath.normpath(target)
                home = normalized == "/home" or normalized.startswith("/home/")
                if row.get("fstype") == "btrfs" and target.startswith("/") and not home and not any(ord(c) < 32 for c in target):
                    mounts.append(target)
                visit(row.get("children", []))
        visit(json.loads(raw or '{}').get("filesystems", []))
        digest = await self._tool_run("if test -f " + q(info["path"]) + " && test -x " + q(info["path"]) + " && test ! -L " + q(info["path"]) + "; then sha256sum -- " + q(info["path"]) + "; fi")
        info.update(mounts=sorted(set(mounts)), installed=digest.split()[:1] == [info["sha256"]])
        return {"ok": True, **info}

    @tool_operation(mutating=True, timeout=180)
    async def btdu_install(self, mount):
        import btdu_tool
        info = await self.btdu_info()
        if not info.get("ok"):
            return info
        if mount and mount not in info["mounts"]:
            raise ValueError("目标不是当前已挂载的 BTRFS 文件系统，请重新检测")
        if info["installed"]:
            return {**info, "already_installed": True, "command": q(info["path"]) + " " + q(mount) if mount else "",
                    "msg": "已存在工具，无需重复注入"}
        _, data = btdu_tool.asset(info["architecture"])
        script, payload = btdu_tool.transfer(info, data)
        check_connection(self)
        result = await self.conn.run("cd / && sudo -S -p '' bash --noprofile --norc -c " + q(script),
            input=self.password + "\n" + payload, check=False, timeout=150)
        check_connection(self)
        if result.returncode != 0 or _without_home_warning(result.stdout).strip() != info["sha256"]:
            raise RuntimeError("btdu 注入未获确认，请重新检测，并检查 sudo 权限、/root 空间及连接。" + (result.stderr or "")[-1000:])
        return {**info, "ok": True, "installed": True, "already_installed": False,
                "command": q(info["path"]) + " " + q(mount) if mount else "", "msg": "注入成功"}

    async def _tool_run(self, command):
        check_connection(self)
        result = await self._sudo_run(command)
        check_connection(self)
        if result.returncode != 0:
            raise RuntimeError(((result.stderr or "") + (result.stdout or ""))[-2000:] or "远程命令失败")
        if len(result.stdout or "") > 1048576:
            raise RuntimeError("远端输出超过 1MiB，本次结果不完整")
        return _without_home_warning(result.stdout)

    @staticmethod
    def _lvm_name(value):
        if not re.fullmatch(r"[A-Za-z0-9_+][A-Za-z0-9_.+-]{0,126}", value or ""):
            raise ValueError("VG/LV 名称无效")
        return value

    async def _lv_info(self, vg, name):
        self._lvm_name(vg); self._lvm_name(name)
        raw = await self._tool_run("lvs --reportformat json -o vg_name,lv_name,lv_uuid,origin,lv_attr,devices,data_percent " + q(vg))
        rows = json.loads(raw)["report"][0]["lv"]
        return next((r for r in rows if r["vg_name"].strip() == vg and r["lv_name"].strip() == name), None)

    async def _is_lv_mounted(self, vg_name, lv_name):
        self._lvm_name(vg_name); self._lvm_name(lv_name)
        raw = await self._tool_run("lsblk -J -o NAME,MOUNTPOINTS " + q(f"/dev/{vg_name}/{lv_name}"))
        nodes = json.loads(raw).get("blockdevices")
        if not nodes:
            raise RuntimeError("无法确认逻辑卷挂载状态，禁止还原")
        def mounts(items):
            found = []
            for node in items:
                found.extend(x for x in (node.get("mountpoints") or [node.get("mountpoint")]) if x)
                found.extend(mounts(node.get("children", [])))
            return found
        values = mounts(nodes)
        return bool(values), ", ".join(values)

    async def _find_loop_for_img(self, img_path):
        raw = await self._tool_run("losetup --json --output NAME,BACK-FILE")
        matches = [r["name"] for r in json.loads(raw).get("loopdevices", []) if r.get("back-file") == img_path]
        if len(matches) > 1:
            raise RuntimeError("镜像关联多个 loop，需人工确认")
        return matches[0] if matches else ""

    async def _find_img_for_loop(self, loop):
        if not re.fullmatch(r"/dev/loop\d+", loop):
            raise ValueError("loop 设备无效")
        raw = await self._tool_run("losetup --json --output NAME,BACK-FILE " + q(loop))
        rows = json.loads(raw).get("loopdevices", [])
        matches = [r.get("back-file", "") for r in rows if r.get("name") == loop]
        return matches[0] if len(matches) == 1 else ""

    async def _find_loop_for_lv(self, vg_name, lv_name):
        info = await self._lv_info(vg_name, lv_name)
        if not info:
            return ""
        devices = info.get("devices", "")
        loops = set(re.findall(r"/dev/loop\d+", devices))
        if len(loops) == 1 and not re.search(r"/dev/(?!loop)\S+", devices):
            return loops.pop()
        return ""

    async def _pv_info(self, loop):
        raw = await self._tool_run("pvs --reportformat json --units b --nosuffix -o pv_name,pv_uuid,vg_name,pv_used " + q(loop))
        rows = json.loads(raw)["report"][0]["pv"]
        if len(rows) != 1:
            raise RuntimeError("无法唯一确认 PV")
        return rows[0]

    async def _image_identity(self, image):
        return (await self._tool_run("stat -Lc '%d:%i:%s' -- " + q(image))).strip()

    def _owner_path(self, vg, snap):
        name = hashlib.sha256((vg + "/" + snap).encode()).hexdigest()
        return "/var/lib/ugreen-nssh-tools/snapshot-" + name + ".json"

    async def _snapshot_owner(self, vg, snap, info):
        path = self._owner_path(vg, snap)
        res = await self._sudo_run("if test -f " + q(path) + "; then cat -- " + q(path) + "; else printf '{}'; fi")
        if res.returncode != 0:
            raise RuntimeError("无法读取快照资源归属记录")
        owner = json.loads(res.stdout or "{}")
        if not owner:
            return None
        if owner.get("lv_uuid") != info.get("lv_uuid", "").strip():
            raise RuntimeError("快照 UUID 与归属记录不一致，操作已阻止")
        return owner

    async def _validate_owner(self, owner, empty=False):
        if not owner or not owner.get("image") or not owner.get("loop") or not owner.get("pv_uuid"):
            raise RuntimeError("缺少资源归属证明，已保留镜像和 loop")
        if await self._find_img_for_loop(owner["loop"]) != owner["image"]:
            raise RuntimeError("loop 镜像路径已改变，禁止清理")
        if await self._image_identity(owner["image"]) != owner["image_identity"]:
            raise RuntimeError("镜像文件已改变，禁止清理")
        pv = await self._pv_info(owner["loop"])
        if pv["pv_uuid"].strip() != owner["pv_uuid"] or pv.get("vg_name", "").strip() != owner["vg"]:
            raise RuntimeError("PV UUID/卷组已改变，禁止清理")
        if empty and float(pv["pv_used"].strip()) != 0:
            raise RuntimeError("PV 仍有数据引用，已保留镜像和 loop")

    async def _snapshot_cleanup(self, vg_name, loop, img_path, snap_name="snap", *, owner=None):
        """No default/fallback path is ever sufficient authority to delete a file."""
        await self._validate_owner(owner, empty=True)
        await self._tool_run(f"vgreduce {q(vg_name)} {q(loop)}")
        # vgreduce may fail or the PV may be reused; verify identity before each stage.
        pv = await self._pv_info(loop)
        if pv["pv_uuid"].strip() != owner["pv_uuid"] or pv.get("vg_name", "").strip() or float(pv["pv_used"]) != 0:
            raise RuntimeError("PV 清理状态不一致，已停止")
        await self._tool_run("pvremove -y " + q(loop))
        if await self._find_img_for_loop(loop) != img_path:
            raise RuntimeError("loop 归属已变化，已停止")
        await self._tool_run("losetup -d " + q(loop))
        if await self._find_loop_for_img(img_path):
            raise RuntimeError("镜像仍被 loop 引用，已保留")
        if await self._image_identity(img_path) != owner["image_identity"]:
            raise RuntimeError("镜像身份已变化，已保留")
        await self._tool_run("rm -- " + q(img_path))
        await self._tool_run("rm -f -- " + q(self._owner_path(vg_name, snap_name)))

    @tool_operation(mutating=True, timeout=180)
    async def snapshot_create(self, vg_name, lv_name, snap_size, img_path="/overlay/snap.img", snap_name=""):
        snap_name = snap_name or lv_name + "-snap"
        self._lvm_name(snap_name)
        if not re.fullmatch(r"\d+(?:\.\d+)?[gG]", snap_size or "") or not 0 < float(snap_size[:-1]) <= 65536:
            raise ValueError("快照大小须为大于 0 的 G 单位容量（如 9G）")
        if not img_path.startswith("/") or "\n" in img_path or "\x00" in img_path:
            raise ValueError("镜像须使用有效绝对路径")
        if await self._lv_info(vg_name, snap_name):
            return {"ok": False, "msg": "同名快照已存在，请先确认已有快照"}
        origin = await self._lv_info(vg_name, lv_name)
        if not origin or origin.get("origin", "").strip() or origin.get("lv_attr", "").startswith(("C", "s", "S", "O")):
            return {"ok": False, "msg": "目标 LV 不存在、是快照或使用缓存，不能创建"}
        parent = posixpath.dirname(img_path)
        parent = (await self._tool_run("readlink -e -- " + q(parent))).strip()
        if not parent:
            raise RuntimeError("镜像父目录不存在")
        img_path = parent.rstrip("/") + "/" + posixpath.basename(img_path)
        fs = json.loads(await self._tool_run("findmnt -J -T " + q(parent) + " -o SOURCE,FSTYPE,TARGET"))["filesystems"][0]
        source = (fs.get("source") or "").split("[", 1)[0]
        # Backing storage must be outside the protected VG, including aliases/bind mounts.
        if source.startswith("/dev/"):
            backing = await self._tool_run("lsblk -s -r -n -o NAME " + q(source))
            if vg_name.replace("-", "--") + "-" in backing or vg_name + "/" in backing:
                raise RuntimeError("镜像位于目标卷组上，禁止建立循环依赖")
        if fs.get("fstype") not in ("ext4", "xfs"):
            raise RuntimeError("镜像底层文件系统不支持本工具的可靠空间预留，请使用独立 ext4/xfs 文件系统")
        size = math.ceil(float(snap_size[:-1]) * 1024**3) + 1024**3
        df = (await self._tool_run("df -B1 --output=avail " + q(parent))).splitlines()
        if len(df) < 2 or int(df[-1].strip()) < size + 256 * 1024**2:
            raise RuntimeError("镜像所在文件系统空间不足（含 1GiB 元数据及 256MiB 保留空间）")
        image = img_path
        for i in range(1000):
            image = img_path if not i else img_path + "." + str(i)
            res = await self._sudo_run("(umask 077; set -C; : > " + q(image) + ")")
            if res.returncode == 0:
                break
        else:
            raise RuntimeError("无法独占创建镜像文件")
        steps = ["已独占创建镜像 " + image]
        owner = None
        loop = ""
        image_identity = await self._image_identity(image)
        loop_attempted = False
        # In an uncertain failure, preserve resources; never run blind lvremove/rm.
        try:
            await self._tool_run(f"fallocate -l {size} -- {q(image)}")
            steps.append("已实际预留镜像空间（非稀疏 truncate）")
            loop_attempted = True
            loop = (await self._tool_run("losetup --find --show -- " + q(image))).strip()
            if not re.fullmatch(r"/dev/loop\d+", loop) or await self._find_img_for_loop(loop) != image:
                raise RuntimeError("无法确认新 loop 归属")
            await self._tool_run(f"vgextend {q(vg_name)} {q(loop)}")
            pv = await self._pv_info(loop)
            owner = {"vg": vg_name, "snap": snap_name, "loop": loop, "image": image,
                     "pv_uuid": pv["pv_uuid"].strip(), "image_identity": await self._image_identity(image)}
            await self._tool_run(f"lvcreate -s -n {q(snap_name)} -L {q(snap_size)} {q(vg_name + '/' + lv_name)} {q(loop)}")
            info = await self._lv_info(vg_name, snap_name)
            if not info or info.get("origin", "").strip() != lv_name:
                raise RuntimeError("创建后无法确认快照身份，已保留资源")
            owner["lv_uuid"] = info["lv_uuid"].strip()
            path = self._owner_path(vg_name, snap_name)
            await self._tool_run("install -d -m 700 /var/lib/ugreen-nssh-tools && (umask 077; printf %s " + q(json.dumps(owner)) + " > " + q(path + ".tmp") + " && mv -- " + q(path + ".tmp") + " " + q(path) + ")")
            steps.append("已创建快照并记录 LV/PV UUID、loop 和镜像身份")
            return {"ok": True, "img_path": image, "loop": loop, "snap_name": snap_name,
                    "steps": steps, "msg": "快照创建成功；重启前须删除或还原快照，勿单独移除镜像/loop"}
        except Exception as exc:
            # Roll back only proven stages. A timed out remote command may still run.
            if not isinstance(exc, (TimeoutError, asyncio.TimeoutError)):
                try:
                    if owner and not await self._lv_info(vg_name, snap_name):
                        await self._snapshot_cleanup(vg_name, loop, image, snap_name, owner=owner)
                        steps.append("已核实快照不存在且 PV 无引用，清理本次创建的资源")
                        return {"ok": False, "steps": steps, "msg": "创建失败：" + str(exc)}
                    if not loop_attempted and not await self._find_loop_for_img(image):
                        current = await self._image_identity(image)
                        if current.rsplit(":", 1)[0] == image_identity.rsplit(":", 1)[0]:
                            await self._tool_run("rm -- " + q(image))
                            steps.append("已删除本次独占创建且尚未关联 loop 的镜像")
                            return {"ok": False, "steps": steps, "msg": "创建失败：" + str(exc)}
                except Exception as cleanup_error:
                    steps.append("回滚未完成：" + str(cleanup_error))
            steps.append("资源已保留供检查：" + image + (" / " + loop if loop else ""))
            return {"ok": False, "steps": steps, "img_path": image, "loop": loop,
                    "msg": "创建失败：" + str(exc) + "。未执行不确定的自动删除。"}

    @tool_operation(mutating=True, timeout=180)
    async def snapshot_delete(self, vg_name, snap_name="snap", img_path="/overlay/snap.img"):
        info = await self._lv_info(vg_name, snap_name)
        if not info:
            return {"ok": False, "msg": "快照不存在，未执行任何资源清理"}
        if not info.get("origin", "").strip() or not info.get("lv_attr", "").startswith("s"):
            return {"ok": False, "msg": "目标不是可删除的普通快照"}
        owner = await self._snapshot_owner(vg_name, snap_name, info)
        if owner:
            await self._validate_owner(owner)
        fresh = await self._lv_info(vg_name, snap_name)
        if not fresh or fresh["lv_uuid"] != info["lv_uuid"]:
            raise RuntimeError("快照身份已改变")
        await self._tool_run("lvremove -y " + q(vg_name + "/" + snap_name))
        if await self._lv_info(vg_name, snap_name):
            raise RuntimeError("快照仍然存在，未清理")
        if not owner:
            return {"ok": True, "warning": True, "msg": "快照已删除。旧快照缺少资源归属记录，已保留 PV/loop/镜像，请人工核对后清理。"}
        await self._snapshot_cleanup(vg_name, owner["loop"], owner["image"], snap_name, owner=owner)
        return {"ok": True, "msg": "快照已删除，已验证并清理本工具所属资源"}

    @tool_operation(mutating=True, timeout=180)
    async def snapshot_restore(self, vg_name, snap_name="snap", img_path="/overlay/snap.img"):
        info = await self._lv_info(vg_name, snap_name)
        origin = (info or {}).get("origin", "").strip()
        if not info or not origin or not info.get("lv_attr", "").startswith("s") or info.get("lv_attr", "")[4:5] in ("I", "S"):
            return {"ok": False, "msg": "快照缺失、类型不支持或已失效，禁止还原"}
        if info.get("data_percent", "").strip() and float(info["data_percent"]) >= 100:
            return {"ok": False, "msg": "快照 COW 空间已满，禁止还原"}
        origin_info = await self._lv_info(vg_name, origin)
        if not origin_info:
            raise RuntimeError("源 LV 身份未知，禁止还原")
        mounted, mp = await self._is_lv_mounted(vg_name, origin)
        snap_mounted, snap_mp = await self._is_lv_mounted(vg_name, snap_name)
        if mounted or snap_mounted:
            return {"ok": False, "needs_unmount": True, "msg": "源卷或快照仍挂载于 " + (mp or snap_mp) + "，请先卸载"}
        owner = await self._snapshot_owner(vg_name, snap_name, info)
        if owner:
            await self._validate_owner(owner)
        device = vg_name.replace("-", "--") + "-" + origin.replace("-", "--")
        await self._tool_run("command -v lvconvert && command -v setsid && command -v nohup")
        await self._tool_run("dmsetup status " + q(device))  # availability and exact target preflight
        task = _busy[(self.host.lower(), self.port)]
        root = "/var/lib/ugreen-nssh-tools/merge-" + task["id"]
        await self._tool_run("install -d -m 700 " + q(root))
        script = "lvconvert --merge " + q(vg_name + "/" + snap_name) + "; rc=$?; printf '%s\\n' \"$rc\" > " + q(root + "/exit.tmp") + "; mv " + q(root + "/exit.tmp") + " " + q(root + "/exit")
        await self._tool_run("setsid nohup sh -c " + q(script) + " > " + q(root + "/log") + " 2>&1 < /dev/null &")
        job = {"id": task["id"], "status": "merging", "device": device, "vg": vg_name,
               "snap": snap_name, "origin": origin, "origin_uuid": origin_info["lv_uuid"],
               "root": root, "owner": owner, "steps": [], "percent": None,
               "started_at": time.time(), "msg": "正在核实目标卷合并状态", "task": task}
        self.restore_job = job
        task["background"] = True
        self.restore_task = asyncio.create_task(self._watch_restore_merge(job))
        return {"ok": True, "merging": True, "msg": "已提交还原任务，正在监视进度", "task_id": task["id"]}

    async def _watch_restore_merge(self, job):
        try:
            while time.time() - job["started_at"] < 86400:
                check_connection(self)
                info = await self._lv_info(job["vg"], job["origin"])
                if not info or info["lv_uuid"] != job["origin_uuid"]:
                    raise RuntimeError("源 LV 身份改变或无法核实，禁止清理")
                line = await self._tool_run("dmsetup status " + q(job["device"]))
                if "snapshot-merge" in line:
                    match = re.search(r"\b(\d+)/(\d+)\b", line)
                    if match:
                        rem, total = map(int, match.groups())
                        job.setdefault("start_remaining", rem)
                        job.update(remaining=rem, total=total, percent=round(100 * (1 - rem / max(1, job["start_remaining"])), 1))
                elif not line.strip() or not all(re.match(r"^\d+\s+\d+\s+linear(?:\s|$)", x.strip()) for x in line.splitlines()):
                    raise RuntimeError("目标卷映射状态未知，禁止清理")
                code = (await self._tool_run("if test -f " + q(job["root"] + "/exit") + "; then cat " + q(job["root"] + "/exit") + "; else echo pending; fi")).strip()
                if code != "pending" and code != "0":
                    tail = await self._tool_run("tail -c 2000 " + q(job["root"] + "/log"))
                    raise RuntimeError("lvconvert 失败：" + tail)
                if code == "0" and "snapshot-merge" not in line:
                    if await self._lv_info(job["vg"], job["snap"]):
                        raise RuntimeError("合并未完成或延迟合并，已保留全部资源")
                    owner = job["owner"]
                    if owner:
                        job.update(status="cleaning", msg="合并已确认，正在验证并清理所属资源")
                        await self._snapshot_cleanup(job["vg"], owner["loop"], owner["image"], job["snap"], owner=owner)
                    job.update(status="done", percent=100, warning=not bool(owner), msg="目标快照合并完成" + ("，资源已清理" if owner else "；旧快照无归属记录，已保留 PV/loop/镜像供人工核对"))
                    return
                await asyncio.sleep(2)
            raise RuntimeError("合并监视达到 24 小时上限，远端状态待确认")
        except asyncio.CancelledError:
            job.update(status="error", msg="连接已关闭，停止本机监视；NAS 合并可能仍在进行，未清理资源")
        except Exception as exc:
            job.update(status="error", msg=str(exc) + "；已保留资源")
        finally:
            key = (self.host.lower(), self.port)
            if _busy.get(key) is job.get("task"):
                _busy.pop(key, None)
            job["task"].update(status=job["status"], ended_at=time.time())

    @staticmethod
    def _balance_state(rc, text):
        text = (text or "").strip()
        if rc in (0, 1) and re.fullmatch(r"No balance found on .+", text, re.I):
            return {"ok": True, "state": "none", "text": text}
        if rc == 0 and re.search(r"Balance on .+ is (running|paused)", text, re.I):
            progress = None
            m = re.search(r"(\d+)\s+out of about\s+(\d+)\s+chunks balanced.*?(\d+)%\s*left", text, re.S | re.I)
            if m:
                progress = {"done": int(m[1]), "total": int(m[2]), "pct": max(0, min(100, 100 - int(m[3])))}
            return {"ok": True, "state": "paused" if "paused" in text.lower() else "running", "progress": progress, "text": text}
        return {"ok": False, "state": "unknown", "msg": "无法确认 balance 状态：" + text[-1000:], "text": text[-1000:]}

    @staticmethod
    def _btrfs_parse_size(text):
        match = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*([KMGTPE]?)(i?)B\s*", text or "", re.I)
        if not match:
            return None
        power = " KMGTPE".index(match[2].upper()) if match[2] else 0
        return float(match[1]) * (1024 if match[3] else 1000) ** power

    @classmethod
    def _btrfs_usage(cls, raw):
        def block(kind):
            matches = re.findall(r"^" + kind + r",\s*([^:]+):\s*Size:\s*([\d.]+\s*[A-Za-z]+),\s*Used:\s*([\d.]+\s*[A-Za-z]+)", raw, re.I | re.M)
            if not matches:
                return None
            profiles = [{"profile": p.strip(), "size": cls._btrfs_parse_size(s), "used": cls._btrfs_parse_size(u)} for p, s, u in matches]
            if any(x["size"] is None or x["used"] is None for x in profiles):
                return None
            size = sum(x["size"] for x in profiles); used = sum(x["used"] for x in profiles)
            return {"size": size, "used": used, "size_h": f"{size / 1024**3:.2f}GiB", "used_h": f"{used / 1024**3:.2f}GiB", "pct": round(used / size * 100, 1) if size else 0, "profiles": profiles}
        data, metadata = block("Data"), block("Metadata")
        match = re.search(r"Device unallocated:\s*([\d.]+\s*[A-Za-z]+)", raw, re.I)
        unalloc = cls._btrfs_parse_size(match[1]) if match else None
        warnings = []
        health = "ok"
        if data is None or metadata is None or unalloc is None:
            health = "unknown"; warnings.append("部分用量字段无法读取或解析，健康状态未知")
        if unalloc is not None and unalloc < 5 * 1024**3:
            health = "advise" if health != "unknown" else health
            warnings.append("未分配空间较少；这不等于文件空间已满。balance 需要工作空间，建议先检查块内空闲、元数据及空块回收（usage=0）。")
        if metadata and metadata["pct"] >= 90:
            health = "urgent" if health != "unknown" else health
            warnings.append("元数据块使用率达到 90%，请先释放文件空间并检查工作空间，勿直接启动全量平衡。")
        return {"data": data, "metadata": metadata, "unalloc": unalloc, "unalloc_h": match[1] if match else "未知", "warnings": warnings, "health": health, "health_msg": "；".join(warnings), "raw": raw[:65536]}

    @tool_operation()
    async def get_btrfs_usage(self, mount):
        raw = await self._tool_run("LC_ALL=C btrfs filesystem usage " + q(mount))
        return {"ok": True, "mount": mount, **self._btrfs_usage(raw)}

    @tool_operation()
    async def get_btrfs_overview(self):
        volumes = []
        for dev, mount in await self._btrfs_volume_pairs():
            num = mount.removeprefix("/volume")
            entry = {"mount": mount, "device": dev, "num": num, "short": posixpath.basename(mount), "name": "存储空间 " + num, "health": "unknown"}
            try:
                usage = await self.get_btrfs_usage(mount)
                if not usage.get("ok"):
                    raise RuntimeError(usage.get("msg", "读取失败"))
                entry.update(usage)
                raw = await self._tool_run("df -h " + q(mount))
                parts = raw.splitlines()[-1].split()
                if len(parts) >= 5:
                    entry.update(size=parts[1], used=parts[2], avail=parts[3], use_pct=parts[4])
            except Exception as exc:
                entry.update(health="unknown", health_msg=str(exc))
            entry["balance"] = await self.btrfs_balance_status(mount)
            volumes.append(entry)
        return {"ok": True, "volumes": volumes}

    async def _balance_query(self, mount):
        res = await self._sudo_run("LC_ALL=C btrfs balance status " + q(mount))
        return self._balance_state(res.returncode, (res.stdout or "") + (res.stderr or ""))

    @tool_operation(mutating=True)
    async def btrfs_balance_start(self, mount, dusage, musage=False, full=False):
        if not re.fullmatch(r"/(?:volume\d+|home)", mount or ""):
            raise ValueError("请选择有效存储卷挂载点")
        dusage = int(dusage)
        if not 0 <= dusage <= 100:
            raise ValueError("dusage 须在 0–100 之间")
        state = await self.btrfs_balance_status(mount)
        if not state["ok"]:
            return state
        if state["state"] not in ("none", "done", "error"):
            return {"ok": False, "msg": "该卷已有 balance 任务，请等待或取消"}
        task_id = uuid.uuid4().hex
        await self._tool_run("command -v setsid && command -v nohup")
        root = "/var/lib/ugreen-nssh-tools/balance-" + task_id
        await self._tool_run("install -d -m 700 " + q(root))
        args = "--full-balance" if full else f"-dusage={dusage}" + (f" -musage={dusage}" if musage else "")
        script = "LC_ALL=C btrfs balance start " + args + " " + q(mount) + "; rc=$?; printf '%s\\n' \"$rc\" > " + q(root + "/exit.tmp") + "; mv " + q(root + "/exit.tmp") + " " + q(root + "/exit")
        await self._tool_run("setsid nohup sh -c " + q(script) + " > " + q(root + "/log") + " 2>&1 < /dev/null &")
        self.balance_jobs[mount] = {"id": task_id, "root": root, "token": self.tool_token}
        return {"ok": True, "task_id": task_id, "msg": "本轮 balance 已提交到 NAS 后台。渐进后续轮次需保持客户端和连接开启。", "log": root + "/log", "dusage": dusage}

    @tool_operation()
    async def btrfs_balance_status(self, mount):
        state = await self._balance_query(mount)
        job = self.balance_jobs.get(mount)
        if not state["ok"] or state["state"] != "none" or not job or job["token"] != self.tool_token:
            return state
        root = job["root"]
        code = (await self._tool_run("if test -f " + q(root + "/exit") + "; then cat " + q(root + "/exit") + "; else echo pending; fi")).strip()
        if code == "pending":
            return {"ok": True, "state": "starting", "task_id": job["id"], "text": "等待本轮任务状态"}
        log = await self._tool_run("tail -c 2000 " + q(root + "/log"))
        m = re.search(r"Done, had to relocate (\d+) out of (\d+) chunks", log, re.I)
        if code == "0" and m:
            return {"ok": True, "state": "done", "task_id": job["id"], "relocated": int(m[1]), "chunks": int(m[2]), "text": log}
        return {"ok": True, "state": "error", "task_id": job["id"], "text": log or "任务退出状态：" + code}

    @tool_operation(mutating=True)
    async def btrfs_balance_cancel(self, mount):
        state = await self._balance_query(mount)
        if not state["ok"]:
            return state
        if state["state"] == "none":
            return {"ok": True, "msg": "该卷没有进行中的 balance 任务，无需取消"}
        await self._tool_run("LC_ALL=C btrfs balance cancel " + q(mount))
        self.balance_jobs.pop(mount, None)
        return {"ok": True, "msg": "取消请求已成功执行，请刷新状态确认当前轮次结束"}

    @tool_operation()
    async def get_btrfs_balance_overview(self):
        volumes = []
        for _, mount in await self._btrfs_volume_pairs():
            state = await self.btrfs_balance_status(mount)
            volumes.append({"mount": mount, "num": mount.removeprefix("/volume"), **state})
        return {"ok": True, "volumes": volumes}

    @staticmethod
    def _parse_exports(text):
        """Parse live exportfs -v output, including continuation lines."""
        exports = []
        path = None
        for line in text.splitlines():
            line = line.strip()
            if not line:
                continue
            if line.startswith("/"):
                parts = line.split(None, 1)
                path = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), parts[0])
                line = parts[1] if len(parts) == 2 else ""
            if not line:
                continue
            match = re.fullmatch(r"([^\s()]+)\(([^()]*)\)", line)
            if not path or not match:
                raise RuntimeError("NFS 实际导出格式无法识别，未执行全局撤销")
            client = "*" if match[1] == "<world>" else match[1]
            exports.append({"path": path, "client": client, "options": match[2]})
        return exports

    @tool_operation(timeout=120)
    async def volume_occupants(self, mount):
        if mount and not re.fullmatch(r"/volume\d+", mount):
            raise ValueError("请选择 /volumeN 挂载点")
        raw = await self._tool_run("findmnt -J -o SOURCE,TARGET,MAJ:MIN")
        def flatten(items):
            rows = []
            for item in items:
                rows.append(item); rows.extend(flatten(item.get("children", [])))
            return rows
        rows = flatten(json.loads(raw).get("filesystems", []))
        mounts = sorted({r['target'] for r in rows if re.fullmatch(r'/volume\d+', r.get('target') or '')},
                        key=lambda path: int(path[7:]))
        if not mounts:
            raise RuntimeError("未发现已挂载的存储卷")
        if not mount:
            mount = mounts[0]
        if mount not in mounts:
            raise RuntimeError("目标卷已卸载，请重新选择存储卷")
        await self._tool_run("mountpoint -q " + q(mount))
        await self._tool_run("command -v fuser")
        target = next((r for r in rows if r.get("target") == mount), None)
        if not target or not target.get("maj:min"):
            raise RuntimeError("挂载设备身份未知")
        aliases = [r["target"] for r in rows if r.get("maj:min") == target["maj:min"]]
        nfs = {"exports": [], "entries": [], "active": False, "known": True}
        issues = []
        try:
            res = await self._sudo_run("if command -v exportfs >/dev/null; then LC_ALL=C exportfs -v; elif test -d /proc/fs/nfsd; then exit 2; fi")
            if res.returncode:
                raise RuntimeError("无法查询内核 NFS 导出")
            live = self._parse_exports(res.stdout or "")
            selected = [e for e in live if any(e["path"] == a or e["path"].startswith(a.rstrip("/") + "/") for a in aliases)]
            nfs.update(entries=selected, exports=sorted(set(e["path"] for e in selected)), active=bool(selected))
        except Exception as exc:
            nfs["known"] = False; issues.append(str(exc))
        res = await self._sudo_run("cd / && LC_ALL=C fuser -m " + q(mount))
        # fuser puts PID list on stdout and the mount label/access flags on stderr.
        # sshd can warn before the shell starts when this account has no home.
        # Only this exact startup warning is harmless; retain rc and all real errors.
        # Some SSH servers put startup diagnostics on stdout, and use CR/CRLF.
        # Never interpret numbers in a missing home path as occupying PIDs.
        stdout = _without_home_warning(res.stdout)
        stderr = _without_home_warning(res.stderr)
        stderr = re.sub(re.escape(mount) + r":?", "", stderr).strip()
        if res.returncode not in (0, 1) or (res.returncode == 1 and stdout.strip()) or not re.fullmatch(r"[\s\d]*", stdout) or re.search(r"error|denied|not found|cannot|failed|no such file", stderr, re.I):
            raise RuntimeError("fuser 扫描失败：" + (res.stderr or res.stdout or "未知错误")[-1000:])
        pids = sorted(set(stdout.split()), key=int)
        truncated = len(pids) > 4096
        if truncated:
            issues.append(f"发现 {len(pids)} 个 PID，超过单次 4096 上限；结果不完整，请缩小占用后重扫")
        procs = []
        for offset in range(0, min(len(pids), 4096), 128):
            batch = pids[offset:offset + 128]
            script = "for p in " + " ".join(batch) + "; do if test -d /proc/$p; then echo PID:$p; cat /proc/$p/comm; echo CGROUP; cat /proc/$p/cgroup; echo END; fi; done"
            block = await self._tool_run(script)
            for piece in block.split("PID:")[1:]:
                lines = piece.splitlines()
                if not lines or not lines[0].isdigit() or "CGROUP" not in lines or "END" not in lines:
                    issues.append("部分进程详情读取不完整"); continue
                cg_at = lines.index("CGROUP")
                if cg_at < 2 or not any(line.strip() for line in lines[cg_at + 1:lines.index("END")]):
                    issues.append("部分进程详情不可读，结果不完整"); continue
                procs.append({"pid": int(lines[0]), "comm": " ".join(lines[1:cg_at]), "cg": "\n".join(lines[cg_at + 1:lines.index("END")])})
        services, sessions, containers, loose = {}, {}, {}, []
        for proc in procs:
            cg = proc["cg"]
            # Both cgroup v1 controller lines and v2 unified hierarchy are read in full.
            ctr = re.search(r"/(?:docker-|docker/)([0-9a-f]{12,64})(?:\.scope|/|$)", cg, re.M)
            svc = re.search(r"/([^/\s]+\.service)(?:/|$)", cg, re.M)
            ses = re.search(r"/(session-[^/\s]+\.scope)(?:/|$)", cg, re.M)
            bucket, key = (containers, ctr[1]) if ctr else ((services, svc[1]) if svc else ((sessions, ses[1]) if ses else (None, None)))
            if bucket is None:
                loose.append({"pid": proc["pid"], "comm": proc["comm"]})
            else:
                bucket.setdefault(key, []).append(proc)
        def pack(bucket):
            return [{"unit": unit, "count": len(ps), "pids": [p["pid"] for p in ps], "comm": sorted(set(p["comm"] for p in ps))[:4]} for unit, ps in sorted(bucket.items())]
        data = {"ok": True, "mount": mount, "mounts": mounts, "device": target["maj:min"], "scan_id": uuid.uuid4().hex,
                "scanned_at": time.time(), "total": len(pids), "inspected": len(procs), "truncated": truncated,
                "complete": not issues, "issues": issues, "services": pack(services), "sessions": pack(sessions),
                "containers": pack(containers), "loose": loose, "nfs": nfs,
                "same_device_mounts": [{"mount": a, "device": target["source"]} for a in aliases if a != mount]}
        for service in data["services"]:
            reason = volume_service_protection(service["unit"])
            service.update(protected=bool(reason), protection_reason=reason)
        data["recovery"] = [r for r in await self.volume_recovery()
                            if r.get('mount') == mount and r.get('device') == data['device']]
        self.volume_scans[data["scan_id"]] = data
        self.volume_scans = {k: v for k, v in self.volume_scans.items() if time.time() - v["scanned_at"] < 600}
        return data

    async def volume_recovery(self):
        raw = await self._tool_run("if test -d /var/lib/ugreen-nssh-tools/recovery; then for f in /var/lib/ugreen-nssh-tools/recovery/*.json; do test ! -f \"$f\" || { cat \"$f\"; echo; }; done; fi")
        return [json.loads(line) for line in raw.splitlines() if line.strip()]

    async def _save_recovery(self, record):
        name = hashlib.sha256(record["unit"].encode()).hexdigest()
        path = "/var/lib/ugreen-nssh-tools/recovery/" + name + ".json"
        await self._tool_run("install -d -m 700 /var/lib/ugreen-nssh-tools/recovery && (umask 077; printf '%s\\n' " + q(json.dumps(record)) + " > " + q(path + ".tmp") + " && mv " + q(path + ".tmp") + " " + q(path) + ")")
        return path

    @tool_operation(mutating=True, timeout=180)
    async def volume_service_ctl(self, unit, action, mount="", scan_id=""):
        if action not in ("stop", "start"):
            raise ValueError("action 仅支持 stop / start")
        if unit != "nfs:exports" and not re.fullmatch(r"[A-Za-z0-9_@.:-]+\.(service|scope)", unit):
            raise ValueError("服务单元无效")
        reason = volume_service_protection(unit)
        if action == "stop" and reason:
            raise ValueError(f"{unit} 已保护（{reason}），禁止停用")
        if unit.endswith(".scope"):
            raise ValueError("登录会话仅展示，禁止批量操作")
        recovery = {r["unit"]: r for r in await self.volume_recovery()}
        if action == "start":
            record = recovery.get(unit)
            if not record:
                raise RuntimeError("没有该服务的停用记录，未执行启动")
            # Legacy records without identity may only be handled outside the batch API.
            if mount or scan_id or record.get('mount') or record.get('device'):
                scan = self.volume_scans.get(scan_id)
                if (not scan or not mount or scan['mount'] != mount or record.get('mount') != mount
                        or not record.get('device') or record['device'] != scan['device']
                        or time.time() - scan['scanned_at'] > 600
                        or record not in scan.get('recovery', [])):
                    raise RuntimeError('恢复记录或目标已改变，请重新扫描原存储卷')
                actual = (await self._tool_run('findmnt -n -o MAJ:MIN --mountpoint ' + q(mount))).strip()
                if actual != record['device']:
                    raise RuntimeError('挂载设备已变化，请重新扫描')
            if unit == "nfs:exports":
                for entry in record["entries"]:
                    await self._tool_run("exportfs -i -o " + q(entry["options"]) + " " + q(entry["client"] + ":" + entry["path"]))
            else:
                await self._tool_run("systemctl start " + q(unit))
                active = (await self._tool_run("systemctl show -p ActiveState --value " + q(unit))).strip()
                if active != "active":
                    raise RuntimeError("启动后服务尚未 active，已保留恢复记录")
            name = hashlib.sha256(unit.encode()).hexdigest()
            await self._tool_run("rm -- " + q("/var/lib/ugreen-nssh-tools/recovery/" + name + ".json"))
            return {"ok": True, "msg": "已恢复 " + unit}
        scan = self.volume_scans.get(scan_id)
        if not scan or scan["mount"] != mount or time.time() - scan["scanned_at"] > 600 or not scan["complete"]:
            raise RuntimeError("扫描已过期、目标改变或结果不完整，请重新扫描")
        actual = (await self._tool_run("findmnt -n -o MAJ:MIN --mountpoint " + q(mount))).strip()
        if actual != scan["device"]:
            raise RuntimeError("挂载设备已变化，请重新扫描")
        allowed = {x["unit"] for x in scan["services"]}
        if unit != "nfs:exports" and unit not in allowed:
            raise RuntimeError("该服务不属于此扫描结果")
        if unit in recovery:
            return {"ok": False, "msg": "已有未恢复记录，请先恢复或核对状态"}
        if unit.endswith(".service"):
            # An alias can hide a protected unit. Resolve its names before any
            # recovery record is written or a stop command is sent.
            identity = await self._tool_run("systemctl show -p Id -p Names -- " + q(unit))
            properties = dict(line.split("=", 1) for line in identity.splitlines() if "=" in line)
            canonical = properties.get("Id", "").strip()
            names = {canonical, *properties.get("Names", "").split()}
            if not canonical:
                raise RuntimeError("无法确认服务真实名称，未执行停用")
            for name in sorted(names):
                reason = volume_service_protection(name)
                if reason:
                    raise ValueError(f"{unit} 指向已保护服务 {name}（{reason}），禁止停用")
        record = {"unit": unit, "kind": "NFS" if unit == "nfs:exports" else "服务", "mount": mount, "device": actual, "stopped_at": time.time(), "status": "pending"}
        if unit == "nfs:exports":
            record["entries"] = scan["nfs"]["entries"]
            if not record["entries"]:
                raise RuntimeError("此卷没有已确认的 NFS 导出")
            # Persist the original client/options before the first export is removed.
            await self._save_recovery(record)
            for entry in record["entries"]:
                await self._tool_run("exportfs -u " + q(entry["client"] + ":" + entry["path"]))
        else:
            active = (await self._tool_run("systemctl show -p ActiveState --value " + q(unit))).strip()
            if active != "active":
                return {"ok": True, "changed": False, "msg": "该服务原本未运行，未加入恢复清单"}
            record["previous_state"] = active
            await self._save_recovery(record)
            await self._tool_run("systemctl stop " + q(unit))
            state = (await self._tool_run("systemctl show -p ActiveState --value " + q(unit))).strip()
            if state not in ("inactive", "failed"):
                raise RuntimeError("停用后状态未确认，保留恢复记录供检查")
        record["status"] = "stopped"
        await self._save_recovery(record)
        return {"ok": True, "changed": True, "msg": "已停用 " + unit, "recovery": record}
