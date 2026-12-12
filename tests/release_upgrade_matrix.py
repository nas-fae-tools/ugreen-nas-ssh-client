"""Exercise unmodified release EXEs against an exact signed package on Windows."""
import argparse
import asyncio
import ctypes
import hashlib
from ctypes import wintypes
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import types
import uuid
from unittest.mock import patch

from verify_frozen_update import (
    API, FixtureHandler, FixtureServer, TreeTracker, free_app_port, read_json,
    rebuild, require, sha, wait_for, write_json,
)
from PyInstaller.archive.readers import CArchiveReader


def frozen_module(baseline, module):
    archive = CArchiveReader(str(baseline))
    name = next(name for name in archive.toc if name in ('PYZ.pyz', 'PYZ-00.pyz'))
    original = types.ModuleType('release_baseline_' + module)
    exec(archive.open_embedded_archive(name).extract(module), original.__dict__)
    return original


def baseline_accepts_manifest(baseline, manifest):
    """Use the original frozen verifier; never relax an old client's trust policy."""
    verifier = frozen_module(baseline, 'updater')
    try:
        verifier.verify_manifest(manifest)
    except ValueError:
        return False
    return True


def compatibility_pair(updater, canonical, legacy, package):
    legacy = updater.verify_manifest(legacy)
    require(canonical['product'] == updater.PRODUCT and legacy['product'] == updater.LEGACY_PRODUCT,
            '正式清单与兼容清单的产品标识不对应')
    require(all(legacy[k] == canonical[k] for k in ('version', 'sha256', 'size')), '两份清单没有指向同一个安装包')
    updater.verify_package(package.resolve(), legacy)
    return legacy


async def check_share(baseline, manifest, package):
    """Run the old WAN reader against isolated share responses and exact release bytes."""
    import aiohttp
    import test_share_source as transport
    share = frozen_module(baseline, 'share_source')
    version, name = manifest['package'].split('/')
    def files(record):
        return {'json': transport.envelope(dict(status=0, total=1, files=[record]))}
    for is_package in (False, True):
        body = package.read_bytes() if is_package else json.dumps(manifest).encode()
        specs = transport.fixtures()[:3]
        if is_package:
            specs.append(files(transport.file_record(version, file_type=1, size=0)))
            specs.append(files(transport.file_record(name, transport.DIRECTORY + '/' + version, size=len(body))))
        else:
            specs.append(files(transport.file_record('latest.json', size=len(body))))
        specs.append({'json': transport.envelope(dict(result='0123456789abcdef0123456789abcdef'))})
        specs.append(dict(chunks=[body[i:i+65536] for i in range(0, len(body), 65536)],
                          media='application/octet-stream' if is_package else 'text/plain; charset=utf-8'))
        harness = transport.Harness(specs)
        with patch.object(aiohttp, 'ClientSession', harness.session):
            client = share.ShareSource()
            if is_package:
                digest = hashlib.sha256()
                n = await client.stream_package(manifest['package'], len(body), lambda chunk, _: digest.update(chunk))
                require(n == manifest['size'] and digest.hexdigest() == manifest['sha256'], '外网包校验失败')
            else:
                require(await client.read_manifest() == body, '外网兼容清单读取失败')
        require(not harness.specs, '外网读取未完成')


def migration_required(updater, old, manifest, accepted):
    boundary = (manifest['product'] == updater.PRODUCT and
                updater.parse_version(old) < (2, 38))
    require(accepted != boundary, '冻结旧版验签行为不符合已发布的 2.38 手动迁移边界')
    return boundary


def visible_client_window(tree):
    """Earlier releases predate the native window log markers used below."""
    if os.name != 'nt':
        return False
    owners = set(tree.members())
    visible = []
    user = ctypes.WinDLL('user32', use_last_error=True)
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user.IsWindowVisible.argtypes = [wintypes.HWND]
    user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user.EnumWindows.argtypes = [callback_type, wintypes.LPARAM]
    def visit(window, _):
        process = wintypes.DWORD()
        user.GetWindowThreadProcessId(window, ctypes.byref(process))
        if process.value in owners and user.IsWindowVisible(window):
            visible.append(window)
        return True
    if not user.EnumWindows(callback_type(visit), 0):
        raise ctypes.WinError(ctypes.get_last_error())
    return bool(visible)


