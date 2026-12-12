'use strict';
// Execute the shipped frontend and xterm in Chromium. Only NAS HTTP/WebSocket and
// the native window bridge are fixtures; no production functions or timers change.
// node tests/focus_workspace_ui.cjs --output-dir <scratch directory>
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { values: args } = parseArgs({ options: {
  'output-dir': { type: 'string' }, 'public-root': { type: 'string' },
  'scenario': { type: 'string' },
  'playwright-module': { type: 'string' }, 'browser-executable': { type: 'string' },
  'app-version': { type: 'string' }, 'update-version': { type: 'string' },
  'device-scale-factor': { type: 'string' },
} });
const root = path.resolve(args['public-root'] || path.join(__dirname, '../source/public'));
const output = path.resolve(args['output-dir'] || process.env.REGRESSION_OUTPUT_DIR ||
  fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-focus-workspace-')));
const origin = 'http://127.0.0.1:18765';
const appVersion = args['app-version'] || '2.16';
const updateVersion = args['update-version'] || '2.17';
const clone = value => JSON.parse(JSON.stringify(value));
function loadPlaywright() {
  const candidates = [args['playwright-module'], process.env.PLAYWRIGHT_MODULE, 'playwright',
    path.resolve(path.dirname(process.execPath), '../node_modules/playwright'),
    path.resolve(path.dirname(process.execPath), '../../workspace/node_modules/playwright')].filter(Boolean);
  for (const candidate of candidates) {
    try { return require(candidate); }
    catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
  }
  throw new Error('Playwright unavailable; set PLAYWRIGHT_MODULE or NODE_PATH to an existing installation');
}
const { chromium } = loadPlaywright();
const initialSaved = [
  { name: '工作 NAS', host: '192.0.2.22', port: 22, username: 'root', autoSudo: false },
  { name: '备份 NAS', host: '192.0.2.38', port: 22, username: 'root', autoSudo: false },
];
const initialSessions = initialSaved.map((value, index) => ({ ...value,
  sid: index ? 'fixture-b' : 'fixture-a', status: 'connected', sftpAvailable: true, sftpAuto: true,
}));
const deviceFor = sid => ({ sn: `UI-${sid}`, model: sid === 'fixture-b' ? 'DXP6800 Pro' : 'DXP8800 Plus',
  name: sid === 'fixture-b' ? '备份 NAS' : '工作 NAS', uname: 'Linux 6.1.0', fw_version: '1.20.0',
  cpu_model: 'Intel Core i5', cpu_cores: 10, cpu_threads: 12, cpu_usage: 12,
  ups_available: true, ups_connected: false, mem_used: 4.2 * 1024 ** 3, mem_total: 15.4 * 1024 ** 3,
  disk_storage_mounts: [{ mount: '/volume1', fstype: 'ext4', used: 6.8 * 1024 ** 4, total: 10.9 * 1024 ** 4 }],
  disk_system_mounts: [] });
const entriesFor = pathname => pathname === '/' ? [
  { name: 'volume1', is_dir: true, size: 0, mtime: 1793210000 },
  { name: 'readme.txt', is_dir: false, size: 1024, mtime: 1793210000 },
] : pathname === '/volume1' ? [
  { name: 'docker', is_dir: true, size: 0, mtime: 1793210000 },
  { name: 'backup.log', is_dir: false, size: 2048, mtime: 1793210000 },
] : [{ name: 'compose.yml', is_dir: false, size: 3072, mtime: 1793210000 }];
const report = { startedAt: new Date().toISOString(),
  scope: 'Actual public HTML, CSS, application modules and xterm from publicRoot; isolated NAS/native fixtures; no real NAS access',
  publicRoot: root, nodeVersion: process.version,
  versionFixture: { app: appVersion, update: updateVersion },
  scenarios: [], failures: [] };
let browser;

async function fixture(options = {}) {
  const evidence = { requests: [], sockets: [], inputs: [], resizes: [], pageErrors: [], violations: [], downloads: 0 };
  const terminalSockets = new Map();
  const saved = clone(options.savedRecords || (options.empty ? [] : initialSaved));
  const sessions = clone(options.empty ? [] : initialSessions);
  if (options.manySessions) {
    sessions[0].name = '生产环境与备份同步专用连接（用于检查长名称显示和切换）';
    for (let index = 0; index < 8; index++) sessions.push({ ...initialSessions[1], sid: 'fixture-extra-' + index,
      name: '额外终端会话 ' + (index + 1) });
  }
  const settings = { ui_pct: { sidebar: 18, sftp: options.previewDefaults ? 26 : 24, font: 108 }, confirm_delete: true,
    sftp_auto_connect: true, auto_update_check: true };
  let nextSession = 1;
  let failConnect = false;
  let deviceOverrides = {};
  let uploadNumber = 0;
  const heldUploads = [];
  const heldDevice = [];
  let holdDevice = false;
  const update = { state: options.updateAvailable ? 'available' : 'idle', busy: false,
    available: !!options.updateAvailable, current: appVersion, version: options.updateAvailable ? updateVersion : '',
    auto_check_enabled: true, startup_check: 'done', token: 'ui-fixture-only', source: 'isolated fixture',
    message: options.updateAvailable ? '发现新版本' : '已经是最新版本',
    notes: options.updateAvailable ? '工作台界面测试说明' : '', blockers: [], progress: 0 };
  const context = await browser.newContext({ viewport: { width: 1400, height: 816 }, locale: 'zh-CN',
    deviceScaleFactor: Number(args['device-scale-factor'] || 1),
    offline: true, serviceWorkers: 'block', acceptDownloads: false });
  const page = await context.newPage();
  if (options.legacyRenderer) await context.addInitScript(() => {
    Object.defineProperty(document, 'documentMode', { value: 11 });
  });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => evidence.pageErrors.push(error.stack || error.message));
  page.on('download', async download => { evidence.downloads++; await download.cancel(); });
  await context.addInitScript(() => {
    window.__uiBridgeCalls = [];
    window.__uiCloseRequest = 0;
    window.__holdCloseConfirmation = false;
    window.__closeConfirmationResponse = { ok: true };
    window.__closeCancellationResponse = { ok: true };
    const record = (method, value) => { window.__uiBridgeCalls.push({ method, value }); return true; };
    window.pywebview = { api: {
      set_theme: async value => record('set_theme', value),
      save_ui_state: async value => record('save_ui_state', value),
      pick_save_path: async value => { record('pick_save_path', value); return ''; },
      confirm_update: async value => { record('confirm_update', value); return false; },
      window_minimize: async () => record('window_minimize'),
      window_toggle_maximize: async () => record('window_toggle_maximize'),
      window_close: async () => {
        record('window_close');
        window.__uiClosePayload = { count: 2, token: 'ui-close-fixture-' + ++window.__uiCloseRequest };
        return window.AppCloseConfirmation.show(window.__uiClosePayload);
      },
      confirm_window_close: async token => {
        record('confirm_window_close', token);
        if (window.__holdCloseConfirmation) await new Promise(resolve => { window.__releaseCloseConfirmation = resolve; });
        return window.__closeConfirmationResponse;
      },
      cancel_window_close: async token => { record('cancel_window_close', token); return window.__closeCancellationResponse; },
      window_start_drag: async () => record('window_start_drag'),
      window_start_resize: async value => record('window_start_resize', value),
    } };
  });
  await context.routeWebSocket('**/*', socket => {
    const url = new URL(socket.url());
    if (url.hostname !== '127.0.0.1' || url.pathname !== '/ws/terminal') {
      evidence.violations.push('Unexpected WebSocket: ' + url.href); socket.close(); return;
    }
    const sid = url.searchParams.get('sid');
    terminalSockets.set(sid, socket);
    evidence.sockets.push({ sid });
    let greeted = false;
    socket.onMessage(message => {
      const data = typeof message === 'string' ? message : message.toString();
      if (!greeted) {
        greeted = true;
        const hostname = sid === 'fixture-b' ? 'backup-nas' : 'work-nas';
        socket.send(Buffer.from(`\r\nroot@${hostname}:~# hostname\r\n${hostname}\r\n\r\n` +
          `root@${hostname}:~# df -h /volume1\r\nFilesystem      Size   Used  Avail  Use%  Mounted on\r\n` +
          `/dev/md0         11T   6.8T   4.2T   62%  /volume1\r\n\r\nroot@${hostname}:~# `));
      }
      try {
        const resize = JSON.parse(data);
        if (resize.type === 'resize') { evidence.resizes.push({ sid, cols: resize.cols, rows: resize.rows }); return; }
      } catch (_) {}
      evidence.inputs.push({ sid, data });
      if (options.terminalEcho) options.terminalEcho(socket, data);
      else socket.send(Buffer.from(data));
    });
  });
  const key = conn => `${conn.host}:${conn.port}:${conn.username}`;
  const releaseUploads = async () => { await Promise.all(heldUploads.splice(0).map(release => release())); };
  const releaseDevice = async () => { await Promise.all(heldDevice.splice(0).map(release => release())); };
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const body = request.postData();
    const entry = { method, path: url.pathname, query: Object.fromEntries(url.searchParams) };
    if (url.pathname.startsWith('/api/update/')) entry.updateToken = request.headers()['x-update-token'];
    if (body && request.headers()['content-type']?.includes('application/json')) entry.body = JSON.parse(body);
    evidence.requests.push(entry);
    if (url.origin !== origin) {
      evidence.violations.push('External request: ' + method + ' ' + url.href);
      return route.abort('blockedbyclient');
    }
    const fulfill = data => route.fulfill({ json: { ok: true, data } });
    if (url.pathname.startsWith('/api/')) {
      switch (method + ' ' + url.pathname) {
        case 'GET /api/health': return fulfill({ status: 'ok' });
        case 'GET /api/decoder/status': return fulfill({state:'idle', authenticated:false, window_open:false, message:'请先登录内部系统。'});
        case 'GET /api/version': return fulfill({ short: 'v' + appVersion, full: appVersion });
        case 'GET /api/saved': return fulfill(clone(saved));
        case 'GET /api/sessions': return fulfill(clone(sessions));
        case 'GET /api/update/status': return fulfill(clone(update));
        case 'POST /api/update/check': return fulfill(clone(update));
        case 'GET /api/device/info': {
          const data = { ...deviceFor(url.searchParams.get('sid')), ...deviceOverrides };
          if (!holdDevice) return fulfill(data);
          return new Promise(resolve => heldDevice.push(async () => {
            try { await fulfill(data); } catch (_) { /* Aborted refresh is expected. */ }
            resolve();
          }));
        }
        case 'GET /api/sftp/list': return fulfill({ path: url.searchParams.get('path'), items: entriesFor(url.searchParams.get('path')) });
        case 'GET /api/services': return fulfill({ services: [], notes: [] });
        case 'GET /api/smart': return fulfill({ disks: [], notes: ['隔离测试没有真实磁盘'] });
        // v2.22: 会话记录列表（tab 打开时轮询），隔离环境返回空集
        case 'GET /api/termsnap/list': return fulfill({ hosts: [], stats: { total: 0, segments: 0, hosts: 0, cap: 10737418240 }, enabled: true });
        case 'GET /api/termsnap/config': return fulfill({ enabled: true, exclude_ips: [], cap_gb: 10 });
        case 'POST /api/probe': return fulfill({ reachable: true });
        case 'POST /api/saved': {
          const conn = clone(entry.body.conn);
          const oldIndex = saved.findIndex(value => key(value) === (entry.body.oldKey || key(conn)));
          if (oldIndex >= 0) saved.splice(oldIndex, 1, conn); else saved.push(conn);
          return fulfill({ count: saved.length, conns: clone(saved) });
        }
        case 'PUT /api/saved/rename': {
          const conn = saved.find(value => key(value) === key(entry.body));
          assert.ok(conn, 'Rename must address an existing saved connection');
          conn.name = entry.body.name; return fulfill(clone(conn));
        }
        case 'PUT /api/saved': {
          assert.ok(Array.isArray(entry.body.conns), 'Reordering must persist the full saved connection list');
          saved.splice(0, saved.length, ...clone(entry.body.conns));
          return fulfill(clone(saved));
        }
        case 'DELETE /api/saved': {
          const index = saved.findIndex(value => key(value) === key(entry.body));
          if (index >= 0) saved.splice(index, 1); return fulfill({});
        }
        case 'POST /api/sessions': {
          if (failConnect) { const message = failConnect; failConnect = false; return route.fulfill({ json: { ok: false, message } }); }
          const session = { ...entry.body, sid: 'fixture-new-' + nextSession++,
            name: entry.body.name || `${entry.body.username}@${entry.body.host}`, port: Number(entry.body.port),
            status: 'connected', lightMode: !!entry.body.light, sftpAvailable: !entry.body.light, sftpAuto: true };
          sessions.push(session); return fulfill(clone(session));
        }
        case 'POST /api/sftp/mkdir': return fulfill({});
        case 'POST /api/sftp/upload/begin': return fulfill({ upload_id: 'fixture-upload-' + ++uploadNumber });
        case 'GET /api/sftp/upload/progress': return fulfill({ written: 6 });
        case 'POST /api/sftp/upload':
          return new Promise(resolve => heldUploads.push(async () => {
            try { await fulfill({ cancelled: true }); } catch (_) { /* XHR abort is expected. */ }
            resolve();
          }));
        case 'POST /api/sftp/upload/cancel': await releaseUploads(); return fulfill({ cancelled: true });
      }
      const sessionRoute = url.pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(stop|reconnect|sftp-enable|sftp-stop|conn-info|edit-info))?$/);
      if (sessionRoute) {
        const session = sessions.find(value => value.sid === decodeURIComponent(sessionRoute[1]));
        assert.ok(session, 'Session action must address an existing session');
        if (method === 'GET' && sessionRoute[2] === 'conn-info') return fulfill(clone(session));
        if (method === 'DELETE' && !sessionRoute[2]) { sessions.splice(sessions.indexOf(session), 1); return fulfill({}); }
        if (method === 'POST' && sessionRoute[2]) {
          if (sessionRoute[2] === 'edit-info') Object.assign(session, entry.body);
          if (sessionRoute[2] === 'stop') session.status = 'closed';
          if (sessionRoute[2] === 'reconnect') session.status = 'connected';
          if (sessionRoute[2] === 'sftp-enable') session.sftpAvailable = true;
          if (sessionRoute[2] === 'sftp-stop') session.sftpAvailable = false;
          return fulfill(clone(session));
        }
      }
      evidence.violations.push('Unexpected API: ' + method + ' ' + url.pathname);
      return route.fulfill({ status: 500, json: { ok: false, message: 'Unimplemented UI fixture endpoint' } });
    }
    if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204, body: '' });
    const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.replace(/^\/static\//, ''));
    const filename = path.resolve(root, relative);
    if (!filename.startsWith(root + path.sep) || !fs.existsSync(filename) || !fs.statSync(filename).isFile()) {
      evidence.violations.push('Missing asset: ' + relative); return route.abort('blockedbyclient');
    }
    let content = fs.readFileSync(filename);
    if (relative === 'css/style.css' && options.legacyCss) {
      // 模拟旧 WebView2 不支持混色/容器查询，实际应用与颜色回退代码均不替换。
      content = Buffer.from(content.toString('utf8')
        .replaceAll('@supports (color: color-mix(in srgb, red, blue))', '@supports (color: unsupported-color)')
        .replace(/@container\s*\([^)]*\)/g, '@media not all'));
    }
    if (relative === 'index.html') content = Buffer.from(content.toString('utf8').replace('__THEME__', 'dark')
      .replace('__SETTINGS__', JSON.stringify(settings).replaceAll('&', '&amp;').replaceAll('"', '&quot;')));
    return route.fulfill({ body: content, contentType: { '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' }[path.extname(filename)] || 'application/octet-stream' });
  });
  await page.goto(origin + '/', { waitUntil: 'load' });
  if (!options.empty && !options.legacyRenderer) await page.locator('.saved-item').first().waitFor();
  await page.waitForFunction(() => document.getElementById('theme-select')?.dataset.bound === '1');
  return { page, context, evidence, saved, sessions, update,
    failNextConnect: (message = 'Permission denied') => { failConnect = message; },
    setDevice: values => { deviceOverrides = values; },
    holdDevice: value => { holdDevice = value; }, releaseDevice,
    writeTerminal: (sid, data) => terminalSockets.get(sid).send(Buffer.from(data)),
    bridges: () => page.evaluate(() => window.__uiBridgeCalls),
    close: async () => { await releaseUploads(); await releaseDevice(); await context.close(); } };
}

