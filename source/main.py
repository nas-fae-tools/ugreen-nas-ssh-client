"""NAS-SSH-Client —— 后端服务（aiohttp + asyncssh）+ 原生独立窗口（pywebview）。

启动后在本机监听一个端口运行后端服务，并用 pywebview 把网页 UI 装载进
一个真正的 Windows 原生独立窗口（非浏览器标签页）；通过 WebSocket 透传
交互式 Shell、通过 REST 提供 SFTP 文件传输。
"""
from __future__ import annotations

import asyncio
import ctypes
import ctypes.wintypes
import json
import os
import random
import re
import shutil
import subprocess
import sys
import threading
import time
import webbrowser
from pathlib import Path

# v2.10：独立助手必须先于 GUI、配置和单实例初始化，避免激活旧窗口。
if __name__ == "__main__" and len(sys.argv) == 3 and sys.argv[1] == "--update-helper":
    from updater import run_helper
    raise SystemExit(run_helper(sys.argv[2]))

from update_runtime import UpdateRuntime
from updater import UpdateError, pe_version, write_health
import term_snapshot  # v2.22 终端快照：持续记录终端输出供回看

import webview  # pywebview：把网页 UI 装载进原生独立窗口
from window_chrome import NativeChrome
from aiohttp import web, WSMsgType
from remote_decoder import RemoteDecoder, EncryptedTokenStore

# 体验构建仅将此常量设为 True；正式运行的配置、端口与更新行为不变。
UI_PREVIEW = False
if UI_PREVIEW:
    # 必须早于 utils/配置模块导入，连日志与 WebView2 数据也与正式版隔离。
    _preview_base = Path(os.environ.get("APPDATA") or Path.home()) / "NAS-SSH-Client-UI-Preview"
    _preview_base.mkdir(parents=True, exist_ok=True)
    os.environ["APPDATA"] = str(_preview_base / "Roaming")
    os.environ["LOCALAPPDATA"] = str(_preview_base / "Local")
    os.environ["WEBVIEW2_USER_DATA_FOLDER"] = str(_preview_base / "WebView2")

from ssh_core import (
    SessionManager,
    parse_connection,
    probe,
)

# ---- 集中声明 Win32 API 原型（64 位安全） ----
# 不声明 argtypes/restype 时，ctypes 默认 HWND(64 位指针) 会被当作 32 位 c_int 截断，
# 导致 SetWindowLongW/SetWindowPos 操作非法句柄 → 原生 access violation → 进程崩溃。
# HWND 一律用 c_void_p（随平台为 8 字节），LONG 用 c_long，BOOL 用 c_int。
try:
    _u32 = ctypes.windll.user32
    _k32 = ctypes.windll.kernel32
    _HWND = ctypes.c_void_p
    _LONG = ctypes.c_long
    _BOOL = ctypes.c_int
    _DWORD = ctypes.wintypes.DWORD

    _ENUM_WINDOWS_PROC = ctypes.WINFUNCTYPE(_BOOL, _HWND, ctypes.c_ssize_t)
    _u32.EnumWindows.argtypes = [_ENUM_WINDOWS_PROC, ctypes.c_ssize_t]
    _u32.EnumWindows.restype = _BOOL

    _u32.GetWindowThreadProcessId.argtypes = [_HWND, ctypes.POINTER(_DWORD)]
    _u32.GetWindowThreadProcessId.restype = _DWORD

    _u32.GetWindowTextW.argtypes = [_HWND, ctypes.wintypes.LPWSTR, ctypes.c_int]
    _u32.GetWindowTextW.restype = ctypes.c_int

    _u32.GetClassNameW.argtypes = [_HWND, ctypes.wintypes.LPWSTR, ctypes.c_int]
    _u32.GetClassNameW.restype = ctypes.c_int

    _u32.GetAncestor.argtypes = [_HWND, ctypes.wintypes.UINT]
    _u32.GetAncestor.restype = _HWND

    _u32.IsWindow.argtypes = [_HWND]
    _u32.IsWindow.restype = _BOOL

    _u32.GetWindowRect.argtypes = [_HWND, ctypes.c_void_p]
    _u32.GetWindowRect.restype = _BOOL

    _u32.SetWindowLongW.argtypes = [_HWND, _LONG, _LONG]
    _u32.SetWindowLongW.restype = _LONG

    _u32.GetWindowLongW.argtypes = [_HWND, _LONG]
    _u32.GetWindowLongW.restype = _LONG

    _u32.SetWindowPos.argtypes = [
        _HWND, _HWND, _LONG, _LONG, _LONG, _LONG, ctypes.wintypes.UINT,
    ]
    _u32.SetWindowPos.restype = _BOOL

    _u32.IsZoomed.argtypes = [_HWND]
    _u32.IsZoomed.restype = _BOOL

    _u32.ShowWindow.argtypes = [_HWND, ctypes.c_int]
    _u32.ShowWindow.restype = _BOOL

    _u32.SetForegroundWindow.argtypes = [_HWND]
    _u32.SetForegroundWindow.restype = _BOOL

    _u32.GetDpiForSystem.argtypes = []
    _u32.GetDpiForSystem.restype = ctypes.c_uint

    _u32.MonitorFromWindow.argtypes = [_HWND, _DWORD]
    _u32.MonitorFromWindow.restype = _HWND

    _u32.GetMonitorInfoW.argtypes = [_HWND, ctypes.c_void_p]
    _u32.GetMonitorInfoW.restype = _BOOL

    _k32.CreateMutexW.argtypes = [ctypes.c_void_p, _BOOL, ctypes.c_wchar_p]
    _k32.CreateMutexW.restype = _HWND

    _k32.GetLastError.argtypes = []
    _k32.GetLastError.restype = ctypes.c_uint

    _k32.OpenProcess.argtypes = [_DWORD, _BOOL, _DWORD]
    _k32.OpenProcess.restype = ctypes.wintypes.HANDLE

    _k32.QueryFullProcessImageNameW.argtypes = [
        ctypes.wintypes.HANDLE, _DWORD, ctypes.wintypes.LPWSTR, ctypes.POINTER(_DWORD),
    ]
    _k32.QueryFullProcessImageNameW.restype = _BOOL

    _k32.CloseHandle.argtypes = [ctypes.wintypes.HANDLE]
    _k32.CloseHandle.restype = _BOOL
except Exception:  # noqa: BLE001
    # 非 Windows 平台或声明失败时不致命，仅最大化相关功能不可用
    pass

BASE_DIR = Path(getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__))))
PUBLIC_DIR = BASE_DIR / "public"

# 保存连接和日志共用产品目录；旧安装沿用原目录，不搬动或重加密用户数据。
def _app_data_dir() -> Path:
    from utils import app_data_dir
    return app_data_dir(os.environ)


SAVED_CONN_FILE = _app_data_dir() / "saved_connections.json"
THEME_FILE = _app_data_dir() / "theme.json"
SETTINGS_FILE = _app_data_dir() / "settings.json"

# v2.22 终端快照存储根目录
SNAP_ROOT = _app_data_dir() / term_snapshot.SNAP_DIRNAME
_snap_last_cleanup = [0.0]  # 清理节流：至少间隔 10 分钟


def _snap_cleanup_throttled() -> None:
    now = time.time()
    if now - _snap_last_cleanup[0] < 600:
        return
    _snap_last_cleanup[0] = now
    try:
        term_snapshot.cleanup(SNAP_ROOT)
    except Exception:  # noqa: BLE001
        pass


async def _finalize_recorder(rec: "term_snapshot.Recorder", stdout) -> None:
    """读取已关闭的原 shell 缓冲；不访问 session.stdout，以免读到重连后的新流。"""
    try:
        if stdout is not None:
            deadline = time.monotonic() + 1.0
            while time.monotonic() < deadline and not rec.overflowed:
                try:
                    data = await asyncio.wait_for(stdout.read(8192), timeout=0.1)
                except asyncio.TimeoutError:
                    break
                except Exception:  # noqa: BLE001
                    break
                if not data:
                    break
                if isinstance(data, str):
                    data = data.encode("utf-8", "replace")
                rec.write(data)
    except Exception:  # noqa: BLE001
        pass

# UI 状态默认值：窗口尺寸、界面百分比、已保存连接高度比例、终端缓冲行数。
# 这些值在启动时读取并注入前端；用户调整后增量持久化到 settings.json。
_SETTINGS_DEFAULTS = {
    "window": {"w": 1180, "h": 760, "maximized": False},
    "ui_pct": {"sidebar": 22, "sftp": 32, "font": 108},
    "saved_ratio": 40,
    "scrollback": 5000,
    "auto_update_check": True,
}