def exercise_manual(api, tree, data, target, manifest, source):
    """A manually replaced exact release must load the existing profile normally."""
    wait_for('手动升级后启动', lambda: api.request('/api/version').get('short') == 'v' + manifest['version'], tree, 60)
    def loaded():
        log = (data / 'nas-ssh-client.log').read_text(encoding='utf-8')
        return '渲染环境：' in log and any(marker in log for marker in (
            '已启用 Windows 原生窗口过渡与工作区最大化', '已安装任务栏最小化/还原钩子'))
    wait_for('手动升级原生窗口加载', loaded, tree, 60)
    require(api.request('/api/sessions') == [], '迁移测试会话应为空')
    state = api.request('/api/update/status')
    require(state['source'] == source and state['current'] == manifest['version'], '迁移后版本或源不符')
    api.request('/api/update/check', {}, state['token'])
    def current():
        state = api.request('/api/update/status')
        require(state.get('state') != 'error', '迁移后清单校验失败')
        return state.get('state') == 'current' and not state.get('busy')
    wait_for('迁移后同版不重复升级', current, tree)
    require(sha(target) == manifest['sha256'], '手动迁移候选包发生变化')
    return sha(target)


def require_idle_client():
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.OpenMutexW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.OpenMutexW.restype = wintypes.HANDLE
    handle = kernel.OpenMutexW(0x100000, False, 'NAS-SSH-Client-UGREEN')
    if handle:
        kernel.CloseHandle(wintypes.HANDLE(handle))
        raise RuntimeError('已有客户端运行，请在空闲 Windows 测试桌面运行')
    require(ctypes.get_last_error() == 2, '无法确认客户端互斥体空闲')


def seed_profile(data, source):
    settings = {'auto_update_check': False, 'lan_update_source': source, 'scrollback': 4321,
                'upgrade_test_unknown': uuid.uuid4().hex,
                'window': {'w': 1000, 'h': 700, 'maximized': False}}
    saved = [{'name': 'QA Alpha', 'host': '192.0.2.81', 'port': 22, 'username': 'fixture', 'password': ''},
             {'name': 'QA Beta', 'host': '192.0.2.82', 'port': 2222, 'username': 'fixture', 'password': ''}]
    files = {'record-archive.json': {'enabled': False}, 'theme.json': {'name': 'dark'},
             'saved_connections.json': saved}
    data.mkdir(parents=True)
    write_json(data / 'used_port.json', {'port': free_app_port()})
    write_json(data / 'settings.json', settings)
    for name, contents in files.items():
        write_json(data / name, contents)
    return settings, files