const waitUntil = async (predicate, message) => {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
  assert.fail(message);
};
const visible = async (page, selector) => page.locator(selector).waitFor({ state: 'visible' });
const hidden = async (page, selector) => page.locator(selector).waitFor({ state: 'hidden' });
const selectSession = async (page, sid = 'fixture-a') => {
  await page.locator(`.session-item[data-sid="${sid}"] .name`).click();
  await page.waitForFunction(value => window.__currentSid === value, sid);
  await page.locator('#term-host .xterm:visible').waitFor();
};
const sessionTab = async (page, sid) => {
  await page.locator(`#tabs .tab[data-sid="${sid}"]`).click();
  await page.waitForFunction(value => window.__currentSid === value, sid);
};
const readSizes = page => page.evaluate(() => ({
  sidebar: document.getElementById('sidebar').getBoundingClientRect().width,
  details: document.getElementById('sftp-pane').getBoundingClientRect().width,
  font: getComputedStyle(Array.from(document.querySelectorAll('#term-host .xterm-rows'))
    .find(el => el.offsetWidth)).fontSize,
}));
const settledScreenshot = async (page, filename) => {
  await page.waitForFunction(() => !document.querySelector('#toasts .toast'), null, { timeout: 22000 });
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity)
    .map(animation => animation.finished.catch(() => {}))));
  await page.screenshot({ path: path.join(output, filename) });
};
const resizePane = async (page, selector, delta) => {
  const box = await page.locator(selector).boundingBox();
  assert.ok(box, 'Resize handle must be visible');
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.mouse.move(x + delta, y, { steps: 8 }); await page.mouse.up();
};
const terminalCols = (evidence, sid = 'fixture-a') => evidence.resizes.filter(value => value.sid === sid).at(-1)?.cols;
const scrollbackHeight = page => page.locator('#term-host .xterm-viewport:visible').evaluate(el => el.scrollHeight);

async function checkToolbarLayout(page) {
  const result = await page.evaluate(() => {
    const ids = ['btn-new', 'btn-toggle-sidebar', 'btn-services', 'btn-smart', 'theme-select', 'btn-settings', 'btn-toggle-details'];
    const controls = ids.map(id => {
      const element = document.getElementById(id), rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return { id, x: rect.x, y: rect.y, width: rect.width, height: rect.height,
        right: rect.right, bottom: rect.bottom, reachable: hit === element || element.contains(hit),
        inToolbar: !!element.closest('.topbar') };
    });
    return { controls, width: innerWidth, height: innerHeight, overflow: document.documentElement.scrollWidth > innerWidth + 1 };
  });
  assert.equal(result.overflow, false, 'Toolbar and workspace must fit the viewport');
  for (const control of result.controls) {
    assert.equal(control.inToolbar, true, `${control.id} must be in the top toolbar`);
    assert.ok(control.width > 0 && control.height > 0 && control.x >= 0 && control.y >= 0 &&
      control.right <= result.width + 1 && control.bottom <= result.height, `${control.id} must remain fully on screen`);
    assert.equal(control.reachable, true, `${control.id} must not be covered by another element`);
  }
  for (let index = 0; index < result.controls.length; index++) {
    for (const other of result.controls.slice(index + 1)) {
      const control = result.controls[index];
      const width = Math.min(control.right, other.right) - Math.max(control.x, other.x);
      const height = Math.min(control.bottom, other.bottom) - Math.max(control.y, other.y);
      assert.ok(width <= 1 || height <= 1, `${control.id} and ${other.id} must not overlap`);
    }
  }
  assert.ok(result.controls.find(value => value.id === 'btn-new').x < 40, 'New connection must stay at the upper left');
  assert.ok(result.controls.find(value => value.id === 'btn-settings').right > result.width - 100,
    'The single settings icon must stay at the upper right');
}

