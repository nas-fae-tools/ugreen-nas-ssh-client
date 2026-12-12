/* 主逻辑：连接管理、会话渲染、状态联动 */
(() => {
  const sessions = {};
  window.__toolSessionInfo = (sid) => sessions[sid] || {}; // sid -> {sid,name,host,port,username,status,last_error}
  const order = [];    // sid 顺序数组，驱动左侧列表与顶部标签页的排列，支持拖拽重排
  const LS_SESSION_ORDER = "nas-ssh-session-order";
  // Copy only when the new key is absent; keep legacy values for older clients.
  function readStored(storage, key, legacy) {
    const value = storage.getItem(key);
    if (value !== null) return value;
    const old = storage.getItem(legacy);
    if (old !== null) {
      try { storage.setItem(key, old); } catch (e) {}
    }
    return old;
  }
  const LS_KEY = "nas-ssh-saved-conns";
  let savedConns = []; // 改为从后端持久化文件加载

  // ---------- 界面百分比设置 ----------
  const FONT_BASE = 12;
  const DEFAULTS_PCT = { sidebar: 18, sftp: 26, font: 108 };
  const UI_RANGES = { sidebar: [10, 45], sftp: [15, 60], font: [50, 300] };
  let uiPctTemp = { ...DEFAULTS_PCT };
  // v1.81：UI 百分比的内存真值——data-settings 只在页面加载时注入一次，
  // 拖拽分栏后若只写后端文件，窗口 resize 时 readUiSettings() 会重新解析到
  // 过期注入值，把分栏位置打回旧值（拉伸位置被还原的根因）。
  let uiPctCache = null;

  // 从后端注入的 <html data-settings> 读取持久化 UI 状态（避免 WebView2 localStorage 不可靠）
  function readAppSettings() {
    try {
      const raw = document.documentElement.dataset.settings;
      if (raw) {
        // 后端已对 & " 做 HTML 转义，这里先反转义再 JSON.parse，避免属性损坏
        const decoded = raw.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
        const obj = JSON.parse(decoded);
        return obj && typeof obj === "object" ? obj : {};
      }
    } catch (e) {
      console.warn("[readAppSettings] 解析失败，使用默认设置：", e);
    }
    return {};
  }

  // 增量持久化 UI 状态到后端 settings.json（前端每次调整布局都调用）
  function saveUiState(patch) {
    try {
      if (window.pywebview?.api?.save_ui_state) {
        window.pywebview.api.save_ui_state(patch);
      }
    } catch (e) {}
  }

  function readUiSettings() {
    // v1.81：内存缓存优先（拖拽/设置变更后即为真值），仅首次从注入的 data-settings 读
    if (uiPctCache) return { ...uiPctCache };
    const s = readAppSettings();
    const up = s.ui_pct;
    if (up && typeof up.sidebar === "number" && typeof up.sftp === "number" && typeof up.font === "number") {
      uiPctCache = { sidebar: up.sidebar, sftp: up.sftp, font: up.font };
      return { ...uiPctCache };
    }
    uiPctCache = { ...DEFAULTS_PCT };
    return { ...uiPctCache };
  }

  function pctToPixels(opts) {
    const winW = window.innerWidth || 1180;
    const sidebarPx = Math.max(180, Math.min(Math.round(winW * 0.45), Math.round(winW * opts.sidebar / 100)));
    const sftpPx = Math.max(220, Math.min(Math.round(winW * 0.6), Math.round(winW * opts.sftp / 100)));
    const fontPx = Math.max(8, Math.min(32, Math.round(FONT_BASE * opts.font / 100)));
    return { sidebar: sidebarPx, sftp: sftpPx, font: fontPx };
  }

  function writeUiPctFromPixels(sidebarPx, sftpPx) {
    try {
      const winW = window.innerWidth || 1180;
      const cur = readUiSettings();
      const next = {
        sidebar: sidebarPx > 0 ? Math.max(UI_RANGES.sidebar[0], Math.min(UI_RANGES.sidebar[1], Math.round(sidebarPx / winW * 100))) : cur.sidebar,
        sftp: sftpPx > 0 ? Math.max(UI_RANGES.sftp[0], Math.min(UI_RANGES.sftp[1], Math.round(sftpPx / winW * 100))) : cur.sftp,
        font: cur.font,
      };
      uiPctCache = next;        // v1.81：同步内存真值
      uiPctTemp = { ...next };  // v1.81：设置面板显示同步
      saveUiState({ ui_pct: next });
    } catch (e) {}
  }

  function applyUiSettings(opts) {
    opts = opts || readUiSettings();
    const px = pctToPixels(opts);
    const sidebar = document.querySelector(".sidebar");
    const sftpPane = document.getElementById("sftp-pane");
    if (sidebar) sidebar.style.width = px.sidebar + "px";
    if (sftpPane) sftpPane.style.width = px.sftp + "px";
    try { TermMgr.setFontSize(px.font); } catch (e) {}
    const fontLabel = document.getElementById("terminal-font-label");
    if (fontLabel) fontLabel.textContent = px.font + " px";
  }

  // 把后端 SSH 错误信息转成更友好的中文提示
  function friendlyConnError(msg) {
    if (!msg) return msg;
    const m = String(msg);
    // 账号被关闭交互式 shell：认证能过但 exec/shell 被拒绝
    if (/currently not available|当前账号为普通用户/i.test(m)) {
      return "当前账号为普通用户，请改为管理员";
    }
    if (/Permission denied|密码错误|账号或密码错误|password/i.test(m)) {
      return "账号或密码错误";
    }
    return m;
  }

  // 密码显示/隐藏开关（仅新建连接弹窗可用；编辑已保存连接时隐藏，避免泄露）
  function resetPwdToggle() {
    const input = document.getElementById("f-pass");
    const btn = document.getElementById("f-pass-toggle");
    if (!input || !btn) return;
    input.type = "password";
    btn.title = "显示密码";
    btn.textContent = "👁";
  }
  function setPwdToggleVisible(show) {
    const btn = document.getElementById("f-pass-toggle");
    if (btn) btn.style.display = show ? "flex" : "none";
  }
  document.getElementById("f-pass-toggle").addEventListener("click", () => {
    const input = document.getElementById("f-pass");
    const btn = document.getElementById("f-pass-toggle");
    if (input.type === "password") {
      input.type = "text";
      btn.title = "隐藏密码";
      btn.textContent = "🙈";
    } else {
      input.type = "password";
      btn.title = "显示密码";
      btn.textContent = "👁";
    }
  });

  // ---------- 工具 ----------
  function dotClass(status) {
    return status === "connected" ? "dot-green"
      : status === "error" ? "dot-red"
      : status === "connecting" ? "dot-amber"
      : "dot-gray";
  }

  // 终端状态实时同步到左侧会话列表 / 标签页
  window.addEventListener("termstatus", (ev) => {
    const { sid, status } = ev.detail || {};
    if (!sid || !sessions[sid]) return;
    if (sessions[sid].stopRequested) return;
    sessions[sid].status = status;
    // 当前正在查看的会话断开时，通知设备信息面板停止刷新并保留最后内容
    if (sid === current) {
      try { DeviceInfo.setSessionStatus(status); } catch (e) {}
      window.BackgroundTasks?.onSessionChange();
    }
    render();
  });

  function applyReconnectedSession(sid, data) {
    const session = sessions[sid];
    if (!session || session.stopRequested || !data || data.sid !== sid) return;
    Object.assign(session, data);
    invalidatePanels(sid);
    session.sftpStopped = false;
    Tool.onReconnect(sid);
    if (sid === current) {
      window.BackgroundTasks?.onSessionChange();
      try { DeviceInfo.setSessionStatus(session.status); } catch (e) {}
    }
    render();
  }
  window.addEventListener('sessionreconnected', ev => {
    applyReconnectedSession(ev.detail?.sid, ev.detail?.data);
    bindFiles(ev.detail?.sid);
  });

  // 后端在连接成功 / sudo 提权完成后主动推送的设备信息，立即渲染到面板
  window.addEventListener("devicedata", (ev) => {
    const { sid, data } = ev.detail || {};
    if (!sid) return;
    try { DeviceInfo.renderData(sid, data); } catch (e) {}
  });
  function statusText(s) {
    return { connected: "已连接", error: "连接失败", connecting: "连接中…", init: "初始化", closed: "已停止", stopped: "已停止" }[s] || s;
  }

  // ---------- 弹窗 ----------
  const modal = document.getElementById("conn-modal");
  let editingSavedKey = null; // 非空表示正在编辑某条已保存连接
  const saveWrap = document.getElementById("f-save-wrap");
  function clearConnForm() {
    newConnectionInput.reset();
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    set("f-name", "");
    set("f-conn", "");
    set("f-host", "");
    set("f-port", "22");
    set("f-user", "");
    set("f-pass", "");
    resetPwdToggle();
    const parseR = document.getElementById("f-parse-result");
    if (parseR) { parseR.textContent = ""; parseR.className = "parse-result"; }
    const sud = document.getElementById("f-auto-sudo");
    if (sud) sud.checked = true;
    const lt = document.getElementById("f-light");
    if (lt) lt.checked = false;
    const sv = document.getElementById("f-save");
    if (sv) sv.checked = false;
  }
  function openModal() {
    modal.classList.add("show");
    editingSavedKey = null;
    clearConnForm();
    setPwdToggleVisible(true);   // 新建连接允许显示密码做对比
    if (saveWrap) saveWrap.style.display = "";
    document.getElementById("f-name").focus();
  }
  function closeModal() { modal.classList.remove("show"); editingSavedKey = null; if (saveWrap) saveWrap.style.display = ""; }

  document.getElementById("btn-new").addEventListener("click", openModal);
  document.getElementById("conn-close").addEventListener("click", closeModal);
  document.getElementById("conn-cancel").addEventListener("click", closeModal);

  // 连接弹窗内按 Enter 直接触发连接
  modal.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.altKey) {
      const btn = document.getElementById("conn-submit");
      if (btn && !btn.disabled) btn.click();
    }
  });

  // 右侧分栏切换：文件传输 / 设备信息 / 工具
  (function initPaneTabs() {
    const tabs = Array.from(document.querySelectorAll(".pane-tab"));
    const strip = document.querySelector(".pane-tabs");
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let activeIndex = Math.max(0, tabs.findIndex(t => t.classList.contains("active")));
    let panelAnimation = null;
    strip.style.setProperty("--focus-pane-tab-index", activeIndex);
    reducedMotion.addEventListener("change", () => {
      if (reducedMotion.matches && panelAnimation) panelAnimation.cancel();
    });
    tabs.forEach((t, index) => {
      t.setAttribute("aria-pressed", String(t.classList.contains("active")));
      t.setAttribute("aria-controls", "body-" + t.dataset.tab);
      t.addEventListener("click", () => {
        const target = t.dataset.tab;
        if (current && sessions[current]) sessions[current].detailTab = target;
        const previousIndex = activeIndex;
        activeIndex = index;
        strip.style.setProperty("--focus-pane-tab-index", index);
        if (panelAnimation) { panelAnimation.cancel(); panelAnimation = null; }
        tabs.forEach((x) => {
          x.classList.toggle("active", x === t);
          x.setAttribute("aria-pressed", String(x === t));
        });
        document.getElementById("body-sftp").hidden = target !== "sftp";
        document.getElementById("body-device").hidden = target !== "device";
        document.getElementById("body-tool").hidden = target !== "tool";
        const panel = document.getElementById("body-" + target);
        if (index !== previousIndex && !reducedMotion.matches && panel.animate) {
          // Animate opacity only on the real panel: preserve scroll/selection and avoid
          // transforming the SFTP pane's fixed-position context menus or drop targets.
          panelAnimation = panel.animate([{ opacity: .45 }, { opacity: 1 }], {
            duration: 180, easing: "cubic-bezier(.2, .75, .2, 1)"
          });
        }
        try { DeviceInfo.onVisible(); } catch (e) {}
        if (target !== "device") {
          try { TermMgr.refitAll(); } catch (e) {}
        }
      });
      t.addEventListener("keydown", (event) => {
        const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
        if (!offset && event.key !== "Home" && event.key !== "End") return;
        event.preventDefault();
        const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 :
          (index + offset + tabs.length) % tabs.length;
        tabs[next].focus();
        tabs[next].click();
      });
    });

    const detectBtn = document.getElementById("tool-detect");
    if (detectBtn) detectBtn.addEventListener("click", () => { try { Tool.detect(); } catch (e) {} });
  })();

  // 面板拖拽拉伸 + 记忆宽度（以窗口百分比保存，缩放后自动适配）
  (function initResizers() {
    const resizer = document.getElementById("pane-resizer");
    const sftpPane = document.getElementById("sftp-pane");
    const sidebarResizer = document.getElementById("sidebar-resizer");
    const sidebar = document.querySelector(".sidebar");
    applyUiSettings();

    let rStartX = 0, rStartW = 0, rDragging = false;
    resizer.addEventListener("mousedown", (e) => {
      rDragging = true;
      rStartX = e.clientX;
      rStartW = sftpPane.offsetWidth;
      resizer.classList.add("dragging");
      document.body.style.userSelect = "none";
      e.preventDefault();
    });

    let lStartX = 0, lStartW = 0, lDragging = false;
    sidebarResizer.addEventListener("mousedown", (e) => {
      lDragging = true;
      lStartX = e.clientX;
      lStartW = sidebar.offsetWidth;
      sidebarResizer.classList.add("dragging");
      document.body.style.userSelect = "none";
      e.preventDefault();
    });

    window.addEventListener("mousemove", (e) => {
      if (rDragging) {
        const delta = rStartX - e.clientX; // 向左拖动为负，sftp 变窄
        let w = rStartW + delta;
        if (w < 220) w = 220;
        if (w > window.innerWidth * 0.6) w = window.innerWidth * 0.6;
        sftpPane.style.width = w + "px";
        try { TermMgr.refitAll(); } catch (e) {}
      }
      if (lDragging) {
        const delta = e.clientX - lStartX; // 向右拖动为正，sidebar 变宽
        let w = lStartW + delta;
        if (w < 180) w = 180;
        if (w > window.innerWidth * 0.45) w = window.innerWidth * 0.45;
        sidebar.style.width = w + "px";
        try { TermMgr.refitAll(); } catch (e) {}
      }
    });
    window.addEventListener("mouseup", () => {
      const wasDragging = rDragging || lDragging;
      if (rDragging) {
        rDragging = false;
        resizer.classList.remove("dragging");
        try { writeUiPctFromPixels(sidebar.offsetWidth, sftpPane.offsetWidth); } catch (e) {}
      }
      if (lDragging) {
        lDragging = false;
        sidebarResizer.classList.remove("dragging");
        try { writeUiPctFromPixels(sidebar.offsetWidth, sftpPane.offsetWidth); } catch (e) {}
      }
      if (wasDragging) {
        document.body.style.userSelect = "";
        rDragging = lDragging = false;
      }
    });
    let layoutTimer = null;
    window.addEventListener("resize", () => {
      // Panel widths must follow the viewport immediately. Delaying them can wrap
      // sidebar headings in the middle of a drag and move the handle off the pointer.
      try { applyUiSettings(); } catch (e) {}
      // Keep terminal cells stable; only the expensive terminal reflow is deferred.
      clearTimeout(layoutTimer);
      layoutTimer = setTimeout(() => {
        layoutTimer = null;
        try { TermMgr.refitAll(); } catch (e) {}
      }, 100);
    });
  })();

  const newConnectionInput = ConnectionInput.attach({
    modal, input: document.getElementById("f-conn"),
    host: document.getElementById("f-host"), port: document.getElementById("f-port"),
    username: document.getElementById("f-user"), password: document.getElementById("f-pass"),
    result: document.getElementById("f-parse-result"),
  });

  document.getElementById("f-probe").addEventListener("click", async () => {
    const r = document.getElementById("f-parse-result");
    const host = document.getElementById("f-host").value.trim();
    const port = parseInt(document.getElementById("f-port").value, 10);
    if (!host || !port) { r.className = "parse-result err"; r.textContent = "请先填写主机与端口"; return; }
    r.className = "parse-result"; r.textContent = "测试中…";
    try {
      const resp = await fetch("/api/probe", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host, port }),
      });
      const j = await resp.json();
      const d = j.data || {};
      if (j.ok && d.reachable) {
        r.className = "parse-result"; r.textContent = `✓ 目标可达 (${host}:${port})`;
      } else {
        r.className = "parse-result err";
        r.textContent = "✗ 不可达：" + (d.reason || "未知原因");
      }
    } catch (e) {
      r.className = "parse-result err"; r.textContent = "✗ 测试失败：" + e.message;
    }
  });

  document.getElementById("conn-submit").addEventListener("click", async () => {
    if (!newConnectionInput.canSubmit()) return;
    const previousSaved = editingSavedKey && savedConns.find((x) => `${x.host}:${x.port}:${x.username}` === editingSavedKey);
    const payload = {
      // 保留旧连接的私钥认证，新的连接表单仅提供账号密码。
      ...(previousSaved ? { privateKey: previousSaved.privateKey, passphrase: previousSaved.passphrase } : {}),
      name: document.getElementById("f-name").value.trim(),
      host: document.getElementById("f-host").value.trim(),
      port: document.getElementById("f-port").value.trim(),
      username: document.getElementById("f-user").value.trim(),
      password: document.getElementById("f-pass").value.trim(),
      autoSudo: document.getElementById("f-auto-sudo").checked,
      light: document.getElementById("f-light").checked,
    };
    if (!payload.username) { Status.toast("校验", "请填写用户名", "err"); return; }
    const saveChecked = document.getElementById("f-save").checked;
    const btn = document.getElementById("conn-submit");
    btn.disabled = true; btn.textContent = "连接中…";
    try {
      const resp = await fetch("/api/sessions", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      const j = await resp.json();
      if (!j.ok) throw new Error(j.message);
      addSession(j.data);
      // 先记住正在编辑的保存连接 key，因为 closeModal() 会把它清空
      const editingKey = editingSavedKey;
      closeModal();
      selectSession(j.data.sid);
      // v1.80：连接已定，立即关掉「连接中」过程提示，避免与「已连接」堆叠
      Status.dismiss("连接中");
      Status.toast("已连接", `${j.data.name} (${j.data.host}:${j.data.port})`, "ok");
      // SFTP 子系统不可用时，提示用户文件面板会自动走终端视图（v1.45：轻量连接本就不建 SFTP，不提示）
      if (j.data.sftpAvailable === false && !j.data.lightMode) {
        if (j.data.sftpAuto === false) {
          // v1.70：设置关闭了 SFTP 默认连接（非设备不支持），提示手动连接入口
          // v1.83：只提示「SFTP 未连接」，正文去掉，轻提示小号
          Status.toast(
            "SFTP 未连接",
            "",
            "info",
            4000,
            { compact: true }
          );
        } else {
          Status.toast(
            "SFTP 不可用",
            "该设备未提供 SFTP 子系统，文件浏览/传输已自动切换为「终端视图」（需密码）。终端可正常使用。",
            "warn",
            10000
          );
        }
      }
      // 若正在编辑已保存连接，直接更新该条记录，不再弹窗询问
      if (editingKey) {
        const idx = savedConns.findIndex((x) => `${x.host}:${x.port}:${x.username}` === editingKey);
        if (idx >= 0) {
          const updated = {
            ...savedConns[idx],
            name: payload.name,
            host: payload.host,
            port: parseInt(payload.port, 10),
            username: payload.username,
            password: payload.password,
            autoSudo: payload.autoSudo,
            light: payload.light,
          };
          if (await saveOneConn(updated, editingKey)) {
            Status.toast("已更新", "保存的连接信息已同步修改", "ok");
          }
        }
      } else if (saveChecked) {
        promptSave({
          name: payload.name,
          host: payload.host,
          port: parseInt(payload.port, 10),
          username: payload.username,
          password: payload.password,
          autoSudo: payload.autoSudo,
          light: payload.light,
        });
      }
    } catch (e) {
      const displayMsg = friendlyConnError(e.message);
      Status.dismiss("连接中"); // v1.80：失败即关过程提示
      Status.toast("连接失败", displayMsg, "err");
      if (!/(账号或密码错误|当前账号为普通用户)/.test(displayMsg) && /Connection closed|仅允许本地网络访问|Connection lost|Connection reset|Broken pipe/i.test(e.message)) {
        Status.sshAccessHint();
      }
    } finally {
      btn.disabled = false; btn.textContent = "连接";
    }
  });

  // ---------- 渲染 ----------
  function addSession(s) {
    sessions[s.sid] = s;
    if (!order.includes(s.sid)) order.push(s.sid);
    render();
  }

  function loadOrder() {
    try {
      const raw = readStored(localStorage, LS_SESSION_ORDER, "ugreen-nas-ssh-session-order");
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          order.length = 0;
          arr.forEach((sid) => { if (typeof sid === "string") order.push(sid); });
        }
      }
    } catch (e) {}
  }
  function persistOrder() {
    try { localStorage.setItem(LS_SESSION_ORDER, JSON.stringify(order)); } catch (e) {}
  }
  // 把有效（仍存在）的 sid 按 order 顺序取出，order 中不存在的新会话补到末尾
  function orderedIds() {
    const ids = order.filter((sid) => sessions[sid]);
    Object.keys(sessions).forEach((sid) => { if (!ids.includes(sid)) ids.push(sid); });
    return ids;
  }

  function render() {
    const ids = orderedIds();
    const list = document.getElementById("session-list");
    // v2.22.13: 全局唯一选中——回放激活时实时会话卡不亮绿框（与顶部 tab 互斥规则一致）
    const snapMode = window.SnapMgr && SnapMgr.isSnapshotMode();
    if (!ids.length) {
      list.innerHTML = '<li class="empty" id="session-empty">从历史连接选择设备，或新建 SSH 连接。</li>';
    } else {
      list.innerHTML = "";
      ids.forEach((sid) => {
        const s = sessions[sid];
        const li = document.createElement("li");
        li.className = "session-item" + (sid === current && !snapMode ? " active" : "");
        li.dataset.sid = sid;
        li.draggable = true;
        const showStop = s.status === "connected" || s.status === "connecting";
        const showReconn = s.status === "closed" || s.status === "error" || s.status === "stopped";
        li.innerHTML =
          `<span class="drag-grip" title="拖拽排序">⋮⋮</span>` +
          `<span class="dot ${dotClass(s.status)}"></span>` +
          `<div class="meta"><button type="button" class="name"></button><div class="sub"></div></div>` +
          `<div class="session-actions" role="group" aria-label="会话操作">` +
          (showStop ? `<button type="button" class="stop" title="停止连接" aria-label="停止连接"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/></svg></button>` : "") +
          (showReconn ? `<button type="button" class="reconn" title="重新连接" aria-label="重新连接"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M20 12a8 8 0 1 0-2.3 5.7"/></svg></button>` : "") +
          (showStop || showReconn ? `<span class="session-action-divider" aria-hidden="true"></span>` : "") +
          `<button type="button" class="close" title="删除记录" aria-label="删除记录"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></div>`;
        li.querySelector(".name").textContent = s.name;
        li.querySelector(".sub").textContent = `${s.username}@${s.host}:${s.port} · ${statusText(s.status)}`;
        li.title = `${s.name}\n${s.username}@${s.host}:${s.port} · ${statusText(s.status)}`;
        li.addEventListener("click", (e) => {
          if (e.target.closest(".session-actions")) return;
          selectSession(sid);
        });
        if (showStop) {
          li.querySelector(".stop").addEventListener("click", (e) => {
            e.stopPropagation(); stopSession(sid);
          });
        }
        if (showReconn) {
          li.querySelector(".reconn").addEventListener("click", (e) => {
            e.stopPropagation(); reconnectSession(sid);
          });
        }
        li.querySelector(".close").addEventListener("click", (e) => {
          e.stopPropagation(); removeSession(sid);
        });
        // v1.46：右键会话 → 复制连接（多开）
        li.addEventListener("contextmenu", (e) => {
          e.preventDefault(); e.stopPropagation();
          showSessionCtxMenu(e.clientX, e.clientY, sid);
        });
        bindDrag(li, sid);
        list.appendChild(li);
      });
    }
    // tabs（与左侧列表同一顺序，拖拽重排后顶部窗口同步变化）
    const tabs = document.getElementById("tabs");
    tabs.innerHTML = "";
    ids.forEach((sid) => {
      const s = sessions[sid];
      const snapMode = window.SnapMgr && SnapMgr.isSnapshotMode();
      const t = document.createElement("button");
      t.type = "button";
      t.className = "tab" + (sid === current && !snapMode ? " active" : "");
      t.dataset.sid = sid;
      t.setAttribute("aria-pressed", String(sid === current));
      t.title = `${s.name} · ${s.username}@${s.host}:${s.port}`;
      t.innerHTML = `<span class="tdot ${dotClass(s.status)}"></span>${escapeHtml(s.name)}`;
      t.addEventListener("click", () => selectSession(sid));
      tabs.appendChild(t);
    });
    // 状态栏
    const total = ids.length;
    const connected = ids.filter((k) => sessions[k].status === "connected").length;
    Status.setSessions(total, connected);
    const count = document.getElementById("session-count");
    if (count) count.textContent = String(total);
    // v2.22.1: 快照回放激活时，在「当前会话」区追加快照卡片（橙色特殊标记 + 关闭按钮）
    // v2.22.8: 列出全部打开中的回放（此前只画 activeInfo 一张，多开时下面只显示一个）
    const snapInfos = (window.SnapMgr && SnapMgr.openedInfos) ? SnapMgr.openedInfos() : (window.SnapMgr && SnapMgr.activeInfo() ? [Object.assign({ active: true }, SnapMgr.activeInfo())] : []);
    snapInfos.forEach((snapInfo) => {
      const emptyEl = document.getElementById("session-empty");
      if (emptyEl) emptyEl.remove();
      const li = document.createElement("li");
      li.className = "session-item snap-item" + (snapInfo.active ? " active" : "");
      li.innerHTML =
        `<span class="dot snap-dot"></span>` +
        `<div class="meta"><button type="button" class="name"></button><div class="sub"></div></div>` +
        `<div class="session-actions"><button type="button" class="close" title="关闭记录回放" aria-label="关闭记录回放"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></div>`;
      const nameBtn = li.querySelector(".name");
      nameBtn.innerHTML = '<span class="snap-badge">记录</span>';
      nameBtn.appendChild(document.createTextNode(snapInfo.label));
      li.querySelector(".sub").textContent = "⏺ " + snapInfo.time + " · 会话记录回放 · 只读";
      li.title = "会话记录回放（只读） · " + snapInfo.label + " · " + snapInfo.time + "。点击回到回放，× 关闭。";
      li.addEventListener("click", (e) => {
        if (e.target.closest(".session-actions")) return;
        SnapMgr.activate(snapInfo.key);
      });
      li.querySelector(".close").addEventListener("click", (e) => {
        e.stopPropagation();
        SnapMgr.close(snapInfo.key);
      });
      list.appendChild(li);
    });
    if (snapInfos.length && count) count.textContent = String(total + snapInfos.length);
    // v2.22：真实会话标签画完后，把打开中的快照回放标签补到末尾
    if (window.SnapMgr) SnapMgr.renderTabs();
    renderWorkspaceContext();
  }
  // v2.22.1: 快照激活/关闭时由 SnapMgr 调用，同步左下角当前会话卡片
  window.renderSessionsUI = render;
  // 历史连接总数独立于当前侧栏视图与筛选条件。
  window.getSavedCount = () => savedConns.length;

  // 原生关闭请求先进入主题弹窗；一次性凭据由后端校验，取消不会销毁窗口。
  (() => {
    const modal = document.getElementById("exit-modal");
    const cancel = document.getElementById("exit-cancel");
    const close = document.getElementById("exit-close");
    const confirm = document.getElementById("exit-confirm");
    const error = document.getElementById("exit-error");
    const local = document.getElementById("exit-local");
    const progress = document.getElementById("exit-progress");
    const controls = [close, cancel, confirm];
    let archiving = false, archiveTimer = null;
    let token = null;
    let pending = false;
    let previousFocus = null;

    function setPending(value) {
      pending = value;
      controls.forEach((button) => { button.disabled = value; });
      modal.setAttribute("aria-busy", String(value));
    }
    function hide() {
      clearTimeout(archiveTimer); archiveTimer = null; archiving = false;
      modal.classList.remove("show");
      token = null;
      setPending(false);
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
      previousFocus = null;
    }
    async function respond(confirmed) {
      if (pending || !token) return;
      if (archiving) { archiveAction(confirmed ? 'retry' : 'stay'); return; }
      const requestToken = token;
      setPending(true);
      error.hidden = true;
      try {
        const api = window.pywebview?.api;
        const method = confirmed ? api?.confirm_window_close : api?.cancel_window_close;
        if (typeof method !== "function") throw new Error("bridge_unavailable");
        const result = await method.call(api, requestToken);
        if (token !== requestToken) return;
        if (result?.ok && result.archiving) { showArchive(requestToken); return; }
        // 过期的弹窗仍可安全取消，不能把过期确认当作退出许可。
        if (result?.ok || (!confirmed && result?.reason === "invalid_token")) {
          hide();
          return;
        }
        const messages = {
          invalid_token: "退出确认已失效，请取消后重新关闭窗口。",
          update_in_progress: "正在准备更新，请稍后再退出。",
          close_failed: "暂时无法关闭窗口，请重试或取消。",
        };
        error.textContent = messages[result?.reason] || "未能完成退出操作，请重试或取消。";
      } catch (e) {
        if (token !== requestToken) return;
        error.textContent = "暂时无法响应退出操作，请重试或取消。";
      }
      if (token === requestToken) {
        setPending(false);
        error.hidden = false;
        cancel.focus();
      }
    }
    close.addEventListener("click", () => respond(false));
    cancel.addEventListener("click", () => respond(false));
    confirm.addEventListener("click", () => respond(true));
    local.addEventListener('click', () => archiveAction('leave-local'));
    async function archiveAction(action) {
      if (pending || !token || !archiving) return;
      const requested = token;
      setPending(true); local.disabled = true;
      try {
        const response = await fetch('/api/close/' + action, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({token:requested})});
        const result = await response.json();
        if (token !== requested) return;
        if (!result.ok) throw new Error(result.message || '退出操作失败');
        if (action === 'stay') { hide(); return; }
        pollArchive();
      } catch (e) {
        if (token !== requested) return;
        error.textContent = e.message; error.hidden = false;
        setPending(false); local.disabled = false;
      }
    }
    async function pollArchive() {
      clearTimeout(archiveTimer);
      if (!archiving || !token) return;
      const requested = token;
      try {
        const result = await (await fetch('/api/close/status')).json();
        if (!archiving || requested !== token) return;
        const state = result.data;
        if (!result.ok) throw new Error(result.message || '无法读取归档进度');
        if (state.token !== token) {
          archiveTimer = setTimeout(pollArchive, 500); return;
        }
        progress.textContent = state.message + (state.total ? `（${state.completed} / ${state.total}）` : '')
          + (state.busy ? ' · ' + state.busy.phase : '');
        const failed = state.phase === 'failed';
        setPending(!failed); local.hidden = !failed; local.disabled = !state.drained;
        confirm.textContent = '重试归档'; confirm.hidden = !failed;
        cancel.textContent = '留在客户端'; cancel.hidden = !failed;
        close.hidden = !failed;
        error.hidden = !failed;
        error.textContent = failed ? '本地记录会保留。可重试退出；未完成的归档将在下次启动继续补传。' : '';
      } catch (e) {
        if (requested !== token) return;
        error.textContent = '正在等待归档状态，请勿强制结束进程。'; error.hidden = false;
      }
      archiveTimer = setTimeout(pollArchive, 500);
    }
    function showArchive(requested) {
      if (typeof requested !== 'string' || !requested) return false;
      if (archiving && token === requested) return true;
      token = requested; archiving = true;
      modal.classList.add('show');
      document.getElementById('exit-title').textContent = '正在归档会话记录';
      document.getElementById('exit-description').hidden = true;
      document.getElementById('exit-hint').textContent = '先保存完整记录，再归档到 NAS，完成后自动退出。';
      progress.hidden = false; progress.textContent = '正在准备…';
      error.hidden = true; local.hidden = true;
      close.hidden = cancel.hidden = confirm.hidden = true;
      setPending(true); pollArchive();
      return true;
    }
    document.addEventListener("keydown", (event) => {
      if (!modal.classList.contains("show")) return;
      if (event.key !== "Escape" && event.key !== "Tab") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (pending) return;
      if (event.key === "Escape") { respond(false); return; }
      const focusable = [...controls, local].filter(b => !b.hidden && !b.disabled);
      const index = focusable.indexOf(document.activeElement);
      const next = index < 0 ? (event.shiftKey ? focusable.length - 1 : 0)
        : (index + (event.shiftKey ? -1 : 1) + focusable.length) % focusable.length;
      focusable[next]?.focus();
    }, true);
    window.AppCloseConfirmation = {
      archive: showArchive,
      show(payload) {
        if (!payload || typeof payload.token !== "string" || !payload.token || payload.token.length > 128 ||
            !Number.isInteger(payload.count) || payload.count < 1 ||
            typeof window.pywebview?.api?.confirm_window_close !== "function" ||
            typeof window.pywebview?.api?.cancel_window_close !== "function") return false;
        document.getElementById("exit-count").textContent = String(payload.count);
        if (modal.classList.contains("show") && token === payload.token) return true;
        if (!modal.classList.contains("show")) previousFocus = document.activeElement;
        token = payload.token;
        archiving = false; clearTimeout(archiveTimer);
        document.getElementById('exit-title').textContent = '退出 NAS-SSH-Client？';
        document.getElementById('exit-description').hidden = false;
        document.getElementById('exit-hint').textContent = '退出将断开这些连接，保存记录并完成 NAS 归档。请先确认正在执行的操作已完成。';
        confirm.textContent = '断开并退出'; cancel.textContent = '取消';
        close.hidden = cancel.hidden = confirm.hidden = false;
        local.hidden = progress.hidden = true;
        error.hidden = true;
        error.textContent = "";
        setPending(false);
        modal.classList.add("show");
        cancel.focus();
        return true;
      },
    };
  })();

  // 只展示已有会话状态；终端、文件和工具仍由原来的会话管理器驱动。
  function renderWorkspaceContext() {
    const s = sessions[current];
    const text = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
    text("workspace-name", s ? s.name : "专注工作台");
    text("workspace-host", s ? `${s.username}@${s.host}:${s.port}` : "选择设备，开始 SSH 会话");
    text("workspace-status", s ? statusText(s.status) : "未选择会话");
    const state = document.querySelector("#workspace-state .dot");
    if (state) state.className = "dot " + dotClass(s && s.status);
    const welcome = document.getElementById("terminal-welcome");
    // v2.22：快照回放激活时隐藏欢迎页（中间显示快照回放）
    if (welcome) welcome.hidden = !!s || !!(window.SnapMgr && SnapMgr.isSnapshotMode());
    // v2.22.13: 用户要求历史连接列表不显示绿色选中态（全局取消，仅"当前会话"区保留选中）
  }

  function initFocusWorkspace() {
    [["btn-toggle-sidebar", "sidebar-collapsed"], ["btn-toggle-details", "details-collapsed"]].forEach(([id, className]) => {
      const button = document.getElementById(id);
      if (!button) return;
      button.addEventListener("click", () => {
        const collapsed = document.body.classList.toggle(className);
        button.setAttribute("aria-expanded", String(!collapsed));
        requestAnimationFrame(() => { try { TermMgr.refitAll(); } catch (e) {} });
      });
    });
    renderWorkspaceContext();
  }

  // ---------- 拖拽重排 ----------
  let dragSid = null;
  function bindDrag(li, sid) {
    li.addEventListener("dragstart", (e) => {
      dragSid = sid;
      li.classList.add("dragging");
      try { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", sid); } catch (err) {}
    });
    li.addEventListener("dragend", () => {
      dragSid = null;
      li.classList.remove("dragging");
      document.querySelectorAll(".session-item.drag-over").forEach((x) => x.classList.remove("drag-over"));
    });
    li.addEventListener("dragover", (e) => {
      if (!dragSid || dragSid === sid) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = "move"; } catch (err) {}
      li.classList.add("drag-over");
    });
    li.addEventListener("dragleave", () => {
      li.classList.remove("drag-over");
    });
    li.addEventListener("drop", (e) => {
      e.preventDefault();
      li.classList.remove("drag-over");
      if (!dragSid || dragSid === sid) return;
      const ids = orderedIds();
      const from = ids.indexOf(dragSid);
      const to = ids.indexOf(sid);
      if (from < 0 || to < 0) return;
      // 从当前顺序数组移动元素，再同步回 order
      ids.splice(to, 0, ids.splice(from, 1)[0]);
      order.length = 0;
      ids.forEach((x) => order.push(x));
      persistOrder();
      render();
    });
  }

  // ---------- v1.46：会话右键菜单（复制连接多开）；v1.85：+复制 SSH 信息 ----------
  let ctxMenuEl = null;
  function hideSessionCtxMenu() {
    if (ctxMenuEl) { ctxMenuEl.remove(); ctxMenuEl = null; }
  }
  // v1.85：统一拼装复制格式（第一行机器可读 JSON，后面人读的账号密码明文）
  function buildSshInfoText(o) {
    return ConnectionInput.connectionString(o.host, Number(o.port) || 22)
      + `\n用户名：${o.username || ""}`
      + `\n密码：${o.password || ""}`;
  }
  async function copySshInfo(o) {
    try {
      await navigator.clipboard.writeText(buildSshInfoText(o));
      Status.toast("已复制 SSH 信息", `${o.username || ""}@${o.host || ""}:${o.port || ""}`, "ok", 3000);
    } catch (e) {
      Status.toast("复制失败", e.message || "无 clipboard 权限", "err");
    }
  }
  function showSessionCtxMenu(x, y, sid) {
    hideSessionCtxMenu();
    const src = sessions[sid];
    if (!src) return;
    ctxMenuEl = document.createElement("div");
    ctxMenuEl.className = "ctx-menu";
    ctxMenuEl.innerHTML =
      `<div class="ctx-item" data-act="dup">复制连接（多开）</div>`
      + `<div class="ctx-item" data-act="copyinfo">复制 SSH 信息</div>`
      + `<div class="ctx-item" data-act="editinfo">编辑连接信息</div>`;
    ctxMenuEl.addEventListener("click", async (e) => {
      const item = e.target.closest(".ctx-item");
      if (!item) return;
      hideSessionCtxMenu();
      if (item.dataset.act === "dup") {
        try {
          const resp = await fetch(`/api/sessions/${encodeURIComponent(sid)}/duplicate`, { method: "POST" });
          const j = await resp.json();
          if (!j.ok) throw new Error(j.message);
          addSession(j.data);
          selectSession(j.data.sid);
          Status.toast("已复制连接", `${j.data.name} (${j.data.host}:${j.data.port})`, "ok");
        } catch (err) {
          Status.toast("复制失败", err.message, "err");
        }
      } else if (item.dataset.act === "copyinfo") {
        // v1.85：临时会话内存里不存密码明文回传，走后端 conn-info 接口取
        try {
          const resp = await fetch(`/api/sessions/${encodeURIComponent(sid)}/conn-info`);
          const j = await resp.json();
          if (!j.ok) throw new Error(j.message);
          await copySshInfo(j.data);
        } catch (err) {
          Status.toast("复制失败", err.message, "err");
        }
      } else if (item.dataset.act === "editinfo") {
        // v1.90：编辑连接信息（IP/端口/账号/密码），保存后用新信息重连，仅临时生效
        editSessionInfo(sid);
      }
    });
    document.body.appendChild(ctxMenuEl);
    // 视口内收敛，避免菜单溢出窗口
    const rect = ctxMenuEl.getBoundingClientRect();
    ctxMenuEl.style.left = Math.min(x, window.innerWidth - rect.width - 6) + "px";
    ctxMenuEl.style.top = Math.min(y, window.innerHeight - rect.height - 6) + "px";
  }
  // v1.85：保存连接右键菜单（savedConns 里密码本就是后端解密后的明文，直接本地拼装）
  function showSavedCtxMenu(x, y, conn) {
    hideSessionCtxMenu();
    if (!conn) return;
    ctxMenuEl = document.createElement("div");
    ctxMenuEl.className = "ctx-menu";
    ctxMenuEl.innerHTML = `<div class="ctx-item" data-act="copyinfo">复制 SSH 信息</div>`;
    ctxMenuEl.addEventListener("click", async (e) => {
      const item = e.target.closest(".ctx-item");
      if (!item) return;
      hideSessionCtxMenu();
      if (item.dataset.act === "copyinfo") await copySshInfo(conn);
    });
    document.body.appendChild(ctxMenuEl);
    const rect = ctxMenuEl.getBoundingClientRect();
    ctxMenuEl.style.left = Math.min(x, window.innerWidth - rect.width - 6) + "px";
    ctxMenuEl.style.top = Math.min(y, window.innerHeight - rect.height - 6) + "px";
  }
  document.addEventListener("click", hideSessionCtxMenu);
  document.addEventListener("contextmenu", (e) => {
    // 右键其他区域时关闭会话右键菜单（终端区域自己的粘贴逻辑不受影响）
    if (ctxMenuEl && !ctxMenuEl.contains(e.target)) hideSessionCtxMenu();
  });
  window.addEventListener("blur", hideSessionCtxMenu);

  // ── v1.90：临时会话「编辑连接信息」——改 IP/端口/账号/密码后用新信息重连 ──
  // 仅临时生效：只改内存会话，不动已保存连接，关闭程序即清除。
  // 后端策略：新信息连接成功才替换（沿用 sid），失败原会话原样保留（仍在线）。
  async function editSessionInfo(sid) {
    const s = sessions[sid];
    if (!s) return;
    let cur;
    try {
      const resp = await fetch(`/api/sessions/${encodeURIComponent(sid)}/conn-info`);
      const j = await resp.json();
      if (!j.ok) throw new Error(j.message);
      cur = j.data;
    } catch (err) {
      Status.toast("读取连接信息失败", err.message, "err");
      return;
    }
    if (sessions[sid] === s) showEditConnModal(sid, cur);
  }

  function showEditConnModal(sid, cur) {
    hideSessionCtxMenu();
    let ov = document.getElementById("edit-conn-mask");
    if (ov) { ov.connectionInput?.destroy(); ov.remove(); }
    ov = document.createElement("div");
    ov.className = "modal-mask show";
    ov.id = "edit-conn-mask";
    ov.innerHTML = `
      <div class="modal">
        <div class="modal-head">
          <span>编辑连接信息（临时）</span>
          <button class="modal-close" id="ec-close">×</button>
        </div>
        <div class="modal-body">
          <label class="fld">
            <span>连接串 / 远程识别码</span>
            <textarea autocomplete="off" id="ec-conn" rows="3" placeholder="粘贴连接串、远程识别码或整段微信聊天记录，自动识别账号密码并填入"></textarea>
          </label>
          <div class="row2">
            <button class="btn btn-sm" id="ec-probe" type="button">连通性测试</button>
            <span id="ec-parse" class="parse-result" role="status" aria-live="polite"></span>
          </div>
          <div class="row2">
            <label class="fld">
              <span>主机 / IP / 域名</span>
              <input autocomplete="off" type="text" id="ec-host" value="${escapeHtml(cur.host || "")}" />
            </label>
            <label class="fld">
              <span>端口</span>
              <input autocomplete="off" type="number" id="ec-port" value="${Number(cur.port) || 22}" />
            </label>
          </div>
          <label class="fld">
            <span>用户名</span>
            <input autocomplete="off" type="text" id="ec-user" value="${escapeHtml(cur.username || "")}" />
          </label>
          <label class="fld">
            <span>密码</span>
            <input autocomplete="off" type="text" id="ec-pass" value="${escapeHtml(cur.password || "")}" placeholder="留空则沿用原密码" />
          </label>
          <div class="parse-result">保存后立即用新信息重连；仅对本次临时会话生效，不影响已保存连接，关闭程序后清除。</div>
          <div class="row2" style="justify-content:flex-end;margin-top:6px">
            <button class="btn btn-sm" id="ec-cancel" type="button">取消</button>
            <button class="btn btn-sm btn-primary" id="ec-submit" type="button">保存并重连</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(ov);
    const connectionInput = ConnectionInput.attach({
      modal: ov, input: ov.querySelector("#ec-conn"),
      host: ov.querySelector("#ec-host"), port: ov.querySelector("#ec-port"),
      username: ov.querySelector("#ec-user"), password: ov.querySelector("#ec-pass"),
      result: ov.querySelector("#ec-parse"),
    });
    ov.connectionInput = connectionInput;
    const close = () => { connectionInput.destroy(); ov.remove(); };
    ov.querySelector("#ec-close").addEventListener("click", close);
    ov.querySelector("#ec-cancel").addEventListener("click", close);
    ov.addEventListener("keydown", (e) => {
      if (e.key === "Escape") close();
      if (e.key === "Enter" && !e.shiftKey) ov.querySelector("#ec-submit").click();
    });
    ov.querySelector("#ec-host").focus();
    // 连通性测试（与新建连接一致，走 /api/probe）
    ov.querySelector("#ec-probe").addEventListener("click", async () => {
      const r = ov.querySelector("#ec-parse");
      const host = ov.querySelector("#ec-host").value.trim();
      const port = parseInt(ov.querySelector("#ec-port").value, 10);
      if (!host || !port) { r.className = "parse-result err"; r.textContent = "请先填写主机与端口"; return; }
      r.className = "parse-result"; r.textContent = "测试中…";
      try {
        const resp = await fetch("/api/probe", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ host, port }),
        });
        const j = await resp.json();
        const d = j.data || {};
        if (j.ok && d.reachable) {
          r.className = "parse-result"; r.textContent = `✓ 目标可达 (${host}:${port})`;
        } else {
          r.className = "parse-result err";
          r.textContent = "✗ 不可达：" + (d.reason || "未知原因");
        }
      } catch (e) {
        r.className = "parse-result err"; r.textContent = "✗ 测试失败：" + e.message;
      }
    });
    ov.querySelector("#ec-submit").addEventListener("click", async () => {
      if (!connectionInput.canSubmit()) return;
      const host = ov.querySelector("#ec-host").value.trim();
      const port = parseInt(ov.querySelector("#ec-port").value, 10);
      const username = ov.querySelector("#ec-user").value.trim();
      const password = ov.querySelector("#ec-pass").value.trim();
      if (!host) { Status.toast("缺少主机", "请填写主机 / IP / 域名", "err"); return; }
      if (!(port >= 1 && port <= 65535)) { Status.toast("端口无效", "端口需为 1-65535 的数字", "err"); return; }
      if (!username) { Status.toast("缺少用户名", "请填写用户名", "err"); return; }
      const btn = ov.querySelector("#ec-submit");
      btn.disabled = true;
      btn.textContent = "连接中…";
      const owner = sessions[sid];
      if (!owner) return;
      const revision = owner.actionVersion;
      try {
        const resp = await fetch(`/api/sessions/${encodeURIComponent(sid)}/edit-info`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ host, port, username, password }),
        });
        const j = await resp.json();
        if (!j.ok) throw new Error(j.message);
        close();
        // 成功：后端已沿用旧 sid 替换会话对象，前端同步内存并重连终端与面板
        if (sessions[sid] !== owner || owner.actionVersion !== revision) return;
        const changed = ['host','port','username'].some(k => owner[k] !== j.data[k]);
        sessions[sid] = { ...owner, ...j.data, stopRequested:false, sftpStopped:false };
        invalidatePanels(sid);
        if (changed) {
          Tool.drop(sid);
          if (current === sid) Tool.show(sid);
        } else Tool.onReconnect(sid);
        render();
        TermMgr.reconnect(sid);
        const rs = sessions[sid];
        bindFiles(sid);
        if (sid === current) {
          document.getElementById("term-title").textContent = `终端 — ${rs.name} (${rs.username}@${rs.host}:${rs.port})`;
          try { DeviceInfo.setSid(sid, rs.status); } catch (e) {}
          window.BackgroundTasks?.onSessionChange();
        }
        Status.toast("连接信息已更新", `${rs.name} (${rs.host}:${rs.port})`, "ok");
      } catch (err) {
        Status.toast("更新失败", friendlyConnError(err.message), "err");
        btn.disabled = false;
        btn.textContent = "保存并重连";
      }
    });
  }


  let current = null;
  function invalidatePanels(sid) {
    SFTP.drop(sid);
    DeviceInfo.drop(sid);
    delete smartCache[sid]; delete servicesCache[sid];
    if (sid === current) resetChecks();
  }
  function selectSession(sid) {
    if (!sessions[sid]) return;
    if (sid !== current) resetChecks();
    current = sid;
    window.__currentSid = sid;
    window.BackgroundTasks?.onSessionChange();
    // v2.22：从快照回放切回真实会话时解除快照态（遮罩/只读标签）
    if (window.SnapMgr) SnapMgr.onSessionSelected(sid);
    render();
    const s = sessions[sid];
    document.getElementById("term-title").textContent = `终端 — ${s.name} (${s.username}@${s.host}:${s.port})`;
    TermMgr.attach(sid);
    TermMgr.show(sid);
    bindFiles(sid);
    try { DeviceInfo.setSid(sid, s.status); } catch (e) {}
    try { Tool.show(sid); } catch (e) {}
    document.getElementById('tab-' + (s.detailTab || 'device'))?.click();
    try { smartOnSessionChange(); } catch (e) {}
  }

  function bindFiles(sid) {
    const s = sessions[sid];
    if (!s || sid !== current) return;
    if (s.stopRequested || s.status === 'closed' || s.status === 'error') {
      SFTP.setSid(null);
      return;
    }
    // v1.45：轻量连接会话未建立 SFTP 通道，文件面板直接置为不可用状态，
    // 不发起列目录请求（否则会触发「SFTP 不可用/错误」toast）
    if (s && s.lightMode) {
      SFTP.setSid(null);
      const ltList = document.getElementById("sftp-list");
      const ltPath = document.getElementById("sftp-path");
      const ltFoot = document.getElementById("sftp-foot");
      if (ltList) ltList.innerHTML = '<div class="sftp-empty">轻量连接（仅终端）：此会话未建立 SFTP 通道，不支持文件浏览 / 传输。</div>';
      if (ltPath) ltPath.value = "";
      if (ltFoot) ltFoot.textContent = "轻量连接（仅终端）";
    } else if (s.sftpStopped || (s.sftpAvailable === false && s.sftpAuto === false)) {
      // v1.70：设置里关闭了「SFTP 默认连接」的新会话——文件面板置为未连接态，
      // 提供「连接 SFTP」手动入口；不发起列目录请求（后端 SFTP 通道未建立会报错）。
      renderSftpNotConnected(sid);
    } else {
      // v1.48：root 直登会话默认普通 SFTP 视图（终端视图 find -printf 旧系统 BusyBox 不支持）
      SFTP.open(sid, { defaultShellView: !(s.username === "root") });
    }
  }
  window.addEventListener('sftpstopped', ({detail:{sid,token}}) => {
    const s = sessions[sid];
    if (!s || (s.toolToken || '') !== token) return;
    s.sftpAvailable = false; s.sftpStopped = true;
    bindFiles(sid);
  });
  // v2.22：供快照标签关闭后恢复真实会话
  window.__selectSessionExternal = selectSession;

  // v1.70：文件面板「SFTP 未连接」态（设置关闭了默认连接的新会话）
  function renderSftpNotConnected(sid) {
    SFTP.setSid(null);
    const s = sessions[sid];
    const ltList = document.getElementById("sftp-list");
    const ltPath = document.getElementById("sftp-path");
    const ltFoot = document.getElementById("sftp-foot");
    if (ltList) {
      ltList.innerHTML =
        '<div class="sftp-empty">SFTP 未连接</div>'
        + '<div class="sftp-empty"><button class="btn btn-sm" id="sftp-manual-connect">🔌 连接 SFTP</button></div>';
      const btn = document.getElementById("sftp-manual-connect");
      if (btn) btn.addEventListener("click", () => manualConnectSftp(sid));
    }
    if (ltPath) ltPath.value = "";
    if (ltFoot) ltFoot.textContent = "SFTP 未连接" + (s ? ` — ${s.name}` : "");
  }

  // v1.70：手动为当前会话建立 SFTP 通道（后端 POST /api/sessions/{sid}/sftp-enable）
  async function manualConnectSftp(sid) {
    const owner = sessions[sid], token = owner?.toolToken;
    if (!owner || owner.enabling || current !== sid) return;
    const valid = () => sessions[sid] === owner && owner.toolToken === token && !owner.stopRequested;
    owner.enabling = true;
    const footEl = document.getElementById("sftp-foot");
    if (footEl) footEl.textContent = "SFTP 连接中…";
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(sid)}/sftp-enable?token=${encodeURIComponent(token || '')}`, {method:'POST'});
      const j = await r.json();
      if (!j.ok) throw new Error(j.message);
      if (!valid()) return;
      owner.sftpAvailable = true; owner.sftpStopped = false;
      if (current !== sid) return;
      bindFiles(sid);
      Status.toast("SFTP 已连接", "文件传输面板已就绪", "ok");
    } catch (e) {
      if (!valid() || current !== sid) return;
      if (footEl) footEl.textContent = "SFTP 连接失败：" + e.message;
      Status.toast("SFTP 连接失败", e.message, "err");
    } finally { owner.enabling = false; }
  }

  async function sessionActionRequest(url, method) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, { method, signal: controller.signal });
      const result = await response.json();
      if (!result.ok) throw new Error(result.message || "操作失败");
      return result;
    } catch (e) {
      if (controller.signal.aborted) throw new Error("操作超时，请检查连接后重试");
      throw e;
    } finally {
      clearTimeout(timeout);
    }
  }

  function pauseSession(sid) {
    const s = sessions[sid];
    if (!s) return null;
    s.stopRequested = true;
    s.actionVersion = (s.actionVersion || 0) + 1;
    s.status = "closed";
    TermMgr.stop(sid);
    SFTP.drop(sid);
    Tool.pause(sid);
    if (current === sid) { SFTP.setSid(null); resetChecks(); }
    try { DeviceInfo.cancelRefresh(sid); } catch (e) {}
    if (sid === current) { try { DeviceInfo.setSessionStatus("closed"); } catch (e) {} }
    render();
    return s;
  }

  async function stopSession(sid) {
    const s = pauseSession(sid);
    if (!s) return;
    const actionVersion = s.actionVersion;
    try {
      await sessionActionRequest("/api/sessions/" + encodeURIComponent(sid) + "/stop", "POST");
      if (sessions[sid] !== s || s.actionVersion !== actionVersion) return;
      if (sid === current) { try { DeviceInfo.setSessionStatus("closed"); } catch (e) {} }
      Status.toast("已停止", `${sessions[sid].name} 连接已停止`, "ok");
    } catch (e) {
      Status.toast("停止失败", e.message, "err");
    }
  }

  async function reconnectSession(sid) {
    const s = sessions[sid];
    if (!s) return;
    s.stopRequested = false;
    const actionVersion = s.actionVersion = (s.actionVersion || 0) + 1;
    try {
      sessions[sid].status = "connecting";
      render();
      const resp = await fetch("/api/sessions/" + encodeURIComponent(sid) + "/reconnect", { method: "POST" });
      const j = await resp.json();
      // 用户可能已在等待响应时移除会话，迟到结果不能恢复终端或改写新状态。
      if (sessions[sid] !== s || s.actionVersion !== actionVersion) return;
      if (!j.ok) throw new Error(j.message);
      applyReconnectedSession(sid, j.data);
      // v1.70：重连后以后端实际状态为准（重连会重新按会话创建时的 sftp_auto 快照决定是否建 SFTP 通道）
      if (typeof j.data.sftpAvailable === "boolean") sessions[sid].sftpAvailable = j.data.sftpAvailable;
      if (typeof j.data.sftpAuto === "boolean") sessions[sid].sftpAuto = j.data.sftpAuto;
      TermMgr.reconnect(sid);
      // v1.48：轻量连接不触发文件面板；v1.70：关闭默认连接的会话重连后仍为未连接态；root 直登默认普通 SFTP 视图
      bindFiles(sid);
      if (sid === current) { try { DeviceInfo.setSessionStatus(j.data.status); } catch (e) {} }
      render();
      Status.toast("已重连", `${j.data.name} (${j.data.host}:${j.data.port})`, "ok");
    } catch (e) {
      if (sessions[sid] !== s || s.actionVersion !== actionVersion) return;
      sessions[sid].status = "error";
      sessions[sid].last_error = e.message;
      render();
      Status.toast("重连失败", friendlyConnError(e.message), "err");
    }
  }

  async function removeSession(sid) {
    const s = pauseSession(sid);
    if (!s) return;
    const actionVersion = s.actionVersion;
    try {
      await sessionActionRequest("/api/sessions/" + encodeURIComponent(sid), "DELETE");
    } catch (e) {
      Status.toast("删除失败", e.message, "err");
      return;
    }
    if (sessions[sid] !== s || s.actionVersion !== actionVersion) return;
    delete sessions[sid];
    const oi = order.indexOf(sid);
    if (oi >= 0) order.splice(oi, 1);
    persistOrder();
    TermMgr.dispose(sid);
    try { Tool.drop(sid); } catch (e) {}  // 删除会话后清理独立的工具状态
    invalidatePanels(sid);
    if (current !== sid) { render(); return; }
    const next = orderedIds()[0];
    if (next) { selectSession(next); return; }
    current = window.__currentSid = null;
    window.BackgroundTasks?.onSessionChange();
    render(); document.getElementById('term-title').textContent = '终端';
    SFTP.setSid(null); DeviceInfo.setSid(null,'closed');
  }

  function escapeHtml(s) {
    return (s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  // ---------- 已保存连接（持久化到本地文件，退出后仍在）----------
  async function loadSaved() {
    try {
      const r = await fetch("/api/saved");
      const j = await r.json();
      if (j.ok && Array.isArray(j.data)) return j.data;
    } catch (e) {}
    return [];
  }
  async function saveOneConn(conn, oldKey) {
    // 后端返回保存后的完整顺序，编辑成功后再更新界面。
    try {
      const payload = { conn };
      if (oldKey) payload.oldKey = oldKey;
      const r = await fetch("/api/saved", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.message);
      if (Array.isArray(j.data.conns)) savedConns = j.data.conns;
      renderSaved();
      return true;
    } catch (e) {
      Status.toast("保存失败", e.message, "err");
      return false;
    }
  }
  // 全量同步（删除时调用）
  async function syncSavedAll() {
    // 后端是按整份保存的，逐条删除后需要把剩余列表整体写回；
    // 这里直接调用一个 PUT 式逻辑：用 save 接口不方便，改为分别处理。
    // 简化：删除由后端单次 delete 完成，无需整体回写。
    renderSaved();
  }
  const savedFilterEl = document.getElementById("saved-filter");
  let savedFilterText = "";
  if (savedFilterEl) savedFilterEl.addEventListener("input", () => {
    savedFilterText = savedFilterEl.value.trim().toLowerCase();
    renderSaved();
    document.getElementById("saved-list").scrollTop = 0;
  });
  function renderSaved() {
    const list = document.getElementById("saved-list");
    if (!list) return;
    if (savedDrag) finishSavedDrag(false);
    const scrollTop = list.scrollTop;
    const count = document.getElementById("saved-count");
    const total = savedConns.length;
    if (count) {
      count.textContent = total > 999 ? "999+" : String(total);
      count.title = "共 " + total.toLocaleString() + " 个连接";
      const tab = document.getElementById("side-tab-saved");
      tab.title = "历史连接 · " + count.title;
      tab.setAttribute("aria-label", "历史连接，" + count.title);
    }
    const matches = savedConns.filter(c => !savedFilterText
      || [c.name, c.host, c.username].some(value => String(value || "").toLowerCase().includes(savedFilterText)));
    const matchingConns = new Set(matches);
    const summary = document.getElementById("saved-filter-summary");
    if (summary) {
      summary.hidden = !savedFilterText;
      summary.textContent = `匹配 ${matches.length.toLocaleString()} / 共 ${total.toLocaleString()} 个连接`;
    }
    if (!matches.length) {
      list.innerHTML = '<li class="empty">' + (savedFilterText ? "无匹配的历史连接。" : "暂无保存连接。") + '</li>';
      return;
    }
    list.innerHTML = "";
    savedConns.forEach((c, idx) => {
      if (!matchingConns.has(c)) return;
      const li = document.createElement("li");
      li.className = "saved-item";
      li.draggable = false;
      li.dataset.idx = String(idx);
      li.innerHTML =
        `<span class="drag-grip" title="拖拽排序">⋮⋮</span>` +
        `<div class="meta"><button type="button" class="name"></button><div class="sub"></div></div>` +
        `<div class="actions">` +
        `<button type="button" class="rename" title="重命名" aria-label="重命名">✎</button>` +
        `<button type="button" class="edit" title="编辑连接信息" aria-label="编辑连接信息">⚙</button>` +
        `<button type="button" class="del" title="删除保存" aria-label="删除保存">×</button>` +
        `</div>`;
      li.querySelector(".name").textContent = c.name || `${c.username}@${c.host}`;
      li.querySelector(".sub").textContent = `${c.username}@${c.host}:${c.port}`;
      li.title = `${c.name || c.host}\n${c.username}@${c.host}:${c.port}`;
      li.addEventListener("click", (e) => {
        if (e.target.classList.contains("del") || e.target.classList.contains("rename") || e.target.classList.contains("edit")) return;
        connectFromSaved(c);
      });
      li.querySelector(".del").addEventListener("click", (e) => {
        e.stopPropagation();
        openDelModal(c);
      });
      li.querySelector(".rename").addEventListener("click", (e) => {
        e.stopPropagation();
        openRenameModal(c);
      });
      li.querySelector(".edit").addEventListener("click", (e) => {
        e.stopPropagation();
        editSaved(c);
      });
      // v1.85：右键保存连接 → 复制 SSH 信息
      li.addEventListener("contextmenu", (e) => {
        e.preventDefault(); e.stopPropagation();
        showSavedCtxMenu(e.clientX, e.clientY, c);
      });
      bindSavedDrag(li, c);
      list.appendChild(li);
    });
    list.scrollTop = scrollTop;
    renderWorkspaceContext();
  }

  // Pointer 拖动保留鼠标滚轮事件；原生 HTML drag 会吞掉拖动期间的设备输入。
  let savedDrag = null;
  let savedDragSaving = false;
  let savedDragClickUntil = 0;
  const savedListEl = document.getElementById("saved-list");
  function createSavedDragPreview(state) {
    const preview = state.row.cloneNode(true);
    // 独立视觉副本：不参与连接计数、命中判断或键盘/鼠标操作。
    preview.className = "saved-drag-preview";
    preview.removeAttribute("data-idx");
    preview.removeAttribute("title");
    preview.inert = true;
    preview.setAttribute("aria-hidden", "true");
    preview.querySelectorAll("button").forEach(button => { button.tabIndex = -1; });
    preview.style.width = state.box.width + "px";
    preview.style.height = state.box.height + "px";
    document.body.appendChild(preview);
    state.preview = preview;
    // 插入提示独立于半透明卡片，置于列表旁边，避免遮住目标记录。
    const indicator = document.createElement("div");
    indicator.className = "saved-drop-indicator";
    indicator.hidden = true;
    indicator.inert = true;
    indicator.setAttribute("aria-hidden", "true");
    indicator.innerHTML = '<span class="saved-drop-label"><span class="saved-drop-direction"></span>'
      + '<span class="saved-drop-name"></span><span class="saved-drop-side"></span></span>';
    document.body.appendChild(indicator);
    state.indicator = indicator;
  }
  function moveSavedDragPreview(state) {
    // 使用按下时的抓取位置；列表滚动后仍保持与鼠标的相对位置。
    state.preview.style.transform = `translate3d(${state.x - state.offsetX}px, ${state.y - state.offsetY}px, 0)`;
  }
  function clearSavedDropMarker() {
    savedListEl.querySelectorAll(".drop-before,.drop-after").forEach(el => el.classList.remove("drop-before", "drop-after"));
  }
  function updateSavedDropTarget() {
    const state = savedDrag;
    if (!state || !state.active) return;
    clearSavedDropMarker();
    state.indicator.hidden = true;
    state.target = null;
    const rect = savedListEl.getBoundingClientRect();
    if (state.x < rect.left || state.x > rect.right || state.y < rect.top || state.y > rect.bottom) return;
    const rows = [...savedListEl.querySelectorAll(".saved-item")].filter(el => el !== state.row);
    if (!rows.length) return;
    let row = rows.find(el => state.y < el.getBoundingClientRect().bottom);
    if (!row) row = rows[rows.length - 1];
    const box = row.getBoundingClientRect();
    state.before = state.y < box.top + box.height / 2;
    state.target = savedConns[Number(row.dataset.idx)];
    row.classList.add(state.before ? "drop-before" : "drop-after");
    const indicator = state.indicator;
    const boundary = state.before ? box.top - 3 : box.bottom + 3;
    // 部分记录滚出可视区时，将标线留在列表边缘，滚轮期间持续更新。
    const lineY = Math.max(rect.top + 2, Math.min(rect.bottom - 2, boundary));
    indicator.style.left = box.left + "px";
    indicator.style.top = (lineY - 1.5) + "px";
    indicator.style.width = box.width + "px";
    indicator.dataset.side = state.before ? "before" : "after";
    const label = indicator.querySelector(".saved-drop-label");
    label.style.maxWidth = Math.max(64, Math.min(320, document.documentElement.clientWidth - box.right - 24)) + "px";
    indicator.querySelector(".saved-drop-direction").textContent = state.before ? "↑ 放在" : "↓ 放在";
    indicator.querySelector(".saved-drop-name").textContent = state.target.name || `${state.target.username}@${state.target.host}`;
    indicator.querySelector(".saved-drop-side").textContent = state.before ? "上方" : "下方";
    indicator.hidden = false;
  }
  function scrollSavedDrag(time) {
    const state = savedDrag;
    if (!state || !state.active) return;
    const rect = savedListEl.getBoundingClientRect();
    const elapsed = Math.min(32, time - (state.time || time));
    state.time = time;
    if (state.x >= rect.left && state.x <= rect.right && state.y >= rect.top && state.y <= rect.bottom) {
      const edge = Math.min(32, rect.height / 4);
      const speed = state.y < rect.top + edge ? -(rect.top + edge - state.y) / edge
        : state.y > rect.bottom - edge ? (state.y - rect.bottom + edge) / edge : 0;
      if (speed) savedListEl.scrollTop += speed * elapsed * 0.55;
    }
    updateSavedDropTarget();
    state.raf = requestAnimationFrame(scrollSavedDrag);
  }
  async function finishSavedDrag(commit) {
    const state = savedDrag;
    if (!state) return;
    savedDrag = null;
    cancelAnimationFrame(state.raf);
    state.preview?.remove();
    state.indicator?.remove();
    clearSavedDropMarker();
    state.row.classList.remove("dragging");
    if (savedListEl.hasPointerCapture(state.id)) savedListEl.releasePointerCapture(state.id);
    if (!state.active) return;
    document.body.classList.remove("saved-reordering");
    savedDragClickUntil = performance.now() + 400;
    if (!commit || !state.target) return;
    const original = savedConns.slice();
    const from = savedConns.indexOf(state.conn);
    if (from < 0) return;
    const reordered = savedConns.filter(c => c !== state.conn);
    const target = reordered.indexOf(state.target);
    if (target < 0) return;
    reordered.splice(target + (state.before ? 0 : 1), 0, state.conn);
    if (reordered.every((c, i) => c === original[i])) return;
    savedConns = reordered;
    savedDragSaving = true;
    renderSaved();
    try {
      const response = await fetch("/api/saved", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conns: reordered }),
      });
      const result = await response.json();
      if (!result.ok) throw new Error(result.message || "保存排序失败");
    } catch (error) {
      // 不让失败的排序在界面上伪装成已经保存。
      savedConns = await loadSaved();
      renderSaved();
      Status.toast("排序保存失败", error.message, "err");
    } finally { savedDragSaving = false; }
  }
  function bindSavedDrag(li, conn) {
    li.addEventListener("dragstart", e => e.preventDefault());
    li.addEventListener("pointerdown", e => {
      savedDragClickUntil = 0;
      if (e.button !== 0 || e.isPrimary === false || savedDragSaving || e.target.closest(".actions")) return;
      if (e.pointerType === "touch" && !e.target.closest(".drag-grip")) return;
      const box = li.getBoundingClientRect();
      savedDrag = { row: li, conn, id: e.pointerId, startX: e.clientX, startY: e.clientY,
        x: e.clientX, y: e.clientY, box, offsetX: e.clientX - box.left, offsetY: e.clientY - box.top,
        active: false, raf: 0 };
    });
  }
  document.addEventListener("pointermove", e => {
    const state = savedDrag;
    if (!state || state.id !== e.pointerId) return;
    if (!(e.buttons & 1)) { finishSavedDrag(false); return; }
    state.x = e.clientX; state.y = e.clientY;
    if (!state.active) {
      if (Math.hypot(state.x - state.startX, state.y - state.startY) < 5) return;
      state.active = true;
      createSavedDragPreview(state);
      state.row.classList.add("dragging");
      document.body.classList.add("saved-reordering");
      savedListEl.setPointerCapture(e.pointerId);
      state.raf = requestAnimationFrame(scrollSavedDrag);
    }
    e.preventDefault();
    moveSavedDragPreview(state);
    updateSavedDropTarget();
  }, true);
  document.addEventListener("pointerup", e => {
    if (!savedDrag || savedDrag.id !== e.pointerId) return;
    savedDrag.x = e.clientX; savedDrag.y = e.clientY;
    updateSavedDropTarget();
    finishSavedDrag(true);
  }, true);
  document.addEventListener("pointercancel", () => finishSavedDrag(false), true);
  savedListEl.addEventListener("lostpointercapture", () => finishSavedDrag(false));
  window.addEventListener("blur", () => finishSavedDrag(false));
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && savedDrag) { e.preventDefault(); finishSavedDrag(false); }
  }, true);
  savedListEl.addEventListener("click", e => {
    if (performance.now() < savedDragClickUntil) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  document.addEventListener("wheel", e => {
    if (!savedDrag || !savedDrag.active) return;
    e.preventDefault(); e.stopPropagation();
    const unit = e.deltaMode === 1 ? 20 : e.deltaMode === 2 ? savedListEl.clientHeight : 1;
    savedListEl.scrollTop += e.deltaY * unit;
    updateSavedDropTarget();
  }, { capture: true, passive: false });
  async function connectFromSaved(c) {
    // 点击已保存连接：先给一个右下角"连接中"反馈（toast 容器默认 fixed 右下角）
    Status.toast("连接中", `正在连接 ${c.username}@${c.host}:${c.port}…`, "info", 3000);
    const payload = {
      name: c.name || `${c.username}@${c.host}`,
      recordingName: c.name || "",
      connStr: "",
      host: c.host,
      port: c.port,
      username: (c.username || "").trim(),
      password: (c.password || "").trim(),
      privateKey: c.privateKey || null,
      passphrase: c.passphrase || null,
      autoSudo: c.autoSudo,
      light: !!c.light,
    };
    try {
      const resp = await fetch("/api/sessions", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      const j = await resp.json();
      if (!j.ok) throw new Error(j.message);
      addSession(j.data);
      selectSession(j.data.sid);
      // v1.80：连接已定，立即关掉「连接中」过程提示，避免与「已连接」堆叠
      Status.dismiss("连接中");
      Status.toast("已连接", `${j.data.name} (${j.data.host}:${j.data.port})`, "ok");
      // SFTP 子系统不可用时，提示用户文件面板会自动走终端视图（v1.45：轻量连接本就不建 SFTP，不提示）
      if (j.data.sftpAvailable === false && !j.data.lightMode) {
        if (j.data.sftpAuto === false) {
          // v1.70：设置关闭了 SFTP 默认连接（非设备不支持），提示手动连接入口
          // v1.83：只提示「SFTP 未连接」，正文去掉，轻提示小号
          Status.toast(
            "SFTP 未连接",
            "",
            "info",
            4000,
            { compact: true }
          );
        } else {
          Status.toast(
            "SFTP 不可用",
            "该设备未提供 SFTP 子系统，文件浏览/传输已自动切换为「终端视图」（需密码）。终端可正常使用。",
            "warn",
            10000
          );
        }
      }
    } catch (e) {
      // 连接失败：把保存的配置回填到新建连接弹窗，方便用户修改 IP/端口/账号密码后重连
      const displayMsg = friendlyConnError(e.message);
      Status.dismiss("连接中");
      Status.toast("连接失败", displayMsg, "err");
      if (!/(账号或密码错误|当前账号为普通用户)/.test(displayMsg) && /Connection closed|仅允许本地网络访问|Connection lost|Connection reset|Broken pipe/i.test(e.message)) {
        Status.sshAccessHint();
      }
      editSaved(c);
    }
  }
  function editSaved(c, hint) {
    newConnectionInput.reset();
    editingSavedKey = `${c.host}:${c.port}:${c.username}`;
    document.getElementById("f-name").value = c.name || "";
    document.getElementById("f-conn").value = "";
    document.getElementById("f-host").value = c.host || "";
    document.getElementById("f-port").value = c.port != null ? c.port : 22;
    document.getElementById("f-user").value = c.username || "";
    document.getElementById("f-pass").value = c.password || "";
    resetPwdToggle();
    setPwdToggleVisible(false);  // 编辑已保存连接时不允许显示密码，防止他人直接查看
    document.getElementById("f-auto-sudo").checked = !!c.autoSudo;
    document.getElementById("f-light").checked = !!c.light;
    document.getElementById("f-save").checked = false;
    if (saveWrap) saveWrap.style.display = "none"; // 编辑模式下不显示「保存此连接信息」
    modal.classList.add("show");
    document.getElementById("f-name").focus();
    if (hint) Status.toast("请检查并修改", hint, "warn");
  }
  let pendingSaveConn = null;
  const saveModal = document.getElementById("save-modal");
  function openSaveModal() { saveModal.classList.add("show"); }
  function closeSaveModal() { saveModal.classList.remove("show"); pendingSaveConn = null; }
  document.getElementById("save-close").addEventListener("click", closeSaveModal);
  document.getElementById("save-cancel").addEventListener("click", closeSaveModal);
  document.getElementById("save-confirm").addEventListener("click", async () => {
    if (!pendingSaveConn) return;
    const conn = pendingSaveConn;
    if (!await saveOneConn(conn)) return;
    Status.toast("已保存", `${conn.name || conn.username + "@" + conn.host} 的连接信息已保存到本机`, "ok");
    closeSaveModal();
  });
  function promptSave(conn) {
    pendingSaveConn = conn;
    document.getElementById("save-name").textContent = conn.name || `${conn.username}@${conn.host}`;
    openSaveModal();
  }

  // 重命名弹窗
  let pendingRenameConn = null;
  const renameModal = document.getElementById("rename-modal");
  const renameInput = document.getElementById("rename-input");
  function openRenameModal(c) {
    pendingRenameConn = c;
    renameInput.value = c.name || `${c.username}@${c.host}`;
    renameModal.classList.add("show");
    setTimeout(() => renameInput.focus(), 50);
  }
  function closeRenameModal() { renameModal.classList.remove("show"); pendingRenameConn = null; }
  async function doRename() {
    if (!pendingRenameConn) return;
    const c = pendingRenameConn;
    const newName = renameInput.value.trim();
    const cur = c.name || `${c.username}@${c.host}`;
    if (!newName || newName === cur) { closeRenameModal(); return; }
    try {
      const r = await fetch("/api/saved/rename", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host: c.host, port: c.port, username: c.username, name: newName }),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.message);
      c.name = newName;
      renderSaved();
      Status.toast("已重命名", `连接名称已更新为「${newName}」`, "ok");
    } catch (e2) {
      Status.toast("重命名失败", e2.message, "err");
    }
    closeRenameModal();
  }
  document.getElementById("rename-close").addEventListener("click", closeRenameModal);
  document.getElementById("rename-cancel").addEventListener("click", closeRenameModal);
  document.getElementById("rename-confirm").addEventListener("click", doRename);
  renameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") doRename(); });

  // ---------- 终端滚动缓冲（scrollback）滑动条 ----------
  let appliedScrollback = 5000;
  function readScrollback() {
    const s = readAppSettings();
    let v = (typeof s.scrollback === "number") ? s.scrollback : 5000;
    if (v < 500 || v > 20000) v = 5000;
    return v;
  }
  function initScrollback() {
    const range = document.getElementById("scrollback-range");
    const valEl = document.getElementById("scrollback-value");
    const cur = appliedScrollback = readScrollback();
    try { TermMgr._scrollback = cur; } catch (e) {}
    if (range) {
      range.value = String(cur);
      range.addEventListener("input", () => {
        const v = parseInt(range.value, 10);
        if (valEl) valEl.textContent = v + " 行";
        // 等待“应用”后才缩减历史，取消设置不应丢失已有终端输出。
      });
    }
    if (valEl) valEl.textContent = cur + " 行";
  }

  function initSidebarResizer() {
    const sidebar = document.getElementById("sidebar");
    const savedList = document.getElementById("saved-list");
    const snapList = document.getElementById("snap-list");
    const sessionList = document.getElementById("session-list");
    const resizer = document.getElementById("saved-list-resizer");
    if (!sidebar || !savedList || !resizer) return;

    const setRatio = ratio => {
      savedList.style.flexBasis = ratio + "%";
      if (snapList) snapList.style.flexBasis = ratio + "%";
    };

    // 恢复上次保存的比例（已保存连接区域占左侧栏高度百分比）
    try {
      const s = readAppSettings();
      if (Number.isFinite(s.saved_ratio)) {
        setRatio(Math.max(1, Math.min(90, s.saved_ratio)));
      }
    } catch (e) {}

    let drag = null;
    resizer.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || drag) return;
      const list = savedList.hidden ? snapList : savedList;
      if (!list) return;
      drag = { id: e.pointerId, y: e.clientY, height: list.getBoundingClientRect().height,
        fixed: sidebar.clientHeight - list.getBoundingClientRect().height - (sessionList?.getBoundingClientRect().height || 0),
        cursor: document.body.style.cursor, select: document.body.style.userSelect };
      resizer.setPointerCapture(e.pointerId);
      resizer.classList.add("dragging");
      document.body.style.cursor = "row-resize";
      document.body.style.userSelect = "none";
      e.preventDefault();
    });

    resizer.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      // 用实际列表高度 + 鼠标位移，标题、筛选栏和抓取偏移都不计入列表高度。
      // clientY 与布局均为 CSS 像素，Windows DPI / WebView 缩放不会造成坐标偏差。
      const available = sidebar.clientHeight;
      const max = Math.max(0, available - drag.fixed - 80);
      const min = Math.min(80, max);
      const height = Math.max(min, Math.min(max, drag.height + e.clientY - drag.y));
      setRatio(height / Math.max(1, available) * 100);
    });

    function finishDrag() {
      if (!drag) return;
      const previous = drag;
      drag = null;
      resizer.classList.remove("dragging");
      document.body.style.cursor = previous.cursor;
      document.body.style.userSelect = previous.select;
      if (resizer.hasPointerCapture(previous.id)) resizer.releasePointerCapture(previous.id);
      try {
        const cur = parseFloat(savedList.style.flexBasis);
        if (!isNaN(cur)) saveUiState({ saved_ratio: cur });
      } catch (e) {}
    }
    resizer.addEventListener("pointerup", finishDrag);
    resizer.addEventListener("pointercancel", finishDrag);
    resizer.addEventListener("lostpointercapture", finishDrag);
    window.addEventListener("blur", finishDrag);
  }

  // 主题由 Python 从 theme.json 注入；旧配置迁移后继续通过原接口持久化。
  const DARK_THEMES = ["dark", "carbonfox", "kanagawa", "rosepine", "obsidian"];
  const LIGHT_THEMES = ["light", "edge", "porcelain", "linen", "mist", "sage"];
  const LEGACY_THEMES = {
    catppuccin: "carbonfox", dracula: "carbonfox", nord: "carbonfox",
    tokyonight: "carbonfox", teal: "carbonfox",
    mint: "porcelain", everforest: "porcelain", solarized: "porcelain",
  };
  function applyTheme(theme) {
    const migrated = Object.hasOwn(LEGACY_THEMES, theme) ? LEGACY_THEMES[theme] : theme;
    const t = DARK_THEMES.includes(migrated) || LIGHT_THEMES.includes(migrated) ? migrated : "dark";
    document.documentElement.dataset.theme = t;
    const sel = document.getElementById("theme-select");
    if (sel && sel.value !== t) sel.value = t;
    try { TermMgr.setTheme(); } catch (e) {}
    // 持久化到后端 theme.json（重启由 index 路由注入；Python 端兼容接收字符串）
    try {
      if (window.pywebview?.api?.set_theme) {
        window.pywebview.api.set_theme(t);
      }
    } catch (e) {}
  }
  function initTheme() {
    // 以 HTML 上已注入的 data-theme 为准
    applyTheme(document.documentElement.dataset.theme);
    const sel = document.getElementById("theme-select");
    if (sel && !sel.dataset.bound) {
      sel.dataset.bound = "1";
      sel.addEventListener("change", () => applyTheme(sel.value));
    }
  }

  // ---------- 自定义标题栏按钮（frameless 窗口） ----------
  function initTitlebar() {
    const min = document.getElementById("tb-min");
    const max = document.getElementById("tb-max");
    const close = document.getElementById("tb-close");
    const bind = (el, fn) => {
      if (!el) return;
      // Pointer use of window chrome must leave the terminal/form caret in place.
      // Keep normal Tab + Enter/Space access for deliberate keyboard navigation.
      el.addEventListener("pointerdown", event => {
        if (event.button === 0) event.preventDefault();
      });
      el.addEventListener("keydown", event => {
        if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
      });
      el.addEventListener("click", fn);
    };
    let togglingMax = false;
    const toggleMax = async () => {
      if (togglingMax) return;
      togglingMax = true;
      try {
        const maximized = await window.pywebview.api.window_toggle_maximize();
        if (typeof maximized === "boolean") setMaxIcon(maximized);
      } catch (e) {
        // A failed bridge call must release the guard so the user can retry.
      } finally { togglingMax = false; }
    };
    bind(min, () => { try { window.pywebview.api.window_minimize(); } catch (e) {} });
    bind(max, event => { if (event.detail <= 1) toggleMax(); });
    bind(close, () => { try { window.pywebview.api.window_close(); } catch (e) {} });

    // 双击标题栏（拖拽区或整个标题栏）= 普通工作区最大化 / 还原切换，与系统标题栏行为一致
    const titlebarEl = document.getElementById("titlebar");
    const doToggleMax = (e) => {
      // 点在按钮上不触发（按钮自身有 click）
      if (e && e.target && e.target.closest && e.target.closest(".titlebar-actions")) return;
      e && e.preventDefault();
      toggleMax();
    };
    if (titlebarEl) titlebarEl.addEventListener("dblclick", doToggleMax);

    // Keep both vector glyphs mounted so state changes can cross-fade cleanly.
    function setMaxIcon(maximized) {
      if (!max) return;
      max.classList.toggle('is-maximized', !!maximized);
      max.title = maximized ? "还原" : "最大化";
      max.setAttribute('aria-label', max.title);
      max.setAttribute('aria-pressed', String(!!maximized));
    }
    window.__setMaxIcon = setMaxIcon;

    // 监听后端 maximize/restore 事件，保持图标与窗口实际状态同步
    try {
      if (window.pywebview && window.pywebview.api) {
        // 通过 pywebview 的事件桥接（若支持）同步；否则由 toggle 返回值驱动
      }
    } catch (e) {}
  }

  // ---------- frameless 窗口边缘拖拽缩放 ----------
  // 无边框窗口没有系统自带的边缘缩放。这里手写：鼠标靠近窗口四边/四角时显示对应缩放光标，
  // 拖拽时把「方向 + 绝对目标几何」交给后端，由 ctypes SetWindowPos 直接设完整外框。
  //
  // 关键设计（彻底消除闪 + 松手位置偏差）：
  //   1) 命中判定在内容区(innerWidth/innerHeight)做——鼠标本来就在 WebView2 内容区里，没问题。
  //   2) 拖拽基准改为「后端 GetWindowRect 真实外框(物理像素)」+「鼠标屏幕位移」直接算目标几何。
  //      全程在同一坐标系(物理像素)下，不混用 pywebview 逻辑像素与内容区像素，
  //      因此左/上/左上/左下/右上这些需要移动原点的方向也不会错位。
  //   3) 后端 SetWindowPos 吃物理像素，与 GetWindowRect 同坐标系，任意 DPI 缩放比下 0 偏差。
  //   4) v1.35：mousedown 用 capture 阶段监听并在命中缩放方向时 stopPropagation()，
  //      从源头阻断 pywebview 的标题栏拖动（见下方 mousedown 处注释），上边缘/上角不再闪。
  function initWindowResizer() {
    const EDGE = 8;        // 边缘命中阈值(px)，角上 8x8 更容易命中
    const MIN_W = 900, MIN_H = 620;
    const CURSORS = {
      e: "ew-resize", w: "ew-resize",
      s: "ns-resize", n: "ns-resize",
      nw: "nwse-resize", ne: "nesw-resize",
      se: "nwse-resize", sw: "nesw-resize",
    };
    // 专用边缘热区与内容滚动条分开，避免浏览器先抓住原生滚动条。
    for (const edge of Object.keys(CURSORS)) {
      const handle = document.createElement("div");
      handle.className = "window-resize-edge edge-" + edge;
      handle.setAttribute("aria-hidden", "true");
      handle.style.cursor = CURSORS[edge];
      document.body.appendChild(handle);
    }

    let dir = "";          // 当前命中方向: n/s/e/w/ne/nw/se/sw
    let resizing = false;
    let resizeReady = false, gesture = 0, activePointer = null;
    // 鼠标起点（屏幕坐标，来自 e.screenX/screenY，与 GetWindowRect 同坐标系）
    let startScreenX = 0, startScreenY = 0;
    // 拖拽开始时的真实外框几何（来自后端 GetWindowRect，物理像素），作为绝对基准
    let startX = 0, startY = 0, startOW = 0, startOH = 0;
    let rafId = null, latestDX = 0, latestDY = 0;

    // 命中方向：四边 + 四角。cx/cy 为视口内坐标（内容区）。
    function hitDir(cx, cy) {
      const w = window.innerWidth, h = window.innerHeight;
      const inL = cx <= EDGE, inR = cx >= w - EDGE;
      const inT = cy <= EDGE, inB = cy >= h - EDGE;
      if (inL && inT) return "nw";
      if (inR && inT) return "ne";
      if (inL && inB) return "sw";
      if (inR && inB) return "se";
      if (inL) return "w";
      if (inR) return "e";
      if (inT) return "n";
      if (inB) return "s";
      return "";
    }

    // 根据方向 + 鼠标屏幕位移，算出「绝对目标几何(物理像素)」：固定边不动，拖拽边跟随鼠标。
    // v1.35 恢复 Windows 原生缩放行为：n/nw/ne 顶部跟随鼠标、底部固定。
    // （此前「顶部 Y 恒定、窗口从底部伸缩」是绕开与 pywebview 标题栏拖动冲突的旧折中，
    //   闪动根因已在 mousedown capture+stopPropagation 处修复，不再需要妥协。）
    function computeGeometry(dx, dy) {
      let nx = startX, ny = startY, nw = startOW, nh = startOH;
      if (dir.includes("e")) nw = startOW + dx;
      if (dir.includes("w")) nw = startOW - dx;
      if (dir.includes("s")) nh = startOH + dy;
      if (dir.includes("n")) nh = startOH - dy;
      // 钳制最小尺寸
      if (nw < MIN_W) nw = MIN_W;
      if (nh < MIN_H) nh = MIN_H;
      // 固定边反推原点：拖左(w/nw)右边固定；拖上(n/nw/ne)底部固定——与系统原生边缘缩放一致
      if (dir.includes("w")) nx = (startX + startOW) - nw;
      if (dir.includes("n")) ny = (startY + startOH) - nh;
      return { x: nx, y: ny, w: nw, h: nh };
    }

    // v2.22.2: 窗口几何/拖动 HTTP 优先——pywebview 桥在个别实例上间歇失灵（v2.04 记录的坑，
    // 表现即窗口拖不动），页面本身由本地服务器服务，HTTP 端点永远可用；桥作为兜底。
    async function winHttp(path) {
      const r = await fetch(path, { method: "POST" });
      const j = await r.json();
      if (!j.ok) throw new Error(j.message || "window api failed");
      return j.data;
    }
    async function winGetGeometry() {
      try {
        return await winHttp("/api/window/geometry");
      } catch (e) {
        return await window.pywebview.api.get_window_geometry();
      }
    }
    async function winDragPrepare() {
      try {
        return await winHttp("/api/window/drag_prepare");
      } catch (e) {
        return await window.pywebview.api.window_drag_prepare();
      }
    }
    function winResize(dir, x, y, w, h) {
      const q = "/api/window/resize?dir=" + encodeURIComponent(dir)
        + "&x=" + x + "&y=" + y + "&w=" + w + "&h=" + h;
      fetch(q, { method: "POST" }).catch(() => {
        try { window.pywebview.api.resize_from_edge(dir, x, y, w, h); } catch (e2) {}
      });
    }

    function sendResize() {
      rafId = null;
      const g = computeGeometry(latestDX, latestDY);
      winResize(dir, g.x, g.y, g.w, g.h);
    }

    document.addEventListener("pointermove", (e) => {
      if (resizing || dragging) return;
      if (savedDrag && savedDrag.active) return;
      const d = hitDir(e.clientX, e.clientY);
      if (d) {
        document.body.style.cursor = CURSORS[d] || "default";
      } else if (document.body.style.cursor && document.body.style.cursor !== "default") {
        document.body.style.cursor = "";
      }
    });

    // 鼠标移动/拉伸各向 Windows 交接一次；触控与旧环境保留几何路径。
    let dragging = false;
    let dragStartSX = 0, dragStartSY = 0;
    let dragBaseX = 0, dragBaseY = 0, dragW = 0, dragH = 0;
    let dragRaf = null;
    // v1.87：最大化→还原延迟到首次真实拖动（位移超阈值）才触发，单击标题栏不还原
    let dragPrepared = false, dragPreparing = false;

    function sendDragMove(nx, ny) {
      dragRaf = null;
      winResize("move", nx, ny, dragW, dragH);
    }

    document.addEventListener("pointerdown", async (e) => {
      if (e.button !== 0 || e.isPrimary === false) return;
      // 标题栏按钮（最小化/最大化/关闭）：放行，不拦截
      if (e.target && e.target.closest && e.target.closest(".titlebar-actions")) return;
      const d = hitDir(e.clientX, e.clientY);
      const onTitlebar = !!(e.target && e.target.closest && e.target.closest(".titlebar"));
      if (!d && !onTitlebar) return;   // 既不在边缘也不在标题栏：与本模块无关
      e.preventDefault();
      e.stopPropagation();  // 统一阻断 pywebview JS 拖动（无论缩放还是自研拖动）
      const currentGesture = ++gesture;
      activePointer = { target: e.target, id: e.pointerId };
      try { e.target.setPointerCapture(e.pointerId); } catch (_) {}
      if (d) {
        // 四角与四边使用系统 sizing loop，避免高刷新率下逐帧 HTTP/SetWindowPos。
        resizing = true;
        resizeReady = false;
        dir = d;
        startScreenX = e.screenX; startScreenY = e.screenY;
        document.body.classList.add("resizing");
        if (e.pointerType === "mouse") {
          activePointer.handoff = true;
          if (activePointer.target.hasPointerCapture(e.pointerId)) {
            activePointer.target.releasePointerCapture(e.pointerId);
          }
          try {
            const result = await winHttp("/api/window/resize_start?dir=" + encodeURIComponent(d));
            if (gesture !== currentGesture) return;
            if (result.queued) { cancelWindowGesture(); return; }
          } catch (_) { /* 原生接口不可用时保留几何拉伸。 */ }
          if (gesture !== currentGesture) return;
          activePointer.handoff = false;
          try { activePointer.target.setPointerCapture(e.pointerId); } catch (_) {}
        }
        try {
          const g = await winGetGeometry();
          if (!resizing || gesture !== currentGesture) return;
          startX = g.x || 0; startY = g.y || 0;
          startOW = g.w || window.innerWidth; startOH = g.h || window.innerHeight;
        } catch (e2) {
          if (!resizing || gesture !== currentGesture) return;
          startX = 0; startY = 0;
          startOW = window.innerWidth; startOH = window.innerHeight;
        }
        resizeReady = true;
        document.body.style.cursor = CURSORS[d] || "default";
      } else {
        // 单击与双击无需读取几何或还原最大化窗口。
        dragging = true;
        dragPrepared = dragPreparing = false;
        dragStartSX = e.screenX; dragStartSY = e.screenY;
      }
    }, true);  // capture：先于 pywebview 在 body(bubble) 上的拖动监听触发

    document.addEventListener("pointermove", async (e) => {
      if (!activePointer || activePointer.id !== e.pointerId) return;
      if (dragging) {
        if (dragPreparing) return;
        if (!dragPrepared) {
          if (Math.hypot(e.screenX - dragStartSX, e.screenY - dragStartSY) < 4) return;
          const currentGesture = gesture;
          dragPreparing = true;
          if (e.pointerType === "mouse") {
            // WebView2 relinquishes its capture before Win32 claims the mouse.
            activePointer.handoff = true;
            if (activePointer.target.hasPointerCapture(e.pointerId)) {
              activePointer.target.releasePointerCapture(e.pointerId);
            }
            try {
              const result = await winHttp("/api/window/title_drag");
              if (currentGesture !== gesture) return;
              if (result.queued) { cancelWindowGesture(); return; }
            } catch (_) { /* 旧后端或系统接口不可用时走几何拖动。 */ }
            if (currentGesture !== gesture) return;
            activePointer.handoff = false;
            try { activePointer.target.setPointerCapture(e.pointerId); } catch (_) {}
          }
          if (currentGesture !== gesture) return;
          try {
            const g = await winDragPrepare();
            if (currentGesture !== gesture) return;
            dragBaseX = g.x; dragBaseY = g.y;
            dragW = g.w; dragH = g.h;
            dragStartSX = e.screenX; dragStartSY = e.screenY;
            dragPrepared = true;
          } catch (_) { if (currentGesture === gesture) cancelWindowGesture(); }
          if (currentGesture === gesture) dragPreparing = false;
          return;
        }
        const nx = dragBaseX + (e.screenX - dragStartSX);
        const ny = dragBaseY + (e.screenY - dragStartSY);
        if (dragRaf === null) dragRaf = requestAnimationFrame(() => sendDragMove(nx, ny));
        return;
      }
      if (!resizing || !resizeReady) return;
      latestDX = e.screenX - startScreenX;
      latestDY = e.screenY - startScreenY;
      if (rafId === null) rafId = requestAnimationFrame(sendResize);
    });

    function releaseWindowPointer() {
      const pointer = activePointer;
      activePointer = null;
      if (pointer && pointer.target.hasPointerCapture(pointer.id)) pointer.target.releasePointerCapture(pointer.id);
    }
    function cancelWindowGesture() {
      ++gesture;
      resizing = resizeReady = dragging = dragPrepared = dragPreparing = false;
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (dragRaf !== null) cancelAnimationFrame(dragRaf);
      rafId = dragRaf = null;
      dir = "";
      document.body.classList.remove("resizing");
      document.body.style.cursor = "";
      releaseWindowPointer();
    }
    document.addEventListener("pointercancel", e => {
      if (activePointer && activePointer.id === e.pointerId) cancelWindowGesture();
    });
    window.addEventListener("blur", cancelWindowGesture);
    document.addEventListener("lostpointercapture", e => {
      if (activePointer && !activePointer.handoff && activePointer.id === e.pointerId) cancelWindowGesture();
    });
    document.addEventListener("wheel", e => {
      if (resizing || dragging || e.target.closest(".window-resize-edge")) {
        e.preventDefault(); e.stopPropagation();
      }
    }, { capture: true, passive: false });
    document.addEventListener("pointerup", (e) => {
      if (!activePointer || activePointer.id !== e.pointerId) return;
      ++gesture;
      releaseWindowPointer();
      if (dragging) {
        // v1.87：未超阈值（单击）或还原准备中松手——不外发移动，窗口保持原状
        const wasPrepared = dragPrepared && !dragPreparing;
        dragging = false;
        dragPrepared = false; dragPreparing = false;
        if (dragRaf !== null) { cancelAnimationFrame(dragRaf); dragRaf = null; }
        if (!wasPrepared) { document.body.style.cursor = ""; return; }
        // 松手时确保最终位置精确落点（覆盖最后一帧节流丢的位移）
        const nx = dragBaseX + (e.screenX - dragStartSX);
        const ny = dragBaseY + (e.screenY - dragStartSY);
        winResize("move", nx, ny, dragW, dragH);
        document.body.style.cursor = "";
        return;
      }
      if (!resizing) return;
      resizing = false;
      if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      document.body.classList.remove("resizing");
      if (!resizeReady) { dir = ""; document.body.style.cursor = ""; return; }
      resizeReady = false;
      const dx = e.screenX - startScreenX;
      const dy = e.screenY - startScreenY;
      const g = computeGeometry(dx, dy);
      winResize(dir, g.x, g.y, g.w, g.h);
      dir = "";
      document.body.style.cursor = "";
      try {
        if (window.pywebview && window.pywebview.api && window.pywebview.api.save_window_size)
          window.pywebview.api.save_window_size();
      } catch (e2) {}
    });
  }

  // ---------- 界面设置（百分比按钮调节） ----------
  const settingsModal = document.getElementById("settings-modal");

  function renderPctDisplays() {
    document.getElementById("setting-sidebar-pct").textContent = uiPctTemp.sidebar + "%";
    document.getElementById("setting-sftp-pct").textContent = uiPctTemp.sftp + "%";
    document.getElementById("setting-font-pct").textContent = uiPctTemp.font + "%";
  }

  function openSettingsModal() {
    uiPctTemp = readUiSettings();
    renderPctDisplays();
    document.getElementById("scrollback-range").value = String(appliedScrollback);
    document.getElementById("scrollback-value").textContent = appliedScrollback + " 行";
    const cd = document.getElementById("set-confirm-delete");
    if (cd) cd.checked = confirmDelete !== false;
    const sa = document.getElementById("set-sftp-auto");
    if (sa) sa.checked = sftpAutoConnect;
    document.getElementById("set-update-auto").checked = readAppSettings().auto_update_check !== false;
    settingsModal.classList.add("show");
    refreshUpdateStatus();
  }
  function closeSettingsModal() {
    settingsModal.classList.remove("show");
    // 关闭/取消撤回尚未应用的字号和分栏预览；应用按钮已先提交内存真值。
    uiPctTemp = readUiSettings();
    applyUiSettings(uiPctTemp);
    document.getElementById("scrollback-range").value = String(appliedScrollback);
    document.getElementById("scrollback-value").textContent = appliedScrollback + " 行";
    try { TermMgr.refitAll(); } catch (e) {}
  }
  document.getElementById("btn-settings").addEventListener("click", openSettingsModal);
  document.getElementById("settings-close").addEventListener("click", closeSettingsModal);
  document.getElementById("settings-cancel").addEventListener("click", closeSettingsModal);

  document.querySelectorAll(".pct-control").forEach((ctrl) => {
    ctrl.querySelectorAll(".step").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = ctrl.dataset.target;
        const step = parseInt(btn.dataset.step, 10);
        const [min, max] = UI_RANGES[target];
        let val = uiPctTemp[target] + step;
        val = Math.max(min, Math.min(max, val));
        uiPctTemp[target] = val;
        renderPctDisplays();
        applyUiSettings(uiPctTemp);
      });
    });
  });

  document.getElementById("settings-confirm").addEventListener("click", () => {
    appliedScrollback = parseInt(document.getElementById("scrollback-range").value, 10);
    try { TermMgr._scrollback = appliedScrollback; TermMgr.setScrollback(appliedScrollback); } catch (e) {}
    saveUiState({ scrollback: appliedScrollback });
    uiPctCache = { ...uiPctTemp }; // v1.81：同步内存真值
    saveUiState({ ui_pct: uiPctTemp });
    const cd = document.getElementById("set-confirm-delete");
    confirmDelete = !!(cd && cd.checked);
    saveUiState({ confirm_delete: confirmDelete });
    // v1.70：SFTP 默认连接开关持久化（后端在新会话创建时读取该值快照）
    const sa = document.getElementById("set-sftp-auto");
    sftpAutoConnect = !!(sa && sa.checked);
    saveUiState({ sftp_auto_connect: sftpAutoConnect });
    saveUiState({ auto_update_check: document.getElementById("set-update-auto").checked });
    applyUiSettings(uiPctTemp);
    closeSettingsModal();
    Status.toast("设置已应用", "已应用", "ok");
  });
  document.getElementById("settings-reset").addEventListener("click", () => {
    uiPctTemp = { ...DEFAULTS_PCT };
    uiPctCache = { ...DEFAULTS_PCT }; // v1.81：同步内存真值
    renderPctDisplays();
    saveUiState({ ui_pct: uiPctTemp });
    confirmDelete = true;
    saveUiState({ confirm_delete: true });
    const cd = document.getElementById("set-confirm-delete");
    if (cd) cd.checked = true;
    sftpAutoConnect = true;  // v1.70：SFTP 默认连接恢复默认（开启）
    saveUiState({ sftp_auto_connect: true });
    const sa = document.getElementById("set-sftp-auto");
    if (sa) sa.checked = true;
    saveUiState({ auto_update_check: true });
    document.getElementById("set-update-auto").checked = true;
    applyUiSettings(uiPctTemp);
    Status.toast("已恢复默认", "界面尺寸已重置", "ok");
  });

  // ---------- NAS 服务监控 ----------
  // v1.74：断连提示条（服务监控 / 硬盘健康弹窗共用）——检测失败时置顶提示，
  // 并保留该会话最后一次成功的数据（短话术，一行放得下）
  function srvBannerHtml() {
    return '<div class="srv-disconnect-banner" style="margin:0 0 10px;padding:8px 12px;' +
      'border:1px solid #b45309;background:rgba(180,83,9,.16);color:#fbbf24;' +
      'border-radius:8px;font-size:12.5px;line-height:1.5;">' +
      '⚠ 连接异常：以下为最后一次数据，请重新连接会话</div>';
  }
  const servicesModal = document.getElementById("services-modal");
  const servicesCache = {};  // v1.74: sid -> { html, summaryText, summaryCls } 最后一次成功结果
  const pendingChecks = new Map();
  function resetCheck(kind) {
    pendingChecks.get(kind)?.abort();
    pendingChecks.delete(kind);
    const btn = document.getElementById(`${kind}-check`);
    btn.classList.remove('loading');
    btn.disabled = false;
  }
  function resetChecks() {
    for (const kind of ['services', 'smart']) {
      resetCheck(kind);
      document.getElementById(`${kind}-modal`).classList.remove('show');
      document.getElementById(`${kind}-result`).replaceChildren();
      document.getElementById(`${kind}-summary`).textContent = '';
    }
  }
  function startCheck(kind, sid) {
    const owner = sessions[sid], token = owner.toolToken;
    const ctrl = new AbortController();
    pendingChecks.set(kind, ctrl);
    const btn = document.getElementById(`${kind}-check`);
    btn.classList.add('loading');
    btn.disabled = true;
    return {
      valid: () => current === sid && sessions[sid] === owner && owner.toolToken === token && pendingChecks.get(kind) === ctrl,
      request: () => fetch(`/api/${kind}?` + new URLSearchParams({sid, token: token || ''}), {signal: ctrl.signal}),
      finish: () => { if (pendingChecks.get(kind) === ctrl) resetCheck(kind); },
    };
  }
  function openServicesModal() {
    if (!current) {
      Status.toast("请先选择会话", "左侧选择已连接的 NAS 会话后再检测", "warn");
      return;
    }
    servicesModal.classList.add("show");
    document.getElementById("services-summary").textContent = "";
    document.getElementById("services-result").innerHTML =
      '<div class="srv-empty">点击「开始检测」扫描当前会话所连 NAS。</div>';
  }
  function closeServicesModal() { resetCheck('services'); servicesModal.classList.remove("show"); }
  document.getElementById("btn-services").addEventListener("click", openServicesModal);
  document.getElementById("services-close").addEventListener("click", closeServicesModal);
  document.getElementById("services-cancel").addEventListener("click", closeServicesModal);
  document.getElementById("services-check").addEventListener("click", async () => {
    if (!current) {
      Status.toast("请先选择会话", "左侧选择已连接的 NAS 会话后再检测", "warn");
      return;
    }
    const sid = current, check = startCheck('services', sid);
    const box = document.getElementById("services-result");
    const summary = document.getElementById("services-summary");
    box.innerHTML = '<div class="srv-empty">检测中…（通过 sudo 执行 systemctl / docker 等）</div>';
    summary.textContent = "";
    try {
      const r = await check.request();
      const j = await r.json();
      if (!check.valid()) return;
      if (!j.ok) throw new Error(j.message);
      const d = j.data || {};
      const svc = d.services || [];
      const notes = d.notes || [];
      const app = svc.filter((s) => s.category === "app");
      const sys = svc.filter((s) => s.category === "system");
      const docker = svc.filter((s) => s.category === "docker" || s.type === "docker");
      const appFail = app.length;
      const sysFail = sys.length;
      const dockerFail = docker.length;
      summary.textContent = svc.length
        ? `应用服务 ${appFail} 个异常，系统服务 ${sysFail} 个异常${dockerFail ? "，Docker 容器 " + dockerFail + " 个异常" : ""}`
        : "✓ 未检测到失败或异常退出的服务";
      summary.className = "srv-summary" + (svc.length ? " bad" : " good");
      if (!svc.length) {
        box.innerHTML = '<div class="srv-empty good">✓ 一切正常，没有发现启动失败或异常退出的服务/容器。<br>（正常 stop 的服务不会出现在此列表）</div>';
      } else {
        let html = "";
        const display = [];
        const pushSection = (title, items, tag, tagClass) => {
          if (!items.length) return;
          html += `<div class="srv-section-title">${title}（${items.length}）</div>`;
          items.forEach((s) => {
            display.push(s);
            html += `<div class="srv-item"><span class="srv-tag srv-${tagClass}">${tag}</span>` +
              `<span class="srv-name"></span><span class="srv-detail"></span></div>`;
          });
        };
        pushSection("应用服务", app, "应用", "app");
        pushSection("系统服务", sys, "系统", "system");
        pushSection("Docker 容器", docker, "容器", "docker");
        box.innerHTML = html;
        const items = box.querySelectorAll(".srv-item");
        display.forEach((s, i) => {
          if (items[i]) {
            items[i].querySelector(".srv-name").textContent = s.name;
            items[i].querySelector(".srv-detail").textContent = s.detail || "";
          }
        });
      }
      if (notes.length) {
        const noteHtml = notes.map((n) => `<div class="srv-note"></div>`).join("");
        box.insertAdjacentHTML("beforeend", '<div class="srv-notes-title">提示</div>' + noteHtml);
        const notesEls = box.querySelectorAll(".srv-note");
        notes.forEach((n, i) => { if (notesEls[i]) notesEls[i].textContent = "· " + n; });
      }
      if (d.complete === false) {
        summary.textContent = '检测未完成' + (svc.length ? `，已发现 ${svc.length} 个异常` : '');
        summary.className = 'srv-summary bad';
        if (!svc.length) {
          const empty = box.querySelector('.srv-empty');
          empty.className = 'srv-empty bad';
          empty.textContent = '部分检查未完成，请稍后重试。';
        }
        return;
      }
      servicesCache[sid] = { html: box.innerHTML, summaryText: summary.textContent, summaryCls: summary.className };
    } catch (e) {
      if (!check.valid()) return;
      // v1.74：失败时置顶断连提示 + 恢复上次成功数据（有缓存时）
      const c = servicesCache[sid];
      if (c) {
        box.innerHTML = srvBannerHtml() + c.html;
        summary.textContent = c.summaryText;
        summary.className = c.summaryCls;
      } else {
        box.innerHTML = srvBannerHtml() + '<div class="srv-empty bad">检测失败：' + escapeHtml(e.message) + '</div>';
        summary.textContent = "检测失败";
        summary.className = "srv-summary bad";
      }
    } finally { check.finish(); }
  });

  // ---------- SMART 硬盘健康检测（v1.39 新增；v1.43 按会话独立显示） ----------
  const smartModal = document.getElementById("smart-modal");
  const smartCache = {};  // sid -> { data, ts }：每台机器（会话）独立缓存检测结果
  // v1.43 修复：此前检测结果不跟会话走——切换机器后弹窗仍显示上一台的数据，容易误导。
  // 现在每次打开弹窗/切换会话都渲染当前会话自己的缓存（未检测过则显示空态提示）。

  function smartMachineLabel(sid) {
    const s = sessions[sid];
    return s ? (s.name || `${s.username}@${s.host}`) : "未知机器";
  }

  function smartRenderResult(d, sid) {
    const box = document.getElementById("smart-result");
    const summary = document.getElementById("smart-summary");
    // 顶部数据归属提示：明确显示这是哪台机器的结果、何时检测的
    const label = smartMachineLabel(sid);
    const ts = smartCache[sid] ? new Date(smartCache[sid].ts) : null;
    const tsStr = ts ? ts.toLocaleTimeString("zh-CN", { hour12: false }) : "";
    let head = `<div class="smart-machine">🖥 ${escapeHtml(label)}` +
      (tsStr ? ` · 检测于 ${tsStr}` : "") + `</div>`;
    const disks = d.disks || [];
    const warnDisks = disks.filter((x) => (x.warnings || []).length > 0 || (x.health || "").toUpperCase() !== "PASSED"
      || (x.farm && x.farm.verdict === "mismatch"));
    summary.textContent = disks.length
      ? (warnDisks.length ? `【${label}】⚠ ${disks.length} 块硬盘中 ${warnDisks.length} 块存在告警` : `【${label}】✓ ${disks.length} 块硬盘全部健康`)
      : "未检测到硬盘";
    summary.className = "srv-summary" + (warnDisks.length ? " bad" : " good");
    if (!d.smartctl_available) {
      box.innerHTML = head + '<div class="srv-empty bad">远端未安装 smartctl（smartmontools），无法检测。<br>可在 NAS 上执行: <code>apt install smartmontools</code> 后重试。</div>';
      summary.textContent = "不可用";
      summary.className = "srv-summary bad";
      return;
    }
    if (!disks.length) {
      box.innerHTML = head + '<div class="srv-empty">未扫描到硬盘（smartctl --scan 无输出）。</div>';
      return;
    }
    box.innerHTML = head + disks.map(() => '<div class="smart-disk"></div>').join("");
    const els = box.querySelectorAll(".smart-disk");
      disks.forEach((dk, i) => {
        if (!els[i]) return;
        const bad = (dk.warnings || []).length > 0 || (dk.health || "").toUpperCase() !== "PASSED";
        const rows = [
          ["健康状态", dk.health || "未知"],
          ["接口", dk.interface || ""],
          ["型号", dk.model || "—"],
          ["SN", dk.serial || "—"],
          ["容量", dk.capacity || "—"],
          ["温度", dk.temperature || "—"],
          ["通电时间", dk.power_on_hours ? dk.power_on_hours + " 小时" : "—"],
        ];
        if (dk.pct_used) rows.push(["已磨损", dk.pct_used]);
        let html = `<div class="smart-disk-head"><span class="smart-disk-dev"></span>` +
          `<span class="smart-disk-tag ` + (bad ? "bad" : "good") + `">` + (bad ? "⚠ 告警" : "✓ 健康") + `</span></div>`;
        html += '<div class="smart-disk-rows">' + rows.map((r) =>
          `<div class="srow"><span class="k"></span><span class="v"></span></div>`).join("") + "</div>";
        if (dk.warnings && dk.warnings.length) {
          html += '<div class="smart-warns">' + dk.warnings.map(() => '<div class="smart-warn"></div>').join("") + "</div>";
        }
        // v1.49: FARM 交叉校验（SMART vs 厂商 FARM 日志，识别翻新盘）
        const f = dk.farm;
        const farmCmp = f && (f.verdict === "mismatch" || f.verdict === "ok" || f.verdict === "nodata");
        if (farmCmp) {
          const vTxt = f.verdict === "mismatch" ? "⚠ FARM 交叉校验不匹配：硬盘可能为翻新盘或 SMART 数据被篡改"
            : f.verdict === "ok" ? "✓ FARM 交叉校验：关键参数与 SMART 一致"
            : "FARM 日志可读，但未找到可对比字段，已跳过交叉校验";
          const vCls = f.verdict === "mismatch" ? "bad" : f.verdict === "ok" ? "good" : "muted";
          html += '<div class="farm-block' + (f.verdict === "mismatch" ? " bad" : "") + '">'
            + '<div class="farm-verdict ' + vCls + '">' + vTxt + '</div>';
          if (f.verdict !== "nodata") {
            html += '<table class="farm-table"><thead><tr><th>参数</th><th>SMART</th><th>FARM</th><th>结果</th></tr></thead><tbody>';
            (f.compare || []).forEach(() => {
              html += '<tr><td></td><td class="mono"></td><td class="mono"></td><td class="res"></td></tr>';
            });
            html += '</tbody></table>';
          }
          html += '<div class="farm-toggle" data-disk-idx="' + i + '">▸ FARM 原始日志</div>'
            + '<pre class="farm-raw" data-disk-idx="' + i + '" style="display:none"></pre></div>';
        } else {
          html += '<div class="farm-skip">' + escapeHtml((f && f.reason) || "该盘不支持 FARM 日志，已跳过交叉校验") + '</div>';
        }
        // v1.40: 详细参数按钮 + 折叠表格
        const attrs = dk.attributes || [];
        if (attrs.length) {
          const isSata = (dk.interface || "").toUpperCase() === "SATA";
          html += '<div class="smart-detail-toggle" data-disk-idx="' + i + '">'
            + '▸ 详细参数（' + attrs.length + ' 项）</div>';
          html += '<div class="smart-detail" data-disk-idx="' + i + '" style="display:none">';
          html += '<div class="smart-detail-actions">'
            + '<button class="btn btn-sm smart-copy-btn" data-disk-idx="' + i + '">复制为文本</button>'
            + '<button class="btn btn-sm smart-csv-btn" data-disk-idx="' + i + '">导出 CSV</button>'
            + '</div>';
          if (isSata) {
            html += '<table class="smart-attr"><thead><tr>'
              + '<th>ID#</th><th>ATTRIBUTE_NAME</th><th>FLAG</th>'
              + '<th>VALUE</th><th>WORST</th><th>THRESH</th>'
              + '<th>TYPE</th><th>UPDATED</th><th>WHEN_FAILED</th><th>RAW_VALUE</th>'
              + '</tr></thead><tbody>';
            attrs.forEach((a) => {
              html += '<tr>'
                + `<td class="mono"></td><td class="mono"></td><td class="mono"></td>`
                + `<td class="mono"></td><td class="mono"></td><td class="mono"></td>`
                + `<td></td><td></td><td></td><td class="mono raw"></td>`
                + '</tr>';
            });
            html += '</tbody></table>';
          } else {
            // NVMe: key/value 列表
            html += '<table class="smart-attr nvme"><tbody>';
            attrs.forEach((a) => {
              html += '<tr><td class="mono"></td><td class="v-cell mono"></td></tr>';
            });
            html += '</tbody></table>';
          }
          html += '</div>';
        }
        els[i].innerHTML = html;
        els[i].classList.add(bad ? "bad" : "good");
        els[i].querySelector(".smart-disk-dev").textContent = `${dk.device} · ${dk.model || dk.interface || ""}`;
        const rowEls = els[i].querySelectorAll(".srow");
        rows.forEach((r, k) => {
          if (rowEls[k]) {
            rowEls[k].querySelector(".k").textContent = r[0];
            rowEls[k].querySelector(".v").textContent = r[1];
          }
        });
        const warnEls = els[i].querySelectorAll(".smart-warn");
        (dk.warnings || []).forEach((w, k) => { if (warnEls[k]) warnEls[k].textContent = "⚠ " + w; });
        // v1.49: 填充 FARM 交叉校验表 + 原始日志
        const farmBlock = els[i].querySelector(".farm-block");
        if (farmBlock && dk.farm) {
          const ftrs = farmBlock.querySelectorAll("tbody tr");
          (dk.farm.compare || []).forEach((r, k) => {
            const tds = ftrs[k]?.querySelectorAll("td");
            if (!tds || tds.length < 4) return;
            tds[0].textContent = r.name;
            tds[1].textContent = r.smart ?? "—";
            tds[2].textContent = r.farm ?? "—";
            tds[3].textContent = r.match === false ? "✗ 不一致" : r.match === true ? "✓ 一致" : "—";
            if (r.match === false) ftrs[k].classList.add("mismatch");
          });
          const rawEl = farmBlock.querySelector(".farm-raw");
          if (rawEl) rawEl.textContent = dk.farm.raw || "";
        }
        // 填表：sata 10 列
        if ((dk.interface || "").toUpperCase() === "SATA") {
          const trs = els[i].querySelectorAll(".smart-detail .smart-attr tbody tr");
          attrs.forEach((a, k) => {
            const tds = trs[k]?.querySelectorAll("td");
            if (!tds || tds.length < 10) return;
            tds[0].textContent = a.id; tds[1].textContent = a.name; tds[2].textContent = a.flag;
            tds[3].textContent = a.value; tds[4].textContent = a.worst; tds[5].textContent = a.thresh;
            tds[6].textContent = a.type; tds[7].textContent = a.updated; tds[8].textContent = a.when_failed;
            tds[9].textContent = a.raw;
          });
        } else {
          const trs = els[i].querySelectorAll(".smart-detail .smart-attr tbody tr");
          attrs.forEach((a, k) => {
            const tds = trs[k]?.querySelectorAll("td");
            if (!tds || tds.length < 2) return;
            tds[0].textContent = a.name;
            tds[1].textContent = a.value;
          });
        }
      });
      // 折叠/展开 + 复制 + CSV 导出（事件委托）
      box.querySelectorAll(".smart-detail-toggle").forEach((btn) => {
        btn.addEventListener("click", () => {
          const i = btn.getAttribute("data-disk-idx");
          const det = box.querySelector('.smart-detail[data-disk-idx="' + i + '"]');
          if (!det) return;
          const shown = det.style.display !== "none";
          det.style.display = shown ? "none" : "";
          btn.textContent = btn.textContent.replace(/^[▸▾]/, shown ? "▸" : "▾");
        });
      });
      // v1.49: FARM 原始日志折叠/展开（事件绑定同款）
      box.querySelectorAll(".farm-toggle").forEach((btn) => {
        btn.addEventListener("click", () => {
          const i = btn.getAttribute("data-disk-idx");
          const raw = box.querySelector('.farm-raw[data-disk-idx="' + i + '"]');
          if (!raw) return;
          const shown = raw.style.display !== "none";
          raw.style.display = shown ? "none" : "";
          btn.textContent = btn.textContent.replace(/^[▸▾]/, shown ? "▸" : "▾");
        });
      });
      const buildText = (dk) => {
        const isSata = (dk.interface || "").toUpperCase() === "SATA";
        const head = `${dk.device} · ${dk.model || ""} · SN:${dk.serial || ""} · ${dk.capacity || ""} · ${dk.health || ""}\n`;
        if (isSata) {
          const cols = ["ID#", "ATTRIBUTE_NAME", "FLAG", "VALUE", "WORST", "THRESH", "TYPE", "UPDATED", "WHEN_FAILED", "RAW_VALUE"];
          const lines = [cols.join("\t")];
          (dk.attributes || []).forEach((a) => {
            lines.push([a.id, a.name, a.flag, a.value, a.worst, a.thresh, a.type, a.updated, a.when_failed, a.raw].join("\t"));
          });
          return head + lines.join("\n");
        }
        const lines = ["key\tvalue"];
        (dk.attributes || []).forEach((a) => { lines.push(a.name + "\t" + a.value); });
        return head + lines.join("\n");
      };
      const buildCsv = (dk) => {
        const isSata = (dk.interface || "").toUpperCase() === "SATA";
        const esc = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
        if (isSata) {
          const cols = ["ID#", "ATTRIBUTE_NAME", "FLAG", "VALUE", "WORST", "THRESH", "TYPE", "UPDATED", "WHEN_FAILED", "RAW_VALUE"];
          const lines = [cols.map(esc).join(",")];
          (dk.attributes || []).forEach((a) => {
            lines.push([a.id, a.name, a.flag, a.value, a.worst, a.thresh, a.type, a.updated, a.when_failed, a.raw].map(esc).join(","));
          });
          return lines.join("\r\n");
        }
        const lines = [["key", "value"].map(esc).join(",")];
        (dk.attributes || []).forEach((a) => { lines.push([esc(a.name), esc(a.value)].join(",")); });
        return lines.join("\r\n");
      };
      box.querySelectorAll(".smart-copy-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const i = parseInt(btn.getAttribute("data-disk-idx"), 10);
          const dk = (disks || [])[i];
          if (!dk) return;
          try {
            await navigator.clipboard.writeText(buildText(dk));
            Status.toast("已复制", dk.device + " 的 SMART 详细参数已写入剪贴板", "ok");
          } catch (e) {
            Status.toast("复制失败", e.message || "无 clipboard 权限", "err");
          }
        });
      });
      box.querySelectorAll(".smart-csv-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const i = parseInt(btn.getAttribute("data-disk-idx"), 10);
          const dk = (disks || [])[i];
          if (!dk) return;
          const csv = buildCsv(dk);
          const isSata = (dk.interface || "").toUpperCase() === "SATA";
          const fn = dk.device.replace(/[^\w.-]/g, "_") + (isSata ? "_smart.csv" : "_nvme_health.csv");
          const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url; a.download = fn;
          document.body.appendChild(a); a.click();
          setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 0);
        });
      });
    }

  // 打开弹窗/切换会话时：渲染当前会话自己的缓存（无缓存显示空态）
  function smartShowSession() {
    const box = document.getElementById("smart-result");
    const summary = document.getElementById("smart-summary");
    const cached = current ? smartCache[current] : null;
    if (!cached) {
      box.innerHTML = '<div class="srv-empty">' + (current
        ? `此机器（${escapeHtml(smartMachineLabel(current))}）尚未检测，点击「开始检测」扫描其硬盘。<br>每台机器的检测结果相互独立保存。`
        : "请先在左侧选择一个已连接的会话。") + "</div>";
      summary.textContent = "";
      summary.className = "srv-summary";
      return;
    }
    smartRenderResult(cached.data, current);
  }

  // 会话切换钩子（selectSession 调用；弹窗开着就切到新机器的数据）
  function smartOnSessionChange() {
    if (smartModal.classList.contains("show")) smartShowSession();
  }

  function openSmartModal() {
    smartModal.classList.add("show");
    smartShowSession();
  }
  function closeSmartModal() { resetCheck('smart'); smartModal.classList.remove("show"); }
  document.getElementById("btn-smart").addEventListener("click", openSmartModal);
  document.getElementById("smart-close").addEventListener("click", closeSmartModal);
  document.getElementById("smart-cancel").addEventListener("click", closeSmartModal);
  document.getElementById("smart-check").addEventListener("click", async () => {
    if (!current) {
      Status.toast("请先选择会话", "左侧选择已连接的 NAS 会话后再检测", "warn");
      return;
    }
    const sid = current, check = startCheck('smart', sid);
    const box = document.getElementById("smart-result");
    const summary = document.getElementById("smart-summary");
    box.innerHTML = `<div class="srv-empty">检测中…（${escapeHtml(smartMachineLabel(sid))} · 通过 sudo 执行 smartctl，逐盘读取 SMART + FARM 数据）</div>`;
    summary.textContent = "";
    try {
      const r = await check.request();
      const j = await r.json();
      if (!check.valid()) return;
      if (!j.ok) throw new Error(j.message);
      const d = j.data || {};
      smartCache[sid] = { data: d, ts: Date.now() };
      // 检测期间用户可能已切到其他会话：只在仍停留在发起会话时才渲染
      if (current === sid) smartRenderResult(d, sid);
    } catch (e) {
      if (check.valid()) {
        // v1.74：失败时置顶断连提示 + 恢复该机器上次成功数据（smartCache 按会话独立）
        const cached = smartCache[sid];
        if (cached) {
          smartRenderResult(cached.data, sid);
          box.insertAdjacentHTML("afterbegin", srvBannerHtml());
          summary.textContent = "连接异常";
          summary.className = "srv-summary bad";
        } else {
          box.innerHTML = srvBannerHtml() + '<div class="srv-empty bad">检测失败：' + escapeHtml(e.message) + '</div>';
          summary.textContent = "检测失败";
          summary.className = "srv-summary bad";
        }
      }
    } finally {
      check.finish();
    }
  });

  // ---------- 本地服务健康检测 ----------
  async function checkHealth() {
    try {
      const r = await fetch("/api/health");
      const j = await r.json();
      if (j.ok) Status.setLocal("ok", "本地服务：运行中");
      else Status.setLocal("fail", "本地服务：异常");
    } catch (e) {
      Status.setLocal("fail", "本地服务：已停止");
      Status.toast("服务异常", "无法连接本地服务，请重启程序", "err");
    }
  }

  // 弹窗头部拖动窗口（v1.37 重做）：
  // 监听 .modal-head 的 mousedown，命中后调后端 window_start_drag() 触发 Win32 系统原生
  // 移动循环（WM_NCLBUTTONDOWN HTCAPTION），与拖动系统标题栏完全一致。
  // 为什么不复用 pywebview 原生机制：v1.36 给 .modal-head 加 pywebview-drag-region 类
  // 复用了标题栏的 JS 拖动（mousemove → window.move），实测无法移动窗口——pywebview
  // customize.js 在 WebView2 + 弹窗场景下未触发（细节未深究，但经验证在 v1.36 失效）。
  // 系统原生路径不依赖 pywebview 内部行为，100% 可靠。
  function initModalDrag() {
    document.addEventListener("mousedown", function (e) {
      if (!e.target || !e.target.closest) return;
      const head = e.target.closest(".modal-head");
      if (!head) return;
      // 排除交互元素，避免误触（与之前一致）
      if (e.target.closest("input,select,textarea,button,a,label")) return;
      e.preventDefault();
      try {
        if (window.pywebview && window.pywebview.api && window.pywebview.api.window_start_drag) {
          window.pywebview.api.window_start_drag();
        }
      } catch (err) {}
    });
  }

  // 删除已保存连接：二次确认弹窗（不使用顶部 toast）
  let pendingDelConn = null;
  let confirmDelete = true; // 删除二次确认开关，默认开启；可在「设置」中关闭
  let sftpAutoConnect = true; // v1.70：SFTP 默认连接开关，默认开启；可在「设置」中关闭（仅对新连接生效）
  function openDelModal(c) {
    if (confirmDelete === false) {
      // 关闭提醒：直接删除，不弹窗
      reallyDeleteSaved(c);
      return;
    }
    pendingDelConn = c;
    const nm = document.getElementById("del-name");
    if (nm) nm.textContent = c.name || `${c.username}@${c.host}`;
    const m = document.getElementById("del-modal");
    if (m) m.classList.add("show");
  }
  function closeDelModal() {
    pendingDelConn = null;
    const m = document.getElementById("del-modal");
    if (m) m.classList.remove("show");
  }
  async function reallyDeleteSaved(c) {
    const curIdx = savedConns.indexOf(c);
    if (curIdx >= 0) savedConns.splice(curIdx, 1);
    try {
      await fetch("/api/saved", {
        method: "DELETE", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host: c.host, port: c.port, username: c.username }),
      });
    } catch (e2) {}
    renderSaved();
  }
  async function doDeleteSaved() {
    const c = pendingDelConn;
    if (!c) return;
    await reallyDeleteSaved(c);
    closeDelModal();
  }
  function initDelModal() {
    const m = document.getElementById("del-modal");
    if (!m) return;
    const confirm = document.getElementById("del-confirm");
    const cancel = document.getElementById("del-cancel");
    const close = document.getElementById("del-close");
    if (confirm) confirm.addEventListener("click", doDeleteSaved);
    if (cancel) cancel.addEventListener("click", closeDelModal);
    if (close) close.addEventListener("click", closeDelModal);
    m.addEventListener("click", (e) => { if (e.target === m) closeDelModal(); });
  }

  // 左上角版本号（v1.59）：从 EXE 版本资源实时读取，与文件属性详细信息一致
  async function initVersionBadge() {
    try {
      const r = await fetch("/api/version");
      const j = await r.json();
      if (j.ok && j.data && j.data.short) {
        const el = document.getElementById("titlebar-ver");
        if (el) {
          el.textContent = j.data.short;
          el.style.display = "";
          el.title = "完整版本 " + (j.data.full || j.data.short);
        }
      }
    } catch (e) { /* 版本号获取失败则不显示标签 */ }
  }

  // v2.12：签名在线更新（局域网源优先、匿名分享回落）；设置面板文案同步改为在线更新。
  // 启动与打开设置各读取一次；仅跟随明确的启动任务、busy 操作或被模态挡住的提示。
  let updateSnapshot = null;
  let updateNoticeVersion = "";
  let updateRequestPending = false;
  let updateStatusPending = false;
  let updateStartupDeadline = null;
  let updateStartupFinished = false;
  let updateStatusFollowFailed = false;
  function updateAutoCheckEnabled(d) {
    return d.auto_check_enabled !== false &&
      (d.auto_check_enabled != null || readAppSettings().auto_update_check !== false);
  }
  function shouldFollowUpdateStatus() {
    const d = updateSnapshot;
    if (!d || updateStatusFollowFailed) return false;
    if (d.startup_check === "pending" || d.startup_check === "checking") {
      // 只跟随当前启动任务；全局绝对截止时间不随每次 GET 延长，睡眠恢复后也不能重新开窗。
      if (!updateAutoCheckEnabled(d) || updateStartupFinished || Date.now() >= updateStartupDeadline) {
        updateStartupFinished = true;
        return false;
      }
      return true;
    }
    // 旧后端没有 startup_check 时沿用 busy/待提示语义，不凭 idle 猜测任务或自动 POST。
    if (d.busy) return true;
    if (!updateAutoCheckEnabled(d) || !d.available || !d.version || d.version === updateNoticeVersion) return false;
    try {
      if (readStored(sessionStorage, "nas-update-notice:" + d.token + ":" + d.version, "ugreen-update-notice:" + d.token + ":" + d.version) === "shown") return false;
    } catch (e) {}
    return true;
  }
  const updateNoticeModal = document.getElementById("update-notice-modal");
  let updateNoticePreviousFocus = null;
  function closeUpdateNotice() {
    updateNoticeModal.classList.remove("show");
    if (updateNoticePreviousFocus && updateNoticePreviousFocus.isConnected) updateNoticePreviousFocus.focus();
  }
  function showUpdateNotice(d) {
    if (!d.available || !d.version || d.busy || updateRequestPending || !updateAutoCheckEnabled(d)) return;
    const noticeKey = "nas-update-notice:" + d.token + ":" + d.version;
    let seen = false;
    try { seen = sessionStorage.getItem(noticeKey) === "shown"; } catch (e) {}
    if (d.version === updateNoticeVersion || seen) return;
    // 正在设置中查看结果时不叠加提醒；其它弹窗关闭后再提示。
    if (!settingsModal.classList.contains("show") && document.querySelector(".modal-mask.show")) return;
    updateNoticeVersion = d.version;
    try { sessionStorage.setItem(noticeKey, "shown"); } catch (e) {}
    if (settingsModal.classList.contains("show")) return;
    document.getElementById("update-notice-current").textContent = "v" + d.current;
    document.getElementById("update-notice-version").textContent = "v" + d.version;
    document.getElementById("update-notice-notes").textContent = d.notes || "发布者未填写更新说明。";
    updateNoticePreviousFocus = document.activeElement;
    updateNoticeModal.classList.add("show");
    document.getElementById("update-notice-go").focus();
  }
  document.getElementById("update-notice-later").addEventListener("click", closeUpdateNotice);
  document.getElementById("update-notice-close").addEventListener("click", closeUpdateNotice);
  document.getElementById("update-notice-go").addEventListener("click", () => {
    closeUpdateNotice();
    openSettingsModal();
    document.getElementById("update-check").scrollIntoView({ block: "center" });
    document.getElementById("update-download").focus();
  });
  document.addEventListener("keydown", (event) => {
    if (!updateNoticeModal.classList.contains("show")) return;
    if (event.key === "Escape") { event.preventDefault(); closeUpdateNotice(); }
    if (event.key === "Tab") {
      const controls = [document.getElementById("update-notice-close"), document.getElementById("update-notice-later"), document.getElementById("update-notice-go")];
      const index = controls.indexOf(document.activeElement);
      event.preventDefault();
      controls[(index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length].focus();
    }
  });
  function renderUpdateStatus(d, allowNotice = true) {
    updateSnapshot = d;
    const pct = Math.round((d.progress || 0) * 100);
    const blockers = (d.blockers || []).join("；");
    document.getElementById("update-status").textContent =
      (d.message || "尚未检查更新") + (d.version ? " · v" + d.version : "") +
      (d.state === "downloading" ? " · " + pct + "%" : "") + (blockers ? "；" + blockers : "");
    document.getElementById("update-status").title = "更新源：" + d.source;
    document.getElementById("update-check").disabled = d.busy || updateRequestPending;
    document.getElementById("update-download").hidden = !d.available || d.state === "downloaded" || d.busy;
    document.getElementById("update-apply").hidden = d.state !== "downloaded" || d.busy;
    document.getElementById("update-cancel").hidden = !d.busy || d.committed;
    const progress = document.getElementById("update-progress");
    progress.hidden = d.state !== "downloading";
    progress.value = pct;
    const notes = document.getElementById("update-notes");
    notes.hidden = !d.available || !d.notes;
    notes.textContent = d.notes || "";
    if (allowNotice) showUpdateNotice(d);
  }
  async function refreshUpdateStatus() {
    if (updateStatusPending) return;
    const followingStartup = !updateStartupFinished;
    if (updateStartupDeadline === null) updateStartupDeadline = Date.now() + 120000;
    updateStatusPending = true;
    try {
      const r = await fetch("/api/update/status", { cache: "no-store" });
      const j = await r.json();
      if (!j.ok || !j.data) throw new Error("无法读取更新状态");
      const expired = followingStartup && Date.now() >= updateStartupDeadline;
      if (expired || !updateAutoCheckEnabled(j.data) ||
          (j.data.startup_check !== "pending" && j.data.startup_check !== "checking")) updateStartupFinished = true;
      // 超时返回只更新面板，不让迟到的 available 在睡眠恢复（甚至另一天）后自动提示或续轮询。
      updateStatusFollowFailed = expired;
      renderUpdateStatus(j.data, !expired);
    } catch (e) {
      // 失败后不凭陈旧快照永久重试；仍可从设置手动读取，但不重启启动任务的截止窗口。
      updateStatusFollowFailed = true;
      updateStartupFinished = true;
    } finally {
      updateStatusPending = false;
    }
  }
  async function updateAction(action, body) {
    if (updateRequestPending) return;
    updateRequestPending = true;
    try {
      if (!updateSnapshot || !updateSnapshot.token) await refreshUpdateStatus();
      if (!updateSnapshot || !updateSnapshot.token) throw new Error("无法读取本机更新状态，请重试");
      const r = await fetch("/api/update/" + action, {
        method: "POST", headers: { "Content-Type": "application/json", "X-Update-Token": updateSnapshot.token },
        body: JSON.stringify(body || {}),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.message || "更新操作未完成");
      await refreshUpdateStatus();
    } catch (e) {
      Status.toast("更新未完成", e.message || "请重试", "err");
    } finally {
      updateRequestPending = false;
      await refreshUpdateStatus();
    }
  }
  document.getElementById("update-check").addEventListener("click", () => updateAction("check"));
  document.getElementById("update-download").addEventListener("click", () => updateAction("download"));
  document.getElementById("update-cancel").addEventListener("click", () => updateAction("cancel"));
  document.getElementById("update-apply").addEventListener("click", async () => {
    await refreshUpdateStatus();
    if (!updateSnapshot) return;
    const warning = "更新将断开所有 SSH 会话并重启客户端，连接配置和主题会保留。\n" +
      "SFTP 传输、快照还原与清理、已知 BTRFS 任务未安全结束时不会更新。\n" +
      "手动终端命令无法追踪，请确认已经安全完成。更新不会取消或自动重跑 NAS 命令。\n\n是否继续？";
    let confirmed = false;
    if (window.pywebview && window.pywebview.api && window.pywebview.api.confirm_update) {
      confirmed = await window.pywebview.api.confirm_update(warning);
    } else {
      confirmed = window.confirm(warning);
    }
    if (confirmed) await updateAction("apply", { confirm_disconnect: true });
  });
  async function init() {
    await checkHealth();
    // 首次只读状态；后端明确的启动任务最多跟随 120 秒，完成后空闲零请求。
    refreshUpdateStatus();
    setInterval(() => {
      if (shouldFollowUpdateStatus()) refreshUpdateStatus();
    }, 1000);
    initVersionBadge();
    // 先载入保存的排序，再恢复服务端已有会话（程序未退出时刷新页面可保留）
    loadOrder();
    try {
      const r = await fetch("/api/sessions");
      const j = await r.json();
      if (j.ok && j.data) j.data.forEach((s) => {
        sessions[s.sid] = s;
        if (!order.includes(s.sid)) order.push(s.sid);
      });
      persistOrder();
      render();
    } catch (e) {}
    savedConns = await loadSaved();
    renderSaved();
    confirmDelete = readAppSettings().confirm_delete !== false;
    // v1.70：SFTP 默认连接开关（全局，默认开启）。新建连接时随 /api/sessions 请求
    // 由后端读取 SETTINGS 快照到会话；此变量仅用于设置面板回显与提示文案。
    sftpAutoConnect = readAppSettings().sftp_auto_connect !== false;
    applyUiSettings();
    initTheme();
    initTitlebar();
    initWindowResizer();
    initModalDrag();
    initDelModal();
    initScrollback();
    initSidebarResizer();
    initFocusWorkspace();
    setInterval(checkHealth, 15000);
  }

  init();
})();