def exercise(updater, api, tree, process, data, target, old, manifest, source, rollback):
    def version_is(version):
        return api.request('/api/version').get('short') == 'v' + version

    def state_is(expected):
        status = api.request('/api/update/status')
        if status.get('state') == 'error':
            raise RuntimeError(status.get('message'))
        return status.get('state') == expected and not status.get('busy')

    def loaded():
        log = (data / 'nas-ssh-client.log').read_text(encoding='utf-8')
        return any(marker in log for marker in (
            '已启用 Windows 原生窗口过渡与工作区最大化',
            '已安装任务栏最小化/还原钩子', '安装任务栏最小化钩子失败',
        )) or visible_client_window(tree)

    wait_for('旧版启动', lambda: version_is(old), tree, 60)
    wait_for('旧版窗口加载', loaded, tree, 60)
    require(api.request('/api/sessions') == [], '旧版测试会话应为空')
    state = api.request('/api/update/status')
    require(state['source'] == source and state['current'] == old, '旧版或更新源不符')
    token = state['token']
    api.request('/api/update/check', {}, token)
    wait_for('发现已签名更新', lambda: state_is('available'), tree)
    api.request('/api/update/download', {}, token)
    wait_for('完成下载并校验签名', lambda: state_is('downloaded'), tree)
    wait_for('捕获旧版父子进程', lambda: len(tree.target_records(target)) >= 2, tree)
    parents = tree.target_records(target)
    original = sha(target)
    api.request('/api/update/apply', {'confirm_disconnect': True}, token)

    def committed_job():
        # v2.27 also writes a preflight job. Only the committed job replaces the live EXE.
        jobs = [p for p in (data / 'updates').glob('handoff-*/job.json') if (p.parent / 'commit.json').is_file()]
        return jobs[0] if len(jobs) == 1 else None

    job_path = wait_for('更新交接', committed_job, tree)
    job = read_json(job_path)
    require(Path(job['target']) == target and job['old_hash'] == original and job['source'] == source,
            '交接目标不符')
    require({(r['pid'], r['created']) for r in job['processes']} ==
            {(r['pid'], r['created']) for r in parents}, '交接进程身份不符')
    for name in ('ready', 'commit'):
        wait_for(name, lambda: updater._marker(job[name], job['token']), tree)
    health = Path(job['health']).resolve()
    require(health.parent == job_path.parent, '健康标记超出本次交接目录')
    if rollback:
        health.mkdir()  # Prevent the new EXE from writing its acknowledgement.
    wait_for('旧版正常退出', lambda: all(tree.w.exited(r['handle']) for r in parents), tree)
    require(process.wait(timeout=5) == 0, '旧版退出异常')

    def settled():
        log = (job_path.parent / 'update.log').read_text(encoding='utf-8')
        end = '更新失败；已恢复旧客户端' if rollback else '已清理本次更新旧版备份'
        if '更新中止：' in log and end not in log:
            raise RuntimeError(log)
        return log if end in log else None

    log = wait_for('回滚或完成更新', settled, tree, 150)
    require('已原子替换' in log, '助手未执行替换')
    backups = list(target.parent.glob(target.name + '.*.bak'))
    installed = sha(target)
    if rollback:
        require(installed == original and not health.is_file(), '未恢复旧版 EXE')
        require(len(backups) == 1 and sha(backups[0]) == original, '回滚备份哈希不符')
        wait_for('回滚后退出', lambda: not tree.members(), tree)
    else:
        version = manifest['version']
        require(installed == manifest['sha256'] and updater._marker(health, job['token'], version),
                '已安装包的哈希或健康确认不符')
        require(not backups and log.index('新客户端健康确认成功，更新完成') < log.index('已清理本次更新旧版备份'),
                '健康确认后的备份清理不符')
        wait_for('新版重启', lambda: version_is(version), tree)
        require(api.request('/api/sessions') == [], '新版测试会话应为空')
        state = api.request('/api/update/status')
        require(state['source'] == source and state['current'] == version, '新版或更新源不符')
        api.request('/api/update/check', {}, state['token'])
        wait_for('同版不重复升级', lambda: state_is('current'), tree)
    require(not list(target.parent.glob('*.new')) and not list(target.parent.glob('*.lock')), '升级临时文件残留')
    return installed


def windows_manifest(exe):
    import pefile
    with pefile.PE(str(exe), fast_load=True) as pe:
        pe.parse_data_directories([pefile.DIRECTORY_ENTRY['IMAGE_DIRECTORY_ENTRY_RESOURCE']])
        resource = next(r for r in pe.DIRECTORY_ENTRY_RESOURCE.entries if r.id == 24)
        data = resource.directory.entries[0].directory.entries[0].data.struct
        return pe.get_data(data.OffsetToData, data.Size)


def use_utf8_locale(target, package):
    # Windows activation context for the hosted VM. Keep security, compatibility and DPI settings.
    original = windows_manifest(target)
    require(original == windows_manifest(package), '新旧 Windows 应用清单不同，请使用原生中文或 UTF-8 桌面')
    anchor = b'</windowsSettings>'
    require(original.count(anchor) == 1 and b'activeCodePage' not in original, '不支持的 Windows 应用清单')
    setting = b'<activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">UTF-8</activeCodePage>'
    target.with_suffix('.exe.manifest').write_bytes(original.replace(anchor, setting + anchor))