def _deep_merge(base: dict, patch: dict) -> dict:
    """递归合并：patch 中的子字典与 base 对应子字典合并，其余字段覆盖。"""
    out = dict(base)
    for k, v in (patch or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def _load_settings() -> dict:
    """读取上次保存的 UI 状态（窗口尺寸 / 布局 / 缓冲行数等）。"""
    try:
        with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return _deep_merge(_SETTINGS_DEFAULTS, data)
    except Exception:  # noqa: BLE001
        return {k: (dict(v) if isinstance(v, dict) else v) for k, v in _SETTINGS_DEFAULTS.items()}


def _flush_settings() -> None:
    try:
        SETTINGS_FILE.parent.mkdir(parents=True, exist_ok=True)
        with open(SETTINGS_FILE, "w", encoding="utf-8") as f:
            json.dump(SETTINGS, f)
    except Exception:  # noqa: BLE001
        pass


# 全局 UI 状态，启动时加载；增量保存（前端每次调整都 merge 进来）
SETTINGS = _load_settings()
if UI_PREVIEW:
    # 本地体验版不能进入正式更新链路，不读取或覆盖正式连接列表。
    SETTINGS["auto_update_check"] = False

# 写盘节流：拖拽窗口 / 拉条时高频触发，统一 0.4s 后落盘一次，避免频繁写文件
_save_timer: "threading.Timer | None" = None
_save_lock = threading.Lock()


def _schedule_save_settings() -> None:
    global _save_timer
    with _save_lock:
        if _save_timer is not None:
            _save_timer.cancel()
        _save_timer = threading.Timer(0.4, _flush_settings)
        _save_timer.daemon = True
        _save_timer.start()


def _persist_ui_state(state: dict) -> None:
    """增量持久化前端传来的 UI 状态（部分字段即可）。"""
    global SETTINGS
    try:
        SETTINGS = _deep_merge(SETTINGS, state or {})
        if _update_runtime is not None:
            _update_runtime.settings = SETTINGS
        _schedule_save_settings()
    except Exception:  # noqa: BLE001
        pass

manager = SessionManager()
_update_runtime: UpdateRuntime | None = None
# 服务监听端口：14222-14333 之间随机。
# 每次启动把整个区间随机排序后依次尝试，规避固定低端口（3000-3004）被
# 占用或被 Windows 保留端口范围/安全策略拦截（winerror 10013）的问题。
PORT_RANGE = range(15222, 15334) if UI_PREVIEW else range(14222, 14334)
PORTS = list(PORT_RANGE)
random.shuffle(PORTS)

# 上次成功绑定的端口持久化：再次启动时优先探测/复用该端口，
# 单实例 HTTP 检测只探测它一个（全区间 HTTP 探测在部分安全软件环境下
# 每个未监听端口都会吃满超时，112 个端口会把冷启动拖慢到 ~45 秒）。
_USED_PORT_FILE = _app_data_dir() / "used_port.json"


def _load_used_port() -> int | None:
    try:
        p = int(json.loads(_USED_PORT_FILE.read_text(encoding="utf-8")).get("port", 0))
        return p if p in PORT_RANGE else None
    except Exception:  # noqa: BLE001
        return None


def _save_used_port(port: int) -> None:
    try:
        _USED_PORT_FILE.write_text(json.dumps({"port": int(port)}), encoding="utf-8")
    except Exception:  # noqa: BLE001
        pass


_used_port = _load_used_port()
if _used_port is not None:
    PORTS = [_used_port] + [p for p in PORTS if p != _used_port]
# 单实例 HTTP 探测端口清单：只探上次端口（互斥体机制仍完整兜底单实例）
PROBE_PORTS = PORTS[:1]

# 上传任务按会话、连接代次和上传 ID 校验归属。
UPLOADS = {}

from utils import boot_log, BOOT_LOG, read_clipboard, write_clipboard, encrypt_secret, decrypt_secret  # noqa: E402


def _disable_input_history(window):
    """Turn off WebView2 form history for every client window, keeping login cookies."""
    if sys.platform != 'win32':
        return
    try:
        from System import Action
        form = window.native

        def configure():
            if form is None or form.IsDisposed:
                return
            settings = form.browser.webview.CoreWebView2.Settings
            settings.IsGeneralAutofillEnabled = False
            settings.IsPasswordAutosaveEnabled = False
            boot_log('输入历史建议已关闭：' + json.dumps({
                'general_autofill': bool(settings.IsGeneralAutofillEnabled),
                'password_autosave': bool(settings.IsPasswordAutosaveEnabled)}))

        if form.InvokeRequired:
            form.Invoke(Action(configure))
        else:
            configure()
    except Exception as exc:
        boot_log(f'原生输入历史设置不可用，沿用页面禁用设置：{exc}')


def _create_client_window(*args, **kwargs):
    window = webview.create_window(*args, **kwargs)
    if window is not None:
        window.events.before_load += _disable_input_history
    return window


remote_decoder = RemoteDecoder(_create_client_window, EncryptedTokenStore(
    _app_data_dir() / "remote_decoder_auth.json", encrypt_secret, decrypt_secret))
import record_archive  # After preview data-directory redirection and utils initialization.
import shutdown_archive
import background_tasks


# ---------------------------------------------------------------------------
# 辅助
# ---------------------------------------------------------------------------
def alert(title: str, message: str) -> None:
    """启动失败时给用户的弹窗提示（仅 Windows 有界面时使用）。"""
    try:
        ctypes.windll.user32.MessageBoxW(0, message, title, 0x10)  # MB_ICONERROR
    except Exception:  # noqa: BLE001
        print(f"[ALERT] {title}: {message}", file=sys.stderr)


def _prepare_window_renderer():
    """Win10 缺运行库时 pywebview 仍可能返回 MSHTML；创建窗口前核验实际内核。"""
    if sys.platform != "win32":
        return None
    from webview.guilib import initialize

    engine = initialize("edgechromium")
    renderer = getattr(engine, "renderer", "unknown")
    boot_log(f"窗口渲染内核：{renderer}")
    if renderer != "edgechromium":
        raise RuntimeError("未能启用 Microsoft Edge WebView2，已阻止使用不兼容的旧版 IE 内核")
    return "edgechromium"


def _open_compatible_browser(url):
    """临时浏览器模式优先 Edge/Chrome，避免 Win10 默认浏览器仍是 IE。"""
    if sys.platform == "win32":
        import subprocess

        roots = [os.environ.get(name) for name in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA")]
        for vendor, executable in (("Microsoft/Edge", "msedge.exe"), ("Google/Chrome", "chrome.exe")):
            for root in roots:
                if not root:
                    continue
                path = Path(root) / vendor / "Application" / executable
                if not path.is_file():
                    continue
                try:
                    subprocess.Popen([str(path), "--new-window", url])
                    boot_log(f"临时浏览器模式：{executable}")
                    return True
                except OSError:
                    continue
    return webbrowser.open(url)


def _log_renderer_diagnostics(*_):
    """记录渲染环境，排查客户机器时可区分旧运行库、DPI 和样式能力。"""
    try:
        info = webview.windows[0].evaluate_js("""(function () {
          var supports = function (property, value) {
            return !!(window.CSS && CSS.supports && CSS.supports(property, value));
          };
          return {userAgent: navigator.userAgent, devicePixelRatio: window.devicePixelRatio || 1,
            viewport: [window.innerWidth, window.innerHeight],
            colorMix: supports('color', 'color-mix(in srgb, red, blue)'),
            containerQueries: supports('container-type', 'inline-size')};
        })()""")
        boot_log("渲染环境：" + json.dumps(info, ensure_ascii=False))
    except Exception as exc:
        boot_log(f"渲染环境诊断不可用：{exc}")


# ---------------------------------------------------------------------------
# 单实例与窗口激活
# ---------------------------------------------------------------------------
# 保留跨版本单实例标识，避免旧版与新版同时写入同一份配置。
APP_MUTEX_NAME = "NAS-SSH-Client-UGREEN-UI-Preview" if UI_PREVIEW else "NAS-SSH-Client-UGREEN"
WINDOW_TITLE = "NAS-SSH-Client · UI 体验版 v2.40" if UI_PREVIEW else "NAS-SSH-Client"
ERROR_ALREADY_EXISTS = 183
SW_RESTORE = 9

# 缓存每次使用仍须核验归属，防止 HWND 销毁后被其他进程复用。
_HWND_CACHE = None


def _client_window_pid(hwnd, title: str) -> int | None:
    """只接受精确标题的无属主顶级 WinForms 主窗，排除 Shell/代理与子窗口。"""
    try:
        user32 = ctypes.windll.user32
        if not hwnd or not user32.IsWindow(hwnd):
            return None
        if user32.GetAncestor(hwnd, 2) != hwnd:  # GA_ROOT
            return None
        if user32.GetAncestor(hwnd, 3) != hwnd:  # GA_ROOTOWNER，排除所属对话框
            return None
        if user32.GetWindowLongW(hwnd, -16) & 0x40000000:  # WS_CHILD
            return None
        class_name = ctypes.create_unicode_buffer(256)
        if not user32.GetClassNameW(hwnd, class_name, len(class_name)):
            return None
        # 白名单同时排除 Windows.Internal.Shell.TabProxyWindow 等同名窗口。
        if not class_name.value.startswith("WindowsForms10.Window."):
            return None
        window_title = ctypes.create_unicode_buffer(len(title) + 2)
        if user32.GetWindowTextW(hwnd, window_title, len(window_title)) != len(title):
            return None
        if window_title.value != title:
            return None
        process_id = ctypes.wintypes.DWORD()
        if not user32.GetWindowThreadProcessId(hwnd, ctypes.byref(process_id)):
            return None
        return process_id.value or None
    except Exception:  # noqa: BLE001
        return None


def _process_image_path(process_id: int) -> str | None:
    """只读查询真实进程映像；无权限或进程已退出时拒绝匹配。"""
    handle = None
    try:
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x1000, False, process_id)  # QUERY_LIMITED_INFORMATION
        if not handle:
            return None
        image = ctypes.create_unicode_buffer(32768)
        size = ctypes.wintypes.DWORD(len(image))
        if not kernel32.QueryFullProcessImageNameW(handle, 0, image, ctypes.byref(size)):
            return None
        return image.value or None
    except Exception:  # noqa: BLE001
        return None
    finally:
        if handle:
            ctypes.windll.kernel32.CloseHandle(handle)


def _find_client_window(title: str, process_id: int | None) -> int | None:
    """枚举并验证主窗；指定 PID 用于本窗，None 用于同路径映像的旧实例。"""
    try:
        matches = []
        failed = False
        expected_image = os.path.normcase(os.path.realpath(sys.executable))

        def _visit(hwnd, _lparam):
            nonlocal failed
            try:
                pid = _client_window_pid(hwnd, title)
                if pid is None:
                    return True
                if process_id is not None:
                    if pid != process_id:
                        return True
                else:
                    image = _process_image_path(pid)
                    if not image or os.path.normcase(os.path.realpath(image)) != expected_image:
                        return True
                if _client_window_pid(hwnd, title) == pid:
                    matches.append(hwnd)
            except Exception:  # noqa: BLE001
                failed = True
            return True

        callback = _ENUM_WINDOWS_PROC(_visit)
        if not ctypes.windll.user32.EnumWindows(callback, 0) or failed:
            return None
        # 候选不唯一时不猜测，也不按标题回退到未验证的句柄。
        return matches[0] if len(matches) == 1 else None
    except Exception:  # noqa: BLE001
        return None


def _get_main_hwnd():
    """缓存、native 和枚举均只接受当前进程的顶级主窗，不要求可见。"""
    global _HWND_CACHE
    try:
        process_id = os.getpid()
        if _HWND_CACHE and _client_window_pid(_HWND_CACHE, WINDOW_TITLE) == process_id:
            return _HWND_CACHE
        _HWND_CACHE = None
        try:
            native = webview.windows[0].native
            # 不读取尚未创建的 Handle，避免跨线程触发 WinForms 创建窗口。
            if native is not None and native.IsHandleCreated:
                hwnd = native.Handle.ToInt64()
                if _client_window_pid(hwnd, WINDOW_TITLE) == process_id:
                    _HWND_CACHE = hwnd
                    return hwnd
        except Exception:  # noqa: BLE001
            pass
        hwnd = _find_client_window(WINDOW_TITLE, process_id)
        if hwnd and _client_window_pid(hwnd, WINDOW_TITLE) == process_id:
            _HWND_CACHE = hwnd
        return _HWND_CACHE
    except Exception:  # noqa: BLE001
        _HWND_CACHE = None
        return None


def _dpi_scale() -> float:
    """取主窗口 DPI 缩放比（逻辑像素 → 物理像素）。默认 1.0。"""
    try:
        user32 = ctypes.windll.user32
        if hasattr(user32, "GetDpiForSystem"):
            dpi = user32.GetDpiForSystem()
            if dpi:
                return dpi / 96.0
        return 1.0
    except Exception:  # noqa: BLE001
        return 1.0


# ---- 自绘标题栏的原生窗口控制；初始化失败时保留工作区几何兼容路径 ----
# 原生模式由 NativeChrome 管理系统窗口状态与还原位置。
# 以下旧几何路径保留自己的最大化标记，不用它推断原生状态。
_SW_MAXIMIZE = 0x10000  # 旧变量名；实际为 WS_MAXIMIZEBOX，仅供兼容路径使用。
_NORMAL_GEOMETRY = None  # 进入最大化前保存的普通窗口几何 {"x","y","w","h"}
_GEOMETRY_GUARD_LOCK = threading.Lock()
_GEOMETRY_GUARD_STOP = None
_NATIVE_CHROME = None
# 我们用 Win32 SetWindowPos 实现的「工作区最大化」态的**真相源**。
# 不能用 WS_MAXIMIZE 风格位判定：WinForms 的 on_resize 会因该风格位反推
# WindowState=Maximized 并触发 events.maximized，污染 _NORMAL_GEOMETRY 与 settings。
# 这里直接用 SETTINGS 里持久化的 window.maximized 字段作为真相源（1407 已存在的全局 dict），
# 只由我们的主动最大化/还原逻辑改写，不受 WinForms 事件污染。
# 注意：SETTINGS 是 1407 原始 main 已经定义并维护的全局 dict，无需新增全局变量。


def _get_window_style(hwnd) -> int:
    GWL_STYLE = -16
    return ctypes.windll.user32.GetWindowLongW(int(hwnd), GWL_STYLE)


def _is_workarea_maximized() -> bool:
    """查询原生窗口的最大化状态，包括尚在 UI 队列中的切换请求。

    原生控制器未启用时，继续使用兼容路径维护的 SETTINGS 最大化标记，
    避免 WinForms 的异步 resize 事件污染几何模拟状态。
    """
    try:
        if _NATIVE_CHROME is not None and _NATIVE_CHROME.enabled:
            return _NATIVE_CHROME.maximized
        return bool(SETTINGS.get("window", {}).get("maximized", False))
    except Exception:  # noqa: BLE001
        return False


def _apply_geometry(hwnd_i, x, y, w, h, frame_changed: bool = False) -> None:
    """用 SetWindowPos 把窗口钉到指定几何。"""
    SWP_NOZORDER = 0x4
    SWP_NOACTIVATE = 0x10
    SWP_NOSENDCHANGING = 0x400
    SWP_FRAMECHANGED = 0x20
    flags = SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOSENDCHANGING
    if frame_changed:
        flags |= SWP_FRAMECHANGED
    ctypes.windll.user32.SetWindowPos(hwnd_i, 0, x, y, w, h, flags)


def _cancel_geometry_guard() -> None:
    """A new window action supersedes every pending position correction."""
    global _GEOMETRY_GUARD_STOP
    with _GEOMETRY_GUARD_LOCK:
        if _GEOMETRY_GUARD_STOP is not None:
            _GEOMETRY_GUARD_STOP.set()
            _GEOMETRY_GUARD_STOP = None


def _spawn_geometry_guard(hwnd_i, x, y, w, h, target_mon) -> None:
    """后台复核守卫：多屏下最大化/还原时，样式位变化会触发 WinForms/系统异步
    把无边框窗口按默认落点（主屏）重新摆放，与我们的 SetWindowPos 形成时序竞争，
    表现为「在扩展屏点全屏，窗口随机先跳到主屏」。此守卫在随后 ~0.7s 内若发现
    窗口漂出目标显示器（或几何明显不符），自动钉回目标几何。
    新的最大化、还原、拖动、缩放或最小化会取消旧守卫，避免旧目标与新操作打架。
    后台线程执行，不阻塞 UI / JS API；窗口处于最小化时跳过。"""
    global _GEOMETRY_GUARD_STOP
    stopped = threading.Event()
    with _GEOMETRY_GUARD_LOCK:
        if _GEOMETRY_GUARD_STOP is not None:
            _GEOMETRY_GUARD_STOP.set()
        _GEOMETRY_GUARD_STOP = stopped

    def _run():
        global _GEOMETRY_GUARD_STOP
        try:
            user32 = ctypes.windll.user32
            for delay in (0.12, 0.18, 0.35):
                if stopped.wait(delay):
                    return
                if user32.IsIconic(hwnd_i):
                    return
                mon_now = user32.MonitorFromWindow(hwnd_i, 0x2)  # MONITOR_DEFAULTTONEAREST
                if target_mon and mon_now != target_mon:
                    if stopped.is_set():
                        return
                    _apply_geometry(hwnd_i, x, y, w, h, frame_changed=True)
                    continue
                r = ctypes.wintypes.RECT()
                user32.GetWindowRect(hwnd_i, ctypes.byref(r))
                if (abs(r.left - x) > 6 or abs(r.top - y) > 6
                        or abs((r.right - r.left) - w) > 6
                        or abs((r.bottom - r.top) - h) > 6):
                    if stopped.is_set():
                        return
                    _apply_geometry(hwnd_i, x, y, w, h)
        except Exception:  # noqa: BLE001
            pass
        finally:
            with _GEOMETRY_GUARD_LOCK:
                if _GEOMETRY_GUARD_STOP is stopped:
                    _GEOMETRY_GUARD_STOP = None
    threading.Thread(target=_run, daemon=True).start()


def _maximize_to_workarea() -> None:
    """把 frameless 窗口设为「当前显示器工作区」(排除任务栏)，实现普通最大化效果。"""
    global _NORMAL_GEOMETRY
    try:
        _cancel_geometry_guard()
        if _NATIVE_CHROME is not None and _NATIVE_CHROME.show(3):
            return
        hwnd = _get_main_hwnd()
        if not hwnd:
            return
        hwnd_i = int(hwnd)
        # 进入最大化前，保存当前普通几何，供还原使用。
        # v1.68 修复：只要当前处于普通态就**重新抓取**（旧逻辑仅首次记录、之后永不更新，
        # 导致把窗口拖到副屏后最大化，还原却回到首次记录的主屏坐标）。
        # 已处于最大化态时不重抓：避免 WinForms on_resize 因 WS_MAXIMIZE
        # 风格位误报 maximized 事件、任何路径把"最大化几何"错当成"普通几何"覆盖进来。
        if _NORMAL_GEOMETRY is None or not _is_workarea_maximized():
            rect = ctypes.wintypes.RECT()
            ctypes.windll.user32.GetWindowRect(hwnd_i, ctypes.byref(rect))
            _NORMAL_GEOMETRY = {
                "x": int(rect.left),
                "y": int(rect.top),
                "w": int(rect.right - rect.left),
                "h": int(rect.bottom - rect.top),
            }
        # 取当前窗口所在显示器的工作区（rcWork，已排除任务栏）
        MONITOR_DEFAULTTONEAREST = 0x2
        user32 = ctypes.windll.user32
        # 声明参数/返回类型，避免 ctypes 默认把指针当 c_int 导致崩溃
        user32.MonitorFromWindow.argtypes = [ctypes.wintypes.HWND, ctypes.wintypes.DWORD]
        user32.MonitorFromWindow.restype = ctypes.wintypes.HANDLE
        user32.GetMonitorInfoW.argtypes = [ctypes.wintypes.HANDLE, ctypes.c_void_p]
        user32.GetMonitorInfoW.restype = ctypes.wintypes.BOOL

        mon = user32.MonitorFromWindow(hwnd_i, MONITOR_DEFAULTTONEAREST)

        class MONITORINFO(ctypes.Structure):
            _fields_ = [
                ("cbSize", ctypes.wintypes.DWORD),
                ("rcMonitor", ctypes.wintypes.RECT),
                ("rcWork", ctypes.wintypes.RECT),
                ("dwFlags", ctypes.wintypes.DWORD),
            ]

        mi = MONITORINFO()
        mi.cbSize = ctypes.sizeof(MONITORINFO)
        if not user32.GetMonitorInfoW(mon, ctypes.byref(mi)):
            return
        wk = mi.rcWork
        # 偶数对齐避免亚像素抖动
        x = int(round(wk.left / 2.0)) * 2
        y = int(round(wk.top / 2.0)) * 2
        w = max(2, int(round((wk.right - wk.left) / 2.0)) * 2)
        h = max(2, int(round((wk.bottom - wk.top) / 2.0)) * 2)
        # 多屏修复：先把窗口摆到目标显示器工作区，再置 WS_MAXIMIZE 样式位，
        # 最后带 SWP_FRAMECHANGED 复贴一次几何。
        # 旧顺序（先样式位后几何）下，样式位变化触发 WinForms/系统异步把无边框
        # 窗口按默认落点（主屏）重新摆放，与我们的 SetWindowPos 竞争，导致扩展屏
        # 上点全屏随机跳主屏。之后由 _spawn_geometry_guard 后台复核兜底。
        SWP_FRAMECHANGED = 0x20
        GWL_STYLE = -16
        _apply_geometry(hwnd_i, x, y, w, h)
        ctypes.windll.user32.SetWindowLongW(hwnd_i, GWL_STYLE, _get_window_style(hwnd) | _SW_MAXIMIZE)
        _apply_geometry(hwnd_i, x, y, w, h, frame_changed=True)
        _spawn_geometry_guard(hwnd_i, x, y, w, h, mon)
        _persist_ui_state({"window": {"maximized": True}})
        _notify_max_state(True)
    except Exception:  # noqa: BLE001
        pass


def _restore_normal_geometry() -> None:
    """从「工作区最大化」还原到之前的普通几何（没有则回到默认居中）。"""
    global _NORMAL_GEOMETRY
    try:
        _cancel_geometry_guard()
        if _NATIVE_CHROME is not None and _NATIVE_CHROME.show(9):
            return
        hwnd = _get_main_hwnd()
        if not hwnd:
            return
        hwnd_i = int(hwnd)
        GWL_STYLE = -16
        SWP_NOZORDER = 0x4
        SWP_NOACTIVATE = 0x10
        SWP_NOSENDCHANGING = 0x400
        # 清掉 WS_MAXIMIZE 风格位
        ctypes.windll.user32.SetWindowLongW(hwnd_i, GWL_STYLE, _get_window_style(hwnd) & ~_SW_MAXIMIZE)
        geom = _NORMAL_GEOMETRY
        if not geom:
            # 没记录过普通几何，回到默认尺寸（1180x760 居中由 pywebview 初始值处理，这里给个合理默认）
            geom = {"x": 100, "y": 100, "w": 1180, "h": 760}
        x = int(round(geom["x"] / 2.0)) * 2
        y = int(round(geom["y"] / 2.0)) * 2
        w = max(2, int(round(geom["w"] / 2.0)) * 2)
        h = max(2, int(round(geom["h"] / 2.0)) * 2)
        _apply_geometry(hwnd_i, x, y, w, h)
        # 清样式位同样可能触发异步重摆：以还原目标几何所在显示器为锚点复核
        try:
            user32 = ctypes.windll.user32
            user32.MonitorFromRect.argtypes = [ctypes.c_void_p, ctypes.wintypes.DWORD]
            user32.MonitorFromRect.restype = ctypes.wintypes.HANDLE
            tgt = ctypes.wintypes.RECT(x, y, x + w, y + h)
            mon = user32.MonitorFromRect(ctypes.byref(tgt), 0x2)
            _spawn_geometry_guard(hwnd_i, x, y, w, h, mon)
        except Exception:  # noqa: BLE001
            pass
        _persist_ui_state({"window": {"maximized": False}})
        _notify_max_state(False)
    except Exception:  # noqa: BLE001
        pass


def _restore_for_drag() -> dict | None:
    """最大化态下开始拖动标题栏 → 还原为普通窗口并按光标锚定（Windows 惯例，v1.86）。

    行为对齐系统标题栏拖动：光标在最大化窗口上的相对水平位置，映射到还原后
    窗口的同比例位置；光标距窗口顶边的偏移保持不变（标题栏始终跟手）。
    光标坐标用 GetCursorPos 取物理像素，不信任前端 screenX（DPI 缩放下是逻辑像素，
    与 GetWindowRect 的物理坐标系不一致）。

    返回还原后的几何 {"x","y","w","h"}（物理像素）；非最大化态返回 None。
    注意：与 _restore_normal_geometry 不同，这里**不启动** _spawn_geometry_guard——
    拖动期间守卫会把窗口钉回本次还原的旧几何，与每帧 SetWindowPos 的拖动循环打架；
    WinForms 异步重摆的漂移由拖动循环的下一帧 SetWindowPos 自然覆盖。
    """
    global _NORMAL_GEOMETRY
    try:
        _cancel_geometry_guard()
        if not _is_workarea_maximized():
            return None
        hwnd = _get_main_hwnd()
        if not hwnd:
            return None
        hwnd_i = int(hwnd)
        pt = ctypes.wintypes.POINT()
        if not ctypes.windll.user32.GetCursorPos(ctypes.byref(pt)):
            return None
        cx, cy = int(pt.x), int(pt.y)
        rect = ctypes.wintypes.RECT()
        if not ctypes.windll.user32.GetWindowRect(hwnd_i, ctypes.byref(rect)):
            return None
        max_w = max(1, int(rect.right - rect.left))
        fx = min(1.0, max(0.0, (cx - rect.left) / float(max_w)))
        rel_top = max(0, cy - int(rect.top))
        geom = (_NATIVE_CHROME.normal if _NATIVE_CHROME is not None and _NATIVE_CHROME.enabled else None) or _NORMAL_GEOMETRY or {"x": 100, "y": 100, "w": 1180, "h": 760}
        w = max(2, int(round(geom["w"] / 2.0)) * 2)
        h = max(2, int(round(geom["h"] / 2.0)) * 2)
        x = int(round((cx - fx * w) / 2.0)) * 2
        y = int(round((cy - rel_top) / 2.0)) * 2
        GWL_STYLE = -16
        # 清掉 WS_MAXIMIZE 风格位 + 摆到锚定几何（与 _restore_normal_geometry 同序）
        if _NATIVE_CHROME is not None and _NATIVE_CHROME.enabled:
            ctypes.windll.user32.ShowWindow(hwnd_i, SW_RESTORE)
        else:
            ctypes.windll.user32.SetWindowLongW(hwnd_i, GWL_STYLE, _get_window_style(hwnd) & ~_SW_MAXIMIZE)
        _apply_geometry(hwnd_i, x, y, w, h)
        _persist_ui_state({"window": {"maximized": False}})
        # 此处也运行于 WinForms UI 回调；同步 evaluate_js 会等待同一线程。
        _notify_max_state(False)
        return {"x": int(x), "y": int(y), "w": int(w), "h": int(h)}
    except Exception:  # noqa: BLE001
        return None



def _create_singleton_mutex(name: str) -> int | None:
    """创建全局互斥体。返回句柄；若已存在返回 None（说明已有实例运行/启动中）。"""
    kernel32 = ctypes.windll.kernel32
    mutex = kernel32.CreateMutexW(None, False, name)
    if not mutex:
        return None
    if kernel32.GetLastError() == ERROR_ALREADY_EXISTS:
        kernel32.CloseHandle(mutex)
        return None
    return mutex


def _close_handle(handle: int | None) -> None:
    if handle:
        ctypes.windll.kernel32.CloseHandle(handle)


def _activate_existing_window(title: str, max_wait: float = 5.0) -> bool:
    """跨进程激活同路径程序的主窗；等待旧实例创建窗口，不信任同名标题。"""
    user32 = ctypes.windll.user32
    deadline = time.time() + max_wait
    while time.time() < deadline:
        hwnd = _find_client_window(title, None)
        if hwnd:
            pid = _client_window_pid(hwnd, title)
            image = _process_image_path(pid) if pid is not None else None
            if (image and os.path.normcase(os.path.realpath(image))
                    == os.path.normcase(os.path.realpath(sys.executable))
                    and _client_window_pid(hwnd, title) == pid):
                user32.ShowWindow(hwnd, SW_RESTORE)
                user32.SetForegroundWindow(hwnd)
                return True
        time.sleep(0.2)
    return False


def _find_existing_instance_url(ports: list[int], timeout: float = 1.5) -> str | None:
    """
    通过 HTTP health 接口检测是否已有实例在运行。
    比互斥体更可靠：能发现"服务已启动但窗口还没出来"或"窗口已关但服务仍在"的情况。
    """
    import urllib.request

    for port in ports:
        url = f"http://127.0.0.1:{port}/api/health"
        try:
            req = urllib.request.Request(url, method="GET")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if resp.status == 200:
                    return f"http://127.0.0.1:{port}/"
        except Exception:  # noqa: BLE001
            continue
    return None


# 与前端下拉、CSS 和终端调色板保持一致；旧主题不再作为可选皮肤。
_THEME_NAMES = {"light", "dark", "carbonfox", "kanagawa", "rosepine", "edge", "obsidian", "porcelain", "linen", "mist", "sage"}
_THEME_MIGRATION = {
    "catppuccin": "carbonfox", "dracula": "carbonfox", "nord": "carbonfox",
    "tokyonight": "carbonfox", "teal": "carbonfox",
    "mint": "porcelain", "everforest": "porcelain", "solarized": "porcelain",
}


def _load_theme() -> str:
    """读取上次保存的主题名（用于启动时注入前端 data-theme）。

    兼容旧格式：theme.json 早期存 {"dark": bool}，迁移为 {"name": str}。
    """
    try:
        with open(THEME_FILE, "r", encoding="utf-8") as f:
            d = json.load(f)
        name = d.get("name")
        if isinstance(name, str):
            name = _THEME_MIGRATION.get(name, name)
            return name if name in _THEME_NAMES else "dark"
        if "dark" in d:
            return "dark" if d.get("dark") else "light"
        return "carbonfox"
    except Exception:  # noqa: BLE001
        return "carbonfox"


def _save_theme_name(name: str) -> None:
    """持久化主题名，下次启动时由 index 路由注入前端。"""
    try:
        THEME_FILE.parent.mkdir(parents=True, exist_ok=True)
        with open(THEME_FILE, "w", encoding="utf-8") as f:
            json.dump({"name": name}, f)
    except Exception:  # noqa: BLE001
        pass


class WindowApi:
    """暴露给前端 JS 的窗口控制 / 主题同步 API（frameless 无边框自定义标题栏）。"""

    def set_theme(self, theme) -> None:
        """前端切换主题后调用：持久化主题名（v1.75 支持多套皮肤）。

        兼容旧前端传 bool（dark/light）；新前端直接传主题名字符串。
        """
        try:
            if isinstance(theme, bool):
                theme = "dark" if theme else "light"
            theme = str(theme)
            theme = _THEME_MIGRATION.get(theme, theme)
            if theme in _THEME_NAMES:
                _save_theme_name(theme)
        except Exception:  # noqa: BLE001
            pass

    def save_ui_state(self, state: dict) -> None:
        """前端调整界面布局（窗口尺寸 / 百分比 / 缓冲行数 / 已保存连接高度）后调用，增量持久化。"""
        try:
            _persist_ui_state(state)
        except Exception:  # noqa: BLE001
            pass

    def get_platform(self) -> str:
        """让前端判断运行平台，决定是否显示自定义标题栏的窗口控制按钮。"""
        if os.name == "nt":
            return "windows"
        if sys.platform == "darwin":
            return "macos"
        return "linux"

    def window_minimize(self) -> None:
        try:
            _cancel_geometry_guard()
            if _NATIVE_CHROME is not None and _NATIVE_CHROME.show(6):
                return
            webview.windows[0].minimize()
        except Exception:  # noqa: BLE001
            pass

    def window_maximize(self) -> None:
        """普通最大化（保留任务栏，不覆盖全屏），与系统最大化一致。"""
        try:
            _maximize_to_workarea()
        except Exception:  # noqa: BLE001
            pass

    def window_restore(self) -> None:
        """从最大化还原为普通窗口。"""
        try:
            _restore_normal_geometry()
        except Exception:  # noqa: BLE001
            pass

    def window_toggle_maximize(self) -> bool:
        """在「工作区最大化 ↔ 还原」之间切换，返回切换后的最大化状态(True=已最大化)。

        注意：frameless(FormBorderStyle=None) 窗口若使用 WinForms 的
        FormWindowState.Maximized，会全屏覆盖整个屏幕(含任务栏)——这是 WinForms 的固有 bug。
        因此这里**不用** WindowState，而是直接用 Win32 把窗口设为「当前显示器工作区」(rcWork，
        已排除任务栏)，实现系统程序那样「普通最大化 + 保留任务栏」的效果，再点一次则还原。
        """
        try:
            hwnd = _get_main_hwnd()
            if not hwnd:
                return False
            if _is_workarea_maximized():
                _restore_normal_geometry()
                return False
            _maximize_to_workarea()
            return True
        except Exception:  # noqa: BLE001
            return False

    def window_drag_prepare(self) -> dict:
        """标题栏拖动开始时由前端调用（v1.86）。

        最大化态 → 先按 Windows 惯例还原为普通窗口（光标锚定，详见 _restore_for_drag）
        并返回还原后的几何；普通态 → 等价 get_window_geometry()。
        前端拿返回值作为拖动基准，继续走 resize_from_edge("move",...) 的既有拖动循环。
        """
        try:
            g = _restore_for_drag()
            if g:
                return g
        except Exception:  # noqa: BLE001
            pass
        return self.get_window_geometry()

    def confirm_update(self, _message=None) -> bool:
        # 不采用网页传入的提示内容，保证用户确认的是固定的更新断开行为。
        message = ("更新将断开所有 SSH 会话并重启客户端，连接配置和主题会保留。\n"
                   "正在传文件、快照还原/清理或已知 BTRFS 任务时会暂缓更新。\n"
                   "手动终端命令无法追踪，请先确认已安全完成。\n"
                   "更新不会取消或自动重跑 NAS 命令。\n\n是否继续？")
        return ctypes.windll.user32.MessageBoxW(0, message, "确认在线更新", 0x24) == 6

    def window_close(self) -> None:
        try:
            # 自定义关闭按钮先请求确认，避免一次必然会被取消的原生销毁。
            if on_closing():
                webview.windows[0].destroy()
        except Exception:  # noqa: BLE001
            pass

    def confirm_window_close(self, token=None) -> dict:
        """只接受本次后端关闭请求的一次性确认，不能绕过更新提交保护。"""
        return _confirm_window_close(token)

    def cancel_window_close(self, token=None) -> dict:
        """取消关闭仅清除确认请求，不触碰 SSH 会话。"""
        return _cancel_window_close(token)

    def queue_title_drag(self) -> bool:
        """在拥有主窗的 UI 线程进入系统移动循环，HTTP 和 SSH 事件循环立即返回。"""
        try:
            from System import Action
            form = webview.windows[0].native
            hwnd = _get_main_hwnd()
            if not hwnd or form is None or not form.IsHandleCreated or form.Handle.ToInt64() != hwnd:
                return False
            user32 = ctypes.windll.user32

            def begin():
                try:
                    # 请求排队期间可能已松手或切到另一程序。检查真实主键（含左右键互换）。
                    button = 0x02 if user32.GetSystemMetrics(23) else 0x01  # SM_SWAPBUTTON
                    def still_pressed():
                        return (user32.GetForegroundWindow() == hwnd
                                and bool(user32.GetAsyncKeyState(button) & 0x8000))
                    if not still_pressed():
                        return
                    if _NATIVE_CHROME is None or not _NATIVE_CHROME.enabled:
                        _restore_for_drag()
                    else:
                        _cancel_geometry_guard()
                    pt = ctypes.wintypes.POINT()
                    if not user32.GetCursorPos(ctypes.byref(pt)) or not still_pressed():
                        return
                    pos = (pt.x & 0xffff) | ((pt.y & 0xffff) << 16)
                    user32.ReleaseCapture()
                    # 在同一 UI 回调中立即接管，包含负坐标副屏的光标位置。
                    user32.SendMessageW(hwnd, 0x00A1, 2, pos)  # WM_NCLBUTTONDOWN, HTCAPTION
                except Exception as exc:
                    boot_log(f"系统标题栏拖动失败：{exc!r}")

            form.BeginInvoke(Action(begin))
            return True
        except Exception as exc:
            boot_log(f"系统标题栏拖动不可用：{exc!r}")
            return False

    def window_start_drag(self) -> None:
        """由前端在 mousedown 回调中调用，触发系统原生窗口移动循环。

        与用户拖动系统标题栏完全一致：ReleaseCapture + SendMessage(WM_NCLBUTTONDOWN, HTCAPTION)
        让主窗口进入系统模态移动循环，跟随鼠标直到释放。
        背景：v1.21 弹窗拖动调用的 window.start_drag() 在 pywebview 6.2.1 不存在（当年"放弃"真因），
        现改用后端 API 走 Win32 原生路径——与标题栏拖动效果完全一致，不依赖 pywebview JS 注入机制。
        """
        try:
            _cancel_geometry_guard()
            hwnd = _get_main_hwnd()
            if not hwnd:
                return
            ctypes.windll.user32.ReleaseCapture()
            # WM_NCLBUTTONDOWN = 0x00A1, HTCAPTION = 2
            ctypes.windll.user32.SendMessageW(int(hwnd), 0x00A1, 0x0002, 0)
        except Exception:  # noqa: BLE001
            pass

    def get_window_geometry(self) -> dict:
        """返回窗口真实外框几何（物理像素），供前端拖拽缩放时取准确基准。

        必须用 Win32 GetWindowRect（物理像素）读取，而不是 pywebview 的
        win.x/win.y/win.width/win.height——后者在窗口被 SetWindowPos 改过之后
        会出现不可预测的偏差(尤其涉及原点 X/Y 移动的方向：左/上/左上/左下/右上)，
        导致松手后窗口位置/大小不符合预期。GetWindowRect 永远反映真实外框。
        """
        try:
            hwnd = _get_main_hwnd()
            if not hwnd:
                return {"x": 0, "y": 0, "w": 0, "h": 0}
            rect = ctypes.wintypes.RECT()
            ctypes.windll.user32.GetWindowRect(int(hwnd), ctypes.byref(rect))
            w = rect.right - rect.left
            h = rect.bottom - rect.top
            return {"x": int(rect.left), "y": int(rect.top), "w": int(w), "h": int(h)}
        except Exception:  # noqa: BLE001
            return {"x": 0, "y": 0, "w": 0, "h": 0}

    def resize_from_edge(self, direction: str, x: int, y: int, w: int, h: int) -> None:
        """frameless 窗口边缘/四角拖拽缩放。

        前端已算好"绝对目标几何"(x,y,w,h：固定边不动、拖拽边跟随鼠标)，
        单位为**物理像素**（直接来自 GetWindowRect 基准 + 鼠标位移，不经过任何缩放换算）。
        后端只负责一次性用 ctypes SetWindowPos 把窗口设成该几何——**不依赖 pywebview 的
        FixPoint/resize**(其 EAST 分支用 self.Width 重算 X，会导致固定右边时 WebView2 控件
        反复重排→右侧工具栏闪烁)。同时完全不碰 WndProc，避免子类化破坏标题栏拖拽。

        坐标说明：前端传入的 x/y/w/h 已是物理像素，SetWindowPos 需要的也是物理像素，
        因此**不再额外乘 DPI scale**（GetWindowRect 与 SetWindowPos 在同一坐标系下，
        任意 DPI 缩放比都成立，0% 偏差）。

        防抖要点：
          - 不使用 SWP_FRAMECHANGED(0x20)：frameless 无系统边框，每帧强制重算非客户区
            是 WinForms WebView2「向上/左上拉伸时抖动」的强嫌疑来源，去掉后显著平滑。
          - 使用 SWP_NOSENDCHANGING(0x400)：抑制 WM_WINDOWPOSCHANGING 连锁，减少
            WinForms 容器/WebView2 内部对每帧几何变化的过度响应。
          - 几何值做偶数对齐：避免亚像素取整导致的内容区高度 1px 来回跳。
        """
        try:
            _cancel_geometry_guard()
            hwnd = _get_main_hwnd()
            if not hwnd:
                return
            # 偶数对齐，减少亚像素取整抖动
            px = int(round(x / 2.0)) * 2
            py = int(round(y / 2.0)) * 2
            # 移动不应改变窗口尺寸；奇数高/宽若被偶数对齐会在首次拖动时缩小1px。
            pw = max(2, int(w)) if direction == "move" else max(2, int(round(w / 2.0)) * 2)
            ph = max(2, int(h)) if direction == "move" else max(2, int(round(h / 2.0)) * 2)
            # SWP_NOZORDER(0x4) | SWP_NOACTIVATE(0x10) | SWP_NOSENDCHANGING(0x400)
            # 不用 SWP_FRAMECHANGED（frameless 无需重算边框），不用 NOSIZE/NOMOVE（要设完整几何）
            ctypes.windll.user32.SetWindowPos(
                int(hwnd), 0, px, py, pw, ph, 0x4 | 0x10 | 0x400
            )
        except Exception:  # noqa: BLE001
            pass

    def save_window_size(self) -> None:
        """拖拽结束后保存窗口尺寸（resized 事件通常也会触发，这里双保险）。
        用 GetWindowRect 真实外框，与缩放基准同源，避免 pywebview 几何值偏差。
        """
        try:
            hwnd = _get_main_hwnd()
            if not hwnd:
                return
            rect = ctypes.wintypes.RECT()
            ctypes.windll.user32.GetWindowRect(int(hwnd), ctypes.byref(rect))
            w = int(rect.right - rect.left)
            h = int(rect.bottom - rect.top)
            _persist_ui_state({"window": {"w": w, "h": h, "maximized": False}})
        except Exception:  # noqa: BLE001
            pass

    def pick_save_path(self, default_filename: str = "download", title: str = "保存文件") -> str | None:
        """前端请求弹出系统「另存为」对话框；返回选中的本地完整路径，取消/失败返回 None。"""
        try:
            files = webview.windows[0].create_file_dialog(
                dialog_type=webview.FileDialog.SAVE,
                save_filename=default_filename or "download",
            )
            if files and len(files) > 0:
                return files[0]
        except Exception as e:  # noqa: BLE001
            print(f"[pick_save_path error] {e}", file=sys.stderr)
        return None

    def pick_directory(self) -> str | None:
        """前端请求弹出系统「选择文件夹」对话框（多选下载时一次性选目标目录）；
        返回选中的本地目录路径，取消/失败返回 None。"""
        try:
            # FOLDER 对话框在 WinForms(Windows) 后端下弹出标准「浏览文件夹」对话框
            dialog_type = getattr(webview.FileDialog, "FOLDER", webview.FileDialog.OPEN)
            files = webview.windows[0].create_file_dialog(dialog_type=dialog_type)
            if files and len(files) > 0:
                d = files[0]
                if isinstance(d, (list, tuple)):
                    d = d[0]
                return d
        except Exception as e:  # noqa: BLE001
            print(f"[pick_directory error] {e}", file=sys.stderr)
        return None


def _pick_save_path(default_filename: str, title: str = "保存文件") -> str | None:
    """调用 Windows 标准「另存为」对话框让用户选择本地保存路径（含文件名）。

    返回完整路径；取消/失败时返回 None。使用 comdlg32.GetSaveFileNameW，
    相比 SHBrowseForFolderW 更稳定，能在 WebView2/打包环境下正常弹出。
    """
    if os.name != "nt":
        return None
    try:
        from ctypes import wintypes

        OFN_OVERWRITEPROMPT = 0x00000002
        OFN_HIDEREADONLY = 0x00000004
        OFN_PATHMUSTEXIST = 0x00000800

        class OPENFILENAMEW(ctypes.Structure):
            _fields_ = [
                ("lStructSize", wintypes.DWORD),
                ("hwndOwner", wintypes.HWND),
                ("hInstance", wintypes.HINSTANCE),
                ("lpstrFilter", wintypes.LPCWSTR),
                ("lpstrCustomFilter", wintypes.LPWSTR),
                ("nMaxCustFilter", wintypes.DWORD),
                ("nFilterIndex", wintypes.DWORD),
                ("lpstrFile", wintypes.LPWSTR),
                ("nMaxFile", wintypes.DWORD),
                ("lpstrFileTitle", wintypes.LPWSTR),
                ("nMaxFileTitle", wintypes.DWORD),
                ("lpstrInitialDir", wintypes.LPCWSTR),
                ("lpstrTitle", wintypes.LPCWSTR),
                ("Flags", wintypes.DWORD),
                ("nFileOffset", wintypes.WORD),
                ("nFileExtension", wintypes.WORD),
                ("lpstrDefExt", wintypes.LPCWSTR),
                ("lCustData", wintypes.LPARAM),
                ("lpfnHook", wintypes.LPVOID),
                ("lpTemplateName", wintypes.LPCWSTR),
                ("pvReserved", wintypes.LPVOID),
                ("dwReserved", wintypes.DWORD),
                ("FlagsEx", wintypes.DWORD),
            ]

        buf = ctypes.create_unicode_buffer(4096)
        buf.value = default_filename
        ofn = OPENFILENAMEW()
        ofn.lStructSize = ctypes.sizeof(OPENFILENAMEW)
        ofn.hwndOwner = 0
        ofn.lpstrFile = buf
        ofn.nMaxFile = 4096
        ofn.lpstrTitle = title
        ofn.Flags = OFN_OVERWRITEPROMPT | OFN_HIDEREADONLY | OFN_PATHMUSTEXIST

        if ctypes.windll.comdlg32.GetSaveFileNameW(ctypes.byref(ofn)):
            return buf.value
        return None
    except Exception:  # noqa: BLE001
        return None


def json_tool(data):
    """Business failure stays failure while preserving steps and task details."""
    return web.json_response({"ok": data.get("ok", True) is not False,
                              "message": data.get("msg", ""), "data": data})


def json_ok(data=None):
    return web.json_response({"ok": True, "data": data})


def json_err(message: str, code: int = 400):
    return web.json_response({"ok": False, "message": message}, status=code)


def get_session(sid: str):
    s = manager.get(sid)
    if s is None:
        raise web.HTTPNotFound(text="会话不存在")
    return s


def _file_session(params, sid=None):
    session = get_session(sid or params.get('sid', ''))
    if session.status != 'connected' or not session.tool_token or params.get('token') != session.tool_token:
        raise web.HTTPConflict(text='连接已改变，请刷新后重试')
    return session


# ---------------------------------------------------------------------------
# 保存连接的本地持久化（文件存储，退出后仍保留）
#
# 安全说明：凭据字段（password / privateKey / passphrase）不再以明文落盘，
# 统一经 Windows DPAPI 加密后存储（见 utils.encrypt_secret / decrypt_secret）。
# 读取时自动解密；若磁盘上仍为旧版明文，会在写入时自动迁移为密文。
# ---------------------------------------------------------------------------
# 这些字段属于敏感凭据，落盘前必须加密
_SECRET_FIELDS = ("password", "privateKey", "passphrase")


def _normalize_conn_credentials(conn: dict) -> dict:
    """只清理账号和密码首尾空白；保留内部空格及历史私钥凭据。"""
    if not isinstance(conn, dict):
        return conn
    out = dict(conn)
    for key in ("username", "password"):
        if isinstance(out.get(key), str):
            out[key] = out[key].strip()
    return out


def _encrypt_conn(conn: dict) -> dict:
    if not isinstance(conn, dict):
        return conn
    out = _normalize_conn_credentials(conn)
    for k in _SECRET_FIELDS:
        if k in out and out[k] not in (None, ""):
            out[k] = encrypt_secret(out[k])
    return out


def _decrypt_conn(conn: dict) -> dict:
    if not isinstance(conn, dict):
        return conn
    out = dict(conn)
    for k in _SECRET_FIELDS:
        if k in out and out[k] not in (None, ""):
            out[k] = decrypt_secret(out[k])
    return _normalize_conn_credentials(out)


def load_saved_conns() -> list[dict]:
    try:
        if SAVED_CONN_FILE.exists():
            with open(SAVED_CONN_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
                if isinstance(data, list):
                    return [_decrypt_conn(x) for x in data]
    except Exception:  # noqa: BLE001
        pass
    return []


def save_saved_conns(data: list[dict]) -> None:
    try:
        with open(SAVED_CONN_FILE, "w", encoding="utf-8") as f:
            json.dump([_encrypt_conn(x) for x in data], f, ensure_ascii=False, indent=2)
    except Exception:  # noqa: BLE001
        pass


async def api_saved_list(request: web.Request) -> web.Response:
    return json_ok(load_saved_conns())


async def api_saved_save(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return json_err("请求体不是合法 JSON")
    conn = body.get("conn")
    if not isinstance(conn, dict):
        return json_err("缺少连接对象")
    conn = _normalize_conn_credentials(conn)
    if not conn.get("host") or not conn.get("username"):
        return json_err("连接信息不完整")
    data = load_saved_conns()
    # 原地替换编辑项，改 IP/端口/账号也保留人工排列的位置。
    old_key = body.get("oldKey")
    key = f"{conn.get('host')}:{conn.get('port')}:{conn.get('username')}"
    def identity(value):
        return f"{value.get('host')}:{value.get('port')}:{value.get('username')}"
    idx = next((i for i, x in enumerate(data) if identity(x) == (old_key or key)), -1)
    if idx < 0:
        idx = next((i for i, x in enumerate(data) if identity(x) == key), -1)
    if idx >= 0:
        # 编辑为已有地址时合并重复项，以被编辑项的位置为准。
        data = [conn if i == idx else x for i, x in enumerate(data)
                if i == idx or identity(x) != key]
    else:
        data.append(conn)
    save_saved_conns(data)
    boot_log(f"保存连接：{conn.get('host')}:{conn.get('port')} ({conn.get('username')}) name={conn.get('name')}")
    return json_ok({"count": len(data), "conns": data})


async def api_saved_delete(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return json_err("请求体不是合法 JSON")
    key = f"{body.get('host')}:{body.get('port')}:{body.get('username')}"
    data = load_saved_conns()
    data = [x for x in data if f"{x.get('host')}:{x.get('port')}:{x.get('username')}" != key]
    save_saved_conns(data)
    boot_log(f"删除连接：{body.get('host')}:{body.get('port')} ({body.get('username')})")
    return json_ok({"count": len(data)})


async def api_saved_replace(request: web.Request) -> web.Response:
    """整列回写已保存连接（用于前端拖拽排序后保存新顺序）。"""
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return json_err("请求体不是合法 JSON")
    conns = body.get("conns")
    if not isinstance(conns, list):
        return json_err("缺少连接数组 conns")
    # 仅保留结构合法的条目，避免写入脏数据
    clean = []
    for x in conns:
        x = _normalize_conn_credentials(x)
        if isinstance(x, dict) and x.get("host") and x.get("username"):
            clean.append(x)
    save_saved_conns(clean)
    return json_ok({"count": len(clean)})


async def api_saved_rename(request: web.Request) -> web.Response:
    """按 host:port:username 定位一条保存连接，仅更新其 name 字段。"""
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return json_err("请求体不是合法 JSON")
    host = body.get("host")
    port = body.get("port")
    username = body.get("username")
    new_name = (body.get("name") or "").strip()
    if not host or not username or not new_name:
        return json_err("缺少 host / username / name")
    key = f"{host}:{port}:{username}"
    data = load_saved_conns()
    found = False
    for x in data:
        if f"{x.get('host')}:{x.get('port')}:{x.get('username')}" == key:
            x["name"] = new_name
            found = True
            break
    if not found:
        return json_err("未找到对应的保存连接", code=404)
    save_saved_conns(data)
    return json_ok({"count": len(data)})


# ---------------------------------------------------------------------------
# REST 路由
# ---------------------------------------------------------------------------
async def health(request: web.Request) -> web.Response:
    return json_ok({"status": "running"})


async def api_sessions_list(request: web.Request) -> web.Response:
    return json_ok(manager.list())


async def api_session_create(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return json_err("请求体不是合法 JSON")

    name = (body.get("name") or "").strip()
    conn_str = (body.get("connStr") or "").strip()
    host = (body.get("host") or "").strip()
    port_raw = body.get("port")
    username = (body.get("username") or "").strip()
    password = (body.get("password") or "").strip() or None
    private_key = body.get("privateKey") or None
    passphrase = body.get("passphrase") or None
    auto_sudo = bool(body.get("autoSudo"))
    light_mode = bool(body.get("light"))   # v1.44 轻量连接（仅终端）

    # 仅当用户没有手动填写主机/IP 时，才用连接串解析出来的结果
    if (not host or not port_raw) and conn_str:
        try:
            host, port = parse_connection(conn_str)
        except ValueError as e:
            return json_err(f"连接串解析失败：{e}")
    else:
        if not host:
            return json_err("请填写连接串或主机地址")
        try:
            port = int(port_raw) if port_raw not in (None, "") else 22
        except (TypeError, ValueError):
            return json_err("端口必须为数字")

    if not username:
        return json_err("请填写用户名")

    session = manager.create(name or f"{host}:{port}", host, port, username,
                             password, private_key, passphrase,
                             auto_sudo=auto_sudo, light_mode=light_mode,
                             sftp_auto=_sftp_auto_setting())
    recording_name = body.get("recordingName", name)
    session.recording_label = recording_name.strip() if isinstance(recording_name, str) else name
    try:
        await session.connect()
    except Exception as e:  # noqa: BLE001
        # 连接失败：清理残留会话，由前端用弹窗提示
        await manager.remove(session.sid)
        return json_err(f"连接失败：{e}", code=502)

    return json_ok(session.to_dict())


def _sftp_auto_setting() -> bool:
    """v1.70：读取「SFTP 默认连接」全局设置（默认开启）。新建连接时快照到会话，
    设置变更只影响之后新建的连接，已连接会话沿用创建时的取值。"""
    try:
        return SETTINGS.get("sftp_auto_connect", True) is not False
    except Exception:  # noqa: BLE001
        return True


async def api_session_sftp_enable(request: web.Request) -> web.Response:
    """v1.70：为「SFTP 默认连接已关闭」的会话手动建立 SFTP 通道（文件传输面板按钮触发）。"""
    session = _file_session(request.query, request.match_info['sid'])
    if session.light_mode:
        return json_err("轻量连接不建立 SFTP 通道，不支持手动连接", code=400)
    try:
        ok = await session.enable_sftp()
    except Exception as e:  # noqa: BLE001
        return json_err(f"SFTP 连接失败：{e}", code=502)
    if not ok:
        return json_err("SFTP 连接失败：该设备可能未提供 SFTP 子系统（终端可正常使用）", code=502)
    return json_ok(session.to_dict())


async def api_session_sftp_stop(request: web.Request) -> web.Response:
    """v1.97：手动停止 SFTP 通道（文件传输面板「停止 SFTP」按钮）。SSH 连接保持。"""
    session = _file_session(request.query, request.match_info['sid'])
    try:
        result = await session.stop_sftp()
    except Exception as e:  # noqa: BLE001
        return json_err(f"SFTP 停止失败：{e}", code=502)
    return json_ok(result)


def _local_request(request: web.Request) -> bool:
    """窗口控制端点仅允许本机调用（页面由本地服务器服务，其他来源一律拒绝）。"""
    remote = (request.remote or "").replace("::ffff:", "")
    return remote == "127.0.0.1"


async def api_window_geometry_http(request: web.Request) -> web.Response:
    if not _local_request(request):
        return web.Response(status=403, text="forbidden")
    try:
        return web.json_response({"ok": True, "data": WindowApi().get_window_geometry()})
    except Exception as e:  # noqa: BLE001
        return web.json_response({"ok": False, "message": str(e)}, status=502)


async def api_window_drag_prepare_http(request: web.Request) -> web.Response:
    if not _local_request(request):
        return web.Response(status=403, text="forbidden")
    try:
        return web.json_response({"ok": True, "data": WindowApi().window_drag_prepare()})
    except Exception as e:  # noqa: BLE001
        return web.json_response({"ok": False, "message": str(e)}, status=502)


async def api_window_title_drag_http(request: web.Request) -> web.Response:
    if not _local_request(request):
        return web.Response(status=403, text="forbidden")
    return web.json_response({"ok": True, "data": {"queued": WindowApi().queue_title_drag()}})


async def api_window_resize_http(request: web.Request) -> web.Response:
    if not _local_request(request):
        return web.Response(status=403, text="forbidden")
    q = request.query
    try:
        WindowApi().resize_from_edge(q.get("dir", "move"),
                                     int(q.get("x", "0")), int(q.get("y", "0")),
                                     int(q.get("w", "0")), int(q.get("h", "0")))
        return web.json_response({"ok": True})
    except Exception as e:  # noqa: BLE001
        return web.json_response({"ok": False, "message": str(e)}, status=502)


async def api_window_resize_start_http(request: web.Request) -> web.Response:
    if not _local_request(request):
        return web.Response(status=403, text="forbidden")
    queued = bool(_NATIVE_CHROME and _NATIVE_CHROME.start_resize(request.query.get("dir", "")))
    return web.json_response({"ok": True, "data": {"queued": queued}})


async def api_window_minimize_http(request: web.Request) -> web.Response:
    if not _local_request(request):
        return web.Response(status=403, text="forbidden")
    try:
        WindowApi().window_minimize()
        return web.json_response({"ok": True})
    except Exception as e:  # noqa: BLE001
        return web.json_response({"ok": False, "message": str(e)}, status=502)


async def api_window_maximize_http(request: web.Request) -> web.Response:
    if not _local_request(request):
        return web.Response(status=403, text="forbidden")
    try:
        return web.json_response({"ok": True, "data": {"maximized": WindowApi().window_toggle_maximize()}})
    except Exception as e:  # noqa: BLE001
        return web.json_response({"ok": False, "message": str(e)}, status=502)


async def api_window_close_http(request: web.Request) -> web.Response:
    if not _local_request(request):
        return web.Response(status=403, text="forbidden")
    try:
        WindowApi().window_close()
        return web.json_response({"ok": True})
    except Exception as e:  # noqa: BLE001
        return web.json_response({"ok": False, "message": str(e)}, status=502)


async def api_session_stop(request: web.Request) -> web.Response:
    sid = request.match_info["sid"]
    session = get_session(sid)
    _cancel_session_background(session)
    try:
        await manager.stop(sid)
    except Exception as e:  # noqa: BLE001
        return json_err(f"停止连接失败：{e}", code=502)
    return json_ok(session.to_dict())


async def api_session_duplicate(request: web.Request) -> web.Response:
    # v1.46 右键复制会话：复用内存中保存的凭据（密码/密钥/自动sudo/轻量标记）
    # 再开一条相同连接实现多开；凭据不回传前端、不需要用户重输
    src = get_session(request.match_info["sid"])
    # v1.47：名称与原会话保持一致（用户定：不加「副本」后缀）
    session = manager.create(src.name, src.host, src.port, src.username,
                             src.password, src.private_key, src.passphrase,
                             auto_sudo=src.auto_sudo, light_mode=src.light_mode,
                             sftp_auto=_sftp_auto_setting())
    session.recording_label = src.recording_label
    try:
        await session.connect()
    except Exception as e:  # noqa: BLE001
        # 连接失败：清理残留会话，由前端用弹窗提示
        await manager.remove(session.sid)
        return json_err(f"连接失败：{e}", code=502)
    return json_ok(session.to_dict())


async def api_session_conn_info(request: web.Request) -> web.Response:
    # v1.85 右键「复制 SSH 信息」：返回会话凭据（密码为内存中的登录明文）。
    # 仅绑定本机 localhost 的 API 暴露，凭据不落盘、不进日志，信任级别与 duplicate 一致。
    session = get_session(request.match_info["sid"])
    return json_ok({
        "name": session.name,
        "host": session.host,
        "port": session.port,
        "username": session.username,
        "password": session.password or "",
    })


async def api_session_reconnect(request: web.Request) -> web.Response:
    sid = request.match_info["sid"]
    try:
        session = await _reconnect_session(sid)
    except asyncio.CancelledError:
        return json_err("重连已停止", code=409)
    except Exception as e:  # noqa: BLE001
        return json_err(f"重连失败：{e}", code=502)
    if session is None:
        return json_err("会话不存在", code=404)
    return json_ok(session.to_dict())


async def api_session_edit_info(request: web.Request) -> web.Response:
    # v1.90 右键「编辑连接信息」：临时会话改 IP/端口/账号/密码后用新信息重连。
    # 先用新信息连接，连接成功才替换（沿用旧 sid，终端/面板/右键复制无感切换）；
    # 失败原会话原样保留。只改内存中的临时会话，saved_connections 不受任何影响，
    # 关闭程序后随会话一起清除。信任级别与 duplicate/conn-info 一致（仅本机 API）。
    sid = request.match_info["sid"]
    session = get_session(sid)
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return json_err("请求体不是合法 JSON")
    host = (body.get("host") or "").strip()
    username = (body.get("username") or "").strip()
    try:
        port = int(body.get("port"))
    except (TypeError, ValueError):
        return json_err("端口必须为数字")
    if not host:
        return json_err("请填写主机地址")
    if not (1 <= port <= 65535):
        return json_err("端口需在 1-65535 之间")
    if not username:
        return json_err("请填写用户名")
    password = (body.get("password") or "").strip()
    if not password:
        password = session.password   # 留空 = 沿用原密码
    new, err = await manager.edit_and_reconnect(sid, host, port, username, password)
    if err:
        return json_err(err, code=502)
    # Keep existing SSH display behavior separate from the recording label.
    if session.name == f"{session.host}:{session.port}":
        new.name = f"{new.host}:{new.port}"
    return json_ok(new.to_dict())


async def api_session_delete(request: web.Request) -> web.Response:
    sid = request.match_info["sid"]
    session = manager.get(sid)
    if session is not None:
        _cancel_session_background(session)
    await manager.remove(sid)
    return json_ok({"deleted": sid})


async def api_probe(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return json_err("请求体不是合法 JSON")
    host = (body.get("host") or "").strip()
    try:
        port = int(body.get("port"))
    except (TypeError, ValueError):
        return json_err("端口必须为数字")
    result = await probe(host, port)
    return json_ok(result)


async def api_clipboard_read(request: web.Request) -> web.Response:
    text = read_clipboard()
    return json_ok({"text": text})


async def api_clipboard_write(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return json_err("请求体不是合法 JSON")
    text = body.get("text") or ""
    ok = write_clipboard(text)
    if not ok:
        return json_err("写入剪贴板失败")
    return json_ok({"length": len(text)})


async def api_sftp_list(request: web.Request) -> web.Response:
    sid = request.query.get("sid", "")
    path = request.query.get("path", "/")
    use_shell = request.query.get("shell") == "1"
    session = _file_session(request.query)
    try:
        items = await session.list_dir(path, use_shell=use_shell)
    except Exception as e:  # noqa: BLE001
        return json_err(f"列目录失败：{e}", code=502)
    return json_ok({"path": path, "items": items})


async def api_sftp_mkdir(request: web.Request) -> web.Response:
    sid = request.query.get("sid", "")
    path = request.query.get("path", "")
    use_shell = request.query.get("shell") == "1"
    session = _file_session(request.query)
    if not path:
        return json_err("路径为空")
    try:
        if use_shell:
            await session.shell_mkdir(path)
        else:
            await session.mkdir(path)
    except Exception as e:  # noqa: BLE001
        return json_err(f"创建目录失败：{e}", code=502)
    return json_ok({"path": path})


async def api_sftp_download(request: web.Request) -> web.Response:
    sid = request.query.get("sid", "")
    path = request.query.get("path", "")
    use_shell = request.query.get("shell") == "1"
    session = _file_session(request.query)
    if not path:
        return json_err("路径为空")
    filename = os.path.basename(path) or "download"
    resp = web.StreamResponse()
    resp.content_type = "application/octet-stream"
    resp.headers["Content-Disposition"] = f'attachment; filename="{filename}"'
    await resp.prepare(request)
    try:
        if use_shell:
            await session.shell_download(path, resp)
        else:
            await session.download(path, resp)
    except Exception as e:  # noqa: BLE001
        # 已 prepare，无法再改状态码，仅记录
        print(f"[download error] {e}", file=sys.stderr)
    await resp.write_eof()
    return resp


async def api_sftp_download_to(request: web.Request) -> web.Response:
    """下载文件到用户选择的本地路径。local_path 由前端通过 pywebview 对话框获取后传入。"""
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return json_err("请求体不是合法 JSON")
    sid = body.get("sid", "")
    path = body.get("path", "")
    use_shell = body.get("shell") == "1"
    local_path = body.get("local_path", "")
    session = _file_session(body)
    if not path:
        return json_err("路径为空")
    filename = os.path.basename(path) or "download"

    # 兼容旧调用：若前端没传 local_path，则后端自己弹对话框（不推荐，因线程问题不稳定）
    if not local_path:
        loop = asyncio.get_event_loop()
        local_path = await loop.run_in_executor(None, _pick_save_path, filename, f"下载「{filename}」到…")
    if not local_path:
        return json_err("用户取消或未选择保存位置", code=499)

    _file_session(body)
    try:
        if use_shell:
            n = await session.shell_download_to_local(path, local_path)
        else:
            n = await session.download_to_local(path, local_path)
    except Exception as e:  # noqa: BLE001
        return json_err(f"下载失败：{e}", code=502)
    return json_ok({"path": local_path, "bytes": n})


async def api_sftp_download_to_dir(request: web.Request) -> web.Response:
    """多选下载：把多个远程文件一次性下载到用户选择的本地目录（保留原文件名）。

    请求体：{"sid", "paths": [...], "shell": "0"/"1", "local_dir": "..."}
    重名时自动加 (1)/(2)… 后缀，避免覆盖。
    """
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return json_err("请求体不是合法 JSON")
    sid = body.get("sid", "")
    paths = body.get("paths", []) or []
    use_shell = body.get("shell") == "1"
    local_dir = body.get("local_dir", "")
    if not paths:
        return json_err("未选择要下载的文件")
    if not local_dir:
        return json_err("未选择保存目录", code=499)
    session = _file_session(body)

    ok_list, fail_list = [], []
    for remote in paths:
        _file_session(body)
        if not remote:
            continue
        filename = os.path.basename(remote) or "download"
        # 计算不冲突的目标路径（重名加 (n) 后缀）
        base, ext = os.path.splitext(filename)
        target = os.path.join(local_dir, filename)
        i = 1
        while os.path.exists(target):
            target = os.path.join(local_dir, f"{base} ({i}){ext}")
            i += 1
        try:
            if use_shell:
                await session.shell_download_to_local(remote, target)
            else:
                await session.download_to_local(remote, target)
            ok_list.append(target)
        except Exception as e:  # noqa: BLE001
            fail_list.append(f"{filename}: {e}")
    return json_ok({
        "ok": ok_list,
        "failed": fail_list,
        "count": len(ok_list),
        "dir": local_dir,
    })


async def api_sftp_upload_begin(request: web.Request) -> web.Response:
    """申请一个上传任务 id，用于支持「取消」与「同名重命名探测」。"""
    import uuid as _uuid
    upload_id = _uuid.uuid4().hex
    session = _file_session(request.query)
    job = {'sid': session.sid, 'token': session.tool_token, 'cancel': asyncio.Event(),
           'started': False, 'written': 0}
    job['expiry'] = asyncio.get_running_loop().call_later(60, UPLOADS.pop, upload_id, None)
    UPLOADS[upload_id] = job
    return json_ok({"upload_id": upload_id})


def _upload_job(request):
    job = UPLOADS.get(request.query.get('upload_id'))
    if job and job['sid'] == request.query.get('sid') and job['token'] == request.query.get('token'):
        return job
    return None


async def api_sftp_upload_progress(request):
    job = _upload_job(request)
    if job is None:
        return json_err('上传任务已结束', code=404)
    return json_ok({'written': job['written']})


async def api_sftp_upload_cancel(request: web.Request) -> web.Response:
    """取消一个进行中的上传任务。"""
    upload_id = request.query.get("upload_id", "")
    job = _upload_job(request)
    if job is None:
        return json_err("找不到该上传任务（可能已结束）", code=404)
    job['cancel'].set()
    if not job['started']:
        job['expiry'].cancel()
        UPLOADS.pop(upload_id, None)
    return json_ok({"cancelled": upload_id})


async def api_services_check(request: web.Request) -> web.Response:
    """检测指定会话所连 NAS 上是否有启动失败 / 异常退出的服务或容器。"""
    session = _file_session(request.query)
    try:
        result = await session.check_failed_services()
    except Exception as e:  # noqa: BLE001
        return json_err(f"服务检查失败：{e}", code=502)
    return json_ok(result)


async def api_smart_check(request: web.Request) -> web.Response:
    """SMART 硬盘健康检测（v1.39 新增）：健康状态 / 型号 / 温度 / 通电时间 / 预失败指标。"""
    session = _file_session(request.query)
    try:
        result = await session.get_smart_info()
    except Exception as e:  # noqa: BLE001
        return json_err(f"硬盘健康检测失败：{e}", code=502)
    return json_ok(result)


_DEVICE_INFO_TIMEOUT = 35.0


def _consume_background_result(task):
    if not task.cancelled():
        task.exception()


def _cancel_session_background(session):
    """停止后台只读采集和连接重试，避免请求一直占用本机 HTTP 连接。"""
    for name in ("_device_info_task", "_reconnect_task"):
        task = getattr(session, name, None)
        if task is not None and not task.done():
            task.cancel()


async def _reconnect_session(sid):
    session = manager.get(sid)
    if session is None:
        return None
    task = getattr(session, "_reconnect_task", None)
    if task is None or task.done():
        task = asyncio.create_task(manager.reconnect(sid))
        session._reconnect_task = task
        task.add_done_callback(_consume_background_result)
    return await asyncio.shield(task)


async def _get_device_info(session):
    if session.light_mode:
        return {"lightMode": True}
    if session.status != "connected":
        raise RuntimeError("会话未连接，请重新连接后刷新")
    connection = getattr(session, "tool_token", None)
    task = getattr(session, "_device_info_task", None)
    if task is None or task.done() or getattr(session, "_device_info_connection", None) != connection:
        # AsyncSSH run(timeout=...) 只限制进程退出等待，不包含 SSH 通道建立。
        # 外层时限覆盖整个采集过程；同一会话的 HTTP / WS 采集共用一个任务。
        async def collect():
            info = await asyncio.wait_for(session.get_device_info(), _DEVICE_INFO_TIMEOUT)
            if session.status != "connected" or getattr(session, "tool_token", None) != connection:
                raise RuntimeError("设备连接已变更，请刷新设备信息")
            sn = term_snapshot.clean_device_sn(info.get("sn"))
            session._recording_sn = (connection, sn)
            recording = getattr(session, "recording", None)
            if recording is not None:
                recording.set_device_sn(sn, connection)
            return info
        task = asyncio.create_task(collect())
        session._device_info_task = task
        session._device_info_connection = connection
        task.add_done_callback(_consume_background_result)
    try:
        return await asyncio.shield(task)
    except asyncio.TimeoutError:
        raise RuntimeError("设备信息采集超时，请检查连接后重试") from None


async def api_device_info(request: web.Request) -> web.Response:
    """采集指定会话所连 NAS 的设备信息：SN / 型号 / CPU / 内存 / 存储 / uglineid。"""
    sid = request.query.get("sid", "")
    session = get_session(sid)
    try:
        result = await _get_device_info(session)
    except asyncio.CancelledError:
        return json_err("设备信息采集已停止", code=409)
    except Exception as e:  # noqa: BLE001
        return json_err(f"设备信息获取失败：{e}", code=502)
    return json_ok(result)


async def api_lvm_info(request: web.Request) -> web.Response:
    """探测远端 LVM 拓扑，供前端选择给哪个 LV 创建快照。"""
    sid = request.query.get("sid", "")
    session = get_session(sid)
    try:
        result = await session.get_lvm_info()
    except Exception as e:  # noqa: BLE001
        return json_err(f"LVM 探测失败：{e}", code=502)
    return json_tool(result)



def _pe_file_version() -> str:
    """运行时读取当前 EXE 的 PE 版本资源 FileVersion（与右键属性→详细信息完全一致）。

    PyInstaller version.txt 默认使用 040904b0（美式英语/Unicode）码页，兼容探测 040904e4。
    读取失败返回空串，前端自动隐藏版本标签。
    """
    try:
        k = ctypes.windll.version
        path = ctypes.c_wchar_p(sys.executable)
        size = k.GetFileVersionInfoSizeW(path, None)
        if not size:
            return ""
        data = ctypes.create_string_buffer(size)
        if not k.GetFileVersionInfoW(path, 0, size, data):
            return ""
        val = ctypes.c_void_p()
        vlen = ctypes.c_uint()
        for sub in ("\\StringFileInfo\\040904b0\\FileVersion",
                    "\\StringFileInfo\\040904e4\\FileVersion"):
            if k.VerQueryValueW(data, sub, ctypes.byref(val), ctypes.byref(vlen)) and vlen.value:
                return ctypes.wstring_at(val.value, vlen.value - 1)
        return ""
    except Exception:  # noqa: BLE001
        return ""


async def api_version(request: web.Request) -> web.Response:
    """前端左上角版本号：从 EXE 版本资源实时读取，保证与文件属性详细信息一致。"""
    full = _pe_file_version()
    try:
        short = "v" + pe_version(full) if full else ""
    except UpdateError:
        short = ""
    return json_ok({"full": full, "short": short})


# v1.60：bcache 模块恢复（研发《Bcache方案》已确认，按 bcache-v1 删除序列实现；
# 需要再次停用时把 BCACHE_ENABLED 改为 False 重新构建即可，UI 保持不变）
# v1.64：bcache 卸载功能再次停用（改用 NAS 端独立脚本 ugreen-bcache-remove.sh）
BCACHE_ENABLED = False
_BCACHE_DISABLED_MSG = "bcache 模块已暂时停用：请改用 NAS 端独立脚本 ugreen-bcache-remove.sh（支持回写缓存→卸载存储→移除缓存全流程）"


async def api_bcache_recovery(request: web.Request) -> web.Response:
    import base64
    import shlex
    import zlib
    session = get_session(request.query.get('sid', ''))
    if session.status != 'connected' or not session.tool_token or request.query.get('token') != session.tool_token:
        return json_err('连接已变化，请重新扫描', 409)
    try:
        payload = await request.json()
        action = payload.get('action')
        if action not in ('scan', 'status', 'start', 'unmount', 'delete'):
            return json_err('操作无效')
        args = {'action': action, 'id': str(payload.get('id', '')), 'verified': payload.get('verified') is True, 'revision': str(payload.get('revision',''))}
        if action != 'scan' and not re.fullmatch('[a-f0-9]{24}', args['id']):
            return json_err('目标卷无效')
        script = (BASE_DIR / 'remote' / 'bcache_recovery.py').read_bytes()
        encoded = base64.b64encode(zlib.compress(script)).decode('ascii')
        launch = f"import zlib,base64;exec(compile(zlib.decompress(base64.b64decode('{encoded}')),'bcache_recovery.py','exec'))"
        result = await session._sudo_run('python3 -I -c ' + shlex.quote(launch) + ' ' + shlex.quote(json.dumps(args)))
        if result.returncode:
            return json_err('NAS 运行失败，' + (result.stderr or '')[-260:], 502)
        response = json.loads(result.stdout)
        return json_ok(response['data']) if response['ok'] else json_err(response['message'], 409)
    except Exception as exc:
        return json_err(str(exc) or '未收到 NAS 确认，请刷新状态', 502)


async def api_bcache_info(request: web.Request) -> web.Response:
    """只读探测 bcache 缓存拓扑 + storage_db.db 中 cache_pool/cache_volume 条目。"""
    if not BCACHE_ENABLED:
        return json_err(_BCACHE_DISABLED_MSG)
    sid = request.query.get("sid", "")
    session = get_session(sid)
    try:
        result = await session.get_bcache_info()
    except Exception as e:  # noqa: BLE001
        return json_err(f"bcache 探测失败：{e}", code=502)
    return json_ok(result)


async def api_bcache_unload(request: web.Request) -> web.Response:
    """完整卸载 bcache 缓存（备份 DB → 等脏数据 → umount → detach/stop → dm → lvremove → 删 DB 条目）。"""
    if not BCACHE_ENABLED:
        return json_err(_BCACHE_DISABLED_MSG)
    sid = request.query.get("sid", "")
    session = get_session(sid)
    try:
        result = await session.bcache_unload()
    except Exception as e:  # noqa: BLE001
        return json_err(f"bcache 卸载失败：{e}", code=502)
    return json_ok(result)


# ---------- v1.79：BTRFS 平衡（balance） ----------
async def api_btrfs_scan(request: web.Request) -> web.Response:
    """扫描 /volume* 挂载点，仅列出 btrfs 文件系统（同设备多挂载点去重）。"""
    session = get_session(request.query.get("sid", ""))
    try:
        result = await session.get_btrfs_volumes()
    except Exception as e:  # noqa: BLE001
        return json_err(f"BTRFS 扫描失败：{e}", code=502)
    return json_tool(result)



async def api_btrfs_info(request: web.Request) -> web.Response:
    """btrfs fi us 解析指定挂载点：Data/Metadata 分配 vs 实用 + Unallocated 余量提示。"""
    mount = request.query.get("mount", "")
    if not mount:
        return json_err("缺少 mount 参数")
    session = get_session(request.query.get("sid", ""))
    try:
        result = await session.get_btrfs_usage(mount)
    except Exception as e:  # noqa: BLE001
        return json_err(f"BTRFS 用量读取失败：{e}", code=502)
    return json_tool(result)



async def api_btrfs_overview(request: web.Request) -> web.Response:
    """每卷总览（v1.81）：健康度（建议/紧急平衡）+ balance 进度，前端一次抓全。"""
    session = get_session(request.query.get("sid", ""))
    try:
        result = await session.get_btrfs_overview()
    except Exception as e:  # noqa: BLE001
        return json_err(f"BTRFS 总览读取失败：{e}", code=502)
    return json_tool(result)



async def api_btrfs_balance_overview(request: web.Request) -> web.Response:
    """v2.14: 轻量 balance 总览（单次批量 SSH 往返），供前端 20 秒 watch 刷新进度百分比。"""
    session = get_session(request.query.get("sid", ""))
    try:
        result = await session.get_btrfs_balance_overview()
    except Exception as e:  # noqa: BLE001
        return json_err(f"balance 总览查询失败：{e}", code=502)
    return json_tool(result)



# ---- v2.22 终端快照 API ----

async def api_termsnap_list(request: web.Request) -> web.Response:
    """快照总览：按主机分组的时段列表 + 统计 + 开关状态。"""
    try:
        result = await _snap_read_job(term_snapshot.list_all, SNAP_ROOT)
    except (ValueError, OSError) as e:
        return json_err(str(e))
    return json_ok(result)


async def api_termsnap_raw(request: web.Request) -> web.Response:
    """快照原始字节（含 ANSI），前端只读 xterm 回放直接 write。"""
    host = request.query.get("host", "")
    name = request.query.get("name", "")
    try:
        raw = term_snapshot.read_raw(SNAP_ROOT, host, name)
    except FileNotFoundError:
        return json_err("快照不存在", code=404)
    return web.Response(body=raw, content_type="application/octet-stream")


async def api_termsnap_text(request: web.Request) -> web.Response:
    """ANSI 清洗后的纯文本，供搜索/复制/导出。"""
    host = request.query.get("host", "")
    name = request.query.get("name", "")
    try:
        lines = await _snap_read_job(term_snapshot.get_text_lines, SNAP_ROOT, host, name)
    except FileNotFoundError:
        return json_err("快照不存在", code=404)
    except ValueError as e:
        return json_err(str(e))
    return web.json_response({"ok": True, "text": "\n".join(lines)})


async def api_termsnap_toggle(request: web.Request) -> web.Response:
    """读取或设置快照记录开关。"""
    if request.method == "POST":
        try:
            body = await request.json()
        except Exception:  # noqa: BLE001
            return json_err("请求体不是合法 JSON")
        enabled = bool(body.get("enabled", True))
        term_snapshot.set_enabled(SNAP_ROOT, enabled)
        boot_log(f"终端快照记录开关：{'开' if enabled else '关'}")
    return json_ok({"enabled": term_snapshot.is_enabled(SNAP_ROOT)})


_snap_read_tasks = set()


async def _snap_read_job(fn, *args, **kwargs):
    # 已断开的 HTTP 请求仍占用槽位直至线程结束，避免取消请求绕过并发上限。
    if len(_snap_read_tasks) >= 2:
        raise ValueError("记录正在读取，请稍后重试")
    task = asyncio.create_task(asyncio.to_thread(fn, *args, **kwargs))
    _snap_read_tasks.add(task)
    def done(t):
        _snap_read_tasks.discard(t)
        if not t.cancelled():
            t.exception()  # 请求取消后仍取回异常，避免未处理任务警告。
    task.add_done_callback(done)
    return await asyncio.shield(task)


async def api_termsnap_lines(request: web.Request) -> web.Response:
    """快照行范围（原始字节含 ANSI）：分页浏览 + 全量行数（X-Total-Lines 头）。"""
    host = request.query.get("host", "")
    name = request.query.get("name", "")
    try:
        start = max(0, int(request.query.get("start", "0")))
        count = min(20000, max(1, int(request.query.get("count", "1000"))))
        if request.query.get("format") == "text":
            if request.query.get("tail") == "1":
                start = -1
            result = await _snap_read_job(term_snapshot.text_page, SNAP_ROOT, host, name, start, count,
                                          compact=request.query.get("compact") == "1")
            return json_ok(result)
        lines = (await _snap_read_job(term_snapshot.get_lines, SNAP_ROOT, host, name))[0]
    except FileNotFoundError:
        return json_err("快照不存在", code=404)
    except ValueError as e:
        return json_err(str(e))
    chunk = b"\n".join(lines[start : start + count])
    # 全段最长行（字节宽，截断到 5000 防极端），前端据此固定回放列宽，保证行号映射稳定
    max_col = min(5000, max((len(ln) for ln in lines), default=0))
    return web.Response(
        body=chunk,
        content_type="application/octet-stream",
        headers={
            "X-Total-Lines": str(len(lines)),
            "X-Start": str(start),
            "X-Max-Col": str(max_col),
        },
    )


async def api_termsnap_search(request: web.Request) -> web.Response:
    """全段可见文本逐处查找；后台线程执行，正则有时间预算。"""
    host = request.query.get("host", "")
    name = request.query.get("name", "")
    q = request.query.get("q", "")
    regex = request.query.get("regex") == "1"
    try:
        result = await _snap_read_job(term_snapshot.search, SNAP_ROOT, host, name, q,
                                      regex=regex, case_sensitive=request.query.get("case") == "1")
    except FileNotFoundError:
        return json_err("快照不存在", code=404)
    except ValueError as e:
        return json_err(str(e))
    return json_ok(result)


async def api_termsnap_export(request: web.Request) -> web.Response:
    """把快照导出为纯文本到用户另存为选择的本地路径。"""
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return json_err("请求体不是合法 JSON")
    host = str(body.get("host", ""))
    name = str(body.get("name", ""))
    dest = str(body.get("dest", ""))
    if not dest:
        return json_err("缺少保存路径")
    try:
        written = await _snap_read_job(term_snapshot.export_to, SNAP_ROOT, host, name, dest)
    except FileNotFoundError:
        return json_err("快照不存在", code=404)
    except Exception as e:  # noqa: BLE001
        return json_err(f"导出失败：{e}")
    boot_log(f"终端快照导出：{host}/{name} → {dest}（{written} 字节）")
    return json_ok({"written": written, "path": dest})


async def api_termsnap_npp_open(request: web.Request) -> web.Response:
    """把快照导出为固定名临时 txt 并用 Notepad++ 打开/跳行（-n 参数）。

    借助 Notepad++ 强大的全文查找：界面回放保持不变，深度搜索/定位交给 Notepad++。
    临时文件名固定 → Notepad++ 重复调用时复用同一文件并跳到指定行。
    """
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return json_err("请求体不是合法 JSON")
    host = str(body.get("host", ""))
    name = str(body.get("name", ""))
    line = max(1, int(body.get("line", 1) or 1))
    label = str(body.get("label") or host)
    # 导出固定名临时文件
    safe_label = re.sub(r'[\\/:*?"<>|\s]+', "_", label)[:40]
    safe_name = re.sub(r"[^\w.-]", "_", name)[:60]
    dest = Path(os.environ.get("TEMP", ".")) / f"nas-ssh-client-snapshot-{safe_label}-{safe_name}.txt"
    try:
        written = await _snap_read_job(term_snapshot.export_to, SNAP_ROOT, host, name, str(dest))
    except FileNotFoundError:
        return json_err("快照不存在", code=404)
    except Exception as e:  # noqa: BLE001
        return json_err(f"临时导出失败：{e}")
    # 探测 Notepad++
    npp = shutil.which("notepad++.exe")
    if not npp:
        for cand in (
            r"C:\Program Files\Notepad++\notepad++.exe",
            r"C:\Program Files (x86)\Notepad++\notepad++.exe",
        ):
            if os.path.isfile(cand):
                npp = cand
                break
    if not npp:
        return json_err("未找到 Notepad++（请安装后重试，或使用「导出 txt」）")
    try:
        subprocess.Popen([npp, f"-n{line}", str(dest)], close_fds=True)
    except Exception as e:  # noqa: BLE001
        return json_err(f"启动 Notepad++ 失败：{e}")
    boot_log(f"会话记录 Notepad++ 打开：{dest} 行 {line}")
    return json_ok({"path": str(dest), "npp": npp, "written": written, "line": line})


async def api_termsnap_config_get(request: web.Request) -> web.Response:
    """读快照配置：记录开关 + IP 排除列表（精确 IP / CIDR 段）+ 容量上限 GB。"""
    return json_ok({"enabled": term_snapshot.is_enabled(SNAP_ROOT),
                    "exclude_ips": term_snapshot.get_exclude_ips(SNAP_ROOT),
                    "cap_gb": term_snapshot.get_cap_gb(SNAP_ROOT)})


async def api_termsnap_config_set(request: web.Request) -> web.Response:
    """写快照配置：exclude_ips（数组，非法条目丢弃）/ enabled（可选）/ cap_gb（可选）。"""
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return json_err("请求体不是合法 JSON")
    try:
        if "exclude_ips" in body:
            clean = term_snapshot.set_exclude_ips(SNAP_ROOT, body.get("exclude_ips"))
        if "cap_gb" in body:
            cap_gb = term_snapshot.set_cap_gb(SNAP_ROOT, body.get("cap_gb"))
        if "enabled" in body:
            term_snapshot.set_enabled(SNAP_ROOT, bool(body.get("enabled")))
    except Exception as e:  # noqa: BLE001
        return json_err(f"保存配置失败：{e}")
    return json_ok({"enabled": term_snapshot.is_enabled(SNAP_ROOT),
                    "exclude_ips": term_snapshot.get_exclude_ips(SNAP_ROOT),
                    "cap_gb": term_snapshot.get_cap_gb(SNAP_ROOT)})


async def api_termsnap_cleanup(request: web.Request) -> web.Response:
    """手动清理：body 可选 {"days": N}——删除 N 天前的段（默认 30）；容量上限读配置（body 可带 cap_gb 临时覆盖）。"""
    days = None
    cap_gb = None
    try:
        body = await request.json()
        days = int(body.get("days") or 0) or None
        if body.get("cap_gb") is not None:
            cap_gb = max(1, min(1024, int(body.get("cap_gb"))))
    except Exception:  # noqa: BLE001
        days = None
        cap_gb = None
    try:
        max_total = term_snapshot.get_cap_gb(SNAP_ROOT) * 1024 * 1024 * 1024 if cap_gb is None \
            else cap_gb * 1024 * 1024 * 1024
        if days:
            result = term_snapshot.cleanup(SNAP_ROOT, keep_days=max(1, min(3650, days)), max_total=max_total)
        else:
            result = term_snapshot.cleanup(SNAP_ROOT, max_total=max_total)
    except Exception as e:  # noqa: BLE001
        return json_err(f"清理失败：{e}")
    return json_ok(result)


async def api_termsnap_open_folder(request: web.Request) -> web.Response:
    """在 Windows 资源管理器中打开快照存储目录（用户可手动清理文件）。"""
    try:
        SNAP_ROOT.mkdir(parents=True, exist_ok=True)
        os.startfile(str(SNAP_ROOT))  # noqa: S606 本机受控路径
    except Exception as e:  # noqa: BLE001
        return json_err(f"打开目录失败：{e}")
    return json_ok({"path": str(SNAP_ROOT)})


async def api_btrfs_balance_start(request: web.Request) -> web.Response:
    """后台启动 btrfs balance：dusage 必填（1-100），musage=1 时同步平衡元数据，full=1 全量。"""
    mount = request.query.get("mount", "")
    if not mount:
        return json_err("缺少 mount 参数")
    try:
        dusage = int(request.query.get("dusage", "10"))
    except ValueError:  # noqa: PERF203
        dusage = 10
    session = get_session(request.query.get("sid", ""))
    if request.query.get("token") != session.tool_token:
        return json_err("连接已改变，请重新探测后操作", code=409)
    try:
        result = await session.btrfs_balance_start(
            mount, dusage,
            musage=request.query.get("musage") == "1",
            full=request.query.get("full") == "1")
    except Exception as e:  # noqa: BLE001
        return json_err(f"balance 启动失败：{e}", code=502)
    return json_tool(result)



async def api_btrfs_balance_status(request: web.Request) -> web.Response:
    """btrfs balance status 查询（running 含 chunks 进度；结束后解析日志 relocate 结果）。"""
    mount = request.query.get("mount", "")
    if not mount:
        return json_err("缺少 mount 参数")
    session = get_session(request.query.get("sid", ""))
    try:
        result = await session.btrfs_balance_status(mount)
    except Exception as e:  # noqa: BLE001
        return json_err(f"balance 状态查询失败：{e}", code=502)
    return json_tool(result)



async def api_btrfs_balance_cancel(request: web.Request) -> web.Response:
    """取消进行中的 btrfs balance（当前数据块处理完后安全停止）。"""
    mount = request.query.get("mount", "")
    if not mount:
        return json_err("缺少 mount 参数")
    session = get_session(request.query.get("sid", ""))
    if request.query.get("token") != session.tool_token:
        return json_err("连接已改变，请重新探测后操作", code=409)
    try:
        result = await session.btrfs_balance_cancel(mount)
    except Exception as e:  # noqa: BLE001
        return json_err(f"balance 取消失败：{e}", code=502)
    return json_tool(result)



async def api_snapshot_create(request: web.Request) -> web.Response:
    """创建 LVM 快照：参数 vg, lv, size（如 9G），可选 img（镜像路径）。"""
    sid = request.query.get("sid", "")
    vg = request.query.get("vg", "")
    lv = request.query.get("lv", "")
    size = request.query.get("size", "")
    img = request.query.get("img", "/overlay/snap.img")
    if not vg or not lv or not size:
        return json_err("缺少参数：vg / lv / size 均为必填")
    session = get_session(sid)
    if request.query.get("token") != session.tool_token:
        return json_err("连接已改变，请重新探测后操作", code=409)
    try:
        result = await session.snapshot_create(vg, lv, size, img)
    except Exception as e:  # noqa: BLE001
        return json_err(f"快照创建失败：{e}", code=502)
    return json_tool(result)



async def api_snapshot_delete(request: web.Request) -> web.Response:
    """删除快照并清理。参数 vg、snap，可选 img。"""
    sid = request.query.get("sid", "")
    vg = request.query.get("vg", "")
    snap = request.query.get("snap", "snap")
    img = request.query.get("img", "/overlay/snap.img")
    if not vg or not snap:
        return json_err("缺少参数：vg / snap")
    session = get_session(sid)
    if request.query.get("token") != session.tool_token:
        return json_err("连接已改变，请重新探测后操作", code=409)
    try:
        result = await session.snapshot_delete(vg, snap, img)
    except Exception as e:  # noqa: BLE001
        return json_err(f"快照删除失败：{e}", code=502)
    return json_tool(result)



async def api_snapshot_restore(request: web.Request) -> web.Response:
    """用快照还原并清理。参数 vg、snap，可选 img。"""
    sid = request.query.get("sid", "")
    vg = request.query.get("vg", "")
    snap = request.query.get("snap", "snap")
    img = request.query.get("img", "/overlay/snap.img")
    if not vg or not snap:
        return json_err("缺少参数：vg / snap")
    session = get_session(sid)
    if request.query.get("token") != session.tool_token:
        return json_err("连接已改变，请重新探测后操作", code=409)
    try:
        result = await session.snapshot_restore(vg, snap, img)
    except Exception as e:  # noqa: BLE001
        return json_err(f"快照还原失败：{e}", code=502)
    return json_tool(result)



async def api_snapshot_restore_progress(request: web.Request) -> web.Response:
    """v1.94：快照还原后台合并进度。返回 job 状态（merging/cleaning/done/error/none）。"""
    sid = request.query.get("sid", "")
    session = get_session(sid)
    job = getattr(session, "restore_job", None)
    if not job:
        return json_ok({"status": "none"})
    return json_ok({k: job.get(k) for k in
                    ("status", "percent", "remaining", "total",
                     "msg", "steps", "device", "vg", "snap", "id", "warning", "started_at")})



async def api_btdu_info(request: web.Request) -> web.Response:
    return json_tool(await get_session(request.query.get("sid", "")).btdu_info())


async def api_btdu_install(request: web.Request) -> web.Response:
    session = get_session(request.query.get("sid", ""))
    if request.query.get("token") != session.tool_token:
        return json_err("连接已改变，请重新检测后操作", code=409)
    return json_tool(await session.btdu_install(request.query.get("mount", "")))


async def api_volume_occupants(request: web.Request) -> web.Response:
    """v1.95：扫描占用指定挂载点的进程（按服务/容器/会话归并）。参数 mount。"""
    sid = request.query.get("sid", "")
    mount = request.query.get("mount", "")
    session = get_session(sid)
    try:
        result = await session.volume_occupants(mount)
    except Exception as e:  # noqa: BLE001
        return json_err(f"占用扫描失败：{e}", code=502)
    return json_tool(result)



async def api_volume_service(request: web.Request) -> web.Response:
    """v1.95：停用/启动占用卷的服务。参数 unit、action（stop/start）。"""
    sid = request.query.get("sid", "")
    unit = request.query.get("unit", "")
    action = request.query.get("action", "")
    if not unit or not action:
        return json_err("缺少参数：unit / action")
    if not request.query.get('mount') or not request.query.get('scan_id'):
        return json_err('请先扫描目标存储卷', code=409)
    session = get_session(sid)
    if request.query.get("token") != session.tool_token:
        return json_err("连接已改变，请重新探测后操作", code=409)
    try:
        result = await session.volume_service_ctl(unit, action, request.query.get("mount", ""), request.query.get("scan_id", ""))
    except Exception as e:  # noqa: BLE001
        return json_err(f"服务操作失败：{e}", code=502)
    return json_tool(result)



async def api_sftp_upload(request: web.Request) -> web.Response:
    sid = request.query.get("sid", "")
    path = request.query.get("path", "")
    use_shell = request.query.get("shell") == "1"
    upload_id = request.query.get("upload_id", "")
    session = _file_session(request.query)
    if not path:
        return json_err("目标路径为空")
    job = _upload_job(request)
    if not job or job['started'] or job['cancel'].is_set():
        return json_err('上传任务已失效，请重试', code=409)
    job['started'] = True
    job['expiry'].cancel()
    def progress(count):
        job['written'] = count
    try:
        size = request.content_length
        if size is None or not 0 <= size <= 256 * 1024 * 1024:
            return json_err('上传文件长度无效或超过 256 MB')
        upload = session.shell_upload if use_shell else session.upload
        real_path, was_renamed = await upload(path, request.content, cancel_ev=job['cancel'],
                                             size=size, progress=progress)
    except asyncio.CancelledError:
        # 前端取消：清理令牌，返回专门的取消标记
        return json_ok({"cancelled": True, "path": path})
    except Exception as e:  # noqa: BLE001
        return json_err(f"上传失败：{e}", code=502)
    finally:
        UPLOADS.pop(upload_id, None)
    return json_ok({"path": real_path, "saved_as": os.path.basename(real_path),
                    "renamed": was_renamed})


# ---------------------------------------------------------------------------
# WebSocket 终端
# ---------------------------------------------------------------------------
async def ws_terminal(request: web.Request) -> web.Response:
    sid = request.query.get("sid", "")
    session = get_session(sid)
    ws = web.WebSocketResponse(heartbeat=30)
    await ws.prepare(request)

    # 同一临时会话先收拢旧桥接，再创建 shell，防止旧任务争读新 stdout。
    recording = getattr(session, "recording", None)
    if recording is None:
        label = (getattr(session, "recording_label", getattr(session, "name", "")) or "").strip()
        recording = session.recording = term_snapshot.SessionRecording(SNAP_ROOT, sid, label)
    try:
        await recording.acquire()
    except (ValueError, asyncio.CancelledError):
        await ws.close()
        return ws
    rows, cols = 24, 80
    try:
        stdout, stdin = await session.ensure_shell(rows, cols)
    except asyncio.CancelledError:
        recording.release()
        await ws.close()
        raise
    except Exception as e:  # noqa: BLE001
        recording.release()
        boot_log(f"terminal {sid[:8]}: shell 启动失败：{e}")
        # 若 SSH 连接已彻底断开，向前端发送 session_gone，避免前端无限重连刷屏
        if session.status == "closed":
            await ws.send_json({"type": "session_gone", "reason": f"SSH 连接已断开：{e}"})
        else:
            await ws.send_json({"type": "error", "message": f"Shell 启动失败：{e}"})
        await ws.close()
        return ws
    stderr = session.stderr
    shell_opened_at = time.time()
    shell_bytes = 0
    stderr_chunks: list[bytes] = []
    boot_log(f"terminal {sid[:8]}: shell 已启动，准备双向转发（auto_sudo={session.auto_sudo}）")

    # 文件属于临时会话：重连、改 IP/端口均续写，排除策略仍逐次检查。
    snap_rec = None
    if term_snapshot.is_enabled(SNAP_ROOT) and not term_snapshot.host_excluded(SNAP_ROOT, session.host):
        try:
            connection = getattr(session, "tool_token", None)
            cached_connection, cached_sn = getattr(session, "_recording_sn", (None, ""))
            snap_rec = recording.begin(f"{session.username}@{session.host}:{session.port}",
                connection=connection, device_sn=cached_sn if cached_connection == connection else "")
            if snap_rec is not None:
                boot_log(f"terminal {sid[:8]}: 会话记录续写 {snap_rec.name}")
        except Exception as e:  # noqa: BLE001
            boot_log(f"terminal {sid[:8]}: 会话记录启动失败（不影响终端）：{e!r}")
            snap_rec = None

    # 自动 sudo -i：改为「提示符驱动」——先发 `sudo -i`，再在输出流里检测到
    # `[sudo] password` 提示后才注入登录密码。不再使用固定延时，避免绿联 NAS
    # sudo 提示节奏对不上时密码发早/发晚导致 sudo 失败、shell 退出、终端秒断。
    SUDO_PROMPT_RE = re.compile(
        r"\[sudo\]\s*password for|password\s*for\s+\S+:|password\s*:", re.I)
    sudo = {"sudo_sent": False, "pass_sent": False}

    # 设备信息主动推送：连接成功（首次收到真实数据）及 sudo 提权完成后，
    # 立即采集一次并通过 WebSocket 推给前端，免去前端等待 10 秒轮询的首屏延迟。
    devinfo = {"requested": False, "pending": False}
    background = set()

    def spawn_background(coroutine):
        task = asyncio.create_task(coroutine)
        background.add(task)
        task.add_done_callback(background.discard)
        task.add_done_callback(_consume_background_result)

    def schedule_device_info(reason):
        if session.light_mode or devinfo["pending"]:
            return
        devinfo["pending"] = True
        spawn_background(_push_device_info(reason))

    async def _push_device_info(reason: str):
        try:
            info = await _get_device_info(session)
            if ws.closed or session.stdin is not stdin:
                return
            await ws.send_json({"type": "device_info", "data": info})
            boot_log(f"terminal {sid[:8]}: 已推送设备信息（{reason}）")
        except Exception as e:  # noqa: BLE001
            boot_log(f"terminal {sid[:8]}: 设备信息推送失败（{reason}）：{e!r}")
        finally:
            devinfo["pending"] = False

    async def _auto_sudo_task():
        if not (session.auto_sudo and session.password):
            return
        try:
            await asyncio.sleep(0.3)                 # 等 shell 启动、打印 banner
            if stdin.is_closing():
                return
            # 二进制通道下 stdin.write() 接收 bytes
            # v1.89：先 cd / 再 sudo -i——登录 bash 与 sudo 父进程的 cwd 若停在
            # 用户 home（/home/xx），会一直占用 home 所在存储，导致用户卸载该
            # 存储时报 target busy；cd / 后两进程 cwd 均为 /，不再锁住任何存储卷。
            # （sudo -i 内层 bash 虽会切到 /root，但 sudo 父进程 cwd 保持调用时的目录）
            stdin.write(b"cd / && sudo -i\n")        # 回根目录后请求交互式 root shell
            sudo["sudo_sent"] = True
            boot_log(f"terminal {sid[:8]}: 自动 sudo -i 已发送 `cd / && sudo -i`")
        except Exception as e:  # noqa: BLE001
            boot_log(f"terminal {sid[:8]}: 自动 sudo -i 异常：{e!r}")

    if session.auto_sudo and session.password:
        spawn_background(_auto_sudo_task())

    recent = b""   # 滚动窗口，用于检测 sudo 密码提示

    async def pump_ssh_to_ws():
        nonlocal recent, shell_bytes
        WS_CHUNK = 8192  # WebSocket 单帧上限，避免单条消息过大造成前端背压
        try:
            while True:
                # 二进制通道下 read() 返回 bytes（encoding=None）；
                # 容错解码：遇到非法字节（如 gzip 日志）替换为 U+FFFD。
                data = await stdout.read(8192)
                if isinstance(data, str):
                    data = data.encode("utf-8", "replace")
                if data == b"":
                    elapsed = time.time() - shell_opened_at
                    boot_log(f"terminal {sid[:8]}: SSH 通道 EOF（shell 退出） elapsed={elapsed:.2f}s bytes={shell_bytes}")
                    recent_text = recent.decode("utf-8", "replace")[-300:]
                    if recent_text:
                        boot_log(f"terminal {sid[:8]}: EOF 前近期输出：{recent_text!r}")
                    if stderr_chunks:
                        boot_log(f"terminal {sid[:8]}: EOF 前 stderr：{b''.join(stderr_chunks).decode('utf-8','replace')[-300:]!r}")
                    try:
                        if session.stdin is stdin:
                            session.status = "closed"
                    except Exception:  # noqa: BLE001
                        pass
                    try:
                        if elapsed < 1.5 and shell_bytes < 200:
                            await ws.send_json({
                                "type": "shell_refused",
                                "reason": "远端 shell 在建立后极短时间内退出，可能是该账户无交互式 shell 权限。",
                            })
                        else:
                            await ws.send_json({"type": "closed", "reason": "shell exited"})
                    except Exception:  # noqa: BLE001
                        pass
                    break
                if data:
                    shell_bytes += len(data)
                    # v2.22 终端快照：tee 一份原始字节到本地（同线程同步写，开销极小）
                    if snap_rec is not None:
                        snap_rec.write(data)
                    # 首次收到真实 shell 输出：连接真正可用，立即推送一次设备信息
                    if not devinfo["requested"]:
                        devinfo["requested"] = True
                        schedule_device_info("connected")
                    # 提示符驱动的 sudo 密码注入（仅在尚未注入且检测到提示时）
                    if session.auto_sudo and session.password and not sudo["pass_sent"]:
                        recent = (recent + data)[-1024:]
                        if SUDO_PROMPT_RE.search(recent.decode("utf-8", "replace")):
                            stdin.write(session.password.encode("utf-8", "replace") + b"\n")
                            sudo["pass_sent"] = True
                            boot_log(f"terminal {sid[:8]}: 检测到 sudo 密码提示，已注入密码")
                            # sudo -i 提权成功，信息更全（root 可读更多字段），再推一次覆盖
                            schedule_device_info("sudo")
                    # 分片发送：防止 WebSocket 单帧过大导致前端卡顿/背压，
                    # 每片之间让出事件循环，确保 keepalive 和其他协程不被饿死。
                    for i in range(0, len(data), WS_CHUNK):
                        if ws.closed:
                            return
                        await ws.send_bytes(data[i : i + WS_CHUNK])
                        await asyncio.sleep(0)
        except Exception as e:  # noqa: BLE001
            boot_log(f"terminal {sid[:8]}: pump_ssh_to_ws 异常：{e!r}")
            try:
                if session.stdin is stdin:
                    session.status = "closed"
            except Exception:  # noqa: BLE001
                pass
            try:
                await ws.send_json({"type": "closed", "reason": f"error: {e}"})
            except Exception:  # noqa: BLE001
                pass
    async def pump_stderr_to_log():
        if stderr is None:
            return
        try:
            while True:
                data = await stderr.read(4096)
                if isinstance(data, str):
                    data = data.encode("utf-8", "replace")
                if data == b"":
                    break
                if data:
                    stderr_chunks.append(data)
                    boot_log(f"terminal {sid[:8]} [stderr]: {data.decode('utf-8','replace')[:200]!r}")
        except Exception:  # noqa: BLE001
            pass

    async def pump_ws_to_ssh():
        try:
            async for msg in ws:
                if msg.type == WSMsgType.BINARY:
                    if not stdin.is_closing():
                        # 二进制通道：stdin.write() 直接接收 bytes；前端发送的是 UTF-8 编码的键击
                        payload = msg.data if isinstance(msg.data, (bytes, bytearray)) else msg.data.encode("utf-8", "replace")
                        stdin.write(payload)
                elif msg.type == WSMsgType.TEXT:
                    try:
                        obj = msg.json()
                        if obj.get("type") == "resize":
                            session.resize(int(obj.get("rows", 24)),
                                           int(obj.get("cols", 80)))
                        elif obj.get("type") == "data" and isinstance(obj.get("data"), str):
                            if not stdin.is_closing():
                                # 二进制通道：str 需编码为 bytes 写入
                                stdin.write(obj["data"].encode("utf-8", "replace"))
                    except Exception:  # noqa: BLE001
                        if not stdin.is_closing() and msg.data:
                            payload = msg.data.encode("utf-8", "replace") if isinstance(msg.data, str) else msg.data
                            stdin.write(payload)
                elif msg.type in (WSMsgType.CLOSE, WSMsgType.ERROR):
                    break
        except Exception:  # noqa: BLE001
            pass
        finally:
            try:
                # 旧 WS 的延迟关闭不能关掉同一会话刚创建的新 shell。
                if session.stdin is stdin:
                    await session._close_shell()
            except Exception:  # noqa: BLE001
                pass

    t1 = asyncio.create_task(pump_ssh_to_ws())
    t2 = asyncio.create_task(pump_ws_to_ssh())
    t3 = asyncio.create_task(pump_stderr_to_log())
    try:
        # stderr 可能先 EOF，只有任一主方向结束才收拢终端桥接。
        await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
    finally:
        recording.begin_cleanup()
        try:
            for task in {t1, t2, t3} | background:
                task.cancel()
            await asyncio.gather(t1, t2, t3, *background, return_exceptions=True)
            if session.stdin is stdin:
                await session._close_shell()
            if snap_rec is not None:
                await _finalize_recorder(snap_rec, stdout)
        finally:
            recording.release()
            await ws.close()
    return ws


# ---------------------------------------------------------------------------
# 静态资源
# ---------------------------------------------------------------------------
async def index(request: web.Request) -> web.Response:
    """返回 index.html，并把保存的主题以 __THEME__ 占位符注入，
    前端在解析前即可确定明暗，避免依赖不稳定的 WebView2 localStorage。"""
    try:
        html = (PUBLIC_DIR / "index.html").read_text(encoding="utf-8")
    except Exception:  # noqa: BLE001
        return web.FileResponse(PUBLIC_DIR / "index.html")
    theme = _load_theme()  # v1.75：主题名（light/dark/catppuccin/dracula/nord/tokyonight）
    html = html.replace("__THEME__", theme)
    # 转义双引号（& " 在属性值中不破坏 HTML），避免保存的连接名等含引号时
    # 注入到 data-settings="..." 导致属性提前闭合、前端解析失败、窗口尺寸回退默认。
    settings_json = json.dumps(SETTINGS, ensure_ascii=False).replace("&", "&amp;").replace('"', "&quot;")
    html = html.replace("__SETTINGS__", settings_json)
    return web.Response(text=html, content_type="text/html")


def _flush_for_update() -> None:
    """更新交接必须确认配置完整落盘，不沿用吞掉异常的普通节流保存。"""
    with _save_lock:
        if _save_timer is not None:
            _save_timer.cancel()
            _save_timer.join(timeout=2)
        data = json.dumps(SETTINGS, ensure_ascii=False)
        temporary = SETTINGS_FILE.with_suffix(".update.tmp")
        with open(temporary, "w", encoding="utf-8") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, SETTINGS_FILE)
        if json.loads(SETTINGS_FILE.read_text(encoding="utf-8")) != SETTINGS:
            raise OSError("更新前配置回读校验失败")


def _exit_for_update() -> None:
    # 正常销毁窗口；已由更新运行层关闭 SSH，不能使用强杀部署脚本。
    if webview.windows:
        webview.windows[0].destroy()
    else:
        _stop_server()


def _after_update_loaded(*_args) -> None:
    if len(sys.argv) == 4 and sys.argv[1] == "--after-update":
        try:
            write_health(sys.argv[2], sys.argv[3], _pe_file_version())
            boot_log("在线更新后窗口及版本健康确认成功")
        except Exception as exc:
            boot_log(f"在线更新健康确认失败：{exc}")


@web.middleware
async def _no_store_page(request, handler):
    """页面资源（/ 与 /static）禁缓存——WebView2 对无 Cache-Control 的 200 响应
    走启发式缓存（按 Last-Modified 新鲜度，可达数天），升级 exe 后端口/源不变
    仍会命中旧 HTML/JS，表现为"换了 exe 界面还是旧的"。"""
    resp = await handler(request)
    if request.path == "/" or request.path.startswith("/static"):
        resp.headers["Cache-Control"] = "no-store"
    return resp


@web.middleware
async def _preview_update_guard(request, handler):
    if UI_PREVIEW and request.path.startswith("/api/update/"):
        if request.method == "GET" and request.path == "/api/update/status":
            return web.json_response({"ok": True, "data": {
                "state": "idle", "busy": False, "available": False,
                "auto_check_enabled": False, "current_version": "2.40",
                "message": "UI 体验版不接入正式在线更新，请使用正式版检查更新。",
            }})
        return web.json_response({"ok": False, "message": "UI 体验版已隔离正式在线更新。"}, status=403)
    return await handler(request)


def build_app() -> web.Application:
    global _update_runtime, _shutdown_controller
    app = web.Application(middlewares=[_no_store_page, _preview_update_guard] if UI_PREVIEW else [_no_store_page])
    remote_decoder.install(app)
    background_tasks.install(app, get_session)
    _update_runtime = UpdateRuntime(manager, _app_data_dir(), SETTINGS,
                                    _pe_file_version, _flush_for_update, _exit_for_update)
    _update_runtime.install(app)
    archive = record_archive.install(app, SNAP_ROOT)
    _shutdown_controller = shutdown_archive.ShutdownArchive(manager, archive, _flush_for_update, _archive_exit_ready)
    _shutdown_controller.install(app, _cancel_window_close)
    _update_runtime.archive_callback = _shutdown_controller.before_update
    app.router.add_get("/api/health", health)
    app.router.add_get("/api/sessions", api_sessions_list)
    app.router.add_post("/api/sessions", api_session_create)
    app.router.add_post("/api/sessions/{sid}/stop", api_session_stop)
    app.router.add_post("/api/sessions/{sid}/reconnect", api_session_reconnect)
    app.router.add_post("/api/sessions/{sid}/duplicate", api_session_duplicate)  # v1.46 右键复制会话
    app.router.add_get("/api/sessions/{sid}/conn-info", api_session_conn_info)  # v1.85 右键复制 SSH 信息
    app.router.add_post("/api/sessions/{sid}/edit-info", api_session_edit_info)  # v1.90 右键编辑连接信息
    app.router.add_post("/api/sessions/{sid}/sftp-enable", api_session_sftp_enable)  # v1.70 手动连接 SFTP
    app.router.add_post("/api/sessions/{sid}/sftp-stop", api_session_sftp_stop)  # v1.97 手动停止 SFTP
    # v2.04：窗口控制 HTTP 端点——pywebview 桥在个别实例上会间歇失灵（拖动/缩放/
    # 窗口按钮全灭），改走本地 HTTP（页面本身由该服务器服务，永远可用）。仅本机可调。
    for _wname, _wh in (("geometry", api_window_geometry_http),
                        ("drag_prepare", api_window_drag_prepare_http),
                        ("title_drag", api_window_title_drag_http),
                        ("resize_start", api_window_resize_start_http),
                        ("resize", api_window_resize_http),
                        ("minimize", api_window_minimize_http),
                        ("maximize_toggle", api_window_maximize_http),
                        ("close", api_window_close_http)):
        app.router.add_post("/api/window/" + _wname, _wh)
    app.router.add_delete("/api/sessions/{sid}", api_session_delete)
    app.router.add_post("/api/probe", api_probe)
    app.router.add_get("/api/clipboard/read", api_clipboard_read)
    app.router.add_post("/api/clipboard/write", api_clipboard_write)
    app.router.add_get("/api/sftp/list", api_sftp_list)
    app.router.add_post("/api/sftp/mkdir", api_sftp_mkdir)
    app.router.add_get("/api/sftp/download", api_sftp_download)
    app.router.add_post("/api/sftp/download-to", api_sftp_download_to)
    app.router.add_post("/api/sftp/download-to-dir", api_sftp_download_to_dir)
    app.router.add_post("/api/sftp/upload/begin", api_sftp_upload_begin)
    app.router.add_get('/api/sftp/upload/progress', api_sftp_upload_progress)
    app.router.add_post("/api/sftp/upload/cancel", api_sftp_upload_cancel)
    app.router.add_post("/api/sftp/upload", api_sftp_upload)
    app.router.add_get("/api/saved", api_saved_list)
    app.router.add_post("/api/saved", api_saved_save)
    app.router.add_put("/api/saved", api_saved_replace)
    app.router.add_delete("/api/saved", api_saved_delete)
    app.router.add_put("/api/saved/rename", api_saved_rename)
    app.router.add_get("/api/services", api_services_check)
    app.router.add_get("/api/smart", api_smart_check)
    app.router.add_get("/api/device/info", api_device_info)
    app.router.add_get("/api/version", api_version)  # v1.59 左上角版本号（读 EXE 版本资源）
    app.router.add_get("/api/lvm/info", api_lvm_info)
    app.router.add_post("/api/snapshot/create", api_snapshot_create)
    app.router.add_post("/api/snapshot/delete", api_snapshot_delete)
    app.router.add_post("/api/snapshot/restore", api_snapshot_restore)
    app.router.add_get("/api/snapshot/restore/progress", api_snapshot_restore_progress)  # v1.94 合并进度
    app.router.add_get("/api/volume/occupants", api_volume_occupants)  # v1.95 卷占用扫描
    app.router.add_get("/api/btdu/info", api_btdu_info)
    app.router.add_post("/api/btdu/install", api_btdu_install)
    app.router.add_post("/api/volume/service", api_volume_service)  # v1.95 服务停启
    app.router.add_post("/api/bcache/recovery", api_bcache_recovery)
    app.router.add_get("/api/bcache/info", api_bcache_info)  # v1.54 bcache 卸载模块
    app.router.add_post("/api/bcache/unload", api_bcache_unload)  # v1.54 bcache 卸载模块
    # v1.79 BTRFS 平衡（balance）：扫描 /volume* btrfs 卷、fi us 解析、后台 balance、状态轮询、取消
    app.router.add_get("/api/btrfs/scan", api_btrfs_scan)
    app.router.add_get("/api/btrfs/info", api_btrfs_info)
    app.router.add_get("/api/btrfs/overview", api_btrfs_overview)  # v1.81 每卷健康度 + balance 进度总览
    app.router.add_get("/api/btrfs/balance/overview", api_btrfs_balance_overview)  # v2.14 轻量 balance 总览（20s watch）
    # v2.22 终端快照
    app.router.add_get("/api/termsnap/list", api_termsnap_list)
    app.router.add_get("/api/termsnap/raw", api_termsnap_raw)
    app.router.add_get("/api/termsnap/text", api_termsnap_text)
    app.router.add_get("/api/termsnap/lines", api_termsnap_lines)      # v2.22 行范围分页
    app.router.add_get("/api/termsnap/search", api_termsnap_search)    # v2.22 全量搜索
    app.router.add_post("/api/termsnap/export", api_termsnap_export)   # v2.22 另存为导出
    app.router.add_post("/api/termsnap/npp-open", api_termsnap_npp_open)  # v2.22 Notepad++ 打开/跳行
    app.router.add_get("/api/termsnap/toggle", api_termsnap_toggle)
    app.router.add_post("/api/termsnap/toggle", api_termsnap_toggle)
    app.router.add_post("/api/termsnap/cleanup", api_termsnap_cleanup)
    app.router.add_get("/api/termsnap/config", api_termsnap_config_get)   # v2.22.1 排除 IP 列表读取
    app.router.add_post("/api/termsnap/config", api_termsnap_config_set)  # v2.22.1 排除 IP 列表保存
    app.router.add_post("/api/termsnap/open-folder", api_termsnap_open_folder)  # v2.22.1 资源管理器打开快照目录
    app.router.add_post("/api/btrfs/balance/start", api_btrfs_balance_start)
    app.router.add_get("/api/btrfs/balance/status", api_btrfs_balance_status)
    app.router.add_post("/api/btrfs/balance/cancel", api_btrfs_balance_cancel)
    app.router.add_get("/ws/terminal", ws_terminal)
    app.router.add_get("/", index)
    app.router.add_static("/static", PUBLIC_DIR)
    return app


# ---------------------------------------------------------------------------
# 服务线程（在独立线程中常驻运行 aiohttp）
# ---------------------------------------------------------------------------
SERVER_URL: str | None = None
_server_loop: asyncio.AbstractEventLoop | None = None
_server_stop: asyncio.Event | None = None
_server_ready = threading.Event()
_server_lock = threading.Lock()
_server_error: str | None = None


def _set_server_ready(url: str) -> None:
    """线程安全地设置服务 URL 并通知主线程。"""
    global SERVER_URL
    with _server_lock:
        SERVER_URL = url
    _server_ready.set()


def _set_server_error(msg: str) -> None:
    """记录服务启动错误，让主线程在超时后给出更明确的提示。"""
    global _server_error
    with _server_lock:
        _server_error = msg
    boot_log(f"服务启动错误：{msg}")


async def _self_check(url: str) -> bool:
    """启动后做一个简单的 HTTP 自检测试，确保端口真的可访问。"""
    import aiohttp
    timeout = aiohttp.ClientTimeout(total=3)
    try:
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.get(url + "api/health") as resp:
                return resp.status == 200
    except Exception as e:  # noqa: BLE001
        boot_log(f"HTTP 自检失败：{e}")
        return False


def _run_server() -> None:
    """在独立线程中启动 aiohttp 服务，直到收到停止信号。"""
    global _server_loop, _server_stop
    _server_stop = asyncio.Event()
    loop = asyncio.new_event_loop()
    _server_loop = loop
    asyncio.set_event_loop(loop)

    async def _serve() -> None:
        app = build_app()
        runner = web.AppRunner(app)
        await runner.setup()
        # 循环尝试：处理旧进程退出后端口仍处在 TIME_WAIT 的情况
        # reuse_address=True 允许复用处于 TIME_WAIT 的本地端口（Windows 同样有效）
        max_rounds = 60
        for attempt in range(1, max_rounds + 1):
            for port in PORTS:
                try:
                    site = web.TCPSite(runner, "127.0.0.1", port, reuse_address=True)
                    await site.start()
                    _save_used_port(port)
                except OSError as e:
                    winerr = getattr(e, "winerror", None)
                    if winerr == 10048 or "address already in use" in str(e).lower():
                        print(f"[NAS-SSH] 端口 {port} 被占用，尝试下一个…")
                        boot_log(f"端口 {port} 被占用，尝试下一个端口")
                        continue
                    _set_server_error(f"无法绑定本地端口：{e}")
                    return
                url = f"http://127.0.0.1:{port}/"
                print(f"[NAS-SSH] 服务已启动：{url}")
                boot_log(f"本地服务已启动：{url}")
                # 自检：确保 HTTP 端口真的在响应
                if not await _self_check(url):
                    boot_log(f"端口 {port} 监听成功但 HTTP 自检未通过，仍视为可用")
                _set_server_ready(url)
                _update_runtime.start()
                await _server_stop.wait()  # 常驻，直到窗口关闭
                await _update_runtime.close()
                await runner.cleanup()
                return
            if attempt < max_rounds:
                boot_log(f"第 {attempt} 轮端口尝试均被占用，等待 0.5 秒后重试（可能是旧进程正在释放端口）")
                await asyncio.sleep(0.5)
        _set_server_error("14222-14333 端口均被占用")
        boot_log("14222-14333 端口均被占用，启动失败")

    try:
        loop.run_until_complete(_serve())
    except Exception as e:  # noqa: BLE001
        _set_server_error(f"服务线程异常：{e}")
        boot_log(f"服务线程异常：{e}")


def _stop_server() -> None:
    """通知服务线程停止并退出。"""
    if _server_loop is not None and _server_stop is not None:
        try:
            _server_loop.call_soon_threadsafe(_server_stop.set)
        except Exception:  # noqa: BLE001
            pass


def _on_window_resized() -> None:
    """窗口被拖拽缩放后，保存最新宽高。

    处于「工作区最大化」态时不保存（避免把最大化尺寸记成普通尺寸，导致还原错乱）。
    """
    try:
        if _NATIVE_CHROME is not None and _NATIVE_CHROME.enabled:
            # Persist the actual resized window, not a queued restore request
            # that may still be waiting behind its maximize animation.
            if (_NATIVE_CHROME.user.IsIconic(_NATIVE_CHROME.hwnd) or
                    _NATIVE_CHROME.user.IsZoomed(_NATIVE_CHROME.hwnd)):
                return
        elif _is_workarea_maximized():
            return
        w = webview.windows[0].width
        h = webview.windows[0].height
        _persist_ui_state({"window": {"w": int(w), "h": int(h)}})
    except Exception:  # noqa: BLE001
        pass


def _on_window_maximized() -> None:
    # 注意：这里**不要**写 settings 的 maximized 字段。
    # 我们自己的「工作区最大化」态由 _maximize_to_workarea / _restore_normal_geometry
    # 内的 _persist_ui_state 显式持久化。WinForms 的 on_resize 会因我们置的
    # WS_MAXIMIZE 风格位把 WindowState 反推为 Maximized 并触发本事件——若在这里也写
    # settings，会污染"是否真正最大化"的真相，导致首次点击最大化只移位不大。
    # 这里只负责同步前端按钮图标。
    try:
        if _NATIVE_CHROME is not None and _NATIVE_CHROME.enabled:
            return
        _notify_max_state(True)
    except Exception:  # noqa: BLE001
        pass


def _on_window_restored() -> None:
    # 同上：只同步前端图标，不改写 settings.maximized。
    try:
        if _NATIVE_CHROME is not None and _NATIVE_CHROME.enabled:
            return
        _notify_max_state(False)
    except Exception:  # noqa: BLE001
        pass


def _notify_max_state(maximized: bool) -> None:
    """Schedule the title-bar icon without waiting for the window's message loop."""
    js = f"(window.__setMaxIcon && window.__setMaxIcon({str(maximized).lower()}));"
    try:
        window = webview.windows[0]
        if os.name != "nt":
            window.evaluate_js(js)
            return
        from System import Action
        form = window.native
        if form is None or form.IsDisposed or not form.IsHandleCreated:
            return

        def update_icon():
            try:
                if not form.IsDisposed:
                    # WebView2's completion also runs on this UI thread. The icon
                    # has no return value; never wait on this task from WndProc.
                    form.browser.webview.ExecuteScriptAsync(js)
            except Exception:
                pass  # The window may have closed since BeginInvoke.

        form.BeginInvoke(Action(update_icon))
    except Exception:
        pass  # An icon update is optional during startup and shutdown.



def _install_native_window(fallback, clamp, maximized=False) -> None:
    """Install once on the window thread; keep the legacy path as a fallback."""
    try:
        from System import Action
        form = webview.windows[0].native

        def post(callback):
            if form.IsDisposed or not form.IsHandleCreated:
                raise RuntimeError('窗口已关闭')
            form.BeginInvoke(Action(callback))

        def install():
            global _NATIVE_CHROME
            try:
                hwnd = _get_main_hwnd()
                if not hwnd or form.IsDisposed or not form.IsHandleCreated or form.Handle.ToInt64() != hwnd:
                    return
                if _NATIVE_CHROME is not None and _NATIVE_CHROME.enabled and _NATIVE_CHROME.hwnd == hwnd:
                    return
                _cancel_geometry_guard()
                clamp()

                def state_changed(value):
                    _persist_ui_state({'window': {'maximized': value}})
                    _notify_max_state(value)

                chrome = NativeChrome(hwnd, post, state_changed, _cancel_geometry_guard, boot_log)
                _NATIVE_CHROME = chrome
                chrome.install()
                if maximized:
                    chrome.show(3)
                boot_log('已启用 Windows 原生窗口过渡与工作区最大化')
            except Exception as exc:
                boot_log(f'原生窗口过渡不可用，使用兼容模式：{exc!r}')
                _NATIVE_CHROME = None
                fallback()
                if maximized:
                    _maximize_to_workarea()

        post(install)
    except Exception as exc:
        boot_log(f'窗口初始化失败：{exc!r}')
        fallback()
        clamp()
        if maximized:
            _maximize_to_workarea()


_close_lock = threading.Lock()
_close_pending = None
_close_approved = None
_shutdown_controller = None
_CLOSE_DISPATCH_TIMEOUT = 8.0


def _close_update_state() -> tuple[bool, bool]:
    """已提交的更新必须退出；准备替换文件期间暂不接受手动关闭。"""
    if _update_runtime is None:
        return False, False
    try:
        state = _update_runtime.status()
        committed = bool(state.get("committed"))
        return committed, bool(state.get("preparing")) and not committed
    except Exception:  # noqa: BLE001
        return False, True


def _clear_close_request_locked() -> None:
    global _close_pending
    if _close_pending is not None:
        timer = _close_pending.get("timer")
        if timer is not None:
            timer.cancel()
        _close_pending = None


def _clear_close_approval_locked() -> None:
    global _close_approved
    if _close_approved is not None:
        _close_approved["timer"].cancel()
        _close_approved = None


def _expire_close_approval(token) -> None:
    archived = False
    with _close_lock:
        if _close_approved and _close_approved["token"] == token:
            archived = _close_approved.get('archived', False)
            _clear_close_approval_locked()
    if archived:
        _archive_close_failed(token)


def _cancel_window_close(token) -> dict:
    with _close_lock:
        if not isinstance(token, str) or not _close_pending or token != _close_pending["token"]:
            return {"ok": False, "reason": "invalid_token"}
        if (_close_pending['phase'] == 'archiving' and _shutdown_controller is not None
                and _shutdown_controller.state['phase'] != 'idle'):
            return {"ok": False, "reason": "archive_in_progress"}
        _clear_close_request_locked()
    return {"ok": True}


def _archive_exit_ready(token) -> None:
    # Never invoke GUI destruction on the HTTP/event-loop thread.
    def finish():
        result = _confirm_window_close(token, archived=True)
        if not result.get('ok'):
            _archive_close_failed(token)
    threading.Thread(target=finish, daemon=True).start()


def _archive_close_failed(token) -> None:
    """Restore the same close request so archive UI can retry or stay open."""
    global _close_pending
    controller = _shutdown_controller
    with _close_lock:
        if (controller is None or controller.state['token'] != token
                or controller.state['phase'] != 'ready'
                or (_close_pending and _close_pending['token'] != token)):
            return
        _clear_close_approval_locked()
        _close_pending = {'token': token, 'phase': 'archiving', 'timer': None}
    _server_loop.call_soon_threadsafe(controller.exit_failed, token)


def _show_archive_close(token) -> None:
    try:
        webview.windows[0].evaluate_js(
            'window.AppCloseConfirmation && window.AppCloseConfirmation.archive(' + json.dumps(token) + ')')
    except Exception:
        pass


def _confirm_window_close(token, *, archived=False) -> dict:
    global _close_approved
    with _close_lock:
        if not isinstance(token, str) or not _close_pending or token != _close_pending["token"]:
            return {"ok": False, "reason": "invalid_token"}
        _, blocked = _close_update_state()
        if blocked:
            _clear_close_request_locked()
            return {"ok": False, "reason": "update_in_progress"}
        if _shutdown_controller is not None and not archived:
            if _close_pending['phase'] != 'archiving':
                if _close_pending.get('timer'):
                    _close_pending['timer'].cancel()
                _close_pending.update(phase='archiving', timer=None)
                try:
                    _server_loop.call_soon_threadsafe(_shutdown_controller.start, token)
                    threading.Thread(target=_show_archive_close, args=(token,), daemon=True).start()
                except Exception:
                    _close_pending['phase'] = 'shown'
                    return {"ok": False, "reason": "close_failed"}
            return {"ok": True, "archiving": True, "token": token}
        _clear_close_request_locked()
        try:
            timer = threading.Timer(_CLOSE_DISPATCH_TIMEOUT, _expire_close_approval, args=(token,))
            timer.daemon = True
            _close_approved = {"token": token, "timer": timer, "archived": archived}
            timer.start()
        except Exception:  # noqa: BLE001
            _clear_close_approval_locked()
            return {"ok": False, "reason": "close_failed"}
    try:
        # pywebview 的 JS API 本身运行在线程中；绝不能持锁调用 destroy，
        # 因为其 closing 回调需要在 GUI 线程中获取同一把锁。
        webview.windows[0].destroy()
        return {"ok": True}
    except Exception:  # noqa: BLE001
        with _close_lock:
            if _close_approved and _close_approved["token"] == token:
                _clear_close_approval_locked()
        return {"ok": False, "reason": "close_failed"}


def _expire_close_dispatch(token) -> None:
    with _close_lock:
        if (_close_pending and _close_pending["token"] == token
                and _close_pending["phase"] == "dispatch"):
            _clear_close_request_locked()
            boot_log("关闭确认界面未及时响应，保留窗口和 SSH 会话")


def _finish_close_dispatch(token, phase) -> bool:
    with _close_lock:
        if not _close_pending or _close_pending["token"] != token:
            return False
        if _close_pending["phase"] != "dispatch":
            return False
        timer = _close_pending.get("timer")
        if timer is not None:
            timer.cancel()
        _close_pending["timer"] = None
        _close_pending["phase"] = phase
        return True


def _dispatch_close_confirmation(token, count) -> None:
    with _close_lock:
        if not _close_pending or _close_pending["token"] != token:
            return
    if count == 0 and _shutdown_controller is not None:
        _confirm_window_close(token)
        return
    try:
        payload = json.dumps({"token": token, "count": count})
        shown = webview.windows[0].evaluate_js(
            "Boolean(window.AppCloseConfirmation && "
            f"window.AppCloseConfirmation.show({payload}))"
        )
    except Exception:  # noqa: BLE001
        shown = False
    if shown is True:
        _finish_close_dispatch(token, "shown")
        return
    if not _finish_close_dispatch(token, "native"):
        return
    # 页面尚未就绪/脚本失败时，仍须明确同意才能退出。此回退在后台线程
    # 执行，不占用 closing 事件；缺少原生对话框时也保持窗口打开。
    try:
        answer = ctypes.windll.user32.MessageBoxW(
            _get_main_hwnd() or 0,
            f"当前有 {count} 个 SSH 连接仍处于活跃状态，确定要退出吗？",
            "NAS-SSH-Client",
            0x124,  # MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2
        )
    except Exception:  # noqa: BLE001
        answer = 7
    if answer == 6:
        _confirm_window_close(token)
    else:
        _cancel_window_close(token)


def on_closing() -> bool:
    """立即取消首次关闭，再异步请求当前皮肤的确认框，避免 GUI 线程死锁。"""
    global _close_pending, _close_approved
    committed, blocked = _close_update_state()
    with _close_lock:
        if committed:
            _clear_close_request_locked()
            _clear_close_approval_locked()
            return True
        if blocked:
            _clear_close_request_locked()
            _clear_close_approval_locked()
            return False
        if _close_approved is not None:
            _clear_close_approval_locked()
            return True
        try:
            count = int(manager.active_count())
        except Exception:  # noqa: BLE001
            return False
        if count == 0 and _shutdown_controller is None:
            _clear_close_request_locked()
            return True
        if _close_pending is not None:
            return False
        try:
            token = os.urandom(24).hex()
            timer = threading.Timer(_CLOSE_DISPATCH_TIMEOUT, _expire_close_dispatch, args=(token,))
            timer.daemon = True
            _close_pending = {"token": token, "phase": "dispatch", "timer": timer}
            worker = threading.Thread(target=_dispatch_close_confirmation, args=(token, count), daemon=True)
            timer.start()
            worker.start()
        except Exception:  # noqa: BLE001
            _clear_close_request_locked()
    return False


_WINDOW_ICON_HANDLES = set()


def _set_app_identity() -> None:
    if os.name != "nt":
        return
    try:
        setter = ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID
        setter.argtypes = [ctypes.c_wchar_p]
        setter.restype = ctypes.c_long
        setter("NASFAETools.NASSSHClient.Preview" if UI_PREVIEW else "NASFAETools.NASSSHClient")
    except Exception:  # noqa: BLE001
        pass


def _apply_window_icon(*_) -> None:
    """任务栏/Alt+Tab 使用与 EXE 一致的图标；冻结构建无需额外解包资源。"""
    if os.name != "nt" or _WINDOW_ICON_HANDLES:
        return
    try:
        hwnd = _get_main_hwnd()
        if not hwnd:
            return
        icon_path = (Path(sys.executable) if getattr(sys, "frozen", False)
                     else BASE_DIR / "assets" / "app-icon.ico")
        if not icon_path.is_file():
            return
        extract = ctypes.windll.shell32.ExtractIconExW
        extract.argtypes = [ctypes.c_wchar_p, ctypes.c_int,
                            ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_void_p),
                            ctypes.c_uint]
        extract.restype = ctypes.c_uint
        large, small = ctypes.c_void_p(), ctypes.c_void_p()
        extract(str(icon_path), 0, ctypes.byref(large), ctypes.byref(small), 1)
        _WINDOW_ICON_HANDLES.update(h for h in (large.value, small.value) if h)
        if not _WINDOW_ICON_HANDLES:
            return
        send = ctypes.windll.user32.SendMessageW
        send.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
        send.restype = ctypes.c_ssize_t
        send(hwnd, 0x80, 1, large.value or small.value)  # WM_SETICON / ICON_BIG
        send(hwnd, 0x80, 0, small.value or large.value)  # WM_SETICON / ICON_SMALL
    except Exception:  # noqa: BLE001
        pass


def _release_window_icons(*_) -> None:
    try:
        destroy = ctypes.windll.user32.DestroyIcon
        destroy.argtypes = [ctypes.c_void_p]
        destroy.restype = ctypes.c_int
        for handle in _WINDOW_ICON_HANDLES:
            destroy(handle)
        _WINDOW_ICON_HANDLES.clear()
    except Exception:  # noqa: BLE001
        pass


def main() -> None:
    global SERVER_URL
    boot_log("程序启动")

    # 0) 先通过 HTTP 检测真正存活的旧实例（最可靠，超时 0.4s 避免拖慢冷启动）
    existing_url = _find_existing_instance_url(PROBE_PORTS, timeout=0.4)
    if existing_url:
        boot_log(f"检测到已有实例正在提供服务：{existing_url}，尝试激活旧窗口")
        if not _activate_existing_window(WINDOW_TITLE, max_wait=3.0):
            boot_log("未找到旧窗口，直接通过浏览器打开该地址")
            webbrowser.open(existing_url)
        return

    # 1) 互斥体检测：仅用于避免两个"冷启动"进程同时判定无人值守而都启动。
    #    端口由 reuse_address 复用，无需长时间等待旧进程退出，故等待上限压到 3 秒。
    mutex = _create_singleton_mutex(APP_MUTEX_NAME)
    if mutex is None:
        boot_log("检测到互斥体已存在，旧实例可能正在启动或正在退出")
        # 最多等待 3 秒：期间反复尝试激活窗口 / 探测旧实例是否已就绪
        for _ in range(15):  # 15 × 0.2s ≈ 3s
            if _activate_existing_window(WINDOW_TITLE, max_wait=0.2):
                boot_log("已激活旧窗口，当前进程退出")
                return
            if _find_existing_instance_url(PROBE_PORTS, timeout=0.3):
                # 旧实例已就绪（可能窗口未捕获），再次尝试聚焦
                _activate_existing_window(WINDOW_TITLE, max_wait=1.0)
                boot_log("旧实例已就绪，当前进程退出")
                return
            time.sleep(0.2)
        # 3 秒后仍无存活实例：旧进程已基本退出，端口在 reuse_address 下可复用，接管启动
        boot_log("等待后无存活实例，接管启动")
        mutex = _create_singleton_mutex(APP_MUTEX_NAME)
        if mutex is None:
            boot_log("创建互斥体再次失败，退出（避免与旧实例冲突）")
            return

    srv_thread: threading.Thread | None = None
    try:
        # 2) 启动后端服务线程
        srv_thread = threading.Thread(target=_run_server, daemon=True)
        srv_thread.start()

        # 3) 等待服务就绪（最多 ~15 秒；reuse_address 下端口可即时复用，通常 1-2 秒即就绪）
        ready = _server_ready.wait(timeout=15)
        with _server_lock:
            url = SERVER_URL if SERVER_URL else None
            err = _server_error
        if not ready or not url:
            boot_log(f"服务未能在预期时间内启动（ready={ready}, url={url}, err={err}）")
            detail = err or "可能是安全软件拦截了本地网络监听，或端口 14222-14333 被占用。"
            alert("NAS-SSH-Client - 启动失败",
                  f"本地服务未能在预期时间内启动。\n{detail}\n请查看日志：{BOOT_LOG}")
            return
        SERVER_URL = url

        # 4) 以原生独立窗口方式打开 UI（不再使用浏览器）
        try:
            boot_log(f"服务就绪，准备打开独立窗口：{SERVER_URL}")
            native_renderer = _prepare_window_renderer()
            win_cfg = SETTINGS.get("window", {})
            # 读取保存的窗口尺寸；异常值（缺失/0/过小）回退默认，避免窗口打不开或全屏最小
            try:
                win_w = int(win_cfg.get("w") or 0)
                win_h = int(win_cfg.get("h") or 0)
            except Exception:  # noqa: BLE001
                win_w, win_h = 0, 0
            if win_w < 900 or win_h < 600:
                win_w, win_h = 1180, 760

            # 4.5) 任务栏图标点击最小化/还原（frameless 无边框窗口默认不响应）
            GWL_WNDPROC = -4
            WM_SYSCOMMAND = 0x0112
            SC_MINIMIZE = 0xF020
            SC_RESTORE = 0xF120
            SC_MAXIMIZE = 0xF030
            WS_MINIMIZEBOX = 0x00020000
            _TASKBAR_WNDPROC_CB = None  # 防止回调被 GC
            # loaded 可重复触发；旧 HWND 的回调也保活到主进程退出，不能覆盖释放。
            _TASKBAR_WNDPROC_BY_HWND = {}

            def _clamp_window_into_workarea():
                """v2.05：把还原后可能在屏幕外的窗口钳回当前显示器工作区。

                双显示器/改过分辨率/远程会话切换后，保存的窗口几何可能落到
                可视区域之外（如 T=-606，标题栏在屏幕上方不可见）——用户会
                「拖不动、缩不了」。启动与 loaded 时各钳制一次。
                """
                try:
                    hwnd = _get_main_hwnd()
                    if not hwnd:
                        return
                    MONITOR_DEFAULTTONEAREST = 2
                    class _R(ctypes.Structure):
                        _fields_ = [("L", ctypes.c_long), ("T", ctypes.c_long),
                                    ("R", ctypes.c_long), ("B", ctypes.c_long)]
                    class _MI(ctypes.Structure):
                        _fields_ = [("cbSize", ctypes.c_uint), ("rcMonitor", _R),
                                    ("rcWork", _R), ("dwFlags", ctypes.c_uint)]
                    r = _R(); u32 = ctypes.windll.user32
                    u32.GetWindowRect(hwnd, ctypes.byref(r))
                    mi = _MI(); mi.cbSize = ctypes.sizeof(mi)
                    mon = u32.MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST)
                    u32.GetMonitorInfoW(mon, ctypes.byref(mi))
                    wa = mi.rcWork
                    w = r.R - r.L; h = r.B - r.T
                    # 高度/宽度超过工作区时收缩到工作区
                    nw = min(w, wa.R - wa.L); nh = min(h, wa.B - wa.T)
                    nx = min(max(r.L, wa.L), max(wa.R - nw, wa.L))
                    ny = min(max(r.T, wa.T), max(wa.B - nh, wa.T))
                    if (nx, ny, nw, nh) != (r.L, r.T, w, h):
                        u32.SetWindowPos(hwnd, 0, nx, ny, nw, nh, 0x0004)  # NOZORDER
                        boot_log(f"窗口几何已钳回工作区：({r.L},{r.T},{w}x{h}) → ({nx},{ny},{nw}x{nh})")
                except Exception as e:  # noqa: BLE001
                    boot_log(f"窗口钳制失败：{e!r}")

            def _install_taskbar_minimize_hook(*_):
                nonlocal _TASKBAR_WNDPROC_CB
                try:
                    hwnd = _get_main_hwnd()
                    if not hwnd or _client_window_pid(hwnd, WINDOW_TITLE) != os.getpid():
                        return
                    if hwnd in _TASKBAR_WNDPROC_BY_HWND:
                        return
                    # 给无边框窗口补上 WS_MINIMIZEBOX，任务栏才把它当普通窗口对待
                    style = _get_window_style(hwnd)
                    if not (style & WS_MINIMIZEBOX):
                        ctypes.windll.user32.SetWindowLongW(int(hwnd), -16, style | WS_MINIMIZEBOX)
                    # 子类化 WndProc，拦截 SC_MINIMIZE/SC_RESTORE
                    WNDPROC = ctypes.WINFUNCTYPE(
                        ctypes.c_ssize_t,
                        ctypes.wintypes.HWND,
                        ctypes.c_uint,
                        ctypes.wintypes.WPARAM,
                        ctypes.wintypes.LPARAM,
                    )

                    def _taskbar_wndproc(hwnd, msg, wParam, lParam):
                        if msg == 0x0231:  # WM_ENTERSIZEMOVE: manual native move/resize wins.
                            _cancel_geometry_guard()
                        if msg == WM_SYSCOMMAND:
                            cmd = wParam & 0xFFF0
                            if cmd == SC_MINIMIZE:
                                try:
                                    _cancel_geometry_guard()
                                    ctypes.windll.user32.ShowWindow(hwnd, 6)  # SW_MINIMIZE
                                except Exception:
                                    pass
                                return 0
                            if cmd == SC_RESTORE:
                                try:
                                    user32 = ctypes.windll.user32
                                    was_max = _is_workarea_maximized()
                                    if user32.IsIconic(hwnd):
                                        # Clear the minimized state before positioning the window.
                                        user32.ShowWindow(hwnd, SW_RESTORE)
                                        if was_max:
                                            _maximize_to_workarea()
                                    elif was_max:
                                        _restore_normal_geometry()
                                    else:
                                        user32.ShowWindow(hwnd, SW_RESTORE)
                                except Exception:
                                    pass
                                return 0
                            if cmd == SC_MAXIMIZE:
                                try:
                                    _maximize_to_workarea()
                                except Exception:
                                    pass
                                return 0
                        _CallWindowProc = ctypes.windll.user32.CallWindowProcW
                        _CallWindowProc.argtypes = [
                            ctypes.c_void_p, ctypes.wintypes.HWND, ctypes.c_uint,
                            ctypes.wintypes.WPARAM, ctypes.wintypes.LPARAM,
                        ]
                        _CallWindowProc.restype = ctypes.c_ssize_t
                        return _CallWindowProc(_old_wndproc, hwnd, msg, wParam, lParam)

                    cb = WNDPROC(_taskbar_wndproc)
                    # 64/32 位兼容：优先 SetWindowLongPtrW
                    try:
                        _SetWindowLongPtr = ctypes.windll.user32.SetWindowLongPtrW
                    except AttributeError:
                        _SetWindowLongPtr = ctypes.windll.user32.SetWindowLongW
                    _SetWindowLongPtr.argtypes = [
                        ctypes.wintypes.HWND, ctypes.c_int, ctypes.c_void_p
                    ]
                    _SetWindowLongPtr.restype = ctypes.c_void_p
                    if _client_window_pid(hwnd, WINDOW_TITLE) != os.getpid():
                        return
                    kernel32 = ctypes.windll.kernel32
                    kernel32.SetLastError.argtypes = [ctypes.c_uint]
                    kernel32.SetLastError.restype = None
                    kernel32.SetLastError(0)
                    _old_wndproc = _SetWindowLongPtr(int(hwnd), GWL_WNDPROC, cb)
                    if not _old_wndproc:
                        error = kernel32.GetLastError()
                        # WndProc 必须非空；即使 last-error 为 0 也不能安全转发。
                        raise OSError(error, "SetWindowLongPtrW 未返回有效的旧 WndProc")
                    _TASKBAR_WNDPROC_BY_HWND[hwnd] = cb
                    _TASKBAR_WNDPROC_CB = cb
                    boot_log("已安装任务栏最小化/还原钩子")
                except Exception as e:
                    boot_log(f"安装任务栏最小化钩子失败：{e}")

            _set_app_identity()
            window = _create_client_window(
                WINDOW_TITLE,
                SERVER_URL,
                width=win_w,
                height=win_h,
                min_size=(900, 600),
                text_select=True,
                frameless=True,
                easy_drag=False,  # 标题栏由应用交给 Windows 移动循环
                js_api=WindowApi(),
            )
            if window is not None:
                window.events.closing += on_closing
                window.events.resized += _on_window_resized
                window.events.maximized += _on_window_maximized
                window.events.restored += _on_window_restored
                # frameless 无边框窗口默认不响应任务栏图标点击，安装 WndProc 子类化钩子实现最小化/还原
                try:
                    window.events.loaded += _apply_window_icon
                    window.events.loaded += _log_renderer_diagnostics
                    window.events.closed += _release_window_icons
                    window.events.closed += lambda *_: remote_decoder.shutdown()
                    window.events.loaded += lambda *_: _install_native_window(
                        _install_taskbar_minimize_hook, _clamp_window_into_workarea,
                        bool(win_cfg.get('maximized')))
                    window.events.loaded += _after_update_loaded
                except Exception:  # noqa: BLE001
                    pass
                # Restore saved maximization only after the workarea handler is installed.
            # v2.02：启动前清除系统残留的光标圈定。其他程序（远程工具/叠加层）
            # 设置的 ClipCursor 若在其被强杀后残留，会使 frameless 窗口的
            # 模态移动循环（拖动/边缘缩放）失效——每次启动自愈，无需注销/重启。
            try:
                ctypes.windll.user32.ClipCursor(None)
                boot_log("已清除系统残留光标圈定（ClipCursor reset）")
            except Exception:  # noqa: BLE001
                pass
            try:
                _clamp_window_into_workarea()
            except Exception:  # noqa: BLE001
                pass
            boot_log("调用 webview.start() 打开窗口")
            webview.start(gui=native_renderer, debug=False)
            boot_log("窗口已关闭，准备退出")
        except Exception as e:  # noqa: BLE001
            # WebView2 不可用时（如缺失运行时/无桌面环境）退回浏览器，保证可用
            import traceback
            log_path = BOOT_LOG
            try:
                with open(log_path, "a", encoding="utf-8") as f:
                    f.write("NAS-SSH-Client WebView 启动回退：\n")
                    f.write(traceback.format_exc())
            except Exception:  # noqa: BLE001
                pass
            boot_log(f"WebView2 不可用，回退浏览器：{e}")
            alert("NAS-SSH-Client - 窗口模式不可用",
                  f"无法启用独立窗口（{e}）。\n\n"
                  "将优先使用已安装的 Microsoft Edge / Chrome 临时打开。\n"
                  "请安装或修复 Microsoft Edge WebView2 Runtime，然后重新启动本程序。\n"
                  "注意：安装 Edge 浏览器不等于已安装 WebView2 运行库。\n"
                  "微软官方下载：https://developer.microsoft.com/microsoft-edge/webview2/\n"
                  f"诊断日志：{BOOT_LOG}")
            _open_compatible_browser(SERVER_URL)
            try:
                while _server_stop is not None and not _server_stop.is_set():
                    time.sleep(1)
            except Exception:  # noqa: BLE001
                pass
    finally:
        boot_log("正在停止本地服务并退出")
        try:
            _flush_for_update()
        except Exception as exc:
            boot_log(f"退出时配置落盘失败：{exc}")
        _stop_server()
        if srv_thread is not None:
            srv_thread.join(timeout=5.0)
        _close_handle(mutex)


if __name__ == "__main__":
    main()