async function checkDownloadStyles(page, state) {
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity)
    .map(animation => animation.finished.catch(() => {}))));
  const actual = await page.locator('#update-download').evaluate(button => {
    const rules = Array.from(document.styleSheets).flatMap(sheet => Array.from(sheet.cssRules));
    const selectors = [];
    const walk = list => list.forEach(rule => {
      if (rule.selectorText?.includes('.focus-workspace') && button.matches(rule.selectorText)) selectors.push(rule.selectorText);
      if (rule.cssRules) walk(Array.from(rule.cssRules));
    });
    walk(rules);
    const style = getComputedStyle(button);
    return { selectors, background: style.backgroundColor, color: style.color, outline: style.outlineColor, outlineWidth: style.outlineWidth };
  });
  assert.deepEqual(actual.selectors, [], `Focus workspace rules must not match update download in ${state} state`);
  assert.equal(actual.background, state === 'disabled' ? 'rgb(100, 116, 139)' : state === 'hover' ? 'rgb(29, 78, 216)' : 'rgb(37, 99, 235)');
  assert.equal(actual.color, 'rgb(255, 255, 255)');
  if (state === 'focus') { assert.equal(actual.outline, 'rgb(147, 197, 253)'); assert.equal(actual.outlineWidth, '3px'); }
}

