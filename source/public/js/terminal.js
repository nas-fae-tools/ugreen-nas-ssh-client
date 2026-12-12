/* 终端管理：每个会话一个 xterm + WebSocket，切换标签时隐藏/显示。
   断线后自动重连（重开 shell），避免偶发断开后卡在「连接已断开」。 */
const TermMgr = (() => {
  const host = document.getElementById("term-host");
  const sessions = {}; // sid -> { div, term, fit, ws, closedByUser, refused, waitingKey, retries, needsSshReconnect, receivedData }
  const MAX_RETRIES = 5;
  let _scrollback = 5000; // 滚动缓冲行数，可由顶部栏滑动条动态调整

  function canInteract(s) {
    return s.div.style.display !== "none" && !document.body.classList.contains("snap-active");
  }

  function emitStatus(sid, status) {
    try {
      window.dispatchEvent(new CustomEvent("termstatus", { detail: { sid, status } }));
    } catch (e) {}
  }

  function invalidateRetry(s) {
    clearTimeout(s.retryTimer);
    s.retryGeneration = (s.retryGeneration || 0) + 1;
  }

  async function ensureSshThenConnect(s, sid) {
    const generation = s.retryGeneration;
    const obsolete = () => sessions[sid] !== s || s.closedByUser || generation !== s.retryGeneration;
    // 底层 SSH 已断，需要先重建 SSH，再开 WS
    try {
      emitStatus(sid, "connecting");
      const r = await fetch("/api/sessions/" + encodeURIComponent(sid) + "/reconnect", { method: "POST" });
      const j = await r.json();
      if (obsolete()) return;
      if (!j.ok) throw new Error(j.message || "SSH 重连失败");
      window.dispatchEvent(new CustomEvent('sessionreconnected', {detail: {sid, data: j.data}}));
      s.needsSshReconnect = false;
      connectWs(s, sid);
    } catch (e) {
      if (obsolete()) return;
      s.term.write("\r\n\x1b[31m[SSH 重连失败] " + e.message + "\x1b[0m\r\n");
      // 继续走 WS 重试计数
      onWsClose(s, sid);
    }
  }

  function onWsClose(s, sid) {
    if (s.closedByUser || s.refused || s.waitingKey) return;
    // 断开时重置 receivedData，这样重连成功后再次收到 shell 输出时才能触发 connected 状态
    s.receivedData = false;
    s.retries += 1;
    if (s.retries > MAX_RETRIES) {
      s.waitingKey = true;
      emitStatus(sid, "error");
      s.term.write("\r\n\x1b[31m[连接已断开，自动重连次数已达上限（5 次）]\x1b[0m\r\n");
      s.term.write("\x1b[33m按任意键重新发起连接，或点击左侧「重新连接」按钮。\x1b[0m\r\n");
      return;
    }
    emitStatus(sid, "connecting");
    s.term.write("\r\n\x1b[33m[连接已断开] 正在重连…（" + s.retries + "/" + MAX_RETRIES + "）\x1b[0m\r\n");
    invalidateRetry(s);
    const generation = s.retryGeneration;
    s.retryTimer = setTimeout(() => {
      if (generation === s.retryGeneration && sessions[sid] === s && !s.closedByUser && !s.refused && !s.waitingKey) {
        if (s.needsSshReconnect) ensureSshThenConnect(s, sid);
        else connectWs(s, sid);
      }
    }, 1500);
  }

  function connectWs(s, sid) {
    invalidateRetry(s);
    s.pasteAppearance.clear();
    const ws = new WebSocket(`/ws/terminal?sid=${encodeURIComponent(sid)}`);
    ws.binaryType = "arraybuffer";
    s.ws = ws;

    ws.onopen = () => {
      if (s.ws !== ws || s.closedByUser) return;
      // 注意：不要在这里重置 s.retries，否则每次 ws 握手成功都会回到 1
      fitAndResize(s);
      if (canInteract(s)) s.term.focus();
    };
    ws.onmessage = (ev) => {
      // v1.91：只处理「当前活跃」WS 的消息——reconnect() 换新 WS 后，旧 WS 的
      // 残留消息（ EOF/closed 等）不得再写入终端或触发状态机
      if (s.ws !== ws || s.closedByUser) { try { ws.close(); } catch (e) {} return; }
      if (typeof ev.data === "string") {
        try {
          const obj = JSON.parse(ev.data);
          if (obj.type === "error") {
            Status.toast("终端错误", obj.message, "err");
          } else if (obj.type === "shell_refused") {
            // 远端拒绝分配交互式 shell，继续重连无意义
            s.refused = true;
            emitStatus(sid, "error");
            s.term.write("\r\n\x1b[31m[终端不可用] " + (obj.reason || "远端 shell 被拒绝") + "\x1b[0m\r\n");
            s.term.write("\x1b[33m建议：尝试用 root 或具备交互式 shell 权限的账户登录；或检查 NAS 是否关闭了该用户的 SSH Shell 权限。\x1b[0m\r\n");
          } else if (obj.type === "session_gone") {
            // 底层 SSH 已断开，标记需要先重建 SSH，再关闭当前 WS 触发重试流程
            s.needsSshReconnect = true;
            s.term.write("\r\n\x1b[33m[连接已断开] " + (obj.reason || "SSH 连接已断开") + "，正在尝试重建…\x1b[0m\r\n");
            try { ws.close(); } catch (e) {}
          } else if (obj.type === "device_info") {
            // 后端在连接成功 / sudo 提权完成后主动推送的设备信息，立即渲染到面板
            window.dispatchEvent(new CustomEvent("devicedata", {
              detail: { sid, data: obj.data || {} },
            }));
          }
          // type === "closed" 由后端在 shell 退出/异常时下发，重连逻辑统一由 onclose 处理
        } catch (e) { /* ignore */ }
        return;
      }
      // 收到真实 shell 输出，说明连接真正可用，此时才重置重试计数
      if (!s.receivedData) {
        s.receivedData = true;
        s.retries = 0;
        s.needsSshReconnect = false;
        emitStatus(sid, "connected");
      }
      s.term.write(new Uint8Array(ev.data));
    };
    // v1.91：onclose 同样只认「当前活跃」WS——reconnect() 在 WS 存活时主动
    // close() 换新连接，旧 WS 的 close 事件若也走 onWsClose 会与新一轮 connectWs
    // 各开一条 WS，两条通道互相 ensure_shell 关对方的 shell → 无限重连循环
    //（v1.90「编辑连接信息」首次触发该场景，表现为保存后终端一直重连）。
    ws.onclose = () => {
      if (s.ws !== ws) return;
      s.pasteAppearance.clear();
      onWsClose(s, sid);
      // v2.22.13: 会话结束 → 刷新会话记录列表（"记录中"绿标待后台收尾完成后由轮询去除）
      setTimeout(() => { if (window.SnapMgr) { try { SnapMgr.refreshList(); } catch (e) {} } }, 1500);
    };
    ws.onerror = () => { /* 由 onclose 统一处理重连 */ };
  }

  function sendResize(s) {
    if (s.ws && s.ws.readyState === WebSocket.OPEN) {
      const {rows, cols} = s.term;
      // fit() also emits onResize. Send changed dimensions once, and always
      // initialize a replacement WebSocket even if its terminal size is equal.
      if (s.lastResize?.ws === s.ws && s.lastResize.rows === rows && s.lastResize.cols === cols) return;
      s.ws.send(JSON.stringify({ type: "resize", rows, cols }));
      s.lastResize = {ws:s.ws, rows, cols};
    }
  }

  function fitAndResize(s) {
    // xterm.js 字体/容器尺寸变更后，先 fit 再主动通知后端 resize
    if (!s) return;
    try {
      // FitAddon.fit clears the DOM renderer before resize. During native
      // sizing that paints a blank frame. The public resize API redraws cells
      // itself; measure with the addon and preserve the existing glyphs.
      const size = s.fit.proposeDimensions();
      if (size && Number.isFinite(size.cols) && Number.isFinite(size.rows)
          && (s.term.cols !== size.cols || s.term.rows !== size.rows)) {
        s.term.resize(size.cols, size.rows);
      }
    } catch (e) {}
    sendResize(s);
  }

  // Readline echoes a bracketed paste in reverse video. Mask that echo in the
  // DOM renderer only; the terminal buffer and bytes on the SSH channel stay intact.
  function bindPasteAppearance(term) {
    const rows = term.element.querySelector('.xterm-rows');
    let paste = null;
    function clear() {
      paste?.marker.dispose();
      paste = null;
    }
    term.buffer.onBufferChange(clear);
    term.onRender(({start, end}) => {
      if (!paste || !rows) return;
      const buffer = term.buffer.active;
      if (buffer.type !== 'normal' || !term.modes.bracketedPasteMode) { clear(); return; }
      const cursorRow = buffer.baseY + buffer.cursorY;
      const first = paste.marker.line;
      for (let y = Math.max(start, first - buffer.viewportY); y <= Math.min(end, cursorRow - buffer.viewportY); y++) {
        const row = rows.children[y];
        if (!row?.querySelector('.xterm-bg-257')) continue;
        const lineNumber = buffer.viewportY + y;
        const line = buffer.getLine(lineNumber);
        if (!line) continue;
        const from = lineNumber === first ? line.translateToString(false, 0, paste.column).length : 0;
        const to = lineNumber === cursorRow ? line.translateToString(false, 0, buffer.cursorX).length : Infinity;
        let offset = 0;
        for (const span of row.children) {
          const text = span.textContent;
          const next = offset + text.length;
          // 257 denotes xterm's inverse default color pair. Mouse selections,
          // explicit application colors and the caret have their own styling.
          if (offset >= from && next <= to && span.classList.contains('xterm-bg-257') &&
              !span.classList.contains('xterm-cursor') && (paste.text.includes(text) ||
                (paste.tabText && paste.tabText.includes(text.replace(/ +/g, ' '))))) {
            span.classList.add('term-paste-echo');
          }
          offset = next;
        }
      }
    });
    return {
      clear,
      onInput(data) {
        clear();
        const open = '\x1b[200~', close = '\x1b[201~';
        if (!rows || term.buffer.active.type !== 'normal' || !term.modes.bracketedPasteMode ||
            !data.startsWith(open) || !data.endsWith(close)) return;
        const marker = term.registerMarker(0);
        if (marker) {
          const text = data.slice(open.length, -close.length);
          paste = {marker, column: term.buffer.active.cursorX, text,
            tabText: text.includes('\t') ? text.replace(/[ \t]+/g, ' ') : ''};
        }
      },
    };
  }

  function attach(sid) {
    if (sessions[sid]) return sessions[sid];

    const div = document.createElement("div");
    div.style.height = "100%";
    div.style.width = "100%";
    div.style.display = "none";
    div.style.position = "relative";
    div.style.overflow = "hidden";
    host.appendChild(div);

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      scrollback: TermMgr._scrollback,
      fontFamily: 'Consolas, "Courier New", monospace',
      theme: TermMgr.termTheme(),
      minimumContrastRatio: termContrastRatio(),
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(div);

    const s = { div, term, fit, ws: null, closedByUser: false, refused: false, waitingKey: false, needsSshReconnect: false, receivedData: false, retries: 0 };
    sessions[sid] = s;
    s.pasteAppearance = bindPasteAppearance(term);

    // 键盘 / 尺寸事件绑定到当前 s.ws（重连后自动指向新连接）
    term.onData((data) => {
      if (s.waitingKey) {
        //  *重试达到上限后，按任意键重新发起连接
        s.waitingKey = false;
        s.retries = 0;
        s.term.write("\r\n\x1b[33m[重新连接中…]\x1b[0m\r\n");
        connectWs(s, sid);
        return;
      }
      if (s.ws && s.ws.readyState === WebSocket.OPEN) {
        s.ws.send(data);
        s.pasteAppearance.onInput(data);
      }
    });
    term.onResize((size) => sendResize(s));
    term.onRender(() => {
      if (!s.fitOnRender || s.div.style.display === "none") return;
      s.fitOnRender = false;
      // Hidden xterm instances measure characters on their first visible render.
      requestAnimationFrame(() => {
        if (s.div.isConnected && s.div.style.display !== "none") fitAndResize(s);
      });
    });

    // Ctrl + 滚轮缩放终端字体（不缩放整个页面）
    const FONT_SIZE_KEY = "nas-ssh-term-font-size";
    let savedFont = null;
    try {
      savedFont = localStorage.getItem(FONT_SIZE_KEY);
      if (savedFont === null) {
        savedFont = localStorage.getItem("ugreen-nas-ssh-term-font-size");
        if (savedFont !== null) localStorage.setItem(FONT_SIZE_KEY, savedFont);
      }
    } catch (e) {}
    if (savedFont) {
      const fs = parseInt(savedFont, 10);
      if (fs >= 8 && fs <= 32) term.options.fontSize = fs;
    }
    term.element.addEventListener("wheel", (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      let fs = term.options.fontSize || 13;
      if (e.deltaY < 0) fs += 1;
      else fs -= 1;
      if (fs < 8) fs = 8;
      if (fs > 32) fs = 32;
      term.options.fontSize = fs;
      // 字体尺寸是异步渲染的，立即 fit 可能拿到旧的字符宽度，导致 cols 错误
      requestAnimationFrame(() => {
        setTimeout(() => fitAndResize(s), 30);
      });
      try { localStorage.setItem(FONT_SIZE_KEY, String(fs)); } catch (e) {}
    }, { passive: false });

    // 复制/粘贴快捷键：Ctrl+Shift+C/V；Ctrl+C 在存在选区时复制
    bindClipboard(s);

    emitStatus(sid, "connecting");
    connectWs(s, sid);

    // 首次布局后适配
    setTimeout(() => fitAndResize(s), 50);

    return s;
  }

  function bindClipboard(s) {
    const { term, div } = s;
    let copying = null;
    let copyKeyHeld = false;
    const active = () => div.isConnected && canInteract(s);
    const selectionPosition = () => JSON.stringify(term.getSelectionPosition());

    function copySelection() {
      const text = term.getSelection();
      if (!text || copying) return;
      const position = selectionPosition();
      copying = (async () => {
        try {
          const r = await fetch("/api/clipboard/write", {
            method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({text}),
          });
          if (!(await r.json()).ok) throw Error();
          if (div.isConnected && position === selectionPosition() && text === term.getSelection()) {
            term.clearSelection();
          }
          if (active()) {
            Status.dismiss("复制成功");
            Status.toast("复制成功", "", "ok", 2000, {compact: true});
          }
          return true;
        } catch (_) {
          if (active()) Status.toast("复制失败，请重试", "", "err", 2000, {compact: true});
          return false;
        }
      })().finally(() => { copying = null; });
    }

    async function pasteClipboard(ws) {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        const r = await fetch("/api/clipboard/read");
        const j = await r.json();
        if (active() && ws === s.ws && ws.readyState === WebSocket.OPEN && j.ok && j.data?.text) {
          term.paste(j.data.text);
          term.focus();
        }
      } catch (_) {}
    }

    // Capture before xterm's textarea handles the keystroke. A held copy key must
    // not turn into SIGINT when the asynchronous clipboard write clears selection.
    div.addEventListener("keydown", ev => {
      if (!ev.ctrlKey || ev.altKey || ev.metaKey) return;
      const key = ev.key.toLowerCase();
      if (key === "c") {
        if (!ev.repeat) copyKeyHeld = term.hasSelection() || ev.shiftKey;
        if (!copyKeyHeld) return;
      } else if (key !== "v") return;
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.repeat) return;
      if (key === "c") copySelection();
      else pasteClipboard(s.ws);
    }, true);

    // Reserve the right button for local clipboard actions even in mouse-aware TUIs.
    for (const event of ["mousedown", "mouseup"]) {
      div.addEventListener(event, ev => {
        if (ev.button === 2) { ev.preventDefault(); ev.stopPropagation(); }
      }, true);
    }
    div.addEventListener("contextmenu", async ev => {
      ev.preventDefault();
      ev.stopPropagation();
      const ws = s.ws;
      if (copying && !(await copying)) return;
      if (!active() || ws !== s.ws) return;
      if (term.hasSelection()) copySelection();
      else await pasteClipboard(ws);
    }, true);
  }

  function show(sid) {
    Object.keys(sessions).forEach((k) => {
      sessions[k].div.style.display = k === sid ? "block" : "none";
    });
    const s = sessions[sid];
    if (s) {
      s.fitOnRender = true;
      fitAndResize(s);
      s.term.focus();
    }
  }

  function refitAll() {
    Object.keys(sessions).forEach((k) => {
      const s = sessions[k];
      if (s.div.style.display !== "none") fitAndResize(s);
    });
  }

  function stop(sid) {
    const s = sessions[sid];
    if (!s) return;
    invalidateRetry(s);
    s.closedByUser = true;          // 主动停止，不再自动重连
    s.waitingKey = false;
    s.needsSshReconnect = false;
    try { s.ws.close(); } catch (e) {}
  }

  function reconnect(sid) {
    const s = sessions[sid];
    if (!s) return;
    s.closedByUser = false;
    s.refused = false;
    s.waitingKey = false;
    s.needsSshReconnect = false;
    s.receivedData = false;
    s.retries = 0;
    try { s.ws.close(); } catch (e) {}
    emitStatus(sid, "connecting");
    connectWs(s, sid);
    fitAndResize(s);
    if (canInteract(s)) s.term.focus();
  }

  function dispose(sid) {
    const s = sessions[sid];
    if (!s) return;
    invalidateRetry(s);
    s.closedByUser = true;          // 主动关闭，不再重连
    try { s.ws.close(); } catch (e) {}
    s.pasteAppearance.clear();
    try { s.term.dispose(); } catch (e) {}
    if (s.div.parentNode) s.div.parentNode.removeChild(s.div);
    delete sessions[sid];
  }

  function setFontSize(fs) {
    Object.keys(sessions).forEach((sid) => {
      try {
        const s = sessions[sid];
        if (s.term.options.fontSize === fs) return;
        s.term.options.fontSize = fs;
        requestAnimationFrame(() => {
          setTimeout(() => {
            if (s.div.isConnected && s.div.style.display !== "none") fitAndResize(s);
          }, 30);
        });
      } catch (e) {}
    });
  }

  function setScrollback(lines) {
    lines = parseInt(lines, 10);
    if (isNaN(lines) || lines < 0) return;
    _scrollback = lines;
    // xterm 支持动态修改 scrollback：扩容立即生效；缩容会裁掉超出范围的旧行
    Object.keys(sessions).forEach((sid) => {
      try { sessions[sid].term.options.scrollback = lines; } catch (e) {}
    });
  }

  // 彩色皮肤的 ANSI 灰字/亮色也需可读；浅色与深色基线保留原有对比行为。
  function termContrastRatio() {
    const theme = document.documentElement.dataset.theme;
    return ["carbonfox", "kanagawa", "rosepine", "edge", "obsidian", "porcelain", "linen", "mist", "sage"].includes(theme) ? 4.5 : 1;
  }

  // 背景、文字、光标和选区与界面同源；ANSI 为对应色系的可读性适配。
  const TERM_THEMES = {
    light: { background: "#0f1419", foreground: "#d6e1ef", cursor: "#1d4ed8", selectionBackground: "#b3d4ff" },
    dark:  { background: "#0a0d11", foreground: "#e6edf3", cursor: "#7dd3fc", selectionBackground: "#264f78" },
    carbonfox: {
      background: "#101010", foreground: "#f2f4f8", cursor: "#78a9ff", cursorAccent: "#101010", selectionBackground: "#283d59",
      black: "#454545", red: "#ff7eb6", green: "#42be65", yellow: "#f1c21b",
      blue: "#78a9ff", magenta: "#be95ff", cyan: "#3ddbd9", white: "#d5d9e0",
      brightBlack: "#bbc2cd", brightRed: "#ff9fca", brightGreen: "#6fdc8c", brightYellow: "#f9d75b",
      brightBlue: "#91b9ff", brightMagenta: "#d4baff", brightCyan: "#82e9e7", brightWhite: "#f2f4f8",
    },
    kanagawa: {
      background: "#16161d", foreground: "#dcd7ba", cursor: "#7e9cd8", cursorAccent: "#16161d", selectionBackground: "#2d3f51",
      black: "#54546d", red: "#ff5d62", green: "#98bb6c", yellow: "#e6c384",
      blue: "#7e9cd8", magenta: "#957fb8", cyan: "#7fb4ca", white: "#dcd7ba",
      brightBlack: "#b9b5a5", brightRed: "#ffa0a0", brightGreen: "#b5d48c", brightYellow: "#f2d5a0",
      brightBlue: "#9cabca", brightMagenta: "#c0a9df", brightCyan: "#a4d5df", brightWhite: "#f2ecce",
    },
    rosepine: {
      background: "#1f1d30", foreground: "#e0def4", cursor: "#c4a7e7", cursorAccent: "#232136", selectionBackground: "#393552",
      black: "#56526e", red: "#eb6f92", green: "#9ccfd8", yellow: "#f6c177",
      blue: "#82b9cc", magenta: "#c4a7e7", cyan: "#a9dcd4", white: "#e0def4",
      brightBlack: "#bdb7d2", brightRed: "#f49ab3", brightGreen: "#bde4eb", brightYellow: "#f9d5a0",
      brightBlue: "#a6d4e3", brightMagenta: "#d4bdf0", brightCyan: "#c7ede6", brightWhite: "#f5f1ff",
    },
    edge: {
      background: "#fafafa", foreground: "#303744", cursor: "#4169a8", cursorAccent: "#ffffff", selectionBackground: "#d9e4f4",
      black: "#303744", red: "#ae3f49", green: "#416d28", yellow: "#815500",
      blue: "#4169a8", magenta: "#865098", cyan: "#287579", white: "#586578",
      brightBlack: "#586578", brightRed: "#9e3340", brightGreen: "#345d21", brightYellow: "#704900",
      brightBlue: "#35598e", brightMagenta: "#714085", brightCyan: "#206469", brightWhite: "#303744",
    },
    obsidian: {
      background: "#0c1010", foreground: "#eef6ee", cursor: "#b9ec69", cursorAccent: "#14200c", selectionBackground: "#2d402b",
      black: "#42564d", red: "#ff8d99", green: "#7ce5ad", yellow: "#ffd27d",
      blue: "#8ab8f4", magenta: "#d3a3ef", cyan: "#83d9d0", white: "#d6e4d8",
      brightBlack: "#b9cbbb", brightRed: "#ffb2ba", brightGreen: "#b9ec69", brightYellow: "#ffe3a8",
      brightBlue: "#b5d4ff", brightMagenta: "#e8c7fa", brightCyan: "#b1eee5", brightWhite: "#eef6ee",
    },
    porcelain: {
      background: "#f8fbff", foreground: "#172c46", cursor: "#175fc5", cursorAccent: "#ffffff", selectionBackground: "#d6e6fb",
      black: "#172c46", red: "#b73c52", green: "#217249", yellow: "#815800",
      blue: "#175fc5", magenta: "#8050a3", cyan: "#176f83", white: "#4b6380",
      brightBlack: "#4b6380", brightRed: "#a12c43", brightGreen: "#185e3b", brightYellow: "#704b00",
      brightBlue: "#124b9b", brightMagenta: "#6c408c", brightCyan: "#125c70", brightWhite: "#172c46",
    },
    linen: {
          "background": "#ede6d8",
          "foreground": "#3e3b33",
          "cursor": "#626b43",
          "cursorAccent": "#ede6d8",
          "selectionBackground": "#dadfc9",
          "black": "#3e3b33",
          "red": "#9f4740",
          "green": "#456544",
          "yellow": "#7a591e",
          "blue": "#3e6182",
          "magenta": "#79516f",
          "cyan": "#346c70",
          "white": "#625b50",
          "brightBlack": "#625b50",
          "brightRed": "#903a40",
          "brightGreen": "#365a3e",
          "brightYellow": "#705017",
          "brightBlue": "#355573",
          "brightMagenta": "#694460",
          "brightCyan": "#2b5a60",
          "brightWhite": "#3e3b33"
    },
    mist: {
          "background": "#e2e6e9",
          "foreground": "#343d44",
          "cursor": "#45677f",
          "cursorAccent": "#e2e6e9",
          "selectionBackground": "#cddce7",
          "black": "#343d44",
          "red": "#9e424d",
          "green": "#3d6655",
          "yellow": "#77581f",
          "blue": "#3e6182",
          "magenta": "#79516f",
          "cyan": "#346c70",
          "white": "#52616b",
          "brightBlack": "#52616b",
          "brightRed": "#903a40",
          "brightGreen": "#365a3e",
          "brightYellow": "#705017",
          "brightBlue": "#355573",
          "brightMagenta": "#694460",
          "brightCyan": "#2b5a60",
          "brightWhite": "#343d44"
    },
    sage: {
          "background": "#dfe9e2",
          "foreground": "#30463c",
          "cursor": "#356a5b",
          "cursorAccent": "#dfe9e2",
          "selectionBackground": "#c5dccf",
          "black": "#30463c",
          "red": "#9e4944",
          "green": "#356650",
          "yellow": "#765923",
          "blue": "#3e6182",
          "magenta": "#79516f",
          "cyan": "#346c70",
          "white": "#4b6357",
          "brightBlack": "#4b6357",
          "brightRed": "#903a40",
          "brightGreen": "#365a3e",
          "brightYellow": "#705017",
          "brightBlue": "#355573",
          "brightMagenta": "#694460",
          "brightCyan": "#2b5a60",
          "brightWhite": "#30463c"
    },
  };
  function termTheme() {
    const theme = document.documentElement.dataset.theme;
    return Object.hasOwn(TERM_THEMES, theme) ? TERM_THEMES[theme] : TERM_THEMES.dark;
  }

  // 切换主题时，更新所有已存在终端的配色
  function setTheme() {
    const t = termTheme();
    Object.keys(sessions).forEach((sid) => {
      try {
        const term = sessions[sid].term;
        term.options.theme = t;
        term.options.minimumContrastRatio = termContrastRatio();
        term.refresh(0, term.rows - 1);
      } catch (e) {}
    });
  }

  return { attach, show, refitAll, stop, reconnect, dispose, setFontSize, setScrollback, termTheme, setTheme };
})();
// v2.22.11: const 声明不挂 window——snapshot.js hideAllRealTerms 里 window.TermMgr
// 永远 undefined，实况终端从不被藏起：选中会话看日志后再点开记录回放，两终端叠加显示。
window.TermMgr = TermMgr;
// app.js coordinates window layout and terminal fitting in one animation frame.