def run_case(updater, case, old, baseline, digest, package, manifest, rollback, utf8_locale, manual=False, local_prefix=False):
    require_idle_client()
    for directory in ('install', 'local', 'temp'):
        (case / directory).mkdir(parents=True)
    name = 'ugreen-NAS-SSH-Client-v' + old + '.exe' if local_prefix else baseline.name
    target = case / 'install' / name
    shutil.copyfile(baseline, target)
    require(sha(target) == digest, '旧版正式 EXE 哈希不符')
    if manual:
        require(not rollback, '手动迁移不能伪称自动失败回滚')
        shutil.copyfile(package, target)
        require(sha(target) == manifest['sha256'], '手动替换包哈希不符')
    if utf8_locale:
        use_utf8_locale(target, package)
    data = case / 'appdata' / 'UGREEN' / 'NAS-SSH-Client'
    env = dict(os.environ, APPDATA=str(case / 'appdata'), LOCALAPPDATA=str(case / 'local'),
               TEMP=str(case / 'temp'), TMP=str(case / 'temp'), WEBVIEW2_USER_DATA_FOLDER=str(case / 'webview'),
               PYWEBVIEW_STORAGE_PATH=str(case / 'local' / 'webview'))
    with FixtureServer(('127.0.0.1', 0), FixtureHandler) as server:
        source = f'http://127.0.0.1:{server.server_port}/ssh-client/'
        settings, files = seed_profile(data, source)
        server.payloads = {'/ssh-client/latest.json': json.dumps(manifest).encode(),
                           '/ssh-client/' + manifest['package']: package.read_bytes()}
        server.requests_seen = []
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            # Start like Explorer: no pipe/file stdout for the windowed frozen interpreter.
            # Redirected stdout on a Western code page cannot encode the old client's startup message.
            process = subprocess.Popen([str(target)], cwd=target.parent, env=env,
                                       close_fds=True, creationflags=subprocess.DETACHED_PROCESS)
            try:
                tree = TreeTracker(updater._Windows(), process, case)
            except BaseException:
                process.terminate()
                process.wait(timeout=10)
                raise
            api = API(data, tree, target, timeout=5)
            try:
                installed = (exercise_manual(api, tree, data, target, manifest, source) if manual else
                             exercise(updater, api, tree, process, data, target, old, manifest, source, rollback))
                expected = {'/ssh-client/latest.json'} if manual else set(server.payloads)
                require({p.split('?', 1)[0] for p in server.requests_seen} == expected,
                        '未从本次更新源读取完整清单与安装包')
                persisted = read_json(data / 'settings.json')
                for key in ('auto_update_check', 'lan_update_source', 'scrollback', 'upgrade_test_unknown'):
                    require(persisted.get(key) == settings[key], f'设置 {key} 丢失')
                for name, value in files.items():
                    require(read_json(data / name) == value, f'{name} 未保留')
                if not rollback:
                    require(api.request('/api/saved') == files['saved_connections.json'], '新版未加载保存连接')
            finally:
                try:
                    if tree.target_records(target):
                        try:
                            api.request('/api/window/close', {})
                        except (OSError, ValueError, AssertionError):
                            pass
                    try:
                        wait_for('测试进程退出', lambda: not tree.members(), tree, 5)
                    except TimeoutError:
                        tree.stop()
                    require(not tree.members() and not tree.errors, '进程跟踪或清理失败')
                finally:
                    tree.close()
        except Exception:
            for path in [data / 'nas-ssh-client.log', *data.glob('updates/handoff-*/update.log')]:
                if path.is_file():
                    print(f'{path.name} (tail):\n' + path.read_text(encoding='utf-8', errors='replace')[-6000:], flush=True)
            raise
        finally:
            server.shutdown()
            worker.join()
    return installed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--manifest', type=Path, required=True)
    parser.add_argument('--target-exe', type=Path, required=True)
    parser.add_argument('--baselines-dir', type=Path, required=True)
    parser.add_argument('--previous-version', required=True)
    parser.add_argument('--previous-sha256', required=True)
    parser.add_argument('--scratch-dir', type=Path, required=True)
    parser.add_argument('--report', type=Path, required=True)
    parser.add_argument('--utf8-locale', action='store_true', help='Hosted CI only: external Windows locale manifest')
    parser.add_argument('--local-prefix', action='store_true', help='本机安装/启动目标始终使用 ugreen- 前缀，包 URL 不变')
    args = parser.parse_args()
    report = {'status': 'failed', 'locale': 'UTF-8' if args.utf8_locale else 'native', 'cases': []}
    try:
        updater = rebuild._load_updater()
        manifest = updater.verify_manifest(read_json(args.manifest))
        updater.verify_package(args.target_exe.resolve(), manifest)
        version = manifest['version']
        pins = {v: h for v, h in read_json(Path(__file__).with_name('upgrade_baselines.json')).items()
                if updater.parse_version(v) < updater.parse_version(version)}
        legacy = None
        if updater.parse_version(version) >= (2, 39):
            legacy = compatibility_pair(updater, manifest, read_json(args.manifest.with_name('compatibility-latest.json')), args.target_exe)
        require(pins.get(args.previous_version, args.previous_sha256) == args.previous_sha256,
                '上一正式版与固定基底哈希冲突')
        pins[args.previous_version] = args.previous_sha256
        versions = sorted(pins, key=updater.parse_version)
        require(versions[-1] == args.previous_version and updater.parse_version(args.previous_version) < updater.parse_version(version),
                '上一正式版必须低于目标且覆盖全部基底')
        report.update(target_version=version, target_sha256=manifest['sha256'], previous_version=args.previous_version)
        args.scratch_dir.mkdir(parents=True, exist_ok=True)
        run = Path(tempfile.mkdtemp(prefix='up-', dir=args.scratch_dir.resolve()))
        migrations, baselines = {}, {}
        for old in versions:
            path = args.baselines_dir / f'NAS-SSH-Client-v{old}.exe'
            if not path.exists():
                path = path.with_name('ugreen-' + path.name)
            baselines[old] = path
            require(sha(path) == pins[old], '正式基底哈希不符')
            accepted = baseline_accepts_manifest(path, manifest)
            migrations[old] = migration_required(updater, old, manifest, accepted)
            if legacy:
                require(baseline_accepts_manifest(path, legacy), f'{old} 不接受兼容清单')
                asyncio.run(check_share(path, legacy, args.target_exe))
        cases = [(v, False, False) for v in versions]
        if not migrations[args.previous_version]:
            cases.append((args.previous_version, True, False))
        if legacy:
            report['compatibility_share_verified'] = versions
            cases.extend((v, False, True) for v in versions if migrations[v])
            cases.append(('2.36', True, True))
        report['automatic_rollback_baseline'] = (None if migrations[args.previous_version] else args.previous_version)
        # Serialize real GUIs, which share the product's system mutex.
        for old, rollback, compatibility in cases:
            manual = migrations[old] and not compatibility
            mode = 'manual-migration' if manual else ('rollback' if rollback else 'upgrade')
            if compatibility:
                mode = 'compatibility-' + mode
            case = {'from': old, 'mode': mode, 'baseline_sha256': pins[old], 'passed': False}
            report['cases'].append(case)
            print(f'RUN  {old} -> {version} ({mode})', flush=True)
            path = baselines[old]
            case['old_verifier_accepts_target'] = not manual
            installed = run_case(updater, run / f'{old}-{mode}', old, path, pins[old], args.target_exe, legacy if compatibility else manifest, rollback, args.utf8_locale, manual, args.local_prefix)
            case.update(passed=True, installed_sha256=installed)
            print(f'PASS {old} -> {version} ({mode})', flush=True)
        report['status'] = 'passed'
    except Exception as exc:
        report['error'] = str(exc)
        raise
    finally:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        write_json(args.report, report)


if __name__ == '__main__':
    main()