async function run(name, callback, options) {
  if (args.scenario && name !== args.scenario) return;
  const scenario = { name, passed: false };
  report.scenarios.push(scenario);
  let f;
  try {
    f = await fixture(options);
    await callback(f, scenario);
    assert.deepEqual(f.evidence.pageErrors, [], 'No uncaught frontend errors');
    assert.deepEqual(f.evidence.violations, [], 'Only known loopback fixtures may be requested');
    assert.equal(f.evidence.downloads, 0, 'No actual file or update download should start');
    scenario.passed = true;
  } catch (error) {
    scenario.error = error.stack || error.message;
    report.failures.push(name + ': ' + error.message);
    if (f) await f.page.screenshot({ path: path.join(output, name + '-failure.png'), fullPage: true }).catch(() => {});
  } finally {
    if (f) {
      scenario.evidence = f.evidence;
      scenario.bridges = await f.bridges().catch(() => []);
      await f.close();
    }
    console.log(`${scenario.passed ? 'PASS' : 'FAIL'} ${name}${scenario.error ? ': ' + scenario.error.split('\n')[0] : ''}`);
  }
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const executablePath = args['browser-executable'] || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  browser = await chromium.launch({ headless: true,
    ...(executablePath ? { executablePath } : !fs.existsSync(chromium.executablePath()) && process.platform === 'win32' ? { channel: 'msedge' } : {}),
    proxy: { server: 'http://127.0.0.1:9', bypass: '<-loopback>' },
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run',
      '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  report.browserVersion = browser.version();
  try {
    await run('legacy-renderer-recovery', async ({ page }) => {
      await visible(page, '#runtime-compat');
      await hidden(page, '.topbar');
      assert.match(await page.locator('#runtime-compat').innerText(), /WebView2/);
      assert.equal(await page.locator('#runtime-compat a').getAttribute('href'),
        'https://developer.microsoft.com/microsoft-edge/webview2/');
      await page.screenshot({ path: path.join(output, 'runtime-recovery.png') });
    }, { legacyRenderer: true });
    await run('legacy-css-theme-fallback', async ({ page }, scenario) => {
      await hidden(page, '#runtime-compat');
      await selectSession(page);
      const themes = await page.locator('#theme-select option').evaluateAll(options => options.map(o => o.value));
      for (const theme of themes) {
        await page.selectOption('#theme-select', theme);
        await page.waitForFunction(value => document.documentElement.dataset.theme === value, theme);
        await page.evaluate(() => {
          getComputedStyle(document.body).color;
          return Promise.all(document.getAnimations()
            .filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity)
            .map(animation => animation.finished.catch(() => {})));
        });
        const styles = await page.evaluate(() => {
          const sidebar = getComputedStyle(document.getElementById('sidebar'));
          const action = getComputedStyle(document.querySelector('.session-actions button'));
          const probe = document.createElement('span'); probe.style.backgroundColor = 'var(--panel)';
          document.body.append(probe); const panel = getComputedStyle(probe).backgroundColor; probe.remove();
          return { sidebar: sidebar.backgroundColor, panel,
            actionBackground: action.backgroundColor, border: action.borderTopWidth,
            width: action.width, height: action.height, font: getComputedStyle(document.querySelector('.session-item .name')).fontSize };
        });
        assert.notEqual(styles.sidebar, 'rgba(0, 0, 0, 0)', `${theme}: sidebar must remain opaque`);
        assert.notEqual(styles.actionBackground, 'rgba(0, 0, 0, 0)', `${theme}: action background must remain opaque`);
        assert.equal(styles.sidebar, styles.panel, `${theme}: fallback follows the actual skin panel color`);
        assert.equal(styles.actionBackground, styles.panel, `${theme}: action follows the actual skin panel color`);
        assert.equal(styles.border, '1px');
        assert.equal(styles.width, '28px'); assert.equal(styles.height, '28px');
        assert.equal(styles.font, '13px');
      }
      scenario.themes = themes;
      scenario.deviceScaleFactor = await page.evaluate(() => devicePixelRatio);
      await page.screenshot({ path: path.join(output, 'legacy-css-fallback.png') });
    }, { legacyCss: true });
    await run('sessions-terminal-reconnect', async f => {
      const { page, evidence } = f;
      await selectSession(page);
      await page.waitForFunction(() => TermMgr.attach('fixture-a').receivedData);
      await page.locator('#term-host .xterm:visible').click();
      await page.keyboard.type('pwd'); await page.keyboard.press('Enter');
      await waitUntil(() => evidence.inputs.filter(value => value.sid === 'fixture-a').map(value => value.data).join('').includes('pwd'), 'Terminal keyboard input must reach the active WebSocket');
      await sessionTab(page, 'fixture-b');
      assert.match(await page.locator('#term-title').innerText(), /备份 NAS.*192\.0\.2\.38/);
      assert.equal(await page.locator('#term-host .xterm:visible').count(), 1);
      await page.waitForFunction(() => TermMgr.attach('fixture-b').receivedData);
      await page.locator('#term-host .xterm:visible').click();
      await page.keyboard.type('whoami');
      await waitUntil(() => evidence.inputs.filter(value => value.sid === 'fixture-b').map(value => value.data).join('').includes('whoami'), 'Switching sessions must switch terminal input destination');
      await page.locator('.session-item[data-sid="fixture-b"] .stop').click();
      await page.locator('.session-item[data-sid="fixture-b"] .reconn').waitFor();
      await page.locator('.session-item[data-sid="fixture-b"] .reconn').click();
      await waitUntil(() => evidence.sockets.filter(value => value.sid === 'fixture-b').length === 2, 'Reconnect should open one new terminal channel');
      await page.locator('.session-item[data-sid="fixture-b"] .stop').waitFor();
      await sessionTab(page, 'fixture-a');
      assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-sid'), 'fixture-a');
      // v2.22: 历史连接列表取消绿色选中态（产品决策），当前选中只体现在当前会话区
      assert.equal(await page.locator('.saved-item.active').count(), 0,
        'Saved list must not keep a selection highlight (v2.22 removed list selection state)');
      assert.equal(await page.locator('.session-item[data-sid="fixture-a"].active').count(), 1,
        'Active terminal must be highlighted in the current-session list');
      await settledScreenshot(page, 'workspace-dark.png');
    });

    await run('session-action-buttons-all-skins', async (f, scenario) => {
      const { page, evidence } = f;
      await selectSession(page);
      const themes = await page.locator('#theme-select option').evaluateAll(options => options.map(o => o.value));
      scenario.themes = themes;
      const row = page.locator('.session-item[data-sid="fixture-b"]');
      const mutations = () => evidence.requests.filter(r => r.method === 'DELETE' || /\/(stop|reconnect)$/.test(r.path));
      for (const theme of themes) {
        await page.selectOption('#theme-select', theme);
        for (const width of [180, 240, 280]) {
          await page.locator('#sidebar').evaluate((el, value) => { el.style.width = value + 'px'; }, width);
          const layout = await row.evaluate(el => {
            const stop = el.querySelector('.stop'), close = el.querySelector('.close');
            const a = stop.getBoundingClientRect(), b = close.getBoundingClientRect();
            const icon = stop.querySelector('svg').getBoundingClientRect(), meta = el.querySelector('.meta').getBoundingClientRect();
            const bounds = el.getBoundingClientRect();
            return { stop: [a.width, a.height], close: [b.width, b.height], icon: [icon.width, icon.height], gap: b.x - a.right,
              fits: b.right <= bounds.right && a.bottom <= bounds.bottom,
              textClear: meta.right <= a.left || meta.bottom <= a.top,
              overflow: el.scrollWidth > el.clientWidth + 1 };
          });
          assert.deepEqual(layout.stop, [28, 28]); assert.deepEqual(layout.close, [28, 28]);
          assert.deepEqual(layout.icon, [15, 15]); assert.equal(layout.gap, 13);
          assert.ok(layout.fits && layout.textClear && !layout.overflow, `${theme}/${width}: controls must not overlap text or escape the card`);
          const before = mutations().length;
          await row.locator('.session-action-divider').click();
          assert.equal(mutations().length, before, 'Divider is inert');
          assert.equal(await page.evaluate(() => window.__currentSid), 'fixture-a', 'Divider must not select a different session');
        }
        await row.locator('.close').hover();
        await page.waitForFunction(() => {
          const button = document.querySelector('.session-item[data-sid="fixture-b"] .close');
          const probe = document.createElement('span'); probe.style.color = 'var(--danger)'; document.body.append(probe);
          const expected = getComputedStyle(probe).color; probe.remove();
          return button && getComputedStyle(button).color === expected;
        });
        const colors = await row.evaluate(el => {
          const button = el.querySelector('.close');
          const probe = document.createElement('span'); probe.style.color = 'var(--danger)'; el.append(probe);
          const expected = getComputedStyle(probe).color; probe.remove();
          return { expected, actual: getComputedStyle(button).color };
        });
        assert.equal(colors.actual, colors.expected, `${theme}: remove icon must use the skin's danger color`);
        await page.mouse.move(850, 500);
        await page.locator('#session-list').screenshot({ path: path.join(output, `session-actions-${theme}.png`) });
      }
      await row.locator('.stop').click({ position: { x: 2, y: 2 } });
      await row.locator('.reconn').waitFor();
      assert.equal(mutations().filter(r => r.path === '/api/sessions/fixture-b/stop').length, 1);
      assert.equal(mutations().filter(r => r.method === 'DELETE').length, 0);
      assert.equal(await page.evaluate(() => window.__currentSid), 'fixture-a');
      await row.locator('.reconn').focus(); await page.keyboard.press('Enter');
      await row.locator('.stop').waitFor();
      // The stop button also exists while connecting; wait for the final row before testing focus.
      await page.waitForFunction(() => document.querySelector('.session-item[data-sid="fixture-b"] .sub')?.textContent.includes('已连接'));
      assert.equal(mutations().filter(r => r.path === '/api/sessions/fixture-b/reconnect').length, 1);
      await row.locator('.stop').focus(); await page.keyboard.press('Tab');
      assert.equal(await row.locator('.close').evaluate(el => el === document.activeElement), true);
      const savedCount = await page.locator('.saved-item').count();
      await page.keyboard.press('Enter'); await row.waitFor({ state: 'detached' });
      assert.equal(mutations().filter(r => r.method === 'DELETE').length, 1);
      assert.equal(await page.locator('.saved-item').count(), savedCount, 'Removing a session must preserve saved connections');
      await page.locator('.session-item[data-sid="fixture-a"] .stop').waitFor();
    });

    await run('workspace-context-collapse-and-desktop-sizes', async f => {
      const { page, evidence } = f;
      assert.equal(await page.locator('#btn-new').count(), 1);
      assert.equal(await page.locator('#btn-settings').count(), 1);
      assert.equal(await page.locator('[data-workspace-action]').count(), 0, 'No duplicate new/settings proxy actions');
      assert.equal(await page.locator('#terminal-welcome button').count(), 0);
      assert.equal(await page.locator('#terminal-font-label').evaluate(element => element.tagName), 'SPAN');
      assert.equal(await page.locator('.topbar #btn-settings svg').count(), 1, 'Settings stays an icon');
      assert.equal(await page.locator('#body-tool #btn-services, #body-tool #btn-smart').count(), 0);
      assert.equal(await page.locator('.topbar .workspace-monitors button').count(), 3);
      assert.equal(await page.locator('.topbar .workspace-monitors #btn-background-tasks').count(), 1);
      await checkToolbarLayout(page);
      await selectSession(page);
      await page.waitForFunction(() => document.getElementById('workspace-name').textContent.includes('工作 NAS'));
      assert.match(await page.locator('#workspace-host').innerText(), /root@192\.0\.2\.22:22/);
      await page.waitForFunction(() => document.getElementById('workspace-status').textContent.includes('已连接'));
      assert.equal(await page.locator('#inspector-context').count(), 0);
      const terminalBefore = await page.locator('#terminal-pane').boundingBox();
      // Initial WS/open and delayed fit can report default columns before fonts settle.
      await page.evaluate(() => document.fonts.ready);
      await page.waitForFunction(() => {
        const s = TermMgr.attach('fixture-a');
        return s.receivedData && s.term.cols === s.fit.proposeDimensions()?.cols;
      });
      await waitUntil(() => terminalCols(evidence) > 0, 'Terminal must report actual xterm columns');
      const originalCols = terminalCols(evidence);
      await page.click('#btn-toggle-details');
      assert.equal(await page.getAttribute('#btn-toggle-details', 'aria-expanded'), 'false');
      await hidden(page, '#sftp-pane');
      assert.ok((await page.locator('#terminal-pane').boundingBox()).width > terminalBefore.width + 100,
        'Collapsing details should expand the terminal');
      await waitUntil(() => terminalCols(evidence) > originalCols, 'Collapsing details must resize actual xterm columns');
      await page.click('#btn-toggle-details'); await visible(page, '#sftp-pane');
      await waitUntil(() => terminalCols(evidence) === originalCols, 'Restoring details must restore xterm columns');
      assert.equal(await page.getAttribute('#btn-toggle-details', 'aria-expanded'), 'true');
      await page.click('#btn-toggle-sidebar'); await hidden(page, '#sidebar');
      assert.equal(await page.getAttribute('#btn-toggle-sidebar', 'aria-expanded'), 'false');
      await page.click('#btn-new');
      await visible(page, '#conn-modal'); await page.click('#conn-cancel');
      const beforeRightResize = (await readSizes(page)).details;
      await resizePane(page, '#pane-resizer', -40);
      await waitUntil(async () => (await readSizes(page)).details > beforeRightResize + 20,
        'Details must remain resizable while history is collapsed');
      await page.click('#btn-toggle-sidebar'); await visible(page, '#sidebar');
      const afterRestore = await readSizes(page);
      assert.equal(afterRestore.sidebar, 252, 'Resizing details while history is collapsed must preserve history width');
      const detailWidth = afterRestore.details;
      await page.click('#btn-toggle-details'); await hidden(page, '#sftp-pane');
      await resizePane(page, '#sidebar-resizer', 28);
      await page.click('#btn-toggle-details'); await visible(page, '#sftp-pane');
      assert.equal((await readSizes(page)).details, detailWidth,
        'Resizing history while details are collapsed must preserve details width');
      await sessionTab(page, 'fixture-b');
      await page.waitForFunction(() => document.getElementById('workspace-name').textContent.includes('备份 NAS'));
      assert.match(await page.locator('#workspace-host').innerText(), /192\.0\.2\.38/);
      await page.click('#tab-sftp');
      for (const width of [1180, 1000, 920, 900]) {
        await page.setViewportSize({ width, height: width === 900 ? 600 : width === 920 ? 700 : 760 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false,
          `No horizontal page overflow at ${width}px`);
        await visible(page, '#theme-select'); await visible(page, '#sftp-up');
        await checkToolbarLayout(page);
        await settledScreenshot(page, `workspace-files-${width}.png`);
      }
      await page.click('#btn-settings'); await visible(page, '#settings-confirm');
      await settledScreenshot(page, 'settings-900.png');
      await page.click('#settings-cancel');
      await page.click('#btn-new'); await visible(page, '#conn-submit');
      await settledScreenshot(page, 'connection-900.png');
      await page.click('#conn-cancel');
    });

    await run('saved-and-session-drag-order', async f => {
      const { page, evidence, saved } = f;
      await selectSession(page);
      const requestCount = evidence.requests.filter(value => value.method === 'POST' && value.path === '/api/sessions').length;
      await page.locator('.saved-item').first().locator('.drag-grip').dragTo(page.locator('.saved-item').nth(1));
      await waitUntil(() => saved[0].name === '备份 NAS', 'Saved connection drag must persist the new order');
      assert.equal(await page.locator('.saved-item .name').first().innerText(), '备份 NAS');
      await page.locator('.session-item[data-sid="fixture-a"] .drag-grip').dragTo(page.locator('.session-item[data-sid="fixture-b"]'));
      await page.waitForFunction(() => document.querySelector('.session-item').dataset.sid === 'fixture-b');
      assert.deepEqual(await page.locator('#tabs .tab').evaluateAll(tabs => tabs.map(tab => tab.dataset.sid)), ['fixture-b', 'fixture-a']);
      assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-sid'), 'fixture-a', 'Reordering must preserve the active terminal');
      assert.equal(evidence.requests.filter(value => value.method === 'POST' && value.path === '/api/sessions').length, requestCount,
        'Dragging connection controls must not accidentally establish another session');
    });

    await run('scrollback-apply-and-cancel-preserve-history', async f => {
      const { page } = f;
      await selectSession(page);
      f.writeTerminal('fixture-a', Array.from({ length: 1000 }, (_, index) => `history line ${index}\r\n`).join(''));
      await waitUntil(async () => (await scrollbackHeight(page)) > 12000, 'Fixture terminal must contain real scrollback lines');
      await page.waitForFunction(() => {
        const b = TermMgr.attach('fixture-a').term.buffer.active;
        return b.getLine(b.length - 2)?.translateToString().includes('history line 999');
      });
      // xterm writes asynchronously; compare the completed buffer, not a partially painted viewport.
      const bufferLength = () => page.evaluate(() => TermMgr.attach('fixture-a').term.buffer.active.length);
      const originalLength = await bufferLength();
      const originalHeight = await scrollbackHeight(page);
      const beforeCalls = (await f.bridges()).filter(value => value.method === 'save_ui_state' && 'scrollback' in value.value).length;
      await page.click('#btn-settings');
      await page.locator('#scrollback-range').focus(); await page.locator('#scrollback-range').press('Home');
      assert.equal(await page.inputValue('#scrollback-range'), '500');
      assert.equal(await bufferLength(), originalLength, 'Pending scrollback reduction must not truncate terminal history');
      await page.click('#settings-cancel');
      assert.equal(await bufferLength(), originalLength, 'Cancel must preserve terminal history');
      assert.equal((await f.bridges()).filter(value => value.method === 'save_ui_state' && 'scrollback' in value.value).length,
        beforeCalls, 'Cancel must not persist scrollback reduction');
      await page.click('#btn-settings');
      assert.equal(await page.inputValue('#scrollback-range'), '5000', 'Cancel must restore the committed slider value');
      await page.locator('#scrollback-range').focus(); await page.locator('#scrollback-range').press('Home');
      await page.click('#settings-confirm');
      await waitUntil(async () => (await scrollbackHeight(page)) < originalHeight - 4000,
        'Applying smaller scrollback must resize the actual xterm history buffer');
      assert.equal((await f.bridges()).some(value => value.method === 'save_ui_state' && value.value.scrollback === 500), true);
      await page.click('#btn-settings');
      assert.equal(await page.inputValue('#scrollback-range'), '500'); await page.click('#settings-cancel');
    });

    await run('empty-workspace-first-connection', async f => {
      const { page } = f;
      await page.setViewportSize({ width: 900, height: 600 });
      await visible(page, '#terminal-welcome');
      await page.click('#btn-new');
      await page.fill('#f-name', '首个连接'); await page.fill('#f-host', '192.0.2.50'); await page.fill('#f-user', 'fixture');
      await page.locator('#conn-submit').click();
      await hidden(page, '#conn-modal'); await hidden(page, '#terminal-welcome');
      assert.match(await page.locator('#workspace-name').innerText(), /首个连接/);
      assert.equal(await page.locator('.session-item').count(), 1);
      await page.click('#btn-settings');
      await page.locator('#settings-confirm').click(); await hidden(page, '#settings-modal');
    }, { empty: true });

    await run('long-name-and-many-terminal-tabs', async f => {
      const { page } = f;
      await page.setViewportSize({ width: 900, height: 600 });
      await selectSession(page);
      assert.match(await page.locator('#workspace-name').innerText(), /生产环境与备份/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false,
        'Long names and many tabs must not widen the page');
      assert.equal(await page.locator('#tabs .tab').count(), 10);
      await checkToolbarLayout(page);
      await sessionTab(page, 'fixture-extra-7');
      assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-sid'), 'fixture-extra-7');
      await sessionTab(page, 'fixture-a');
      await page.click('#btn-toggle-sidebar');
      await page.click('#btn-new');
      await visible(page, '#conn-modal'); await page.locator('#conn-cancel').click();
      await settledScreenshot(page, 'many-tabs-900.png');
    }, { manySessions: true });

    await run('connection-dialogs-and-saved-records', async f => {
      const { page, evidence, saved } = f;
      await page.click('#btn-new'); await visible(page, '#conn-modal');
      await page.click('#conn-submit');
      assert.equal(evidence.requests.filter(value => value.method === 'POST' && value.path === '/api/sessions').length, 0, 'Missing account must not start a connection');
      await page.fill('#f-name', '新连接');
      await page.fill('#f-conn', '{"ip":"192.0.2.99","port":2222}\n用户名：fixture\n密码：fixture-only-not-a-secret');
      assert.equal(await page.inputValue('#f-host'), '192.0.2.99');
      assert.equal(await page.inputValue('#f-port'), '2222');
      assert.equal(await page.inputValue('#f-user'), 'fixture');
      await page.click('#f-pass-toggle'); assert.equal(await page.getAttribute('#f-pass', 'type'), 'text');
      await page.click('#f-pass-toggle'); assert.equal(await page.getAttribute('#f-pass', 'type'), 'password');
      await page.click('#f-probe');
      await page.waitForFunction(() => document.getElementById('f-parse-result').textContent.includes('目标可达'));
      await page.check('#f-save'); await page.click('#conn-submit');
      await visible(page, '#save-modal'); assert.match(await page.locator('#save-name').innerText(), /新连接/);
      await page.click('#save-confirm'); await hidden(page, '#save-modal');
      await waitUntil(() => saved.some(value => value.name === '新连接'), 'Save confirmation must persist connection');
      const savedNew = page.locator('.saved-item').filter({ has: page.locator('.name', { hasText: '新连接' }) });
      await savedNew.hover();
      await savedNew.locator('.edit').click();
      assert.equal(await page.inputValue('#f-host'), '192.0.2.99');
      await hidden(page, '#f-pass-toggle'); await hidden(page, '#f-save-wrap');
      await page.fill('#f-name', '修改后的连接'); await page.fill('#f-host', '192.0.2.100');
      await page.click('#conn-submit'); await hidden(page, '#conn-modal');
      await waitUntil(() => saved.some(value => value.name === '修改后的连接' && value.host === '192.0.2.100'), 'Editing must replace the saved record using oldKey');
      assert.equal(saved.some(value => value.host === '192.0.2.99'), false);
      assert.equal(await page.locator('#save-modal').isVisible(), false, 'Editing should not prompt to save a second record');
      let row = page.locator('.saved-item').filter({ hasText: '修改后的连接' });
      await row.hover();
      await row.locator('.rename').click(); await page.fill('#rename-input', '已重命名'); await page.click('#rename-confirm');
      await waitUntil(() => saved.some(value => value.name === '已重命名'), 'Rename must persist');
      row = page.locator('.saved-item').filter({ hasText: '已重命名' });
      await row.hover();
      await row.locator('.del').click(); await visible(page, '#del-modal');
      await page.click('#del-cancel'); assert.equal(saved.length, 3, 'Cancel delete must retain saved connection');
      await row.hover();
      await row.locator('.del').click(); await page.click('#del-confirm'); await hidden(page, '#del-modal');
      assert.equal(saved.length, 2); assert.equal(await page.locator('.saved-item').count(), 2);
      await page.click('#btn-new');
      assert.equal(await page.inputValue('#f-name'), ''); assert.equal(await page.inputValue('#f-pass'), '');
      await visible(page, '#f-pass-toggle'); await page.click('#conn-cancel'); await hidden(page, '#conn-modal');
    });

    await run('credential-whitespace-and-password-only-dialog', async f => {
      const { page, evidence, saved } = f;
      const creates = () => evidence.requests.filter(value => value.method === 'POST' && value.path === '/api/sessions');
      // Legacy saved credentials must still connect and survive edits after removing key inputs.
      await page.locator('.saved-item').first().locator('.name').click();
      await waitUntil(() => creates().length === 1, 'Saved connection must submit');
      assert.equal(creates()[0].body.username, 'fixture user');
      assert.equal(creates()[0].body.password, 'fixture  password');
      assert.equal(creates()[0].body.passphrase, ' fixture phrase ');
      await page.locator('.saved-item').first().hover();
      await page.locator('.saved-item').first().locator('.edit').click();
      await visible(page, '#conn-modal');
      assert.equal(await page.locator('#f-key, #f-keypass').count(), 0);
      assert.equal((await page.locator('#conn-modal').innerText()).includes('私钥'), false);
      await page.fill('#f-user', '  edited user  '); await page.fill('#f-pass', '  edited  password  ');
      await page.click('#conn-submit'); await hidden(page, '#conn-modal');
      await waitUntil(() => saved[0].username === 'edited user', 'Saved edit must persist normalized account');
      assert.equal(saved[0].password, 'edited  password');
      assert.equal(saved[0].privateKey, 'fixture-key');
      assert.equal(saved[0].passphrase, ' fixture phrase ');
      assert.equal(creates()[1].body.privateKey, 'fixture-key');
      // A fresh connection must not inherit private-key fields from the edited record.
      await page.click('#btn-new'); await page.fill('#f-host', '192.0.2.81');
      await page.fill('#f-user', '  fresh user  '); await page.fill('#f-pass', '  fresh  password  ');
      await page.check('#f-save'); await page.click('#conn-submit');
      await visible(page, '#save-modal'); await page.click('#save-confirm'); await hidden(page, '#save-modal');
      await waitUntil(() => saved.length === 2, 'New saved connection must persist');
      assert.equal(creates()[2].body.username, 'fresh user');
      assert.equal(creates()[2].body.password, 'fresh  password');
      assert.equal('privateKey' in creates()[2].body || 'passphrase' in creates()[2].body, false);
      assert.equal(saved[1].password, 'fresh  password');
      assert.equal(saved[1].name, '', 'Saved blank name must not turn into an endpoint label');
      await page.locator('.saved-item').nth(1).locator('.name').click();
      await waitUntil(() => creates().length === 4, 'Blank saved connection should reconnect');
      assert.equal(creates()[3].body.name, 'fresh user@192.0.2.81', 'SSH display name stays unchanged');
      assert.equal(creates()[3].body.recordingName, '', 'Only recording name stays blank');
      await page.locator('.saved-item').nth(1).hover();
      await page.locator('.saved-item').nth(1).locator('.edit').click();
      assert.equal(await page.inputValue('#f-name'), '');
      await page.click('#conn-cancel');
      await page.locator('.session-item[data-sid="fixture-new-3"]').click({ button: 'right' });
      await page.locator('.ctx-item[data-act="editinfo"]').click();
      await visible(page, '#ec-pass');
      await page.fill('#ec-user', '  temporary user  '); await page.fill('#ec-pass', '  temporary  password  ');
      await page.click('#ec-submit'); await hidden(page, '#ec-pass');
      const edited = evidence.requests.find(value => value.path === '/api/sessions/fixture-new-3/edit-info');
      assert.equal(edited.body.username, 'temporary user');
      assert.equal(edited.body.password, 'temporary  password');
      assert.equal(saved[1].password, 'fresh  password', 'Temporary edit must not change history');
      const themes = await page.locator('#theme-select option').evaluateAll(options => options.map(option => option.value));
      for (const theme of themes) {
        await page.selectOption('#theme-select', theme); await page.click('#btn-new');
        await visible(page, '#conn-modal');
        assert.equal(await page.locator('#f-key, #f-keypass').count(), 0);
        const submit = await page.locator('#conn-submit').boundingBox();
        assert.ok(submit && submit.y >= 0 && submit.y + submit.height <= 816, `${theme}: connect action remains visible`);
        await page.locator('#conn-modal .modal').screenshot({ path: path.join(output, `connection-dialog-${theme}.png`) });
        await page.click('#conn-cancel');
      }
    }, { savedRecords: [{ name: '旧连接', host: '192.0.2.80', port: 22,
      username: '  fixture user  ', password: '  fixture  password  ', privateKey: 'fixture-key', passphrase: ' fixture phrase ' }] });

    await run('saved-connect-failure-and-light-mode', async f => {
      const { page, evidence } = f;
      f.failNextConnect(); await page.locator('.saved-item').first().locator('.name').click();
      await visible(page, '#conn-modal');
      assert.equal(await page.inputValue('#f-host'), '192.0.2.22', 'Failed saved connection must load original values for correction');
      assert.equal(await page.locator('.toast.copyable').count(), 0, 'Authentication failure must not suggest network settings');
      await page.click('#conn-cancel');
      f.failNextConnect('Connection closed');
      await page.locator('.saved-item').first().locator('.name').click();
      await visible(page, '.toast.copyable');
      const customerCopy = await page.locator('.toast.copyable .t-msg').innerText();
      assert.match(customerCopy, /您好[\s\S]*控制面板 → 终端机 → 高级设置[\s\S]*仅允许本地网络访问/);
      assert.equal(customerCopy.includes('192.0.2.22'), false, 'Customer copy must exclude private connection details');
      await page.evaluate(() => {
        window.__copiedSupportText = [];
        Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, writable: true,
          value: async text => window.__copiedSupportText.push(text) });
      });
      await page.locator('.toast.copyable').getByRole('button', { name: '复制给客户' }).click();
      await hidden(page, '.toast.copyable');
      assert.deepEqual(await page.evaluate(() => window.__copiedSupportText), [customerCopy]);
      await page.evaluate(() => Status.sshAccessHint());
      await page.click('#conn-cancel');
      await page.selectOption('#theme-select', 'carbonfox');
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'carbonfox');
      await page.evaluate(() => Promise.all(document.getAnimations()
        .filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map(animation => animation.finished.catch(() => {}))));
      await page.screenshot({ path: path.join(output, 'customer-support-copy-carbonfox.png') });
      await page.locator('.toast.copyable').getByRole('button', { name: '关闭排查建议' }).click();
      await hidden(page, '.toast.copyable');
      if (await page.locator('#conn-modal').isVisible()) await page.click('#conn-cancel');
      await page.click('#btn-new'); await page.fill('#f-host', '192.0.2.99'); await page.fill('#f-user', 'fixture');
      f.failNextConnect('Connection reset'); await page.click('#conn-submit');
      await visible(page, '.toast.copyable');
      assert.equal(await page.locator('.toast.copyable .t-msg').innerText(), customerCopy, 'New and saved connections share the same advice');
      await page.evaluate(() => {
        navigator.clipboard.writeText = async () => { throw new Error('Clipboard permission denied'); };
        document.execCommand = command => {
          if (command !== 'copy') throw new Error('Unexpected command');
          window.__copiedSupportText.push(document.activeElement.value); return true;
        };
      });
      await page.locator('.toast.copyable').getByRole('button', { name: '复制给客户' }).click();
      await hidden(page, '.toast.copyable');
      assert.deepEqual(await page.evaluate(() => window.__copiedSupportText), [customerCopy, customerCopy], 'Clipboard fallback must copy identical plain text');
      await page.evaluate(() => Status.sshAccessHint());
      await page.evaluate(() => { document.execCommand = () => false; });
      await page.locator('.toast.copyable').getByRole('button', { name: '复制给客户' }).click();
      await page.waitForFunction(() => document.querySelector('.t-feedback')?.textContent.includes('复制失败'));
      assert.equal(await page.locator('.toast.copyable .t-msg').evaluate(el => getComputedStyle(el).userSelect), 'text');
      await page.locator('.toast.copyable').getByRole('button', { name: '关闭排查建议' }).click();
      await page.click('#conn-cancel');
      await page.locator('.saved-item').first().locator('.name').click();
      await waitUntil(() => f.sessions.length === 3, 'Saved record should establish a real frontend session');
      await page.click('#btn-new'); await page.fill('#f-name', '仅终端连接');
      await page.fill('#f-host', '192.0.2.110'); await page.fill('#f-user', 'fixture');
      await page.check('#f-light'); await page.click('#conn-submit'); await hidden(page, '#conn-modal');
      await page.click('#tab-sftp'); assert.match(await page.locator('#sftp-list').innerText(), /轻量连接/);
      const sid = f.sessions.at(-1).sid;
      assert.equal(evidence.requests.some(value => value.path === '/api/sftp/list' && value.query.sid === sid), false, 'Light mode must not open SFTP');
      await page.locator(`.session-item[data-sid="${sid}"] .close`).click();
      await page.locator(`.session-item[data-sid="${sid}"]`).waitFor({ state: 'detached' });
      assert.equal(await page.locator(`.session-item[data-sid="${sid}"]`).count(), 0);
    });

    await run('files-navigation-transfer-cancel', async f => {
      const { page, evidence } = f;
      await selectSession(page); await page.click('#tab-sftp');
      await page.locator('.sftp-row[data-name="volume1"]').dblclick();
      await page.waitForFunction(() => document.getElementById('sftp-path').value === '/volume1');
      await page.locator('.sftp-row[data-name="backup.log"]').waitFor();
      await page.locator('.sftp-row[data-name="docker"]').dblclick();
      await page.locator('.sftp-row[data-name="compose.yml"]').waitFor();
      await page.click('#sftp-updir'); await page.locator('.sftp-row[data-name="backup.log"]').waitFor();
      await page.fill('#sftp-path', '/'); await page.click('#sftp-goto');
      await page.locator('.sftp-row[data-name="readme.txt"]').waitFor();
      const lists = evidence.requests.filter(value => value.path === '/api/sftp/list').length;
      await page.click('#sftp-refresh');
      await waitUntil(() => evidence.requests.filter(value => value.path === '/api/sftp/list').length > lists, 'Refresh must request listing');
      await page.check('#sftp-shell-view');
      await waitUntil(() => evidence.requests.some(value => value.path === '/api/sftp/list' && value.query.shell === '1'), 'Terminal view must request shell listing');
      await page.uncheck('#sftp-shell-view');
      page.once('dialog', dialog => dialog.accept('fixture-folder'));
      await page.click('#sftp-mkdir');
      await waitUntil(() => evidence.requests.some(value => value.path === '/api/sftp/mkdir' && value.query.path === '/fixture-folder'), 'New folder must retain remote target');
      await page.locator('.sftp-row[data-name="readme.txt"]').click(); await page.click('#sftp-down');
      await page.waitForFunction(() => document.getElementById('sftp-foot').textContent.includes('下载已取消'));
      assert.equal((await f.bridges()).some(value => value.method === 'pick_save_path' && value.value === 'readme.txt'), true);
      assert.equal(evidence.requests.some(value => value.path === '/api/sftp/download-to'), false, 'Cancel save dialog must not start remote download');
      const chooser = page.waitForEvent('filechooser'); await page.click('#sftp-up');
      await (await chooser).setFiles({ name: 'fixture-upload.txt', mimeType: 'text/plain', buffer: Buffer.from('UI fixture only') });
      await waitUntil(() => evidence.requests.some(value => value.path === '/api/sftp/upload'), 'Upload picker must reach binary transfer');
      await visible(page, '#sftp-progress'); await visible(page, '#sp-cancel');
      await page.waitForFunction(() => document.getElementById('sp-info').textContent === '40%');
      await page.click('#sp-cancel');
      await waitUntil(() => evidence.requests.some(value => value.path === '/api/sftp/upload/cancel'), 'Cancel must address active upload task');
      await hidden(page, '#sftp-progress');
      await page.waitForFunction(() => document.getElementById('sftp-foot').textContent.includes('已取消上传'));
      assert.match(await page.locator('#sftp-foot').innerText(), /已取消上传/);
      await page.click('#sftp-stop'); await visible(page, '#sftp-manual-connect');
      await page.click('#sftp-manual-connect'); await page.locator('.sftp-row').first().waitFor();
      await settledScreenshot(page, 'files-workspace.png');
    });

    await run('stalled-device-refresh-session-actions', async f => {
      const { page, evidence } = f;
      f.holdDevice(true);
      await selectSession(page);
      const requests = () => evidence.requests.filter(r => r.path === '/api/device/info');
      await waitUntil(() => requests().length === 1, 'Device refresh starts');
      await page.evaluate(() => Promise.all(Array.from({ length: 12 }, () => DeviceInfo.refresh())));
      assert.equal(requests().length, 1, 'Repeated refresh must share one pending request');
      await page.locator('.session-item[data-sid="fixture-a"] .stop').click();
      await page.locator('.session-item[data-sid="fixture-a"] .reconn').waitFor();
      await waitUntil(() => evidence.requests.some(r => r.path === '/api/sessions/fixture-a/stop'), 'Stop request reaches server after optimistic UI');
      assert.equal(evidence.requests.filter(r => r.path === '/api/sessions/fixture-a/stop').length, 1);
      await f.releaseDevice();
      assert.doesNotMatch(await page.locator('#device-info').innerText(), /DXP8800 Plus/,
        'Late stopped-session result cannot repaint the panel');
      f.holdDevice(false);
      await selectSession(page, 'fixture-b');
      await page.waitForFunction(() => document.getElementById('device-info').textContent.includes('DXP6800 Pro'));
      f.holdDevice(true);
      const before = requests().length;
      await page.click('#device-refresh');
      await waitUntil(() => requests().length === before + 1, 'Second session refresh starts');
      await page.locator('.session-item[data-sid="fixture-b"] .close').click();
      await page.locator('.session-item[data-sid="fixture-b"]').waitFor({ state: 'detached' });
      assert.equal(evidence.requests.filter(r => r.method === 'DELETE' && r.path === '/api/sessions/fixture-b').length, 1);
    });

    await run('stalled-device-switch-and-light-mode', async f => {
      const { page, evidence } = f;
      f.holdDevice(true);
      await selectSession(page);
      await waitUntil(() => evidence.requests.some(r => r.path === '/api/device/info'), 'First session refresh starts');
      f.holdDevice(false);
      await selectSession(page, 'fixture-b');
      await page.waitForFunction(() => document.getElementById('device-info').textContent.includes('DXP6800 Pro'));
      await f.releaseDevice();
      assert.doesNotMatch(await page.locator('#device-info').innerText(), /DXP8800 Plus/,
        'Late old-session data must not overwrite the selected device');
      f.setDevice({ lightMode: true });
      await page.click('#device-refresh');
      await page.waitForFunction(() => document.getElementById('device-info').textContent.includes('轻量连接仅提供终端'));
    });

    await run('device-tools-and-monitoring', async f => {
      const { page, evidence } = f;
      await selectSession(page); await page.click('#tab-device');
      await visible(page, '#body-device'); await hidden(page, '#body-sftp'); await hidden(page, '#body-tool');
      await page.locator('#device-info .dev-card').first().waitFor();
      assert.match(await page.locator('#device-info').innerText(), /DXP8800 Plus/);
      assert.match(await page.locator('.dev-resources').innerText(), /Intel Core i5[\s\S]*12 %[\s\S]*4.20 GB \/ 15.40 GB/);
      assert.equal(await page.locator('.dev-ups').innerText(), 'UPS\n连接状态\n未连接');
      // A device refresh can replace the cards between separate protocol calls.
      // Wait for a complete visible render and capture all rectangles atomically.
      const boxes = await page.waitForFunction(() => {
        const nodes = [document.querySelector('.dev-resources'), document.querySelector('.dev-ups'),
          [...document.querySelectorAll('.dev-card')].find(e => e.textContent.includes('存储空间'))];
        if (nodes.some(e => !e || !e.getClientRects().length)) return false;
        return nodes.map(e => ({ y: e.getBoundingClientRect().y, height: e.getBoundingClientRect().height }));
      });
      const [resourceBox, upsBox, storageBox] = await boxes.jsonValue();
      assert.ok(resourceBox.y + resourceBox.height <= upsBox.y && upsBox.y + upsBox.height <= storageBox.y,
        'CPU and memory must share a card, followed immediately by UPS then storage');
      for (const state of [
        { ups_available: false, expected: '未检测到 UPS 支持' },
        { ups_detected_not_enabled: true, ups_brand: 'APC', ups_model: 'BX650', expected: '检测到 UPS（未启用）' },
        { ups_connected: true, ups_source: 'usb', ups_brand: 'APC', ups_model: 'BX650', ups_battery: '85', ups_runtime_min: 75, expected: '约 1 小时 15 分钟' },
      ]) {
        const { expected, ...data } = state;
        f.setDevice(data); await page.click('#device-refresh');
        await page.waitForFunction(text => document.querySelector('.dev-ups').textContent.includes(text), expected);
        assert.equal(await page.locator('[data-key="ups-hint"]').count(), 0);
        if (data.ups_connected) assert.match(await page.locator('.dev-ups').innerText(), /USB 直连[\s\S]*APC[\s\S]*BX650[\s\S]*85 %/);
      }
      f.setDevice({}); await page.click('#device-refresh');
      await page.waitForFunction(() => document.querySelector('[data-key="ups-status"]')?.textContent === '未连接');
      for (const width of [900, 1400]) {
        await page.setViewportSize({ width, height: 816 });
        for (const tab of ['sftp', 'device', 'tool']) {
          const target = page.locator('#tab-' + tab);
          const bounds = await target.boundingBox();
          assert.ok(bounds.width >= 60 && bounds.height >= 28 && bounds.height <= 36,
            'Inspector tabs must share the available width and retain usable click targets');
          await target.click({ position: { x: 6, y: 6 } });
          await visible(page, '#body-' + tab);
          assert.equal(await target.getAttribute('aria-pressed'), 'true');
          assert.equal(await page.locator('.pane-tab[aria-pressed="true"]').count(), 1);
        }
      }
      await page.locator('#tab-device').focus(); await page.keyboard.press('Enter'); await visible(page, '#body-device');
      await page.click('#tab-tool'); await visible(page, '#body-tool'); await hidden(page, '#body-device');
      assert.equal(await page.locator('.tool-module-card').count(), 5);
      await page.locator('.tool-module-card[data-module="snapshot"]').click(); await visible(page, '#tool-back');
      await page.click('#tool-back'); assert.equal(await page.locator('.tool-module-card').count(), 5);
      await page.click('#tab-sftp');
      await page.click('#btn-services'); await visible(page, '#services-modal'); await page.click('#services-check');
      await page.waitForFunction(() => document.getElementById('services-summary').textContent.includes('未检测到'));
      assert.equal(evidence.requests.filter(value => value.path === '/api/services').at(-1).query.sid, 'fixture-a',
        'Top services action must inspect the current session directly from the files panel');
      await page.click('#services-cancel'); await hidden(page, '#services-modal');
      await visible(page, '#body-sftp'); await hidden(page, '#body-tool');
      await sessionTab(page, 'fixture-b'); await page.click('#tab-device');
      await page.waitForFunction(() => document.getElementById('device-info').textContent.includes('DXP6800 Pro'));
      await page.click('#btn-smart'); await visible(page, '#smart-modal'); await page.click('#smart-check');
      await waitUntil(() => f.evidence.requests.some(value => value.path === '/api/smart'), 'SMART button must use current session');
      assert.equal(evidence.requests.filter(value => value.path === '/api/smart').at(-1).query.sid, 'fixture-b',
        'Top SMART action must follow the changed session directly from the device panel');
      await page.locator('#smart-check:not([disabled])').waitFor(); await page.click('#smart-cancel');
      await visible(page, '#body-device'); await hidden(page, '#body-tool');
      await settledScreenshot(page, 'device-workspace.png');
    });

    await run('rounded-tabs-themes-and-motion', async (f, scenario) => {
      const { page } = f;
      await selectSession(page);
      const themes = await page.locator('#theme-select option').evaluateAll(options => options.map(o => o.value));
      scenario.themes = themes;
      for (const width of [900, 1400]) {
        await page.setViewportSize({ width, height: 816 });
        for (const theme of themes) {
          await page.selectOption('#theme-select', theme);
          for (const tab of ['sftp', 'device', 'tool']) {
            await page.click('#tab-' + tab);
            await page.waitForFunction(() => !document.querySelector('#sftp-pane').getAnimations({ subtree: true }).some(a => a.playState === 'running'));
            const geometry = await page.evaluate(key => {
              const selected = document.getElementById('tab-' + key);
              const nav = document.querySelector('.pane-tabs');
              const body = document.getElementById('body-' + key);
              const a = selected.getBoundingClientRect(), b = nav.getBoundingClientRect();
              return { fits: a.x >= b.x && a.right <= b.right && a.y >= b.y && a.bottom <= b.bottom,
                radius: getComputedStyle(selected).borderRadius, border: getComputedStyle(selected).borderTopWidth,
                fill: getComputedStyle(selected).backgroundColor, bodyFill: getComputedStyle(body).backgroundColor,
                visiblePanels: [...document.querySelectorAll('.pane-tab-body')].filter(p => !p.hidden).length };
            }, tab);
            assert.ok(geometry.fits && geometry.radius === '7px' && geometry.border === '1px',
              `${theme}/${width}/${tab}: selected pill must remain within the shared toolbar`);
            assert.notEqual(geometry.fill, geometry.bodyFill, `${theme}: selected tab must stand out from the panel`);
            assert.equal(geometry.visiblePanels, 1);
          }
          if (width === 1400) {
            await page.click('#tab-device');
            await page.waitForFunction(() => document.querySelector('#device-info').textContent.includes('DXP8800 Plus'));
            await page.waitForFunction(() => !document.querySelector('#sftp-pane').getAnimations({ subtree: true }).some(a => a.playState === 'running'));
            await page.locator('#sftp-pane').screenshot({ path: path.join(output, `rounded-tabs-${theme}.png`) });
          }
        }
      }
      await page.click('#tab-sftp');
      await page.fill('#sftp-path', '/volume1'); await page.click('#sftp-goto');
      await page.waitForFunction(() => document.querySelector('#sftp-list').textContent.includes('backup.log'));
      await page.locator('.sftp-row').filter({ hasText: 'backup.log' }).click();
      await page.evaluate(() => {
        window.__tabsOriginalList = document.getElementById('sftp-list');
        ['device', 'tool', 'device', 'sftp'].forEach(key => document.getElementById('tab-' + key).click());
      });
      await visible(page, '#body-sftp');
      assert.equal(await page.inputValue('#sftp-path'), '/volume1');
      assert.match(await page.locator('.sftp-row.selected').innerText(), /backup.log/);
      assert.equal(await page.evaluate(() => window.__tabsOriginalList === document.getElementById('sftp-list')), true);
      await page.locator('#tab-sftp').focus(); await page.keyboard.press('ArrowRight'); await visible(page, '#body-device');
      await page.keyboard.press('End'); await visible(page, '#body-tool');
      await page.keyboard.press('Home'); await visible(page, '#body-sftp');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.click('#tab-device');
      assert.equal(await page.locator('#sftp-pane').evaluate(p => p.getAnimations({ subtree: true }).filter(a => a.playState === 'running').length), 0);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    });

    await run('settings-cancel-save-themes-layout-font', async f => {
      const { page } = f;
      await selectSession(page);
      const sizes = await readSizes(page);
      await page.click('#btn-settings'); await visible(page, '#settings-modal');
      const originalFont = await page.locator('#setting-font-pct').innerText();
      const originalSide = await page.locator('#setting-sidebar-pct').innerText();
      const beforeCalls = (await f.bridges()).filter(value => value.method === 'save_ui_state').length;
      await page.locator('.pct-control[data-target="font"] [data-step="+5"]').click();
      await page.locator('.pct-control[data-target="sidebar"] [data-step="+5"]').click();
      await page.uncheck('#set-confirm-delete'); await page.click('#settings-cancel'); await hidden(page, '#settings-modal');
      const afterCancel = await readSizes(page);
      assert.deepEqual(afterCancel, sizes, 'Cancel settings should restore the existing visual layout and terminal size');
      assert.equal((await f.bridges()).filter(value => value.method === 'save_ui_state').length, beforeCalls, 'Cancel must not persist pending settings');
      await page.click('#btn-settings');
      assert.equal(await page.locator('#setting-font-pct').innerText(), originalFont);
      assert.equal(await page.locator('#setting-sidebar-pct').innerText(), originalSide);
      assert.equal(await page.isChecked('#set-confirm-delete'), true);
      await page.locator('.pct-control[data-target="font"] [data-step="+5"]').click();
      await page.locator('.pct-control[data-target="sidebar"] [data-step="+5"]').click();
      await page.locator('.pct-control[data-target="sftp"] [data-step="-5"]').click();
      await page.uncheck('#set-sftp-auto'); await page.click('#settings-confirm');
      const calls = await f.bridges();
      assert.equal(calls.some(value => value.method === 'save_ui_state' && value.value.ui_pct?.font === 113 &&
        value.value.ui_pct.sidebar === 23 && value.value.ui_pct.sftp === 19), true, 'Apply must persist layout percentages and terminal font');
      assert.equal(calls.some(value => value.method === 'save_ui_state' && value.value.sftp_auto_connect === false), true);
      await page.click('#btn-settings');
      assert.equal(await page.locator('#setting-font-pct').innerText(), '113%');
      assert.equal(await page.isChecked('#set-sftp-auto'), false);
      await page.locator('#scrollback-range').focus(); await page.locator('#scrollback-range').press('Home');
      for (let index = 0; index < 12; index++) await page.locator('#scrollback-range').press('ArrowRight');
      assert.match(await page.locator('#scrollback-value').innerText(), /6500/);
      await page.click('#settings-close');
      const themes = await page.locator('#theme-select option').evaluateAll(options => options.map(option => option.value));
      for (const theme of themes) {
        await page.selectOption('#theme-select', theme);
        assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
        await checkToolbarLayout(page);
      }
      await page.setViewportSize({ width: 900, height: 600 });
      for (const theme of themes) {
        await page.selectOption('#theme-select', theme);
        await checkToolbarLayout(page);
      }
      await page.setViewportSize({ width: 1400, height: 816 });
      await page.selectOption('#theme-select', 'light');
      await settledScreenshot(page, 'workspace-light.png');
      await page.selectOption('#theme-select', 'dark');
      await page.setViewportSize({ width: 920, height: 700 });
      await settledScreenshot(page, 'workspace-920.png');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'Workspace must fit the supported desktop width');
    });

    await run('update-notice-and-manual-check', async f => {
      const { page, evidence } = f;
      await visible(page, '#update-notice-modal');
      assert.equal(await page.locator('#update-notice-current').innerText(), 'v' + appVersion);
      assert.equal(await page.locator('#update-notice-version').innerText(), 'v' + updateVersion);
      await page.click('#update-notice-go'); await visible(page, '#settings-modal'); await hidden(page, '#update-notice-modal');
      await visible(page, '#update-download'); await page.click('#update-check');
      await waitUntil(() => evidence.requests.some(value => value.path === '/api/update/check'), 'Check updates must reach authenticated local endpoint');
      const check = evidence.requests.find(value => value.path === '/api/update/check');
      assert.equal(check.method, 'POST');
      assert.equal(check.updateToken, 'ui-fixture-only', 'Manual update checks must retain local update token');
      await page.click('#settings-close'); await page.click('#btn-settings');
      await hidden(page, '#update-notice-modal');
      assert.equal(evidence.requests.some(value => ['/api/update/download', '/api/update/apply'].includes(value.path)), false, 'Reminder and checking must never auto-download or restart');
      assert.equal((await f.bridges()).some(value => value.method === 'confirm_update'), false);
      await page.locator('#update-download').scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0); await checkDownloadStyles(page, 'normal');
      await page.locator('#update-download').hover(); await checkDownloadStyles(page, 'hover');
      await page.mouse.move(0, 0); await page.locator('#update-check').focus(); await page.keyboard.press('Tab');
      assert.equal(await page.locator('#update-download').evaluate(button => button.matches(':focus-visible')), true);
      await checkDownloadStyles(page, 'focus');
      await page.locator('#update-download').evaluate(button => { button.disabled = true; });
      await checkDownloadStyles(page, 'disabled');
      await page.locator('#update-download').evaluate(button => { button.disabled = false; });
      await settledScreenshot(page, 'updates-settings.png');
    }, { updateAvailable: true });

    await run('preview-default-layout-captures', async f => {
      const { page } = f;
      await selectSession(page); await page.click('#tab-sftp');
      await settledScreenshot(page, 'focus-workspace-dark.png');
      await page.selectOption('#theme-select', 'light');
      await settledScreenshot(page, 'focus-workspace-light.png');
      await page.click('#tab-device');
      await page.waitForFunction(() => document.getElementById('device-info').textContent.includes('DXP8800 Plus'));
      await settledScreenshot(page, 'focus-workspace-device-light.png');
      await page.selectOption('#theme-select', 'dark');
      await settledScreenshot(page, 'focus-workspace-device-dark.png');
      await page.click('#tab-tool');
      await settledScreenshot(page, 'focus-workspace-tools-dark.png');
      await page.selectOption('#theme-select', 'light');
      await settledScreenshot(page, 'focus-workspace-tools-light.png');
      await page.selectOption('#theme-select', 'carbonfox');
      await settledScreenshot(page, 'focus-workspace-tools-carbonfox.png');
      await page.click('#tab-device');
      await settledScreenshot(page, 'focus-workspace-device-carbonfox.png');
      await page.locator('#sftp-pane').screenshot({ path: path.join(output, 'connected-tabs-device-carbonfox.png') });
      await page.click('#tab-tool');
      await page.locator('#sftp-pane').screenshot({ path: path.join(output, 'connected-tabs-tools-carbonfox.png') });
      await page.click('#tab-sftp');
      await page.locator('#sftp-pane').screenshot({ path: path.join(output, 'connected-tabs-files-carbonfox.png') });
    }, { previewDefaults: true });

    await run('exit-confirmation-themes-cancel-and-single-confirm', async f => {
      const { page } = f;
      const confirmations = async () => (await f.bridges()).filter(call => call.method === 'confirm_window_close');
      const cancellations = async () => (await f.bridges()).filter(call => call.method === 'cancel_window_close');
      const invalidPayloadResults = await page.evaluate(() => [null, {},
        { count: 0, token: 'invalid-count' }, { count: 1.5, token: 'invalid-count' },
        { count: 2, token: '' }, { count: 2, token: 'x'.repeat(129) }]
        .map(payload => window.AppCloseConfirmation.show(payload)));
      assert.deepEqual(invalidPayloadResults, [false, false, false, false, false, false],
        'Malformed native close requests must not display a confirmation');
      await hidden(page, '#exit-modal');
      const unavailableBridgeResults = await page.evaluate(() => {
        const api = window.pywebview.api, results = [];
        for (const method of ['confirm_window_close', 'cancel_window_close']) {
          const original = api[method]; delete api[method];
          results.push(window.AppCloseConfirmation.show({ count: 2, token: 'bridge-unavailable' }));
          api[method] = original;
        }
        return results;
      });
      assert.deepEqual(unavailableBridgeResults, [false, false], 'Both native close callbacks are required');
      await visible(page, '#update-notice-modal');
      await page.click('#tb-close'); await visible(page, '#exit-modal');
      assert.equal(await page.locator('#exit-modal').getAttribute('role'), 'dialog');
      assert.equal(await page.locator('#exit-cancel').evaluate(element => element === document.activeElement), true,
        'Exit confirmation initially focuses the safe cancel action');
      await page.keyboard.press('Escape'); await hidden(page, '#exit-modal');
      await visible(page, '#update-notice-modal');
      assert.equal((await confirmations()).length, 0, 'Escape must never confirm native app shutdown');
      assert.equal((await cancellations()).length, 1);
      await page.click('#update-notice-later'); await hidden(page, '#update-notice-modal');
      await selectSession(page);
      const themes = await page.locator('#theme-select option').evaluateAll(options => options.map(option => option.value));
      for (const theme of themes) {
        await page.selectOption('#theme-select', theme);
        await page.locator('#term-host .xterm:visible').click();
        await page.click('#tb-close'); await visible(page, '#exit-modal');
        assert.match(await page.locator('#exit-count').innerText(), /2/);
        const colors = await page.locator('#exit-modal .modal').evaluate(element => {
          const style = getComputedStyle(element), palette = getComputedStyle(document.documentElement);
          const rgb = value => {
            const hex = value.trim();
            if (!/^#[\da-f]{6}$/i.test(hex)) throw new Error('Expected explicit palette color: ' + value);
            return `rgb(${[1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16)).join(', ')})`;
          };
          return { background: style.backgroundColor, color: style.color,
            expectedBackground: rgb(palette.getPropertyValue('--panel-solid')),
            expectedColor: rgb(palette.getPropertyValue('--text')) };
        });
        assert.equal(colors.background, colors.expectedBackground, `Exit dialog background follows ${theme}`);
        assert.equal(colors.color, colors.expectedColor, `Exit dialog text follows ${theme}`);
        assert.equal(await page.evaluate(() => window.AppCloseConfirmation.show(window.__uiClosePayload)), true);
        assert.equal(await page.locator('#exit-modal.show').count(), 1, 'Repeated native close request must reuse one dialog');
        if (['light', 'dark', 'carbonfox'].includes(theme)) {
          await page.mouse.move(50, 220);
          assert.equal(await page.locator('#exit-cancel').evaluate(element => element === document.activeElement), true,
            'Theme screenshot retains the initial cancel focus');
          await settledScreenshot(page, `exit-confirmation-${theme}.png`);
        }
        await page.locator('#exit-cancel').focus();
        for (const key of ['Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
          await page.keyboard.press(key);
          assert.equal(await page.locator('#exit-modal').evaluate(element => element.contains(document.activeElement)), true,
            `${key} remains inside the close dialog throughout forward and backward focus cycles`);
        }
        await page.click('#exit-cancel'); await hidden(page, '#exit-modal');
        assert.equal(await page.evaluate(() => document.activeElement.classList.contains('xterm-helper-textarea')), true,
          'Cancel restores the terminal focus preserved by pointer use of window controls');
      }
      assert.equal((await confirmations()).length, 0, 'Theme previews and cancellation must never close the app');
      await page.click('#tb-close'); await visible(page, '#exit-modal');
      await page.evaluate(() => { window.__holdCloseConfirmation = true; });
      await page.click('#exit-confirm');
      await waitUntil(async () => (await confirmations()).length === 1, 'Confirm must invoke the native confirmation bridge once');
      for (const control of ['#exit-close', '#exit-cancel', '#exit-confirm']) {
        assert.equal(await page.isDisabled(control), true, `${control} is disabled while shutdown is pending`);
      }
      await page.evaluate(() => {
        window.AppCloseConfirmation.show(window.__uiClosePayload);
        document.getElementById('exit-confirm').click();
      });
      await page.keyboard.press('Escape');
      assert.equal((await confirmations()).length, 1, 'Repeated requests and clicks while closing must not duplicate shutdown');
      await visible(page, '#exit-modal');
      await page.evaluate(() => { window.__holdCloseConfirmation = false; window.__releaseCloseConfirmation(); });
      await hidden(page, '#exit-modal');
      assert.equal((await confirmations())[0].value, await page.evaluate(() => window.__uiClosePayload.token),
        'Native confirmation must carry the current close request token');
      for (const reason of ['invalid_token', 'update_in_progress', 'close_failed']) {
        await page.evaluate(value => { window.__closeConfirmationResponse = { ok: false, reason: value }; }, reason);
        await page.click('#tb-close'); await visible(page, '#exit-modal');
        await page.click('#exit-confirm');
        await page.waitForFunction(() => document.getElementById('exit-error').textContent.trim().length > 0);
        await visible(page, '#exit-modal');
        await page.click('#exit-cancel'); await hidden(page, '#exit-modal');
      }
      assert.equal((await confirmations()).length, 4, 'Only the one successful confirm and three explicit failure attempts invoke shutdown');
      await page.evaluate(() => { window.__closeCancellationResponse = { ok: false, reason: 'invalid_token' }; });
      await page.click('#tb-close'); await visible(page, '#exit-modal');
      await page.click('#exit-cancel'); await hidden(page, '#exit-modal');
      assert.equal((await confirmations()).length, 4, 'Cancelling an expired request never invokes confirmation');
    }, { updateAvailable: true });
  } finally {
    await browser.close();
    report.completedAt = new Date().toISOString();
    report.passed = report.failures.length === 0;
    fs.writeFileSync(path.join(output, 'focus-workspace-qa.json'), JSON.stringify(report, null, 2));
  }
  if (report.failures.length) process.exitCode = 1;
  console.log(`Report: ${path.join(output, 'focus-workspace-qa.json')}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
