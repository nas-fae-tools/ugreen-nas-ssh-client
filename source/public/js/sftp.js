/* SFTP 文件传输面板 */
const SFTP = (() => {
  const states = new Map();
  let active = null, picker = null;
  const info = sid => window.__toolSessionInfo?.(sid) || {};
  const valid = s => !!s && states.get(s.sid) === s && (info(s.sid).toolToken || '') === s.token;
  const visible = s => valid(s) && active === s;
  const params = (s, extra = {}) => new URLSearchParams({sid:s.sid, token:s.token, ...extra});
  const locationOf = s => ({path:s.path, shell:s.shell ? '1' : '0'});
  const fullPath = (s, name) => s.path.replace(/\/$/, '') + '/' + name;
  const current = s => visible(s) && !s.loading && s.ready;

  const listEl = document.getElementById("sftp-list");
  const pathEl = document.getElementById("sftp-path");
  const footEl = document.getElementById("sftp-foot");
  const shellViewCheck = document.getElementById("sftp-shell-view");

  // 拖拽上传：监听 dragenter/dragover/dragleave/drop
  ["dragenter", "dragover", "dragleave", "drop"].forEach((name) => {
    listEl.addEventListener(name, (e) => { e.preventDefault(); e.stopPropagation(); });
  });
  listEl.addEventListener("dragenter", () => listEl.classList.add("drag-over"));
  listEl.addEventListener("dragover", () => listEl.classList.add("drag-over"));
  listEl.addEventListener("dragleave", (e) => {
    if (!listEl.contains(e.relatedTarget)) listEl.classList.remove("drag-over");
  });
  listEl.addEventListener("drop", (e) => {
    listEl.classList.remove("drag-over");
    if (!current(active)) { Status.toast('提示', '请先打开可用目录', 'info'); return; }
    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;
    if (files.length > 1) {
      Status.toast("提示", "暂不支持多文件同时拖拽上传，将上传第一个文件", "info");
    }
    SFTP.upload(files[0]);
  });

  function fmtSize(n) {
    if (n == null) return "-";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
    return (n / 1024 / 1024 / 1024).toFixed(2) + " GB";
  }
  function fmtTime(t) {
    if (!t) return "-";
    const d = new Date(t * 1000);
    return d.toLocaleString();
  }

  async function api(url, options = {}) {
    const r = await fetch(url, options);
    const text = await r.text();
    let j;
    try { j = JSON.parse(text); } catch { throw new Error(text || '连接已中断'); }
    if (!j.ok) throw new Error(j.message || '操作失败');
    return j.data;
  }

  function paintProgress() {
    const job = active?.job?.cancelled ? null : active?.job;
    document.getElementById('sftp-progress').hidden = !job;
    if (!job) return;
    document.getElementById('sp-name').textContent = '上传中… ' + job.file.name;
    const pct = job.file.size ? Math.min(99,Math.floor(job.written * 100 / job.file.size)) : 0;
    document.getElementById('sp-fill').style.width = pct + '%';
    document.getElementById('sp-info').textContent = job.written === job.file.size ? '正在确认…' : pct + '%';
    document.getElementById('sp-cancel').onclick = job.cancel;
  }

  function paint() {
    const s = active;
    pathEl.value = s?.requested || s?.path || '';
    shellViewCheck.checked = !!(s?.requestedShell ?? s?.shell);
    footEl.textContent = s?.message || '';
    for (const id of ['sftp-mkdir','sftp-up','sftp-down']) document.getElementById(id).disabled = !current(s);
    paintProgress();
    render();
  }

  async function load(path, shell = active?.shell, s = active) {
    if (!valid(s)) return;
    path ||= s.path;
    const sequence = ++s.sequence;
    s.request?.abort();
    const controller = s.request = new AbortController();
    const latest = () => valid(s) && sequence === s.sequence;
    s.loading = true; s.requested = path; s.requestedShell = shell; s.message = '加载中…';
    if (visible(s)) paint();
    try {
      for (let attempt = 0; attempt < 2; ++attempt) {
        try {
          const data = await api('/api/sftp/list?' + params(s,{path,shell:shell?'1':'0'}), {signal:controller.signal});
          if (!latest()) return;
          if (path !== s.path || shell !== s.shell || !data.items.some(it=>it.name===s.selected)) s.selected = null;
          Object.assign(s,{path,shell,items:data.items,ready:true,message:`${data.items.length} 项${shell?'（终端视图）':''}`});
          if (visible(s) && !shell && path === '/' && !s.hinted && s.items.length &&
              !s.items.some(it=>['bin','etc','usr','lib','dev','proc','sys','tmp','var','root','sbin'].includes(it.name))) {
            s.hinted = true;
            Status.toast('目录视图不一致？','SFTP 看到的 / 与终端不同，可尝试开启「终端视图」','info');
          }
          break;
        } catch (e) {
          if (!latest()) return;
          const unavailable = shell ? /需要密码/.test(e.message) : /SFTP 未就绪|SFTP 子系统|未提供 SFTP/.test(e.message);
          if (attempt || !unavailable) throw e;
          shell = !shell;
          if (visible(s)) Status.toast('切换文件视图',shell?'SFTP 不可用，尝试终端视图':'终端视图需要密码，尝试普通 SFTP','info');
        }
      }
    } catch (e) {
      if (!latest()) return;
      s.message = '加载失败：' + e.message;
      if (visible(s)) Status.toast('SFTP 错误',e.message,'err');
    } finally {
      if (latest()) {
        Object.assign(s,{loading:false,requested:null,requestedShell:null,request:null});
        if (visible(s)) paint();
      }
    }
  }

  function render() {
    const s = active;
    if (!s) {
      listEl.innerHTML = '<div class="sftp-empty">请先在左侧选择一个已连接的会话。</div>';
      return;
    }
    if (!s.ready || (s.loading && (s.requested !== s.path || s.requestedShell !== s.shell))) {
      listEl.textContent = s.loading ? '加载中…' : s.message;
      return;
    }
    if (!s.items.length) {
      listEl.innerHTML = '<div class="sftp-empty">空目录</div>';
      return;
    }
    listEl.innerHTML = "";
    s.items.forEach((it) => {
      const row = document.createElement("div");
      row.className = "sftp-row" + (it.is_dir ? " dir" : " file");
      row.dataset.name = it.name;
      row.classList.toggle('selected',s.selected===it.name);
      row.innerHTML =
        `<span class="ic">${it.is_dir ? "📁" : "📄"}</span>` +
        `<span class="nm"></span>` +
        `<span class="sz">${it.is_dir ? "—" : fmtSize(it.size)}</span>` +
        `<span class="mt">${fmtTime(it.mtime)}</span>`;
      row.querySelector(".nm").textContent = it.name;
      row.addEventListener("click", () => {
        if (!current(s)) return;
        document.querySelectorAll(".sftp-row.selected").forEach((e) => e.classList.remove("selected"));
        row.classList.add("selected");
        s.selected = it.name;
      });
      row.addEventListener("dblclick", () => {
        if (current(s) && it.is_dir) load(fullPath(s,it.name));
      });
      // 文件支持拖拽下载：WebView2 不支持把文件原生拖出到 Windows 资源管理器，
      // 因此统一改为「拖出文件行 → 释放时弹出另存为对话框」下载该文件。
      if (!it.is_dir) {
        row.draggable = true;
        row.title = "拖动文件即可下载（弹出保存对话框选择本地位置）";
        row.addEventListener("dragstart", (e) => {
          if (!current(s)) { e.preventDefault(); return; }
          s.selected = it.name;
          try {
            e.dataTransfer.setData("text/plain", it.name);
          } catch (e) {}
          e.dataTransfer.effectAllowed = "copy";
        });
        row.addEventListener("dragend", () => {
          // 从文件行拖出即视为「想下载」，直接弹出保存对话框
          if (current(s) && s.selected === it.name) SFTP.download();
        });
      }
      listEl.appendChild(row);
    });
  }

  function drop(sid) {
    const s = states.get(sid);
    if (!s) return;
    states.delete(sid);
    s.request?.abort();
    s.job?.cancel();
    if (active === s) setSid(null);
  }

  function setSid(sid) {
    active = states.get(sid) || null;
    paint();
  }

  function open(sid, opts) {
    const token = info(sid).toolToken || '';
    if (states.get(sid)?.token !== token) drop(sid);
    if (!states.has(sid)) states.set(sid,{sid,token,path:'/',items:[],shell:opts?.defaultShellView !== false,sequence:0});
    active = states.get(sid);
    load(active.path);
  }

  async function stopSftp() {
    const s = active;
    if (!valid(s) || s.stopping) return;
    s.stopping = true;
    footEl.textContent = 'SFTP 停止中…';
    try {
      await api(`/api/sessions/${encodeURIComponent(s.sid)}/sftp-stop?${params(s)}`,{method:'POST'});
      if (!valid(s)) return;
      const show = visible(s);
      drop(s.sid);
      window.dispatchEvent(new CustomEvent('sftpstopped',{detail:{sid:s.sid,token:s.token}}));
      if (show) Status.toast('SFTP 已停止','终端连接保持，可随时重新连接','ok');
    } catch(e) { notify(s,'SFTP 停止失败',e.message,'err'); }
    finally { s.stopping = false; }
  }

  function notify(s,title,message,kind) {
    if (!valid(s)) return;
    s.message = message;
    if (visible(s)) { footEl.textContent = message; Status.toast(title,message,kind); }
  }
  function refresh() { if (active) load(active.path); }
  function updir() { if (active && active.path !== '/') load(active.path.replace(/\/?[^/]+\/?$/, '') || '/'); }
  function goto() { if (active) load(pathEl.value.trim() || '/'); }
  function setShellView(on) { if (active) load(active.path, !!on); }

  async function mkdir() {
    const s = active;
    if (!current(s)) return;
    const name = prompt('新建文件夹名称：');
    if (!name || !current(s)) return;
    const target = {...locationOf(s),path:fullPath(s,name)};
    try {
      await api('/api/sftp/mkdir?' + params(s,target),{method:'POST'});
      notify(s,'成功','已创建 ' + target.path,'ok');
      if (valid(s) && !s.loading) load(s.path,s.shell,s);
    } catch(e) { notify(s,'创建失败',e.message,'err'); }
  }

  function pickFile() {
    if (!current(active)) return;
    picker = {s:active,sequence:active.sequence};
    document.getElementById('sftp-file').click();
  }
  function picked(file) {
    const owner = picker; picker = null;
    if (owner && current(owner.s) && owner.s.sequence === owner.sequence) upload(file);
  }

  async function upload(file) {
    const s = active;
    if (!file || !current(s)) return;
    if (s.job) return Status.toast('上传中','请等待当前文件上传完成','info');
    if (file.size > 256 * 1024 * 1024) return notify(s,'文件过大','暂不支持单次上传超过 256 MB 的文件','err');
    const target = {...locationOf(s),path:fullPath(s,file.name)};
    const job = s.job = {file, written:0, sequence:s.sequence, controller:new AbortController()};
    const url = part => '/api/sftp/upload' + part + '?' + params(s,{...target,upload_id:job.id || ''});
    const cancelRemote = () => api(url('/cancel'),{method:'POST'}).catch(()=>{});
    job.cancel = () => {
      if (job.cancelled || s.job !== job) return;
      job.cancelled = true;
      job.controller.abort();
      if (job.id) cancelRemote();
      notify(s,'已取消','已取消上传：' + file.name,'info');
      if (visible(s)) document.getElementById('sftp-progress').hidden = true;
    };
    const poll = async () => {
      if (job.cancelled || s.job !== job || !valid(s)) return;
      try {
        const data = await api(url('/progress'),{signal:job.controller.signal});
        job.written = data.written;
        if (visible(s) && s.job === job && !job.cancelled) paintProgress();
      } catch { /* Completion and cancellation also retire the progress record. */ }
      if (s.job === job && !job.cancelled) job.timer = setTimeout(poll,600);
    };
    paintProgress();
    try {
      const creation = new AbortController();
      const timeout = setTimeout(() => creation.abort(), 15000);
      const begin = await api('/api/sftp/upload/begin?' + params(s),{method:'POST',signal:creation.signal})
        .finally(() => clearTimeout(timeout));
      job.id = begin.upload_id;
      if (!job.id) throw new Error('无法创建上传任务');
      if (job.cancelled || !current(s) || s.sequence !== job.sequence) { cancelRemote(); return; }
      job.timer = setTimeout(poll,750);
      // A File is streamed by the browser without allocating a second full-size array.
      const data = await api(url(''),{method:'POST',body:file,signal:job.controller.signal,
        headers:{'Content-Type':'application/octet-stream'}});
      if (job.cancelled || data.cancelled || !valid(s)) return;
      notify(s,'上传成功',data.renamed ? `同名文件已存在，实际保存为 ${data.saved_as}` : '已上传 ' + file.name,'ok');
      if (!s.loading) load(s.path,s.shell,s);
    } catch(e) {
      if (!job.cancelled) {
        if (job.id) cancelRemote();
        notify(s,'上传失败','上传失败：' + e.message,'err');
      }
    } finally {
      clearTimeout(job.timer);
      if (s.job === job) s.job = null;
      if (visible(s)) paintProgress();
    }
  }

  async function download() {
    const s = active;
    if (!current(s)) return;
    const it = s.items.find(x=>x.name===s.selected);
    if (!it || it.is_dir) return Status.toast('提示','请先选中要下载的文件','info');
    const sequence = s.sequence;
    const target = {sid:s.sid, token:s.token, ...locationOf(s), path:fullPath(s,it.name)};
    try {
      const local = await window.pywebview?.api?.pick_save_path?.(it.name);
      if (!current(s) || sequence !== s.sequence) return;
      if (!local) { if (visible(s)) footEl.textContent = '下载已取消'; return; }
      if (visible(s)) footEl.textContent = '下载中… ' + it.name;
      const data = await api('/api/sftp/download-to',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...target,local_path:local})});
      notify(s,'下载成功','已下载到 ' + data.path,'ok');
    } catch(e) { notify(s,'下载失败','下载失败：' + e.message,'err'); }
  }

  return {open, setSid, drop, refresh, updir, goto, mkdir, pickFile, picked, upload, download, setShellView, stopSftp};
})();

document.getElementById("sftp-refresh").addEventListener("click", () => SFTP.refresh());
document.getElementById("sftp-stop").addEventListener("click", () => SFTP.stopSftp());
document.getElementById("sftp-updir").addEventListener("click", () => SFTP.updir());
document.getElementById("sftp-goto").addEventListener("click", () => SFTP.goto());
document.getElementById("sftp-mkdir").addEventListener("click", () => SFTP.mkdir());
document.getElementById("sftp-up").addEventListener("click", () => SFTP.pickFile());
document.getElementById("sftp-down").addEventListener("click", () => SFTP.download());
document.getElementById("sftp-file").addEventListener("change", (e) => {
  const f = e.target.files[0];
  SFTP.picked(f);
  e.target.value = "";
});
const shellViewCheckEl = document.getElementById("sftp-shell-view");
if (shellViewCheckEl) {
  shellViewCheckEl.addEventListener("change", (e) => {
    SFTP.setShellView(e.target.checked);
  });
}

