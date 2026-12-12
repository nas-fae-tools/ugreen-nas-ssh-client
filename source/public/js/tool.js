// 工具面板：模块化入口（v1.54）
//   模块 1：自动打快照（LVM）  —— 原有功能，逻辑不变
//   模块 3：BTRFS 平衡（v1.79）—— 扫描 /volume* btrfs 卷 → fi us 解析 →
//          自定义/渐进 dusage 平衡（nohup 后台 + 每 5 分钟状态轮询）+ Metadata 可选
// 每个会话（sid）独立持有自己的模块选择与各模块视图状态，互不干扰。
const Tool = (() => {
  const body = document.getElementById("tool-body");
  const headTitle = document.getElementById("tool-title");
  const headSubtitle = document.getElementById("tool-subtitle");
  const probeBar = document.getElementById("tool-probe-bar");
  const headDetect = document.getElementById("tool-detect");
  const headBack = document.getElementById("tool-back");

  const SNAP_EMPTY = '<div class="tool-empty">点击「探测 LVM」获取远端卷组 / 逻辑卷信息，再选择目标创建快照。</div>';
  const BTRFS_EMPTY = '<div class="tool-empty">点击「扫描存储卷」列出 /volume* 下的 BTRFS 存储卷，点选卡片后平衡。</div>';
  const VOLSCAN_EMPTY = '<div class="tool-empty">尚未扫描存储卷</div>';
  const BTDU_EMPTY = '<div class="tool-empty" role="status">正在检测存储卷…</div>';
  const BTDU_ICONS = {
    drive: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M3 14h18M7 18h.01M11 18h.01M8 7h8"/>',
    inject: '<path d="M12 15V3m-4 4 4-4 4 4M4 13v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6"/>',
    copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
    back: '<path d="m14 6-6 6 6 6"/>',
    down: '<path d="m6 9 6 6 6-6"/>',
    snapshot: '<rect x="3" y="3" width="14" height="14" rx="3"/><path d="M8 8h4M8 12h4M8 21h10a3 3 0 0 0 3-3V8"/>',
    balance: '<path d="M12 3v18M5 21h14M4 7h16M5 7l-3 7h6L5 7Zm14 0-3 7h6l-3-7Z"/>',
    recovery: '<path d="M4 8V4m0 4h4M4 8a9 9 0 1 1-1 8M12 7v5l3 2"/>',
    scan: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5M8 10.5h5M10.5 8v5"/>',
  };
  const btduIcon = name => `<svg viewBox="0 0 24 24" aria-hidden="true">${BTDU_ICONS[name]}</svg>`;

  // sid -> {
  //   module: null | "snapshot" | "btrfs" | "volscan"  当前所在模块（null = 模块入口列表）
  //   snap:   { html, lvmCache }             快照模块状态
  //   btrfs:  { html, volCache, infoCache, lastResult, prog }  BTRFS 模块状态
  // }
  const stateBySid = new Map();
  let renderedSid = "", renderedModule = null, renderedState = null;
  const requests = new Map();
  const meta = s => window.__toolSessionInfo?.(s) || {};
  // One transport contract, bounded waits, and business failures preserved.
  async function fetch(url, options = {}) {
    const u = new URL(url, location.href), s = u.searchParams.get("sid");
    const state = stateBySid.get(s), token = state?.token || meta(s).toolToken || "";
    // Include the generation in read keys too: a new probe must not reuse an
    // in-flight request started before reconnecting.
    if (!u.searchParams.has("token")) u.searchParams.set("token", token);
    const key = u.toString();
    if (!options.method && requests.has(key)) return requests.get(key);
    const run = (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), options.method === "POST" ? 190000 : 125000);
      try {
        const r = await window.fetch(key, {...options, signal: ctrl.signal});
        const j = await r.json();
        if (stateBySid.get(s) !== state || (meta(s).toolToken || "") !== token) throw new Error("连接已改变，请重新探测");
        j.ok = j.ok !== false && j.data?.ok !== false && r.ok;
        j.message = j.data?.msg || j.message;
        return {json: async () => j};
      } catch(e) {
        if (e.name === "AbortError") throw new Error("请求超时，远端状态待确认，请重新探测后操作");
        throw e;
      } finally { clearTimeout(timer); }
    })();
    if (!options.method) requests.set(key, run);
    try { return await run; } finally { if (requests.get(key) === run) requests.delete(key); }
  }
  function taskContext(module, target, operation) {
    const s = sid(), st = ensureState(s), slot = module === "snapshot" ? st.snap : st[module];
    if (slot.busy) return null;
    const token = st.token;
    const valid = () => stateBySid.get(s) === st && (meta(s).toolToken || "") === token;
    const visible = () => valid() && sid() === s && st.module === module && (module !== "btrfs" || st.btrfs.sel === target);
    slot.busy = true;
    slot.task = {id: crypto.randomUUID(), device: `${meta(s).host || s}:${meta(s).port || ""}`, target, operation, started: Date.now(), status: "执行中"};
    const ctx = {s, st, slot, token, valid, visible,
      url: path => path + "?sid=" + encodeURIComponent(s) + "&token=" + encodeURIComponent(token),
      ui(fn) { if (visible()) { fn(); persist(); } },
      result(obj) { if (!valid()) return; slot.lastResult = obj; if (obj.task) slot.task.backend = obj.task; if (module === "btdu" && !visible()) slot.renderCached = true; this.ui(() => module === "snapshot" ? showResult(obj) : module === "btrfs" ? btrfsShowResult(obj) : module === "btdu" ? renderBtdu(slot.cache) : showVolResult(`<div class="result-msg ${obj.ok ? "ok" : "err"}">${escapeHtml(obj.msg)}</div>`)); },
      finish() { slot.busy = false; slot.task.status = slot.lastResult?.ok === false ? "失败／待核实" : "已结束"; this.ui(() => { if (module === "btdu") renderBtdu(slot.cache); else { paintTask(); rebind(); } }); }
    };
    paintTask(); return ctx;
  }
  function paintTask() {
    document.getElementById("tool-task")?.remove();
    const st = stateBySid.get(sid()); if (!st?.module) return;
    const slot = slotOf(st), t = slot.task;
    if (t && st.module !== "btdu") {
      const box = document.createElement("div"); box.id = "tool-task"; box.className = "tool-info";
      box.textContent = `${t.device} · ${t.target} · ${t.operation} · ${t.status} · ${new Date(t.started).toLocaleTimeString()} · 任务 ${t.id.slice(0,8)}`;
      body.prepend(box);
    }
    body.querySelectorAll('#snap-create,[data-action^="snap-"],#volscan-stopall,#volscan-startlast,#volscan-mount,#volscan-scan,#btrfs-start,#btrfs-prog,#btrfs-full,#btdu-install,#btdu-mount,#btdu-copy').forEach(b => {
      if (slot.busy) { if (!b.disabled) b.dataset.taskDisabled = "1"; b.disabled = true; }
      else if (b.dataset.taskDisabled) { b.disabled = false; delete b.dataset.taskDisabled; }
    });
  }
  function saveForm(slot) {
    slot.form = Object.fromEntries([...body.querySelectorAll("input[id],select[id]")].map(el => [el.id,{value:el.value,checked:el.checked}]));
    slot.dataset = {...body.dataset};
  }
  function restoreForm(slot) {
    for (const key of Object.keys(body.dataset)) delete body.dataset[key];
    Object.assign(body.dataset, slot.dataset || {});
    for (const [id,value] of Object.entries(slot.form || {})) {
      const el=document.getElementById(id); if(el){el.value=value.value; if(el.type==="checkbox")el.checked=value.checked;}
    }
  }
  body.addEventListener("input", () => persist());
  body.addEventListener("change", () => persist());

  function sid() {
    return window.__currentSid || "";
  }

  function ensureState(s) {
      if (stateBySid.has(s) && stateBySid.get(s).token !== (meta(s).toolToken || "")) drop(s);
      if (!stateBySid.has(s)) {
      stateBySid.set(s, {
        module: null, token: meta(s).toolToken || "",
        snap: { html: SNAP_EMPTY, lvmCache: null },
        btrfs: { html: BTRFS_EMPTY, volCache: null, infoCache: null, lastResult: null, prog: null, overviewCache: null, sel: null, dusageVal: 10 },
        recovery: {html:"", checked:{}, openDetails:new Set(), unmountErrors:new Map(), pollErrors:new Map()},
        volscan: { html: VOLSCAN_EMPTY, cache: null },
        btdu: { html: BTDU_EMPTY, cache: null },
      });
    }
    return stateBySid.get(s);
  }

  function slotOf(st) {
    if (st.module === "recovery") return st.recovery;
    if (st.module === "btrfs") return st.btrfs;
    if (st.module === "volscan") return st.volscan;
    if (st.module === "btdu") return st.btdu;
    return st.snap;
  }

  // 切换会话时调用：恢复该会话之前保留的模块与视图（不销毁、不清理）
  function show(s) {
    persist();
    const st = ensureState(s);
    renderCurrent(s);
    if (st.needsProbe && meta(s).status === 'connected') {
      st.needsProbe = false;
      detect();
    }
  }

  function pause(s) {
    const previous = stateBySid.get(s), module = previous?.module;
    drop(s);
    const st = ensureState(s);
    st.module = module || null;
    // A reconnect may restore this session's own selection, but the new probe
    // must confirm the mount before any command can be copied or executed.
    st.btdu.mount = previous?.btdu.mount || '';
    st.needsProbe = !!module;
    return st;
  }

  function onReconnect(s) {
    const st = pause(s);
    if (sid() === s) {
      renderCurrent(s);
      if (st.needsProbe) { st.needsProbe = false; detect(); }
    }
  }

  function renderCurrent(s) {
    const st = ensureState(s);
    if (!st.module) {
      renderModuleList(s);
    } else {
      renderedSid = s; renderedState = st;
      const slot = slotOf(st);
      renderedModule = st.module;
      if (st.module === "recovery") {
        paintRecovery(slot); recoveryRequest(s);
      } else if (slot.renderCached) {
        slot.renderCached = false;
        if (st.module === "snapshot") renderForm(slot.lvmCache);
        else if (st.module === "btrfs") renderBtrfs(slot.volCache);
        else if (st.module === "btdu") renderBtdu(slot.cache);
        else renderVolScan(slot.cache);
        persist();
      } else {
        body.innerHTML = slot.html;
        restoreForm(slot);
        rebind(); // 恢复 DOM 后重新绑定事件
      }
    }
    if (st.module) {
      const slot=slotOf(st);
      if(slot.lastResult && st.module==="snapshot")showResult(slot.lastResult);
      if(slot.summary && st.module==="volscan") logLine(slot.summary, "info");
      paintTask();
    }
    updateHead(s);
  }

  // 会话被停止/移除时清理（可选，避免内存无限增长）
  function drop(s) {
    clearTimeout(stateBySid.get(s)?.recovery?.timer);
    btrfsStopPoller(s); // v1.79：同时清理 BTRFS balance 轮询器
    btrfsStopOverviewPoller(s); // v1.81：清理总览轮询器
    stateBySid.delete(s);
    if (renderedSid === s) {
      renderedSid = ''; renderedModule = null; renderedState = null;
      body.replaceChildren();
      headTitle.textContent = '工具列表'; headSubtitle.textContent = '未选择已连接的会话';
      headBack.hidden = probeBar.hidden = true;
      body.parentElement.classList.remove('rc-view', 'btdu-view');
      probeBar.append(headDetect);
    }
  }

  function escapeHtml(s) {
    return (s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  function logLine(msg, cls) {
    // v1.83：模块视图内存在日志代码块时写进块内（可滚动），否则回落到面板主体
    const target = document.getElementById("tool-log") || body;
    const div = document.createElement("div");
    div.className = "tool-line" + (cls ? " " + cls : "");
    div.textContent = msg;
    // v1.82：仅当用户本就停留在底部附近时才跟随滚动，
    // 避免点「扫描存储卷」后视图被强行拉到最下面
    const nearBottom = target.scrollHeight - target.scrollTop - target.clientHeight < 48;
    target.appendChild(div);
    if (nearBottom) target.scrollTop = target.scrollHeight;
  }

  // ---------- v1.74 断连提示条 ----------
  // 探测失败（连接断开/密码失效）时置顶提示，并恢复该会话该模块最后一次成功
  // 的数据视图——旧数据不再被失败日志冲掉。提示按 sid+模块 独立记录。
  const bannerByKey = new Map(); // "sid|module" -> 提示文案
  function bannerKey() {
    const s = sid();
    return s + "|" + (s ? ensureState(s).module || "" : "");
  }
  function paintBanner() {
    const old = document.getElementById("tool-disconnect-banner");
    if (old) old.remove();
    const msg = bannerByKey.get(bannerKey());
    if (!msg) return;
    const div = document.createElement("div");
    div.id = "tool-disconnect-banner";
    div.style.cssText = "margin:0 0 10px;padding:8px 12px;border:1px solid #b45309;" +
      "background:rgba(180,83,9,.16);color:#fbbf24;border-radius:8px;" +
      "font-size:12.5px;line-height:1.5;";
    div.textContent = msg;
    body.insertBefore(div, body.firstChild);
  }
  function setBanner(msg) {
    bannerByKey.set(bannerKey(), msg);
    paintBanner();
  }
  function clearBanner() {
    bannerByKey.delete(bannerKey());
    paintBanner();
  }

  function isCacheRelated(name, origin) {
    const cacheTokens = ["lvmcache", "_cvol", "-cdata", "-cmeta", "corig", "bcache", "bmeta"];
    const n = (name || "").toLowerCase();
    const o = (origin || "").toLowerCase();
    return cacheTokens.some((t) => n.includes(t) || o.includes(t));
  }

  function clearLog() {
    // v1.83：模块视图内有日志代码块时只清块内容，不再清空整个面板
    const box = document.getElementById("tool-log");
    if (box) { box.innerHTML = ""; return; }
    body.innerHTML = "";
  }

  // 渲染后把当前 html 缓存进当前 sid 当前模块的状态
  function persist() {
    const st=stateBySid.get(renderedSid);
    if(!st || st !== renderedState || !renderedModule)return;
    const slot=renderedModule==="snapshot"?st.snap:st[renderedModule];
    saveForm(slot);
    slot.html=body.innerHTML.replace(/ data-bound="1"/g, "");
  }

  function updateHead(s) {
    const st = ensureState(s);
    const module = {
      recovery: {title:"Bcache 脏数据恢复",description:"选择目标存储空间",action:"扫描"},
      snapshot: { title: "LVM 快照", description: "创建、查看与恢复逻辑卷快照", action: "🔍 探测 LVM" },
      btrfs: { title: "BTRFS 平衡", description: "检查卷空间分配，按需执行平衡", action: "🔍 扫描存储卷" },
      volscan: { title: "卷占用扫描", description: "查看占用挂载点的进程与服务", action: "🔍 扫描卷占用" },
      btdu: { title: "BTRFS 使用分析", description: "", action: "" },
    }[st.module];
    const recovery = st.module === 'recovery';
    const btdu = st.module === 'btdu';
    body.parentElement.classList.toggle('rc-view', recovery);
    body.parentElement.classList.toggle('btdu-view', btdu);
    if (headDetect && probeBar) {
      const parent = recovery ? headTitle.parentElement : probeBar;
      if (headDetect.parentElement !== parent) parent.append(headDetect);
      if (recovery) headDetect.setAttribute('aria-label', '扫描缓存卷');
      else headDetect.removeAttribute('aria-label');
    }
    if (headTitle) headTitle.textContent = module ? module.title : "工具列表";
    if (headSubtitle) headSubtitle.textContent = module ? module.description : "选择需要使用的工具";
    if (headSubtitle) headSubtitle.hidden = btdu;
    if (headDetect) {
      headDetect.textContent = module ? module.action : "🔍 探测 LVM";
    }
    if (probeBar) probeBar.hidden = !module || recovery || btdu;
    if (headBack) {
      headBack.hidden = !module;
      headBack.innerHTML = btduIcon('back') + '<span>返回工具列表</span>';
    }
  }

  // ---------- 模块入口列表 ----------
  function renderModuleList(s) {
    persist();
    renderedSid=s; renderedModule=null;
    const st = ensureState(s);
    renderedState=st;
    st.module = null;
    body.innerHTML = `
      <div class="tool-modules">
        <button type="button" class="tool-module-card" data-module="snapshot">
          <div class="tm-icon">${btduIcon('snapshot')}</div>
          <div class="tm-info">
            <div class="tm-name">自动打快照（LVM）</div>
            <div class="tm-desc">为目标逻辑卷创建快照镜像，支持还原与删除，清理前核对资源归属</div>
          </div>
          <div class="tm-arrow">›</div>
        </button>
        <button type="button" class="tool-module-card" data-module="btrfs">
          <div class="tm-icon">${btduIcon('balance')}</div>
          <div class="tm-info">
            <div class="tm-name">BTRFS 平衡</div>
            <div class="tm-desc">回收 Data/Metadata 分配虚高容量，单轮后台运行，渐进步进需保持连接</div>
          </div>
          <div class="tm-arrow">›</div>
        </button>
        <button type="button" class="tool-module-card" data-module="recovery"><div class="tm-icon">${btduIcon('recovery')}</div><div class="tm-info"><div class="tm-name">Bcache 脏数据恢复</div><div class="tm-desc">回写缓存、查看数据与卸载</div></div><div class="tm-arrow">›</div></button>
        <button type="button" class="tool-module-card" data-module="volscan">
          <div class="tm-icon">${btduIcon('scan')}</div>
          <div class="tm-info">
            <div class="tm-name">卷占用扫描</div>
            <div class="tm-desc">扫描占用卷的服务（fuser + /proc），可停用/启动，便于生产环境 umount</div>
          </div>
          <div class="tm-arrow">›</div>
        </button>
        <button type="button" class="tool-module-card" data-module="btdu">
          <div class="tm-icon">${btduIcon('drive')}</div><div class="tm-info"><div class="tm-name">BTRFS 使用分析（btdu）</div>
          <div class="tm-desc">自动识别 x86 / ARM，注入分析工具并复制运行命令，支持关闭 SFTP</div></div><div class="tm-arrow">›</div>
        </button>
      </div>`;
    updateHead(s);
    body.querySelectorAll(".tool-module-card").forEach((card) => {
      if (card.dataset.bound) return;
      card.dataset.bound = "1";
      card.addEventListener("click", () => {
        const st2 = ensureState(sid());
        st2.module = card.dataset.module;
        renderCurrent(sid());
        if (st2.module === 'btdu') btduDetect();
        persist();
      });
    });
  }

  // ---------- 统一探测入口（头部按钮） ----------
  async function detect() {
    const st = ensureState(sid());
    if (st.module === "recovery") return recoveryRequest(sid());
    if (st.module === "btrfs") return btrfsDetect();
    if (st.module === "volscan") return volscanDetect();
    if (st.module === "btdu") return btduDetect();
    return snapshotDetect();
  }

  // 探测结果属于发起它的会话和模块。后台完成时只缓存，重新进入时再绘制。
  // 同一模块重复探测只接受最后一次结果，已移除的会话不再恢复状态。
  function beginProbe(s, module) {
    const st = ensureState(s);
    const slot = module === "snapshot" ? st.snap : st[module];
    const sequence = slot.probeSequence = (slot.probeSequence || 0) + 1;
    const previousHtml = slot.probeBaseHtml ?? slot.html;
    slot.probeBaseHtml = previousHtml;
    const latest = () => stateBySid.get(s) === st && slot.probeSequence === sequence;
    const visible = () => sid() === s && st.module === module;
    return {
      apply(key, data) {
        if (!latest()) return false;
        slot[key] = data;
        delete slot.probeBaseHtml;
        slot.renderCached = !visible();
        return visible();
      },
      fail() {
        if (!latest()) return false;
        delete slot.probeBaseHtml;
        if (!visible()) slot.html = previousHtml;
        return visible();
      },
    };
  }

  // =====================================================================
  // 模块 1：自动打快照（LVM）—— 原有逻辑，原样保留
  // =====================================================================
  async function snapshotDetect() {
    const s = sid();
    if (!s) {
      clearLog();
      logLine("请先在左侧选择一个已连接的会话。", "err");
      persist();
      return;
    }
    const probe = beginProbe(s, "snapshot");
    clearLog();
    clearBanner(); // v1.74：新一轮探测开始，先撤掉旧提示
    logLine("正在探测远端 LVM 拓扑（vgs / lvs / losetup）…", "info");
    persist();
    try {
      const r = await fetch("/api/lvm/info?sid=" + encodeURIComponent(s));
      const j = await r.json();
      if (!j.ok) throw new Error(j.message || "探测失败");
      if (!probe.apply("lvmCache", j.data || {})) return;
      renderForm(j.data || {});
      logLine("探测完成。", "ok");
    } catch (e) {
      if (!probe.fail()) return;
      // v1.74：失败时若有上次成功数据，恢复数据视图 + 置顶断连提示，
      // 失败原因写入结果区——不再让旧 PV/VG/LV 信息被失败日志冲掉
      const st = ensureState(s);
      if (st.snap.lvmCache) {
        renderForm(st.snap.lvmCache);
        showResult({ ok: false, msg: "探测失败：" + e.message });
        setBanner("⚠ 连接异常：以下为最后一次数据，请重新连接会话");
      } else {
        setBanner("⚠ 连接异常：无法获取数据，请重新连接会话");
        logLine("探测失败：" + e.message, "err");
      }
    }
    persist();
  }

  function renderForm(d) {
    if (!d.ok) {
      clearLog();
      logLine("探测失败：" + (d.msg || "未知错误"), "err");
      return;
    }
    const rawVgs = (d.vgs || []).filter((v) => (v.lvs || []).length > 0);
    // 找出所有「缓存池 VG」名字（如 ug_xxx_pool4_bcache），其下全是缓存元件
    const cachePoolNames = new Set(
      (d.vgs || []).filter((v) => isCacheRelated(v.name, "")).map((v) => v.name)
    );
    // 过滤规则：
    // 1) 本身是缓存池 VG → 直接过滤掉
    // 2) 普通 VG 若存在同名「真身」对应的缓存池（本VG名 + "_bcache" 命中）→ 也过滤掉
    //    例如 ug_1063BC_1787543172_pool4 对应缓存池 ug_1063BC_1787543172_pool4_bcache
    const hiddenVgs = [];
    const vgs = rawVgs.filter((v) => {
      if (isCacheRelated(v.name, "")) {
        hiddenVgs.push(v.name);
        return false;
      }
      const baseName = v.name;
      if (cachePoolNames.has(baseName + "_bcache") || cachePoolNames.has(baseName + "_lvmcache")) {
        hiddenVgs.push(v.name);
        return false;
      }
      return true;
    });
    const rawSnaps = d.snaps || [];
    const snaps = rawSnaps.filter((s) => !isCacheRelated(s.name, s.origin));
    const freeLoops = d.free_loops || [];
    const overlayFree = d.overlay_free || "未知";

    let vgOpts = '<option value="">— 选择卷组 —</option>';
    vgs.forEach((v) => {
      vgOpts += `<option value="${escapeHtml(v.name)}">${escapeHtml(v.name)}（空闲 ${escapeHtml(v.free)}）</option>`;
    });

    const snapRows = renderSnapList(snaps);

    // 联动：选 VG 后填充 LV
    const html = `
      <div class="tool-form">
        <div class="tool-row">
          <label>卷组 (VG)</label>
          <select id="snap-vg">${vgOpts}</select>
        </div>
        <div class="tool-row">
          <label>逻辑卷 (LV)</label>
          <select id="snap-lv"><option value="">— 先选择卷组 —</option></select>
        </div>
        <div class="tool-hint warn" id="snap-vg-hint" style="display:none">请先选择VG卷组。</div>
        <div class="tool-row">
          <label>快照大小</label>
          <input autocomplete="off" type="text" id="snap-size" value="9G" placeholder="如 9G（镜像文件系统需有足够可预留空间）" />
        </div>
        <div class="tool-row">
          <label>镜像路径</label>
          <input autocomplete="off" type="text" id="snap-img" value="/overlay/snap.img" />
        </div>
        <div class="tool-info">
          可用 loop：${freeLoops.length ? freeLoops.map(escapeHtml).join("、") : "无（将自动探测）"}<br/>
          /overlay 剩余：${escapeHtml(overlayFree)}
        </div>
        <div class="tool-actions">
          <button class="btn btn-sm btn-primary" id="snap-create" disabled>📸 创建快照</button>
        </div>
        <div class="tool-hint warn" id="snap-cache-hint" style="display:none">当前 LV 已启用缓存，请先卸载缓存后再创建快照。</div>
        <div class="tool-hint warn" id="snap-exist-hint" style="display:none">当前 LV 已存在快照，同一逻辑卷不可重复创建（如需重建请先删除旧快照）。</div>
      </div>
      <div class="tool-result" id="snap-result"></div>
      <div class="tool-snaps">
        <div class="tool-snaps-title">已有快照（${snaps.length}）</div>
        ${snapRows}
      </div>
      <div class="tool-log-wrap"><div class="tool-log-title">日志</div><div class="tool-log-box" id="tool-log"></div></div>
      <div class="tool-foot-hint" id="tool-foot-hint"></div>
    `;
    body.innerHTML = html;

    const footHint = document.getElementById("tool-foot-hint");
    if (footHint) {
      if (hiddenVgs.length) {
        footHint.style.display = "block";
        footHint.innerHTML = "⚠️ 以下卷组因检测到缓存配置已被隐藏："
          + hiddenVgs.map((n) => `<code>${escapeHtml(n)}</code>`).join("、")
          + "。若某卷未出现在列表中，请检查对应卷组是否已配置缓存。";
      } else {
        footHint.style.display = "none";
      }
    }

    body.dataset.vgs = JSON.stringify(vgs);
    body.dataset.snaps = JSON.stringify(snaps);  // v1.50: LV 是否已有快照的判定数据
    rebind(); // 重新绑定创建按钮、快照操作按钮、VG 联动
  }

  function bindVgChange() {
    const vgSel = document.getElementById("snap-vg");
    const lvSel = document.getElementById("snap-lv");
    if (!vgSel || !lvSel || vgSel.dataset.bound) return;
    vgSel.dataset.bound = "1";
    let vgs = [];
    try {
      vgs = JSON.parse(body.dataset.vgs || "[]");
    } catch (e) {
      vgs = [];
    }
    const createBtn = document.getElementById("snap-create");
    const cacheHint = document.getElementById("snap-cache-hint");
    // v1.50: 已有快照的源 LV 集合（vg/origin），用于置灰不可选
    let snapOrigins = new Set();
    try {
      snapOrigins = new Set((JSON.parse(body.dataset.snaps || "[]"))
        .map((s) => (s.vg || "") + "/" + (s.origin || ""))
        .filter((x) => !x.endsWith("/")));
    } catch (e) { snapOrigins = new Set(); }

    function updateCreateState() {
      const selected = lvSel.selectedOptions[0];
      const hasCache = selected && selected.dataset.cache === "1";
      const hasSnap = selected && selected.dataset.hassnap === "1";
      if (createBtn) createBtn.disabled = !lvSel.value || hasCache || hasSnap;
      if (cacheHint) cacheHint.style.display = hasCache ? "block" : "none";
      const existHint = document.getElementById("snap-exist-hint");
      if (existHint) existHint.style.display = hasSnap ? "block" : "none";
    }

    vgSel.addEventListener("change", () => {
      // v2.14: 选了 VG 后撤掉「请先选择VG卷组」提示
      const vgHint = document.getElementById("snap-vg-hint");
      if (vgHint) vgHint.style.display = "none";
      const v = vgs.find((x) => x.name === vgSel.value);
      lvSel.innerHTML = '<option value="">— 选择逻辑卷 —</option>';
      if (v) {
        v.lvs.forEach((l) => {
          const o = document.createElement("option");
          o.value = l.name;
          const cache = isCacheRelated(l.name, l.origin);
          const hasSnap = snapOrigins.has(vgSel.value + "/" + l.name);
          o.dataset.cache = cache ? "1" : "0";
          o.dataset.hassnap = hasSnap ? "1" : "0";
          o.textContent = `${l.name}（${l.size}）${cache ? " [缓存]" : ""}${hasSnap ? " [已有快照]" : ""}`;
          o.disabled = cache || hasSnap;
          lvSel.appendChild(o);
        });
      }
      updateCreateState();
    });

    lvSel.addEventListener("change", updateCreateState);

    // v2.14: 未选 VG 直接点 LV 下拉 → LV 下方常驻黄色提示（不刷日志）；
    // 选择 VG 或重新探测 LVM（面板重绘）后提示消失
    lvSel.addEventListener("mousedown", () => {
      if (!vgSel.value) {
        const hint = document.getElementById("snap-vg-hint");
        if (hint) hint.style.display = "block";
      }
    });
  }

  function renderSnapList(snaps) {
    if (!snaps.length) {
      return '<div class="tool-empty">暂无快照。选择 VG/LV 并点击「创建快照」可生成新快照。</div>';
    }
    let html = '<table class="tool-snap-table"><thead><tr><th>卷组</th><th>快照名</th><th>源 LV</th><th>大小</th><th>操作</th></tr></thead><tbody>';
    snaps.forEach((s) => {
      const mounted = s.origin_mounted !== false || s.invalid || Number(s.data_percent) >= 100;
      const mountBadge = mounted
        ? '<span class="tool-badge warn" title="源 LV 已挂载，还原前需先卸载">已挂载</span>'
        : '';
      const restoreBtn = mounted
        ? `<button class="btn btn-sm btn-warn" disabled title="源 LV 处于挂载状态，请先解除挂载再还原">⏪ 还原</button>`
        : `<button class="btn btn-sm btn-warn" data-action="snap-restore" data-vg="${escapeHtml(s.vg)}" data-snap="${escapeHtml(s.name)}">⏪ 还原</button>`;
      html += `<tr>
        <td data-label="卷组">${escapeHtml(s.vg)}</td>
        <td data-label="快照名">${escapeHtml(s.name)}${mountBadge}</td>
        <td data-label="源 LV">${escapeHtml(s.origin || "—")}</td>
        <td data-label="大小">${escapeHtml(s.size)}${s.data_percent ? `<br>COW ${escapeHtml(String(s.data_percent))}%` : ""}${s.invalid ? "（已失效）" : ""}</td>
        <td data-label="操作" class="tool-snap-actions">
          <div class="tool-actions-col">
            ${restoreBtn}
            <button class="btn btn-sm" data-action="snap-delete" data-vg="${escapeHtml(s.vg)}" data-snap="${escapeHtml(s.name)}">🗑 删除</button>
          </div>
        </td>
      </tr>`;
    });
    html += '</tbody></table>';
    return html;
  }

  function showResult(obj) {
    const el = document.getElementById("snap-result");
    if (!el) return;
    const steps = (obj.steps || []).map((s) => "• " + escapeHtml(s)).join("<br/>");
    const cls = obj.ok ? (obj.delayed_merge || obj.warning ? "warn" : "ok") : "err";
    el.innerHTML = `<div class="result-msg ${cls}">${escapeHtml(obj.msg || "")}</div>`
      + (steps ? `<div class="result-steps">${steps}</div>` : "");
  }

  async function refreshSnapshot(ctx) {
    if(!ctx.valid())return;
    const j=await (await fetch(ctx.url("/api/lvm/info"))).json();
    if(!j.ok)throw new Error(j.message || "刷新失败");
    if(!ctx.valid())return;
    ctx.slot.lvmCache=j.data;
    ctx.slot.renderCached=!ctx.visible();
    ctx.ui(()=>{renderForm(j.data); if(ctx.slot.lastResult)showResult(ctx.slot.lastResult);paintTask();});
  }
  function confirmSnapshot(kind, vg, snap) {
    const el=document.getElementById("snap-result"), s=sid(), st=ensureState(s);
    if(!el || st.snap.busy)return;
    const detail=(st.snap.lvmCache?.snaps || []).find(x=>x.vg===vg&&x.name===snap);
    el.innerHTML=`<div class="result-msg warn">确认${kind==="delete"?"删除":"还原"}：${escapeHtml(meta(s).host || s)} · ${escapeHtml(vg)}/${escapeHtml(snap)} · 源 LV ${escapeHtml(detail?.origin || "未知")}。${kind==="restore"?"源卷数据将恢复到快照时点。":"该快照将无法再用于还原。"}<br><button id="snap-confirm" class="btn btn-sm btn-warn">确认${kind==="delete"?"删除":"还原"}</button> <button id="snap-confirm-cancel" class="btn btn-sm">取消</button></div>`;
    document.getElementById("snap-confirm").onclick=()=>{if(stateBySid.get(s)===st&&sid()===s)snapshotAction(kind,vg,snap);};
    document.getElementById("snap-confirm-cancel").onclick=()=>{el.innerHTML="";persist();};
    // Confirmation is intentionally invalidated by navigation.
    persist();
  }
  function createSnapshot() {
    const vg=getInputValue("snap-vg",""), lv=getInputValue("snap-lv",""), size=getInputValue("snap-size","");
    if(!vg||!lv||!/^\d+(?:\.\d+)?G$/i.test(size)||parseFloat(size)<=0){showResult({ok:false,msg:"请选择 VG/LV，容量使用正数 G 单位（如 9G）"});persist();return;}
    return snapshotAction("create",vg,lv,size);
  }
  const deleteSnapshot=(vg,snap)=>confirmSnapshot("delete",vg,snap);
  const restoreSnapshot=(vg,snap)=>confirmSnapshot("restore",vg,snap);
  async function snapshotAction(kind,vg,name,size) {
    const img=getInputValue("snap-img","/overlay/snap.img"), ctx=taskContext("snapshot",`${vg}/${name}`,{create:"创建快照",delete:"删除快照",restore:"还原快照"}[kind]);
    if(!ctx)return;
    ctx.result({ok:true,msg:"正在执行，请等待远端状态确认…"});
    try{
      const url=ctx.url("/api/snapshot/"+kind)+"&vg="+encodeURIComponent(vg)+"&"+(kind==="create"?"lv":"snap")+"="+encodeURIComponent(name)+"&img="+encodeURIComponent(img)+(size?"&size="+encodeURIComponent(size):"");
      const j=await (await fetch(url,{method:"POST"})).json();
      if(!j.ok){ctx.result({...j.data,ok:false,msg:j.message||"操作失败"});return;}
      ctx.result({...j.data,ok:true});
      if(kind==="restore"&&j.data.merging){ctx.ui(()=>logLine("正在监视进度，任务固定在原设备。","info"));await pollRestoreProgress(ctx,j.data.task_id);}
      else await refreshSnapshot(ctx);
    }catch(e){ctx.result({ok:false,msg:e.message});}
    finally{ctx.finish();}
  }
  async function pollRestoreProgress(ctx,jobId) {
    while(ctx.valid()){
      await new Promise(r=>setTimeout(r,2000)); if(!ctx.valid())return;
      const j=await (await fetch(ctx.url("/api/snapshot/restore/progress"))).json();
      if(!j.ok)throw new Error(j.message||"进度查询失败");
      const d=j.data||{};
      if(jobId&&d.id!==jobId)throw new Error("还原任务身份不一致，状态待核实");
      ctx.result({ok:d.status!=="error",...d,msg:(d.msg||"还原状态待核实")+(d.percent==null?"":`（${d.percent}%）`)});
      if(d.status==="done"){await refreshSnapshot(ctx);return;}
      if(d.status==="error")return;
      if(!["merging","cleaning"].includes(d.status))throw new Error("还原状态未知，请核对原设备");
    }
  }

  // =====================================================================
  // 模块 4：卷占用扫描（v1.95）—— fuser + /proc 归并到服务/容器/会话，可停启
  // =====================================================================
  const VOLUME_PROTECTED_SERVICES = {
    "ssh.service": "SSH 连接", "sshd.service": "SSH 连接",
    "nginx.service": "网页与管理入口", "gateway_serv.service": "网页与管理入口",
    "entry_serv.service": "网页与管理入口", "nasagent_serv.service": "UGLink 远程连接",
    "net_serv.service": "网络管理", "ctl_serv.service": "NAS 控制服务",
    "ugos_serv.service": "系统基础服务", "ugbus.service": "系统共享依赖",
    "redis-server.service": "网关共享依赖", "redis.service": "网关共享依赖",
    "storage_serv.service": "存储管理"
  };
  function volumeServiceProtection(unit) {
    if (unit.startsWith("ssh")) return "SSH 连接";
    if (unit.startsWith("systemd-")) return "系统基础服务";
    const base = unit.includes("@") && unit.endsWith(".service") ? unit.split("@")[0] + ".service" : unit;
    return VOLUME_PROTECTED_SERVICES[base] || "";
  }
  async function btduDetect() {
    const s = sid(); if (!s) return;
    const st = ensureState(s), slot = st.btdu;
    if (slot.busy || slot.probing) return;
    slot.probing = true;
    const probe = beginProbe(s, "btdu");
    body.innerHTML = BTDU_EMPTY; persist();
    try {
      const j = await (await fetch("/api/btdu/info?sid=" + encodeURIComponent(s))).json();
      if (!j.ok) throw new Error(j.message || "检测失败");
      const visible = probe.apply("cache", j.data);
      if (stateBySid.get(s) !== st) return;
      slot.lastResult = null;
      if (!visible) return;
      renderBtdu(j.data);
    } catch (e) {
      if (!probe.fail()) return;
      body.innerHTML = '<div class="result-msg err" role="status">检测失败：' + escapeHtml(e.message) + '。请返回工具列表后重新打开。</div>';
    } finally {
      slot.probing = false;
    }
    persist();
  }

  function renderBtdu(d) {
    if (!d) { body.innerHTML = BTDU_EMPTY; return; }
    const slot = ensureState(sid()).btdu;
    const selected = d.mounts.includes(slot.mount) ? slot.mount : d.mounts[0] || "";
    body.innerHTML = `<div class="tool-form btdu-form">
      <div class="btdu-volume-card"><div class="btdu-volume-head"><span class="btdu-volume-icon">${btduIcon('drive')}</span><label for="btdu-mount">存储卷</label></div>
      <div class="btdu-select-wrap"><select id="btdu-mount" aria-describedby="btdu-volume-note"${!d.mounts.length || slot.busy ? ' disabled' : ''}>${d.mounts.length ? d.mounts.map(m => `<option value="${escapeHtml(m)}"${m === selected ? ' selected' : ''}>${escapeHtml(m)}</option>`).join('') : '<option value="">未发现 Btrfs 卷</option>'}</select>${btduIcon('down')}</div>
      <p id="btdu-volume-note">仅显示 Btrfs 卷</p></div>
      <div class="btdu-actions"><button type="button" class="btn" id="btdu-install"${slot.busy ? ' disabled' : ''}>${btduIcon('inject')}<span>${slot.busy ? '正在注入…' : '注入工具'}</span></button>
      <button type="button" class="btn" id="btdu-copy">${btduIcon('copy')}<span>复制运行命令</span></button></div>
      <div id="btdu-result" role="status" hidden></div></div>`;
    updateBtduSelection();
    if (slot.lastResult?.ok === false) {
      const r = document.getElementById('btdu-result');
      r.hidden = false; r.className = 'result-msg err'; r.textContent = slot.lastResult.msg;
    }
    rebind();
  }

  function updateBtduSelection() {
    const slot = ensureState(sid()).btdu, d = slot.cache;
    const mount = document.getElementById('btdu-mount')?.value || '';
    if (!d) return;
    slot.mount = mount;
    const copy = document.getElementById('btdu-copy');
    copy.disabled = !!slot.busy || !d.installed || !d.mounts.includes(mount);
    copy.title = slot.busy ? '正在注入工具' : !d.installed ? '请先注入工具' : !mount ? '未发现 Btrfs 卷' : '';
  }

  function btduCommand() {
    const slot = ensureState(sid()).btdu, d = slot.cache;
    if (!d?.installed || slot.busy || !slot.mount || !d.mounts.includes(slot.mount)) return '';
    // POSIX quoting also handles mountpoints with spaces and apostrophes.
    const quote = s => /^[a-zA-Z0-9_./-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
    return quote(d.path) + ' ' + quote(slot.mount);
  }

  async function btduInstall() {
    const mount = document.getElementById('btdu-mount')?.value || '';
    const ctx = taskContext('btdu', mount, '注入 btdu'); if (!ctx) return;
    ctx.ui(() => renderBtdu(ctx.slot.cache));
    try {
      const j = await (await fetch(ctx.url('/api/btdu/install') + '&mount=' + encodeURIComponent(mount), {method:'POST'})).json();
      if (!j.ok) throw new Error(j.message || '注入失败');
      if (!ctx.valid()) return;
      ctx.slot.cache = j.data;
      ctx.result(j.data);
      if (ctx.visible()) Status.toast(j.data.already_installed ? '已存在工具，无需重复注入' : '注入成功', '', 'ok', 3000, {compact:true});
    } catch (e) {
      ctx.result({ok:false, msg:e.message});
      if (ctx.visible()) Status.toast('注入失败', e.message, 'err', 4000);
    }
    finally { ctx.finish(); }
  }

  async function volscanDetect() {
    const s = sid();
    if (!s) {
      logLine("请先在左侧选择一个已连接的会话。", "err");
      persist();
      return;
    }
    if (ensureState(s).volscan.busy) return;
    const probe = beginProbe(s, "volscan");
    const mount = getInputValue("volscan-mount", "");
    for (const id of ['volscan-stopall','volscan-startlast','volscan-stopall-go']) {
      const button = document.getElementById(id); if (button) button.disabled = true;
    }
    showVolResult(`<div class="result-msg ok">正在扫描 ${escapeHtml(mount)} 的占用进程（fuser + /proc）…</div>`);
    persist();
    try {
      const r = await fetch("/api/volume/occupants?sid=" + encodeURIComponent(s)
        + "&mount=" + encodeURIComponent(mount));
      const j = await r.json();
      if (!j.ok) throw new Error(j.message || "扫描失败");
      if (!probe.apply("cache", j.data)) return;
      renderVolScan(j.data);
      logLine(j.data.total ? `扫描完成：${j.data.total} 个占用进程。` : "扫描完成：未发现用户态占用；仍需核对 NFS、子挂载及内核引用后卸载。", "ok");
    } catch (e) {
      if (!probe.fail()) return;
      showVolResult(`<div class="result-msg err">扫描失败：${escapeHtml(e.message || e)}</div>`);
      logLine("扫描失败：" + (e.message || e), "err");
    }
    persist();
  }

  function volumeRecovery(d) {
    return (d.recovery || []).filter(r => r.mount && r.mount === d.mount && r.device && r.device === d.device && !r.unit.endsWith('.scope'));
  }
  function renderVolScan(d) {
    const st = ensureState(sid());
    const mount = d.mount || "/volume1";
    st.volscan.stopped = volumeRecovery(d);
    // v2.03：原生 datalist 样式与 UI 不匹配，改为与 VG/LV 一致的下拉列表
    const mountOpts = (d.mounts || []).map((m) =>
      `<option value="${escapeHtml(m)}"${m === mount ? " selected" : ""}>${escapeHtml(m)}</option>`).join("");
    // v1.99：紧凑布局——只列服务名（chip），去掉每行进程数与单独启停按钮；
    // Docker 容器区整体移除（停 docker_serv 即带下容器，用户定）
    // v2.00：日志式可滑动列表框，一行一个服务
    let rows = "";
    const svcs = d.services || [];
    const sess = (d.sessions || []).map((x) => x.unit);
    let listLines = "";
    if (svcs.length) {
      listLines += `<div class="volscan-sec">systemd 服务（${svcs.length}）</div>`;
      svcs.forEach((x) => {
        const reason = x.protection_reason || volumeServiceProtection(x.unit);
        const retained = x.protected || reason;
        listLines += `<div>• ${escapeHtml(x.unit)}${retained ? ` <span class="muted">（已保护${reason ? " · " + escapeHtml(reason) : ""}）</span>` : ""}</div>`;
      });
    }
    if (sess.length) {
      listLines += `<div class="volscan-sec">用户会话（${sess.length}，仅展示）</div>`;
      sess.forEach((u) => { listLines += `<div>• ${escapeHtml(u)}</div>`; });
    }
    if ((d.loose || []).length) {
      listLines += `<div class="volscan-sec">其他进程（仅展示，${d.loose.length}）</div>`;
      d.loose.slice(0, 20).forEach((p) => { listLines += `<div>• ${escapeHtml(p.comm || "?")}（pid ${p.pid}）</div>`; });
    }
    rows = listLines ? `<div class="volscan-list-box">${listLines}</div>` : "";
    // NFS 导出也属于占用结果，保留其操作范围说明。
    let extraMsgs = "";
    const nfs = d.nfs || { exports: [], active: false };
    if ((nfs.exports || []).length) {
      extraMsgs += `<div class="result-msg warn">⚠️ NFS 导出占用（nfsd 内核持有，lsof/fuser 看不见）：${escapeHtml(nfs.exports.join("、"))}` +
        `（nfsd ${nfs.active ? "运行中" : "未运行，但内核导出仍生效"}）。一键停用仅撤销此设备关联路径的导出，并记录原客户端和选项供恢复。</div>`;
    }
    const summary = d.total
      ? ""
      : `<div class="result-msg ok">本次未发现用户态进程占用 ${escapeHtml(mount)}；不代表可安全卸载。</div>`;
    const stoppedN = (st.volscan.stopped || []).length;
    const startBtn = stoppedN
      ? `<button class="btn btn-sm" id="volscan-startlast" title="${escapeHtml(st.volscan.stopped.map(r => r.unit).join('、'))}">▶ 一键启动上次停用（${stoppedN}）</button>` : "";
    body.innerHTML = `
      <div class="tool-form">
        <div class="tool-row">
          <label>挂载点</label>
          <select id="volscan-mount">${mountOpts}</select>
        </div>
        <div class="tool-actions">
          <button class="btn btn-sm btn-primary" id="volscan-scan">🔎 扫描占用</button>
          <button class="btn btn-sm" id="volscan-stopall" ${d.complete === false ? "disabled" : ""}>⛔ 一键停用所有应用</button>
          ${startBtn}
        </div>
      </div>
      <div class="tool-result" id="volscan-result">${d.complete === false ? `<div class="result-msg err">扫描不完整：${escapeHtml((d.issues || []).join("；"))}。已禁止批量停用。</div>` : ""}${extraMsgs}${summary}${rows}</div>
      <div class="tool-log-wrap"><div class="tool-log-title">日志</div><div class="tool-log-box" id="tool-log"></div></div>`;
    bindVolScanButtons();
    persist();
  }

  function bindVolScanButtons() {
    const bind = (id, fn) => {
      const el = document.getElementById(id);
      if (el && !el.dataset.bound) {
        el.dataset.bound = "1";
        el.addEventListener("click", fn);
      }
    };
    const mount=document.getElementById("volscan-mount");
    if(mount&&!mount.dataset.bound){mount.dataset.bound="1";mount.addEventListener("change",()=>{
      const st=ensureState(sid());st.volscan.pending=null;st.volscan.probeSequence=(st.volscan.probeSequence||0)+1;
      document.getElementById("volscan-stopall").disabled=true;
      const restore = document.getElementById('volscan-startlast'); if (restore) restore.disabled = true;
      showVolResult('<div class="result-msg warn">目标挂载点已改变，请重新扫描后操作。</div>');persist();
    });}
    bind("volscan-scan", () => volscanDetect());
    bind("volscan-stopall", () => requestStopAll());
    bind("volscan-stopall-go", () => executeStopAll());
    bind("volscan-stopall-cancel", () => volscanDetect());
    bind("volscan-startlast", () => startLastStopped());
  }

  function showVolResult(html) {
    const el = document.getElementById("volscan-result");
    if (el) el.innerHTML = html;
  }

  // 关键服务继续显示占用，但从确认清单及最终请求中排除；后台独立校验。
  function buildStopAllList(d) {
    const list = [];
    // 只撤销扫描到的当前卷导出。
    const nfs = d.nfs || { exports: [], active: false };
    if ((nfs.exports || []).length) {
      list.push({ unit: "nfs:exports", kind: "NFS", label: "撤销此卷的 NFS 导出", count: nfs.exports.length });
    }
    (d.services || []).forEach((x) => {
      if (!x.protected && !volumeServiceProtection(x.unit)) list.push({ unit: x.unit, kind: "服务", label: x.unit, count: x.count });
    });
    return list;
  }
  // v2.01：确认条插在结果区顶部（占用清单已在下方日志框中，不再重复枚举）
  function requestStopAll() {
    const st = ensureState(sid());
    const scan=st.volscan.cache;
    if(st.volscan.busy || !scan || scan.complete===false || scan.mount!==getInputValue("volscan-mount",""))return;
    const list = buildStopAllList(scan);
    const el = document.getElementById("volscan-result");
    if (!el) return;
    const old = document.getElementById("volscan-stopall-banner");
    if (old) old.remove();
    if (!list.length) {
      const tip = document.createElement("div");
      tip.className = "result-msg ok";
      tip.textContent = "当前没有可停用的应用（Docker 容器不在此列，基础服务已排除）。";
      el.insertBefore(tip, el.firstChild);
      persist();
      return;
    }
    st.volscan.pending = list;
    const banner = document.createElement("div");
    banner.id = "volscan-stopall-banner";
    banner.className = "result-msg warn";
    banner.innerHTML = `目标 ${escapeHtml(meta(sid()).host || sid())} · ${escapeHtml(scan.mount)}。一键停用将停止 ${list.length} 项（已保护的关键服务继续运行，Docker 容器不处理）。` +
      ` <button class="btn btn-sm btn-primary" id="volscan-stopall-go">✅ 确认停用（${list.length} 项）</button>` +
      ` <button class="btn btn-sm" id="volscan-stopall-cancel">取消</button>`;
    el.insertBefore(banner, el.firstChild);
    persist();
    bindVolScanButtons();
  }
  function setStopAllBanner(html) {
    const b = document.getElementById("volscan-stopall-banner");
    if (b) b.innerHTML = html;
    persist();
  }
  async function executeStopAll() { return volumeBatch("stop"); }
  async function startLastStopped() { return volumeBatch("start"); }
  async function volumeBatch(action) {
    const st=ensureState(sid()), scan=st.volscan.cache;
    const allowed=new Set(buildStopAllList(scan||{}).map(x=>x.unit));
    const list=action==="stop" ? (st.volscan.pending||[]).filter(x=>allowed.has(x.unit)) : [...(st.volscan.stopped||[])].reverse();
    if(!list.length || !scan || scan.mount!==getInputValue('volscan-mount','') || (action==='stop' && scan.complete===false))return;
    const ctx=taskContext("volscan",scan?.mount||"原设备恢复清单",action==="stop"?"批量停用":"批量恢复");if(!ctx)return;
    const errors=[];let count=0;ctx.slot.pending=null;
    ctx.slot.stopped=ctx.slot.stopped||[];
    try{
      for(const [i,x] of list.entries()){
        if(!ctx.valid())break;
        ctx.result({ok:true,msg:`${action==="stop"?"停用":"恢复"} ${i+1}/${list.length}：${x.unit}`});
        try{
          const j=await (await fetch(ctx.url("/api/volume/service")+"&unit="+encodeURIComponent(x.unit)+"&action="+action+"&mount="+encodeURIComponent(scan?.mount||"")+"&scan_id="+encodeURIComponent(scan?.scan_id||""),{method:"POST"})).json();
          if(!ctx.valid())return;
          if(!j.ok)throw new Error(j.message||"操作失败");count++;
          if(action==="stop"&&j.data.changed!==false&&(x.kind==="服务"||x.kind==="NFS")&&!ctx.slot.stopped.some(y=>y.unit===x.unit))ctx.slot.stopped.push(j.data.recovery||x);
          if(action==="start")ctx.slot.stopped=ctx.slot.stopped.filter(y=>y.unit!==x.unit);
        }catch(e){errors.push(x.unit+"："+e.message);}
      }
      if(!ctx.valid())return;
      ctx.slot.summary=`${action==="stop"?"停用":"恢复"}完成：成功 ${count}/${list.length}。`+(errors.length?"失败项："+errors.join("；"):"");
      ctx.result({ok:!errors.length,msg:ctx.slot.summary});
      if(ctx.valid()){
        const j=await (await fetch(ctx.url("/api/volume/occupants")+"&mount="+encodeURIComponent(scan?.mount||"/volume1"))).json();
        if(j.ok && ctx.valid()){ctx.slot.cache=j.data;ctx.slot.stopped=volumeRecovery(j.data);ctx.slot.renderCached=!ctx.visible();ctx.ui(()=>{renderVolScan(j.data);logLine(ctx.slot.summary,errors.length?"err":"ok");});}
      }
    }catch(e){ctx.result({ok:false,msg:e.message});}
    finally{ctx.finish();}
  }

  function getInputValue(id, fallback) {
    const el = document.getElementById(id);
    return el ? el.value.trim() : fallback;
  }

  // =====================================================================
  // 模块 3：BTRFS 平衡（BTRFS Balance，v1.79 新增）
  //   扫描 /volume* btrfs 卷 → fi us 解析（Unallocated/Metadata 风险提示）→
  //   自定义 dusage 单次 / 渐进 10→N（relocate=0 自动 +10）→
  //   nohup 后台运行（关客户端不影响）+ 每 5 分钟轮询 btrfs balance status
  // =====================================================================
  const btrfsPollers = {}; // sid -> setInterval id

  function btrfsStopPoller(s,mount) {
    for(const key of Object.keys(btrfsPollers))if(key.startsWith(s+"|")&&(!mount||key===s+"|"+mount)){clearInterval(btrfsPollers[key]);delete btrfsPollers[key];}
  }

  // v1.81：底部统一进度框总览轮询（每 5 分钟，与单卷状态轮询独立）
  const btrfsOverviewPollers = {}; // sid -> setInterval id

  function btrfsStopOverviewPoller(s) {
    if (btrfsOverviewPollers[s]) { clearInterval(btrfsOverviewPollers[s]); delete btrfsOverviewPollers[s]; }
  }

  function btrfsStartOverviewPoller(s) {
    btrfsStopOverviewPoller(s);
    // v2.14: 20 秒轻量 watch（等效 watch -n 20）——只刷各卷 balance 进度百分比，
    // 不再做 df / btrfs fi us 等重探测
    btrfsOverviewPollers[s] = setInterval(() => {
      // 仅在 btrfs 模块视图时刷新（避免后台无谓抓取）
      if (sid() === s && ensureState(s).module === "btrfs") btrfsBalanceWatch(s);
      else btrfsStopOverviewPoller(s);
    }, 20 * 1000);
  }

  // v1.81：拉取每卷总览（健康度 + balance 进度），一次抓全
  async function btrfsOverview(s, manual) {
    const expected=stateBySid.get(s);
    if (!s) return;
    try {
      const r = await fetch("/api/btrfs/overview?sid=" + encodeURIComponent(s));
      const j = await r.json();
      if (!j.ok) throw new Error(j.message || "总览读取失败");
      if(stateBySid.get(s)!==expected)return;
      const st = expected;
      st.btrfs.overviewCache = j.data || {};
      if (s === sid() && st.module === "btrfs") {
        renderBtrfsOverview();
        if (manual) btrfsLog("总览已刷新。", "ok");
      }
    } catch (e) {
      if (manual && s === sid()) btrfsShowResult({ ok: false, msg: "总览读取失败：" + e.message });
    }
    persist();
  }

  // v1.81：健康徽标
  function btrfsHealthBadge(h) {
    if (h === "urgent") return '<span class="bf-badge urgent">🔴 紧急</span>';
    if (h === "advise") return '<span class="bf-badge advise">💡 建议平衡</span>';
    if(h!=="ok")return '<span class="bf-badge advise">❔ 未知</span>';
    return '<span class="bf-badge ok">✅ 正常</span>';
  }

  // v1.82：当前选中卷（状态优先，DOM 兜底）
  function btrfsMount() {
    const st = ensureState(sid());
    if (st && st.btrfs && st.btrfs.sel) return st.btrfs.sel;
    const el = document.getElementById("btrfs-mount");
    return el ? el.value : "";
  }

  // v1.81：渲染总览（左侧存储卷卡片列表 + 底部统一进度框）
  function renderBtrfsOverview() {
    const healthEl = document.getElementById("btrfs-health");
    const progEl = document.getElementById("btrfs-progress");
    if (!healthEl || !progEl) return;
    const st = ensureState(sid());
    const vols = (st.btrfs.overviewCache && st.btrfs.overviewCache.volumes) || [];
    if (!vols.length) {
      healthEl.innerHTML = '<div class="tool-empty-sm">暂无数据，点击上方「扫描存储卷」。</div>';
      progEl.innerHTML = '<div class="tool-empty-sm">暂无 balance 状态数据。</div>';
      return;
    }
    // 左侧卡片列表：存储空间 N + 健康徽标 + 关键数字；长设备名只进悬浮 title
    healthEl.innerHTML = vols.map((v) => {
      const sel = btrfsMount() === v.mount ? " sel" : "";
      const dataTxt = v.data ? `Data ${v.data.pct}%` : "Data —";
      const unTxt = v.unalloc_h ? `Unalloc ${v.unalloc_h}` : "";
      const msg = v.health && v.health !== "ok" ? `<div class="bf-vol-msg">${escapeHtml(v.health_msg || "")}</div>` : "";
      return `<div class="bf-vol-card${sel}" data-mount="${escapeHtml(v.mount)}"`
        + ` title="${escapeHtml(v.short || v.mount)} · ${escapeHtml(v.device || "")}">`
        + `<div class="bf-vol-head"><span class="bf-vol-name">存储空间 ${escapeHtml(v.num)}</span>${btrfsHealthBadge(v.health)}</div>`
        + `<div class="bf-vol-meta">${escapeHtml(dataTxt)}${unTxt ? " · " + escapeHtml(unTxt) : ""}</div>${msg}</div>`;
    }).join("");
    renderBtrfsProgress(vols);
    // 卡片点击 = 选中该卷 → 右侧操作面板联动（v1.82）
    healthEl.querySelectorAll(".bf-vol-card").forEach((card) => {
      if (card.dataset.bound) return;
      card.dataset.bound = "1";
      card.addEventListener("click", () => {
        const st2 = ensureState(sid());
        st2.btrfs.sel = card.dataset.mount;
        healthEl.querySelectorAll(".bf-vol-card").forEach((c) => c.classList.remove("sel"));
        card.classList.add("sel");
        renderBtrfsOps();
        persist();
      });
    });
  }

  // v2.14: 底部「Balance 进度」卡独立渲染（watch 只刷新这一块，不重绘健康卡）
  function renderBtrfsProgress(vols) {
    const progEl = document.getElementById("btrfs-progress");
    if (!progEl) return;
    if (!vols || !vols.length) {
      progEl.innerHTML = '<div class="tool-empty-sm">暂无 balance 状态数据。</div>';
      return;
    }
    progEl.innerHTML = vols.map((v) => {
      const b = v.balance || {};
      let inner;
      if (b.state === "running" || b.state === "active" || b.state === "paused") {
        const p = b.progress;
        const label = b.state === "paused" ? "已暂停" : "平衡中";
        inner = p
          ? `<div class="bf-prog-bar"><div class="bf-prog-fill" style="width:${p.pct}%"></div></div>`
            + `<div class="bf-prog-txt">${label} ${p.pct}%（${p.done} / 约 ${p.total} 块）</div>`
          : `<div class="bf-prog-txt">${label}…</div>`;
      } else if (b.state === "done") {
        inner = `<div class="bf-prog-txt ok">✅ 已完成：relocate ${b.relocated || 0} / ${b.chunks || 0} 块</div>`;
      } else if (b.state === "error" || b.state === "unknown") {
        inner = `<div class="bf-prog-txt err">⚠️ 异常结束：${escapeHtml(b.text || "详见日志区")}</div>`;
      } else {
        inner = '<div class="bf-prog-txt">无任务</div>';
      }
      return `<div class="bf-prog-row"><div class="bf-prog-name">存储空间 ${escapeHtml(v.num)}</div>${inner}</div>`;
    }).join("");
  }

  // v2.14: 20 秒轻量 watch——只拉各卷 balance 状态与百分比，合并进缓存后单刷进度卡
  async function btrfsBalanceWatch(s) {
    const expected=stateBySid.get(s);
    if (!s) return;
    try {
      const r = await fetch("/api/btrfs/balance/overview?sid=" + encodeURIComponent(s));
      const j = await r.json();
      if (!j.ok) return;
      if(stateBySid.get(s)!==expected)return;
      const st = expected;
      const cache = st.btrfs.overviewCache;
      if (!cache || !Array.isArray(cache.volumes)) return;
      (j.data.volumes || []).forEach((b) => {
        const v = cache.volumes.find((x) => x.mount === b.mount);
        if (!v) return;
        const old = v.balance || {};
        // 任务刚结束时 status 已查不到任务（none），保留最近一次「已完成」结论不被冲掉
        if (b.state === "none" && old.state === "done") return;
        v.balance = { state: b.state };
        if (b.progress) v.balance.progress = b.progress;
        if (b.text) v.balance.text = b.text;
      });
      if (s === sid() && st.module === "btrfs") renderBtrfsProgress(cache.volumes);
    } catch (e) { /* watch 静默失败，下个周期重试 */ }
  }

  // v1.82：右侧操作面板——选中卷后才出现 dusage 填写与操作按钮（图标 + hover 详情）
  function renderBtrfsOps() {
    const ops = document.getElementById("btrfs-ops");
    if (!ops) return;
    const st = ensureState(sid());
    const sel = st.btrfs.sel;
    if (!sel) {
      ops.innerHTML = '<div class="bf-ops-empty">选择存储卷卡片后，<br/>在此填写 dusage 并开始平衡。</div>';
      return;
    }
    const vols = (st.btrfs.overviewCache && st.btrfs.overviewCache.volumes) || [];
    const v = vols.find((x) => x.mount === sel);
    const nameHtml = v ? `存储空间 ${escapeHtml(v.num)} <span class="bf-vol-sub">(${escapeHtml(v.short || "")})</span>`
      : escapeHtml(sel);
    const usedHtml = v && v.used ? `<div class="bf-ops-meta">已用 ${escapeHtml(v.used)} / ${escapeHtml(v.size || "—")} · ${escapeHtml(v.use_pct || "")}</div>` : "";
    ops.innerHTML = `
      <div class="bf-sec-title">操作</div>
      <div class="bf-ops-vol">${nameHtml}</div>${usedHtml}
      <div class="bf-ops-row">
        <label>dusage</label>
        <input autocomplete="off" type="number" id="btrfs-dusage" value="${st.btrfs.dusageVal || 10}" min="1" max="100" />
        <label class="bf-ck"><input type="checkbox" id="btrfs-musage" />Metadata</label>
      </div>
      <div class="tool-actions bf-actions">
        <button class="btn btn-sm ibtn" id="btrfs-info-btn" title="btrfs fi usage 块使用详情">🔍</button>
        <button class="btn btn-sm btn-primary ibtn" id="btrfs-start" title="开始平衡（单次，当前 dusage）">⚖</button>
        <button class="btn btn-sm btn-primary ibtn" id="btrfs-prog" title="渐进平衡（区间步进）：设置区间与步长，逐轮跑到结束值">🚀</button>
        <button class="btn btn-sm ibtn" id="btrfs-status-btn" title="刷新 balance 状态">🔄</button>
        <button class="btn btn-sm btn-warn ibtn" id="btrfs-cancel" title="取消进行中的平衡">⏹</button>
        <button class="btn btn-sm btn-warn ibtn" id="btrfs-full" title="全量平衡 --full-balance（最后手段，耗时数小时）">⚠</button>
        <span class="ibtn-help" title="平衡只回收利用率低于 dusage 的数据块；按 SOP 从 10 起逐步加大。本轮后台运行；渐进后续轮次需保持客户端连接。">?</span>
      </div>`;
    rebind();
  }

  function btrfsLog(msg, cls) {
    // 轮询回调可能在其他模块视图触发，仅当正处于 btrfs 模块时才写日志区
    if (sid() && ensureState(sid()).module === "btrfs") logLine(msg, cls);
  }

  function btrfsShowResult(obj) {
    const st = ensureState(sid());
    if (st && st.btrfs) st.btrfs.lastResult = obj || null;
    const el = document.getElementById("btrfs-result");
    if (!el) return;
    const steps = (obj.steps || []).map((x) => "• " + escapeHtml(x)).join("<br/>");
    el.innerHTML = `<div class="result-msg ${obj.ok ? "ok" : "err"}">${escapeHtml(obj.msg || "")}</div>`
      + (steps ? `<div class="result-steps">${steps}</div>` : "");
    // v1.82：不再 scrollIntoView——结果区在页面下方，主动滚动会打断当前操作视图
  }

  async function btrfsDetect() {
    const s = sid();
    if (!s) {
      clearLog();
      logLine("请先在左侧选择一个已连接的会话。", "err");
      persist();
      return;
    }
    const probe = beginProbe(s, "btrfs");
    clearLog();
    clearBanner();
    logLine("正在扫描 /volume* 下的 BTRFS 挂载点…", "info");
    persist();
    try {
      const r = await fetch("/api/btrfs/scan?sid=" + encodeURIComponent(s));
      const j = await r.json();
      if (!j.ok) throw new Error(j.message || "扫描失败");
      if (!probe.apply("volCache", j.data || {})) return;
      renderBtrfs(j.data || {});
      const vols = (j.data && j.data.volumes) || [];
      logLine(vols.length ? `扫描完成，发现 ${vols.length} 个 BTRFS 存储卷。`
        : "扫描完成：/volume* 下未发现 BTRFS 文件系统。", vols.length ? "ok" : "warn");
    } catch (e) {
      if (!probe.fail()) return;
      const st = ensureState(s);
      if (st.btrfs.volCache) {
        renderBtrfs(st.btrfs.volCache);
        btrfsShowResult({ ok: false, msg: "扫描失败：" + e.message });
        setBanner("⚠ 连接异常：以下为最后一次数据，请重新连接会话");
      } else {
        setBanner("⚠ 连接异常：无法获取数据，请重新连接会话");
        logLine("扫描失败：" + e.message, "err");
      }
    }
    persist();
  }

  function btrfsInfoHtml(u) {
    const row = (k, v, cls) =>
      `<div class="bc-kv"><span class="k">${escapeHtml(k)}</span><span class="v ${cls || ""}">${escapeHtml(v)}</span></div>`;
    let html = `<div class="bc-dev-card"><div class="bc-dev-title">btrfs fi usage — ${escapeHtml(u.mount)}</div>`;
    if (u.data) {
      html += row("Data", `${u.data.used_h} / ${u.data.size_h}（${u.data.pct}%）`,
        u.data.pct < 90 ? "warn" : "ok");
    }
    if (u.metadata) {
      html += row("Metadata", `${u.metadata.used_h} / ${u.metadata.size_h}（${u.metadata.pct}%）`,
        u.metadata.pct > 80 ? "warn" : "ok");
    }
    html += row("Unallocated", u.unalloc_h || "—", "ok");
    (u.warnings || []).forEach((w) => {
      html += `<div class="tool-hint warn" style="display:block">${escapeHtml(w)}</div>`;
    });
    html += "</div>";
    return html;
  }

  function renderBtrfs(d) {
    const st = ensureState(sid());
    const infoHtml = st.btrfs.infoCache && st.btrfs.infoCache.mount ? btrfsInfoHtml(st.btrfs.infoCache) : "";
    // v1.82：左列 = 存储卷卡片列表（点击选中），右列 = 操作面板（选中后出现 dusage + 图标按钮）
    const html = `
      <div class="bf-layout">
        <div class="bf-left">
          <div class="bf-sec-title">存储卷</div>
          <div id="btrfs-health"></div>
        </div>
        <div class="bf-right" id="btrfs-ops"></div>
      </div>
      <div class="tool-info" id="btrfs-volume-info">${infoHtml}</div>
      <div class="tool-result" id="btrfs-result"></div>
      <div class="bf-prog-box">
        <div class="bf-prog-title">Balance 进度</div>
        <div id="btrfs-progress"></div>
      </div>
      <div class="tool-log-wrap"><div class="tool-log-title">日志</div><div class="tool-log-box" id="tool-log"></div></div>
      <div class="tool-foot-hint" id="btrfs-foot-hint"></div>`;
    body.innerHTML = html;
    rebind();
    const stB = ensureState(sid());
    if (stB && stB.btrfs && stB.btrfs.lastResult) btrfsShowResult(stB.btrfs.lastResult);
    // v1.81：先渲染缓存总览，再拉最新数据并挂 5 分钟轮询；操作面板按选中态联动
    renderBtrfsOps();
    renderBtrfsOverview();
    btrfsOverview(sid(), false);
    btrfsStartOverviewPoller(sid());
  }

  async function btrfsInfo() {
    const mount=btrfsMount(),ctx=taskContext("btrfs",mount,"读取空间用量");if(!ctx)return;
    try {
      const j=await (await fetch(ctx.url("/api/btrfs/info")+"&mount="+encodeURIComponent(mount))).json();
      if(!j.ok)throw new Error(j.message||"读取失败");
      ctx.slot.infoCache=j.data;
      ctx.ui(()=>{if(btrfsMount()===mount)document.getElementById("btrfs-volume-info").innerHTML=btrfsInfoHtml(j.data);});
      ctx.result({ok:true,msg:j.data.health==="unknown"?"部分字段未知，请核对原始用量。":(j.data.warnings?.length?"读取完成，请查看空间提示。":"读取完成。")});
    }catch(e){ctx.result({ok:false,msg:e.message});}finally{ctx.finish();}
  }
  async function btrfsStart(mode) {
    const mount=btrfsMount(),st=ensureState(sid());
    if(!mount){btrfsShowResult({ok:false,msg:"请先选择目标存储卷"});return;}
    if(mode==="progressive"){btrfsRenderProgPanel();persist();return;}
    if(st.btrfs.prog?.active){btrfsShowResult({ok:false,msg:"渐进链正在执行，请先停止自动步进"});return;}
    const dusage=Number(getInputValue("btrfs-dusage","10")),musage=!!document.getElementById("btrfs-musage")?.checked;
    if(!Number.isInteger(dusage)||dusage<0||dusage>100){btrfsShowResult({ok:false,msg:"dusage 须为 0–100 的整数"});return;}
    st.btrfs.dusageVal=dusage;
    await balanceStart(sid(),mount,dusage,musage,mode==="full",false);
  }
  async function balanceStart(s,mount,dusage,musage,full,progressive) {
    // Background rounds must not create a task on whichever NAS is currently selected.
    const st=stateBySid.get(s);if(!st)return;
    const token=st.token;
    if(st.btrfs.busy)return;
    st.btrfs.busy=true;
    const valid=()=>stateBySid.get(s)===st&&(meta(s).toolToken||"")===token;
    const visible=()=>valid()&&sid()===s&&st.module==="btrfs"&&st.btrfs.sel===mount;
    st.btrfs.task={id:crypto.randomUUID(),device:meta(s).host||s,target:mount,operation:progressive?"渐进平衡":"启动平衡",started:Date.now(),status:"正在提交"};
    if(visible())paintTask();
    const result=obj=>{if(!valid())return;st.btrfs.lastResult=obj;if(visible()){btrfsShowResult(obj);persist();}};
    try {
      const j=await (await fetch("/api/btrfs/balance/start?sid="+encodeURIComponent(s)+"&token="+encodeURIComponent(token)+"&mount="+encodeURIComponent(mount)+"&dusage="+dusage+(musage?"&musage=1":"")+(full?"&full=1":""),{method:"POST"})).json();
      if(!j.ok)throw new Error(j.message||"启动失败");
      if(!valid())return;
      st.btrfs.jobs=st.btrfs.jobs||{};st.btrfs.jobs[mount]=j.data.task_id;
      st.btrfs.task.status="NAS 本轮执行中";
      result({ok:true,msg:j.data.msg,steps:["任务日志："+(j.data.log||"—")]});
      if(visible())btrfsLog("balance 已启动："+j.data.msg,"ok");
      btrfsStartPoller(s,mount,progressive?20000:60000);
      btrfsOverview(s,false);
      setTimeout(()=>{if(valid())btrfsPollFor(s,mount,false);},3000);
    } catch(e) {
      if(st.btrfs.prog)st.btrfs.prog.active=null;
      st.btrfs.task.status="失败／待核实";
      result({ok:false,msg:e.message});
    } finally {st.btrfs.busy=false;if(visible()){paintTask();persist();}}
  }

  // v2.14: 渐进平衡内嵌配置面板（UI 内展开/收起，非弹窗）
  function btrfsRenderProgPanel() {
    const ops = document.getElementById("btrfs-ops");
    if (!ops) return;
    const old = document.getElementById("btrfs-prog-panel");
    if (old) { old.remove(); return; } // 再点一次 🚀 收起面板
    const st = ensureState(sid());
    const p = st.btrfs.prog;
    const vols = (st.btrfs.overviewCache && st.btrfs.overviewCache.volumes) || [];
    const v = vols.find((x) => x.mount === btrfsMount());
    const volName = v ? `存储空间 ${escapeHtml(v.num)}` : escapeHtml(btrfsMount());
    const div = document.createElement("div");
    div.className = "bf-prog-panel";
    div.id = "btrfs-prog-panel";
    if (p && p.active && typeof p.end === "number") {
      div.innerHTML = `
        <div class="bf-sec-title">渐进平衡（区间步进）</div>
        <div class="bf-prog-desc" style="color:#22c55e">渐进平衡进行中：当前 dusage=${p.cur}（区间 ${p.start}-${p.end}，步长 ${p.step}）</div>
        <div class="bf-prog-desc">每轮完成后自动 +${p.step}。关闭客户端或断线将停止后续步进，当前轮仍在 NAS 继续。</div>
        <div class="tool-actions"><button class="btn btn-sm btn-warn" id="btrfs-prog-stop">⏹ 停止自动步进</button></div>`;
    } else {
      div.innerHTML = `
        <div class="bf-sec-title">渐进平衡（区间步进）</div>
        <div class="bf-prog-grid">
          <div class="bf-prog-field">
            <div class="bf-prog-label">① 平衡区间（dusage）</div>
            <div class="bf-prog-ctl">
              <input autocomplete="off" type="number" id="btrfs-prog-start" value="${p && typeof p.start === "number" ? p.start : 0}" min="0" max="100" />
              <span>–</span>
              <input autocomplete="off" type="number" id="btrfs-prog-end" value="${p && typeof p.end === "number" ? p.end : (st.btrfs.dusageVal || 50)}" min="0" max="100" />
            </div>
          </div>
          <div class="bf-prog-field">
            <div class="bf-prog-label">② 步长（每轮完成后递增）</div>
            <div class="bf-prog-ctl">
              <input autocomplete="off" type="number" id="btrfs-prog-step" value="${p && typeof p.step === "number" ? p.step : 5}" min="1" max="100" />
              <label class="bf-ck"><input type="checkbox" id="btrfs-prog-musage" ${p && p.musage ? "checked" : ""} />Metadata</label>
            </div>
          </div>
        </div>
        <div class="bf-prog-desc">需保持客户端和 SSH 连接。重连后请先刷新并确认当前轮，手动重设剩余区间。每轮完成后 +步长（如区间 0-50、步长 5 → 依次跑 0 5 10 … 50），跑到结束值为止。</div>
        <div class="tool-actions"><button class="btn btn-sm btn-primary" id="btrfs-prog-go">🚀 开始渐进平衡</button></div>`;
    }
    ops.appendChild(div);
  }

  body.addEventListener("click", event => {
    if(event.target.closest("#btrfs-prog-go")) {
      const st2 = ensureState(sid());
      if(st2.btrfs.busy||st2.btrfs.prog?.active)return;
      const start = parseInt((document.getElementById("btrfs-prog-start") || {}).value, 10);
      const end = parseInt((document.getElementById("btrfs-prog-end") || {}).value, 10);
      const step = parseInt((document.getElementById("btrfs-prog-step") || {}).value, 10);
      const musage = !!(document.getElementById("btrfs-prog-musage") || {}).checked;
      const mount = btrfsMount();
      if (!(start >= 0 && start <= 100) || !(end >= 0 && end <= 100)) {
        btrfsShowResult({ ok: false, msg: "区间需在 0-100 之间" }); return;
      }
      if (!(step >= 1)) { btrfsShowResult({ ok: false, msg: "步长需 ≥ 1" }); return; }
      if (start > end) { btrfsShowResult({ ok: false, msg: "起始不能大于结束" }); return; }
      if (!mount) { btrfsShowResult({ ok: false, msg: "请先选择目标存储卷" }); return; }
      st2.btrfs.prog = { active: true, start, end, step, cur: start, mount, musage };
      persist();
      document.getElementById("btrfs-prog-panel")?.remove();
      btrfsShowResult({ ok: true, msg: `渐进平衡启动：区间 ${start}-${end}，步长 ${step}，从 dusage=${start} 开始` });
      btrfsLog(`【渐进平衡】启动：区间 ${start}-${end}，步长 ${step}，从 dusage=${start} 开始。`, "ok");
      btrfsProgStartRun(sid(), mount, start, musage);
    }
    if(event.target.closest("#btrfs-prog-stop")) {
      const st3 = ensureState(sid());
      if (st3.btrfs.prog) st3.btrfs.prog.active = null;
      btrfsShowResult({ ok: true, msg: "渐进链将在本轮结束后停止自动步进（当前 balance 不中断，可用 ⏹ 取消）。" });
      btrfsLog("【渐进平衡】已请求停止自动步进。", "warn");
      persist();
      btrfsRenderProgPanel(); // 重绘面板为配置态
    }
  });

  // v2.14: 渐进链单轮启动（绕过 dusage 输入框校验，允许 0 起步）
  async function btrfsProgStartRun(s, mount, dusage, musage) {
    return balanceStart(s,mount,dusage,musage,false,true);
  }

  async function btrfsFull() {
    const btn = document.getElementById("btrfs-full");
    if (!btn) return;
    // 二次确认（同 bcache 卸载的武装态模式，v1.82 图标按钮：换图标 + 换 title）
    const ARM_TITLE = "全量平衡 --full-balance（最后手段，耗时数小时）";
    if (btn.dataset.armed !== "1") {
      btn.dataset.armed = "1";
      btn.classList.add("btn-danger");
      btn.textContent = "❗";
      btn.title = "全量平衡非常耗时（可能数小时），再点一次确认";
      setTimeout(() => {
        if (btn.isConnected && btn.dataset.armed === "1") {
          btn.dataset.armed = "";
          btn.classList.remove("btn-danger");
          btn.textContent = "⚠";
          btn.title = ARM_TITLE;
        }
      }, 6000);
      return;
    }
    btn.dataset.armed = "";
    btn.classList.remove("btn-danger");
    btn.textContent = "⚠";
    btn.title = ARM_TITLE;
    btrfsStart("full");
  }

  function btrfsStatusResult(d) {
    if (d.state === "running" || d.state === "active" || d.state === "paused") {
      const p = d.progress;
      const label = d.state === "paused" ? "已暂停" : "运行中";
      return { ok: true,
        msg: p ? `balance ${label}：已平衡 ${p.done} / 约 ${p.total} 个数据块（进度 ${p.pct}%）`
               : `balance ${label}…`,
        steps: (d.text || "").split("\n").filter(Boolean) };
    }
    if (d.state === "done") {
      return { ok: true, msg: `✅ 已完成：relocate ${d.relocated} / ${d.chunks} 个数据块`,
        steps: ["btrfs balance status 已无任务，任务日志末行：", d.text] };
    }
    if (d.state === "error") {
      return { ok: false, msg: "balance 任务异常结束", steps: (d.text || "").split("\n") };
    }
    return { ok: true, msg: "当前没有进行中的 balance 任务（可能刚启动尚未注册，或此前任务已结束）" };
  }

  async function btrfsPollFor(s, mount, manual) {
    const expected=stateBySid.get(s);if(!expected)return;
    expected.btrfs.polling=expected.btrfs.polling||{};
    if(expected.btrfs.polling[mount])return;
    expected.btrfs.polling[mount]=true;
    const valid=()=>stateBySid.get(s)===expected&&(meta(s).toolToken||"")===expected.token;
    const ui = (fn) => { if(valid()&&s===sid()&&expected.module==="btrfs"&&expected.btrfs.sel===mount)fn(); };
    try {
      const r = await fetch("/api/btrfs/balance/status?sid=" + encodeURIComponent(s)
        + "&mount=" + encodeURIComponent(mount));
      const j = await r.json();
      if (!j.ok) throw new Error(j.message || "查询失败");
      const d = j.data || {};
      if(!valid())return;
      const st=expected;
      const expectedJob=st.btrfs.jobs?.[mount];
      if(expectedJob&&d.task_id&&expectedJob!==d.task_id)throw new Error("任务身份改变，停止自动步进");
      if (d.state === "done") {
        btrfsStopPoller(s,mount);
        const obj = btrfsStatusResult(d);
        // v2.14: 渐进链——区间步进，跑到结束值为止；不以 relocate 0 判断停止
        if (st.btrfs.prog && st.btrfs.prog.mount===mount && st.btrfs.prog.active && typeof st.btrfs.prog.end === "number") {
          const p = st.btrfs.prog;
          const relocated = d.relocated || 0;
          if (p.cur < p.end) {
            const prev = p.cur;
            const next = Math.min(prev + p.step, p.end);
            p.cur = next;
            ui(() => btrfsShowResult({ ok: true,
              msg: `渐进平衡进行中：dusage=${prev} 轮完成（relocate ${relocated} 块），步进到 ${next}`
                + `（区间 ${p.start}-${p.end}，步长 ${p.step}）` }));
            ui(() => btrfsLog(`【渐进平衡】dusage=${prev} 轮完成，步进到 ${next}。`, "info"));
            persist();
            btrfsProgStartRun(s, mount, next, p.musage);
          } else {
            p.active = null;
            ui(() => btrfsShowResult({ ok: true,
              msg: `✅ 渐进平衡完成：区间 ${p.start}-${p.end} 已全部跑完（末轮 dusage=${p.cur}，relocate ${relocated} 块）`,
              steps: ["建议：点「🔍」复查 Data 分配是否回落。"] }));
            ui(() => btrfsLog(`【渐进平衡】完成：区间 ${p.start}-${p.end} 已全部跑完。`, "ok"));
          }
        } else {
          ui(() => btrfsShowResult(obj));
          ui(() => btrfsLog("balance 已完成。", "ok"));
        }
      } else if (d.state === "error") {
        btrfsStopPoller(s,mount);
        if (st.btrfs.prog) st.btrfs.prog.active = null;
        ui(() => btrfsShowResult(btrfsStatusResult(d)));
        ui(() => btrfsLog("balance 异常结束，详见结果区。", "err"));
      } else {
        // running / paused / none：不中断轮询
        const obj = btrfsStatusResult(d);
        ui(() => btrfsShowResult(obj));
        if (d.state === "running") ui(() => btrfsLog("【状态】" + obj.msg, "info"));
      }
      // v1.81：单卷状态变化后同步底部进度框
      if (s === sid() && ensureState(s).module === "btrfs") btrfsOverview(s, false);
    } catch (e) {
      btrfsStopPoller(s,mount);
      if(expected.btrfs.prog)expected.btrfs.prog.active=null;
      expected.btrfs.lastResult={ok:false,msg:"状态查询失败，自动步进已停止："+e.message};
      ui(()=>btrfsShowResult(expected.btrfs.lastResult));
      if (manual) {
        const uiErr = (s === sid());
        if (uiErr) btrfsShowResult({ ok: false, msg: "状态查询失败：" + e.message });
      }
    } finally {expected.btrfs.polling[mount]=false;}
    if(valid()&&s===sid())persist();
  }

  function btrfsPoll(manual) {
    const s = sid();
    const mount = btrfsMount();
    if (!s || !mount) return;
    btrfsPollFor(s, mount, manual);
  }

  function btrfsStartPoller(s, mount, interval) {
    btrfsStopPoller(s,mount);
    // v2.14: 渐进链传 20s（单轮低 dusage 可能很快跑完，快速衔接下一轮）；单次/全量默认 5 分钟
    btrfsPollers[s+"|"+mount] = setInterval(() => btrfsPollFor(s, mount, false), interval || 5 * 60 * 1000);
  }

  async function btrfsCancel() {
    const mount=btrfsMount(),ctx=taskContext("btrfs",mount,"取消平衡");if(!ctx)return;
    // Cancel automatic continuation before waiting for the remote cancel command.
    if(ctx.slot.prog)ctx.slot.prog.active=null;
    try{
      const j=await (await fetch(ctx.url("/api/btrfs/balance/cancel")+"&mount="+encodeURIComponent(mount),{method:"POST"})).json();
      if(!j.ok)throw new Error(j.message||"取消失败");
      ctx.result({ok:true,msg:j.data.msg});btrfsStopPoller(ctx.s,mount);
      if(ctx.valid())btrfsOverview(ctx.s,false);
    }catch(e){ctx.result({ok:false,msg:e.message});}finally{ctx.finish();}
  }

  // =====================================================================
  // 事件绑定
  // =====================================================================
  function rebind() {
    // ---- 快照模块 ----
    document.getElementById("snap-confirm")?.parentElement?.remove();
    bindVgChange();
    const create = document.getElementById("snap-create");
    if (create && !create.dataset.bound) {
      create.dataset.bound = "1";
      create.addEventListener("click", () => createSnapshot());
    }
    document.querySelectorAll("[data-action='snap-delete']").forEach((btn) => {
      if (!btn.dataset.bound) {
        btn.dataset.bound = "1";
        btn.addEventListener("click", () => deleteSnapshot(btn.dataset.vg, btn.dataset.snap));
      }
    });
    document.querySelectorAll("[data-action='snap-restore']").forEach((btn) => {
      if (!btn.dataset.bound) {
        btn.dataset.bound = "1";
        btn.addEventListener("click", () => restoreSnapshot(btn.dataset.vg, btn.dataset.snap));
      }
    });
    // ---- BTRFS 平衡模块（v1.79） ----
    const btrfsBtn = (id, fn) => {
      const el = document.getElementById(id);
      if (el && !el.dataset.bound) {
        el.dataset.bound = "1";
        el.addEventListener("click", fn);
      }
    };
    btrfsBtn("btrfs-info-btn", () => btrfsInfo());
    btrfsBtn("btrfs-start", () => btrfsStart("manual"));
    btrfsBtn("btrfs-prog", () => btrfsStart("progressive"));
    btrfsBtn("btrfs-status-btn", () => { btrfsPoll(true); btrfsOverview(sid(), true); }); // v1.81：同时刷新总览
    btrfsBtn("btrfs-cancel", () => btrfsCancel());
    btrfsBtn("btrfs-full", () => btrfsFull());
    btrfsBtn("btdu-install", btduInstall);
    const btduMount = document.getElementById('btdu-mount');
    if (btduMount) btduMount.onchange = () => { updateBtduSelection(); persist(); };
    btrfsBtn("btdu-copy", async () => {
      const s = sid(), st = ensureState(s), command = btduCommand();
      if (!command) return;
      const visible = () => stateBySid.get(s) === st && sid() === s && st.module === 'btdu' && (meta(s).toolToken || '') === st.token;
      try {
        if (!await Status.copyText(command)) throw new Error('复制失败，请重试');
        if (visible()) Status.toast('复制成功', '', 'ok', 3000, {compact:true});
      } catch (e) { if (visible()) Status.toast('复制失败', e.message, 'err', 4000); }
    });
    // v1.82：dusage 填写值实时记住，操作面板重绘（切换选中卷）后回填
    const dusageInput = document.getElementById("btrfs-dusage");
    if (dusageInput && !dusageInput.dataset.bound) {
      dusageInput.dataset.bound = "1";
      dusageInput.addEventListener("change", () => {
        const v = parseInt(dusageInput.value, 10);
        if (v >= 1 && v <= 100) ensureState(sid()).btrfs.dusageVal = v;
      });
    }
    // ---- 卷占用扫描模块（v2.00：统一走 bindVolScanButtons） ----
    bindVolScanButtons();
    paintTask();
  }

  // 头部「返回模块列表」按钮（静态 DOM，绑定一次即可）
  if (headBack && !headBack.dataset.bound) {
    headBack.dataset.bound = "1";
    headBack.addEventListener("click", () => renderModuleList(sid()));
  }

  const recoveryStates = new Map(Object.entries({
    online: ['good', '✓', '正常'], clean: ['good', '✓', '无需回写'],
    eligible: ['attention', '!', '待回写'], starting: ['active', '…', '准备中'],
    flushing: ['active', '↻', '回写中'], mounted: ['good', '✓', '已挂载'],
    unmounted: ['neutral', '−', '已卸载'], removing: ['attention', '…', '删除中'],
    manual_mount: ['attention', '!', '待手动挂载'], done: ['good', '✓', '已恢复'], blocked: ['error', '!', '任务已停止'],
    abnormal: ['error', '!', '状态异常'], scanning: ['active', '↻', '扫描中'],
    empty: ['neutral', '−', '无缓存卷'], failed: ['error', '!', '请求失败'],
  }));

  function recoveryHeading(name, state) {
    const [tone, icon, label] = recoveryStates.get(state) || recoveryStates.get('abnormal');
    return `<div class="rc-heading"><h3>${escapeHtml(name)}</h3><span role="status" class="rc-badge rc-${tone}"><i aria-hidden="true">${icon}</i>${label}</span></div>`;
  }

  function recoveryMetrics(label, dirty, device) {
    if (!label && !device) return '';
    const parts = /^(\d+(?:\.\d+)?)([kKMGTPE]?)$/.exec(dirty || '');
    const value = parts ? `${parts[1]} <small>${parts[2] || 'B'}</small>` : '—';
    return `<div class="rc-metrics">${label ? `<div><span>${label}</span><strong>${value}</strong></div>` : ''}
      ${device ? `<div><span>当前设备</span><code>${escapeHtml(device)}</code></div>` : ''}</div>`;
  }

  function recoveryDetails(record, slot) {
    const fields = [['配置来源', record.device_only ? '现场 LVM 与 bcache 超级块' : record.from_backup ? '已用现场设备核对数据库备份' : ''], ['逻辑卷', record.name], ['缓存头卷', record.header], ['缓存数据卷', record.cache],
      ['原始数据卷', record.origin]].filter(([, value]) => value);
    if (!fields.length) return '';
    const key = record.id || record.cache || record.header || record.name;
    return `<details class="rc-details" data-rc-key="${escapeHtml(key)}" ${slot.openDetails.has(key) ? 'open' : ''}>
      <summary><span class="rc-closed-label">设备详情</span><span class="rc-open-label">收起详情</span></summary><dl>${fields.map(([label,value]) => `<div><dt>${label}</dt><dd><code>${escapeHtml(value)}</code></dd></div>`).join('')}</dl></details>`;
  }

  const recoveryModes = new Map([['writeback','读写缓存'],['writethrough','只读缓存'],['writearound','写绕过缓存'],['none','无缓存模式']]);
  function recoveryCard(record, state, content, slot) {
    const mode = recoveryModes.get(record.mode) || '';
    return `<section class="rc-card" data-rc-state="${escapeHtml(state)}">
      ${recoveryHeading((record.private_target ? record.name : record.target) || record.name || '待核对存储空间', state)}${content}
      <footer class="rc-foot"><span title="${escapeHtml(record.mode)}">${mode}</span>${recoveryDetails(record, slot)}</footer></section>`;
  }

  function recoveryItemCard(item, slot) {
    const eligible = item.status === 'eligible' && item.ready === true && item.id && item.revision;
    let state = item.status, content = '';
    if (state === 'online') {
      content = recoveryMetrics('当前脏数据', item.dirty, item.device);
    } else if (state === 'clean') {
      content = '<p class="rc-note">当前缓存无脏数据，无需回写</p>';
    } else if (eligible) {
      content = `<div class="rc-actions"><button type="button" class="btn btn-sm" data-bc="start" data-key="${escapeHtml(item.id)}" ${slot.busy?'disabled':''}>开始回写</button></div>`;
    } else {
      state = 'abnormal';
      content = `<p role="alert" class="rc-alert">${escapeHtml(item.error || '缓存状态未确认，请重新扫描。')}</p>`;
    }
    if (eligible && item.private_target) content += '<p class="rc-note">原挂载点未知，恢复后需手动挂载原卷。</p>';
    return recoveryCard(item, state, content, slot);
  }

  const recoveryCatalogQuery = `sqlite3 -readonly -header -column /etc/nas_storage/storage_db.db "SELECT 'cache_volume' AS source, vg_name, lv_name, lv_uuid AS uuid FROM cache_volume UNION ALL SELECT 'cache_pool', vg_name, NULL, vg_uuid FROM cache_pool ORDER BY vg_name, source;"`;

  function recoveryJobCard(job, slot) {
    const key = escapeHtml(job.id), ready = job.stage === 'unmounted' && job.can_delete === true && !slot.busy && !slot.error && !slot.pollErrors.has(job.id);
    const parts = [];
    if (job.stage === 'flushing') {
      const progress = Number.isFinite(job.progress) ? Math.max(0, Math.min(99, job.progress)) : null;
      parts.push(recoveryMetrics('剩余脏数据', job.dirty, job.device));
      parts.push(`<div class="rc-progress"><progress aria-label="回写进度" max="100" ${progress === null ? '' : `value="${progress}"`}></progress>${progress === null ? '' : `<span>${progress}%</span>`}</div>`);
    }
    if (job.writeback_verified === true && !job.manual_mount) parts.push('<p class="rc-note">缓存数据已回写完成，无需回写</p>');
    if (job.stage === 'done') {
      if (job.manual_mount) {
        parts.unshift('<div class="rc-readonly rc-manual-mount" role="status"><strong>原卷未自动挂载</strong><span>原挂载点未知，请手动选择挂载点。</span></div>');
      } else {
        parts.unshift(`<div class="rc-readonly"><strong>✓ 原卷已只读挂载</strong><code>${escapeHtml(job.mount)}</code></div>`);
      }
      if (job.cleanup_note) parts.push(`<p class="rc-note">${escapeHtml(job.cleanup_note)}</p>`);
      parts.push(`<p class="rc-note">${job.manual_mount ? '回写已完成，请检查数据库中是否有缓存残留。' : '存储已恢复，请检查数据库中是否有缓存残留。'}</p>
        <div class="rc-actions"><button type="button" class="btn btn-sm" data-rc-copy>复制查询命令</button></div>`);
    }
    if (job.stage === 'mounted') {
      parts.push(`<div class="rc-location"><span>验证数据卷只读挂载位置</span><code>${escapeHtml(job.mount)}</code></div>
        <div class="rc-actions"><button type="button" class="btn btn-sm" data-bc="unmount" data-key="${key}" ${slot.busy?'disabled':''}>卸载验证数据卷</button></div>`);
    }
    if (job.stage === 'unmounted') parts.push('<p class="rc-note">验证数据卷已卸载，请确认数据核对结果。</p>');
    const error = slot.unmountErrors.get(job.id) || slot.pollErrors.get(job.id) || job.error;
    if (error || job.stage === 'blocked') parts.push(`<p role="alert" class="rc-alert">${escapeHtml(error || '请核对设备状态。')}</p>`);
    if (['flushing','mounted','unmounted'].includes(job.stage)) {
      const reason = job.stage === 'mounted' ? '请先卸载验证数据卷，再勾选。'
        : job.stage === 'flushing' ? '请等待回写完成，核对数据并卸载验证数据卷。' : '等待确认验证数据卷可安全移除。';
      parts.push(`<div class="rc-actions rc-delete"><label><input type="checkbox" data-bc-check="${key}" ${ready && slot.checked?.[job.id]?'checked':''} ${ready?'':`disabled aria-describedby="rc-lock-${key}"`}>已核对数据无误</label>
        <button type="button" class="btn btn-sm" data-bc="delete" data-key="${key}" ${ready && slot.checked?.[job.id]?'':'disabled'}>删除 bcache</button>
        ${ready ? '' : `<span class="rc-locked" id="rc-lock-${key}"><b>已锁定</b>${reason}</span>`}</div>`);
    }
    const state = job.stage === 'done' && job.manual_mount ? 'manual_mount' : job.stage;
    return recoveryCard(job, state || 'abnormal', parts.join(''), slot);
  }

  function paintRecovery(slot) {
    const groups = new Map();
    function add(record, card) {
      const pool = record.pool_name || '';
      if (!groups.has(pool)) groups.set(pool, {count: 0, cards: []});
      const group = groups.get(pool);
      group.count = Math.max(group.count, Number(record.pool_volumes) || 0);
      group.cards.push([`card:${record.id || record.cache || record.header || record.name}`, card]);
    }
    for (const item of slot.items || []) add(item, recoveryItemCard(item, slot));
    for (const job of slot.jobs || []) add(job, recoveryJobCard(job, slot));
    const rows = [];
    if (slot.error || !slot.loaded || !groups.size) {
      const state = slot.error ? 'failed' : slot.loaded ? 'empty' : 'scanning';
      const message = slot.error || (slot.loaded ? '未找到可恢复的 bcache 缓存卷。' : '正在读取缓存卷。');
      rows.push(['notice', `<section class="rc-card">${recoveryHeading(slot.error && groups.size ? '请求结果' : '缓存扫描', state)}<p class="${slot.error?'rc-alert':'rc-note'}" ${slot.error?'role="alert"':''}>${escapeHtml(message)}</p></section>`]);
    }
    for (const [pool, group] of groups) {
      if (pool) {
        const short = /(?:^|_)(pool\d+)(?:_bcache)?$/i.exec(pool)?.[1] || pool;
        rows.push([`pool:${pool}`, `<div class="rc-pool" title="${escapeHtml(pool)}"><strong>缓存池 ${escapeHtml(short)}</strong>${group.count ? `<span>${group.count} 个存储空间</span>` : ''}</div>`]);
      }
      rows.push(...group.cards);
    }
    let stack = body.firstElementChild;
    if (!stack?.classList.contains('rc-stack') || stack !== slot.stack) {
      stack = document.createElement('div');
      stack.className = 'rc-stack';
      body.replaceChildren(stack);
      slot.stack = stack;
      slot.views = new Map();
    }
    const next = new Map();
    let cursor = stack.firstElementChild;
    for (const [key, html] of rows) {
      // Opening details is a local DOM change, not a remote state update.
      const signature = html.replace(/(data-rc-key="[^"]*" )open>/, '$1>');
      let view = slot.views.get(key);
      if (view?.signature !== signature) {
        const template = document.createElement('template');
        template.innerHTML = html;
        const node = template.content.firstElementChild;
        if (view?.node === cursor && cursor) cursor = cursor.nextElementSibling;
        view?.node.remove();
        view = {node, signature};
      }
      if (view.node !== cursor) stack.insertBefore(view.node, cursor);
      cursor = view.node.nextElementSibling;
      next.set(key, view);
    }
    for (const [key, view] of slot.views) if (!next.has(key)) view.node.remove();
    slot.views = next;
  }

  body.addEventListener('click', event => {
    const summary = event.target.closest('details[data-rc-key] > summary');
    if (!summary || !body.contains(summary) || renderedModule !== 'recovery') return;
    event.preventDefault();
    const details = summary.parentElement;
    const open = stateBySid.get(renderedSid)?.recovery.openDetails;
    details.open = !details.open;
    if (details.open) open?.add(details.dataset.rcKey); else open?.delete(details.dataset.rcKey);
  });

  async function recoveryRequest(s, action='scan', id='') {
    if (!s) return;
    const st=ensureState(s), slot=st.recovery;
    if (slot.busy) return;
    const background = action === 'status';
    if (background && slot.poll) return;
    const visible=()=>stateBySid.get(s)===st && sid()===s && st.module==='recovery';
    const verified=slot.checked?.[id]===true;
    if (action==='delete' && !verified) return;
    if (action==='start' && !slot.items?.some(i=>i.id===id && i.ready===true && i.status==='eligible' && i.revision)) return;
    slot.poll?.abort();
    const poll = background ? new AbortController() : null;
    slot.poll = poll;
    if (action==='scan') { slot.items=[]; slot.loaded=false; slot.error=''; }
    slot.busy = !background;
    clearTimeout(slot.timer);
    if (!background && visible()) paintRecovery(slot);
    try {
      const r=await fetch('/api/bcache/recovery?sid='+encodeURIComponent(s),{method:'POST',signal:poll?.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({action,id,verified,revision:slot.items?.find(i=>i.id===id)?.revision})});
      const j=await r.json();
      if (poll?.signal.aborted) return;
      if(!j.ok) throw Error(j.message||'操作未获确认');
      if (!background) slot.error='';
      slot.pollErrors.delete(id);
      if (action === 'unmount' || (background && j.data.stage !== 'mounted')) slot.unmountErrors.delete(id);
      if (action === 'scan') {slot.pollErrors.clear(); slot.unmountErrors.clear();}
      if (j.data.stage && (j.data.stage !== 'unmounted' || j.data.can_delete !== true)) delete slot.checked[id];
      if(action==='scan') { slot.items=j.data.items; slot.jobs=j.data.jobs; slot.loaded=true; }
      else {
        slot.items = (slot.items || []).filter(item => item.id !== id);
        const jobs = slot.jobs || [];
        slot.jobs = jobs.some(job => job.id === id) ? jobs.map(job => job.id === id ? j.data : job) : [...jobs, j.data];
      }
      if(action==='delete') delete slot.checked[id];
    } catch(e) {
      if (poll?.signal.aborted) return;
      const message = e.message || String(e);
      if (background) {slot.pollErrors.set(id, message); delete slot.checked[id];}
      else if (action === 'unmount') slot.unmountErrors.set(id, message);
      else slot.error = message;
      if(action==='scan') slot.loaded=true;
      if(action==='start') {
        const item=slot.items?.find(i=>i.id===id);
        if(item) {item.ready=false; item.status='abnormal'; item.error=slot.error; slot.error='';}
      }
    }
    finally {
      if (!poll?.signal.aborted) {
        slot.busy=false;
        slot.poll=null;
      }
      if(!poll?.signal.aborted && visible()) {
        paintRecovery(slot);
        const active=(slot.jobs||[]).filter(j=>['starting','flushing','mounted','unmounted','removing'].includes(j.stage));
        if(active.length) {slot.index=(slot.index||0)%active.length; const target=active[slot.index++].id; slot.timer=setTimeout(()=>{if(visible()) recoveryRequest(s,'status',target);},3000);}
      }
    }
  }
  body.addEventListener('change', e=>{
    const key=e.target.dataset.bcCheck;
    if (e.target.disabled) return;
    if(!key || !sid()) return;
    const slot=ensureState(sid()).recovery;
    slot.checked[key]=e.target.checked; paintRecovery(slot);
  });
  body.addEventListener('click', async e=>{
    if (e.target.closest('[data-rc-copy]')) {
      const s = sid(), st = stateBySid.get(s), token = st?.token;
      if (!st || st.module !== 'recovery') return;
      const copied = await Status.copyText(recoveryCatalogQuery);
      if (stateBySid.get(s) === st && sid() === s && st.module === 'recovery' && (meta(s).toolToken || '') === token)
        Status.toast(copied ? '复制成功' : '复制失败，请重试', '', copied ? 'ok' : 'err', 2400, {compact:true});
      return;
    }
    const btn=e.target.closest('[data-bc]');
    if(!btn || btn.disabled || !sid()) return;
    recoveryRequest(sid(),btn.dataset.bc,btn.dataset.key);
  });
  return { detect, renderForm, show, drop, pause, onReconnect, renderModuleList };
})();
