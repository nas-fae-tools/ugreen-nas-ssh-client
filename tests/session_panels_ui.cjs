'use strict';
const fs = require('node:fs'), path = require('node:path'), Module = require('node:module');
const assert = require('node:assert/strict');
const harness = path.join(__dirname, 'focus_workspace_ui.cjs');
const h = new Module(harness, module); h.filename = harness; h.paths = Module._nodeModulePaths(__dirname);
h._compile(fs.readFileSync(harness, 'utf8').replace(
  'main().catch(error => { console.error(error); process.exitCode = 1; });',
  'module.exports={fixture,chromium,selectSession,waitUntil,setBrowser:b=>browser=b};'), harness);
const {fixture, chromium, selectSession, waitUntil, setBrowser} = h.exports;

(async () => {
  const browser = await chromium.launch({headless:true, executablePath:process.env.EDGE_PATH});
  setBrowser(browser);
  let f;
  try {
    f = await fixture();
    const p = f.page, a = 'fixture-a', b = 'fixture-b';
    const press = selector => p.locator(selector).evaluate(el => el.click());
    const row = sid => `.session-item[data-sid="${sid}"] `;
    const file = sid => p.waitForFunction(s => document.querySelector(`#sftp-list [data-name="${s}.txt"]`) &&
      !document.getElementById('sftp-up').disabled, sid);
    const select = async sid => { await selectSession(p,sid); await file(sid); };
    const text = selector => p.locator(selector).textContent();
    await p.evaluate(() => {
      const original = window.fetch;
      window.calls = []; window.holds = {}; window.modes = {};
      for (const sid of ['fixture-a','fixture-b']) window.__toolSessionInfo(sid).toolToken = 'gen-' + sid;
      // Deliberately ignore abort signals: a late transport response must still be harmless.
      window.fetch = async (url, options={}) => {
        const u = new URL(url,location.href), query = Object.fromEntries(u.searchParams);
        const kind = u.pathname.split('/').at(-1);
        if (!['list','services','smart','begin','upload','cancel','download-to'].includes(kind)) return original(url,options);
        const mode = modes[kind];
        calls.push({kind,query});
        if (mode === 'hold') await new Promise(resolve => holds[kind] = resolve);
        const ok = data => Response.json({ok:true,data});
        const fail = message => Response.json({ok:false,message});
        if (mode === 'fail') return fail('fixture timeout');
        if (kind === 'list') {
          if (mode === 'unavailable') return fail(query.shell === '1' ? '终端视图需要密码' : 'SFTP 未就绪');
          if (query.path === '/missing') return fail('denied');
          return ok({items:[{name:query.sid+'.txt',size:1}]});
        }
        if (kind === 'services') return ok(mode === 'partial' ? {complete:false,services:[],notes:['timeout']} :
          {complete:true,services:[{name:query.sid+'.service',category:'system'}]});
        if (kind === 'smart') return ok({disks:[{name:query.sid,model:'obsolete',health:'PASSED'}]});
        if (kind === 'begin') return ok({upload_id:'pending'});
        return ok({});
      };
    });
    const mode = (kind,value) => p.evaluate(([k,v]) => { modes[k]=v; delete holds[k]; },[kind,value]);
    const held = k => p.waitForFunction(k => !!holds[k],k);
    const release = k => p.evaluate(k => { holds[k](); delete modes[k]; },k);
    const calls = k => p.evaluate(k => calls.filter(x => x.kind === k),k);
    await mode('list','hold'); await selectSession(p,a); await held('list');
    await p.evaluate(() => delete modes.list); await select(b); await release('list');
    assert.equal(await text('#sftp-list .nm'), b+'.txt');
    await p.evaluate(() => { document.getElementById('sftp-path').value='/missing'; SFTP.goto(); });
    await p.waitForFunction(() => document.getElementById('sftp-foot').textContent.includes('denied'));
    assert.equal(await p.inputValue('#sftp-path'),'/'); assert.equal(await text('#sftp-list .nm'), b+'.txt');
    const n = (await calls('list')).length;
    await mode('list','unavailable'); await press('#sftp-refresh');
    await p.waitForFunction(() => document.getElementById('sftp-foot').textContent.includes('加载失败'));
    assert.equal((await calls('list')).length-n,2); await mode('list','normal');
    console.log('PASS late directory response, failed navigation and bounded fallback');

    for (const cancel of [false,true]) {
      await select(a); await mode('begin','hold');
      await p.evaluate(() => { window.job = SFTP.upload(new File(['abc'],'a.bin')); });
      await held('begin');
      if (cancel) await press('#sp-cancel'); else await select(b);
      await release('begin'); await p.evaluate(() => window.job);
      assert.equal((await calls('upload')).length,0);
      assert.equal((await calls('cancel')).at(-1).query.token,'gen-'+a);
      assert.equal(await p.locator('#sftp-progress').isHidden(),true);
    }
    await mode('begin','fail'); await p.evaluate(() => SFTP.upload(new File(['abc'],'b.bin')));
    assert.equal(await p.locator('#sftp-progress').isHidden(),true);
    await p.evaluate(() => {
      window.pywebview.api.pick_save_path = () => new Promise(resolve => window.save = resolve);
      document.querySelector('#sftp-list .file').click(); window.job = SFTP.download();
    });
    await select(b); await p.evaluate(() => { window.save('test-only'); return window.job; });
    assert.equal((await calls('download-to')).length,0);
    console.log('PASS delayed upload, cancelled preparation, failed creation and delayed save dialog');

    for (const kind of ['services','smart']) {
      await select(a); await mode(kind,'hold'); await press('#btn-'+kind); await press('#'+kind+'-check');
      await held(kind); await press('#'+kind+'-close'); await select(b); await press('#btn-'+kind);
      await release(kind); await mode(kind,'fail'); await press('#'+kind+'-check');
      await p.waitForFunction(k => !document.getElementById(k+'-check').disabled,kind);
      assert.doesNotMatch(await text('#'+kind+'-result'),/fixture-a|obsolete/);
      assert.match(await text('#'+kind+'-summary'),/检测失败/);
      await press('#'+kind+'-close');
    }
    await press('#btn-services');
    for (const value of ['success','partial','fail']) {
      await mode('services',value); await press('#services-check');
      await p.waitForFunction(() => !document.getElementById('services-check').disabled);
      if (value === 'partial') {
        assert.match(await text('#services-summary'),/未完成/);
        assert.doesNotMatch(await text('#services-result'),/一切正常/);
      } else assert.match(await text('#services-result'),/fixture-b.service/);
    }
    await press('#services-close');
    console.log('PASS service and SMART isolation, incomplete results preserve last complete scan');
    await press(row(a)+'.stop'); await p.locator(row(a)+'.reconn').waitFor({state:'attached'});
    await press(row(a)+'.reconn'); await p.locator(row(a)+'.stop').waitFor({state:'attached'});
    await press('#sftp-refresh'); await file(b);
    assert.equal((await calls('list')).at(-1).query.sid,b);
    const webs = () => f.evidence.sockets.filter(o=>o.sid===b).length;
    await p.evaluate(() => TermMgr.attach('fixture-b').ws.close());
    await p.waitForFunction(() => window.__toolSessionInfo('fixture-b').status==='connecting');
    await press(row(b)+'.stop'); await p.locator(row(b)+'.reconn').waitFor({state:'attached'});
    const before = webs(); await press(row(b)+'.reconn'); await file(b);
    await waitUntil(()=>webs()>before,'manual WebSocket absent'); await p.waitForTimeout(1700);
    assert.equal(webs()-before,1);
    await press(row(a)+'.close'); await p.locator(row(a)+'.name').waitFor({state:'detached'});
    await press('#tab-tool'); await press('[data-module="volscan"]');
    await p.route('**/api/volume/occupants?*',r=>r.fulfill({json:{ok:true,data:{mount:'/volume2',mounts:['/volume2'],total:1,services:[{unit:'only-b.service'}]}}}));
    await press('#tool-detect'); await p.locator('#volscan-mount').waitFor();
    await press(row(b)+'.close'); await p.locator(row(b)+'.name').waitFor({state:'detached'});
    assert.equal(await p.evaluate(()=>window.__currentSid),null);
    assert.equal(await p.locator('#volscan-mount,.sftp-row').count(),0);
    assert.doesNotMatch(await text('#tool-body'),/only-b/);
    assert.deepEqual(f.evidence.pageErrors,[]); assert.deepEqual(f.evidence.violations,[]);
    console.log('PASS background reconnect, cancelled old retry and last-session cleanup');
  } finally { await f?.close(); await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
