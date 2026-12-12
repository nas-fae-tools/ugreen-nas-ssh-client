'use strict';
// Actual source or packaged frontend. All NAS requests are intercepted offline.
const fs=require('node:fs'),path=require('node:path'),Module=require('node:module'),assert=require('node:assert/strict');
const repo=path.resolve(__dirname,'..');
const harnessPath=path.join(repo,'tests/focus_workspace_ui.cjs');
const h=new Module(harnessPath,module);h.filename=harnessPath;h.paths=Module._nodeModulePaths(path.dirname(harnessPath));
h._compile(fs.readFileSync(harnessPath,'utf8').replace('main().catch(error => { console.error(error); process.exitCode = 1; });','module.exports={fixture,chromium,output,setBrowser:b=>browser=b};'),harnessPath);
const {fixture,chromium,output,setBrowser}=h.exports;
const report={scope:'Production frontend regression; all NAS/native requests intercepted offline',cases:[]};
const lvm=(vg='vg_a')=>({ok:true,vgs:[{name:vg,free:'100G',lvs:[{name:'data',size:'1T'}]}],snaps:[{vg,name:'older-snap',origin:'other',size:'9G',origin_mounted:false}],free_loops:['/dev/loop9'],overlay_free:'100G'});
const volumes=[{num:'1',mount:'/volume1',short:'volume1',health:'ok',data:{pct:40},unalloc_h:'20G',used:'40G',size:'100G',use_pct:'40%',balance:{state:'none'}}];
const vol=(services=['alpha.service','beta.service'])=>({ok:true,complete:true,scan_id:'scan-a',scanned_at:Date.now()/1000,mount:'/volume1',mounts:['/volume1','/volume2'],total:services.length,services:services.map(unit=>({unit,count:1})),sessions:[],loose:[],containers:[],nfs:{exports:[],active:false}});
const json=(route,data)=>route.fulfill({json:{ok:true,data}});
async function setup(){
 const f=await fixture();f.calls=[];f.handlers={};
 const recovery = new Map();
 await f.context.route('**/api/**',async r=>{
  const u=new URL(r.request().url()),p=u.pathname;
  if(!/^\/api\/(lvm|snapshot|btrfs|volume)\//.test(p))return r.fallback();
  const entry={method:r.request().method(),path:p,query:Object.fromEntries(u.searchParams)};f.calls.push(entry);
  if(f.handlers[p])return f.handlers[p](r,u,entry);
  if(p==='/api/lvm/info')return json(r,lvm(u.searchParams.get('sid')==='fixture-b'?'vg_b':'vg_a'));
  const {sid,unit,action}=entry.query;
  if(p==='/api/volume/occupants')return json(r,{...vol(),device:'253:1',recovery:[...(recovery.get(sid)||[])]});
  if(p==='/api/volume/service'){
   const rows=(recovery.get(sid)||[]).filter(x=>x.unit!==unit);
   if(action==='stop')rows.push({unit,mount:'/volume1',device:'253:1',status:'stopped'});
   recovery.set(sid,rows);return json(r,{ok:true,msg:'fixture action succeeded'});
  }
  if(['/api/btrfs/scan','/api/btrfs/overview','/api/btrfs/balance/overview'].includes(p))return json(r,{ok:true,volumes});
  if(p==='/api/btrfs/balance/status')return json(r,{ok:true,state:'running',progress:{pct:20,done:2,total:10},text:'Balance is running'});
  if(p==='/api/snapshot/restore/progress')return json(r,{status:'none'});
  if(p.startsWith('/api/snapshot/'))return json(r,{ok:true,msg:'fixture operation succeeded'});
  if(p==='/api/btrfs/balance/start')return json(r,{ok:true,msg:'fixture started',log:'/tmp/fixture.log'});
  if(p==='/api/btrfs/info')return json(r,{ok:true,mount:'/volume1',data:{size_h:'90G',used_h:'45G',pct:50},warnings:[]});
  return json(r,{ok:true,msg:'fixture'});
 });
 await selectSession(f,'fixture-a');return f;
}
async function selectSession(f,s){await f.page.locator(`.session-item[data-sid="${s}"] .name`).click();await f.page.locator('#tab-tool').click();}
async function enter(f,m){const p=f.page;if(await p.locator('#tool-back').isVisible())await p.locator('#tool-back').click();await p.locator(`[data-module="${m}"]`).click();await p.locator('#tool-detect').click();await p.locator(m==='snapshot'?'#snap-size':m==='volscan'?'#volscan-mount':'#btrfs-health').waitFor();if(m==='btrfs'){await p.locator('.bf-vol-card').first().click();await p.locator('#btrfs-dusage').waitFor();}}
async function prepareCreate(f){await enter(f,'snapshot');await f.page.selectOption('#snap-vg','vg_a');await f.page.selectOption('#snap-lv','data');}
async function stopAll(f){await f.page.locator('#volscan-stopall').click();await f.page.locator('#volscan-stopall-go').click();}
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};}
async function screenshot(f,name){await f.page.locator('#sftp-pane').screenshot({path:path.join(output,name+'.png')});}
async function test(name,fn){let f;try{f=await setup();const evidence=await fn(f);assert.deepEqual(f.evidence.pageErrors,[]);assert.deepEqual(f.evidence.violations,[]);report.cases.push({name,status:'PASS',evidence,calls:f.calls});console.log('PASS',name);}catch(e){report.cases.push({name,status:'TEST_ERROR',error:e.stack,calls:f?.calls});console.error('TEST_ERROR',name,e.message);if(f)await screenshot(f,'error-'+report.cases.length).catch(()=>{});}finally{if(f)await f.close();}}

(async()=>{
 fs.mkdirSync(output,{recursive:true});const browser=await chromium.launch({headless:true,executablePath:process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});setBrowser(browser);
 try{
  await test('UI-01 failed service remains failed',async f=>{
   f.handlers['/api/volume/occupants']=r=>json(r,vol(['alpha.service']));
   f.handlers['/api/volume/service']=r=>json(r,{ok:false,msg:'fixture: Permission denied'});
   await enter(f,'volscan');await stopAll(f);await f.page.waitForTimeout(250);
   const text=await f.page.locator('#tool-log').innerText();assert(text.includes('Permission denied'));assert.equal(await f.page.locator('#volscan-startlast').count(),0);await screenshot(f,'service-failed-but-recorded');return {actual:text,expected:'Failure shown; no successful stopped entry'};
  });
  await test('UI-02 batch stop remains on original NAS',async f=>{
   const gate=deferred(),seen=deferred();let n=0;
   f.handlers['/api/volume/service']=async r=>{if(++n===1){seen.resolve();await gate.promise;}return json(r,{ok:true,msg:'stopped'});};
   await enter(f,'volscan');await stopAll(f);await seen.promise;await selectSession(f,'fixture-b');await enter(f,'volscan');gate.resolve();
   await f.page.waitForTimeout(300);const stops=f.calls.filter(x=>x.path==='/api/volume/service');assert.equal(stops.length,2);assert.deepEqual(stops.map(x=>x.query.sid),['fixture-a','fixture-a']);
   return {actual:stops,expected:'Both alpha and beta stop requests must remain on fixture-a'};
  });
  await test('UI-03 batch recovery remains on original NAS',async f=>{
   await enter(f,'volscan');await stopAll(f);await f.page.locator('#volscan-startlast').waitFor();
   const gate=deferred(),seen=deferred();let n=0;
   f.handlers['/api/volume/service']=async r=>{if(++n===1){seen.resolve();await gate.promise;}return json(r,{ok:true,msg:'started'});};
   await f.page.locator('#volscan-startlast').click();await seen.promise;await selectSession(f,'fixture-b');await enter(f,'volscan');gate.resolve();await f.page.waitForTimeout(300);
   const starts=f.calls.filter(x=>x.path==='/api/volume/service'&&x.query.action==='start');assert.deepEqual(starts.map(x=>x.query.sid),['fixture-a','fixture-a']);return {actual:starts,expected:'Both restart requests must stay on fixture-a'};
  });
  await test('UI-04 balance rejection stays failed',async f=>{
   f.handlers['/api/btrfs/balance/start']=r=>json(r,{ok:false,msg:'fixture: already running, start rejected'});
   await enter(f,'btrfs');await f.page.locator('#btrfs-start').click();await f.page.waitForTimeout(150);
   const result=await f.page.locator('#btrfs-result').innerText(),cls=await f.page.locator('#btrfs-result .result-msg').getAttribute('class'),log=await f.page.locator('#tool-log').innerText();
   assert(cls.includes('err')&&!log.includes('balance 已启动'));await screenshot(f,'balance-rejected-shown-success');return {result,cls,log,expected:'Rejected start stays failed and does not start a polling job'};
  });
  await test('UI-05 create failure has no success log',async f=>{
   f.handlers['/api/snapshot/create']=r=>json(r,{ok:false,msg:'fixture: lvcreate failed'});
   await prepareCreate(f);await f.page.locator('#snap-create').click();await f.page.waitForFunction(()=>document.getElementById('snap-result')?.textContent.includes('lvcreate failed'));assert(!(await f.page.locator('#tool-log').innerText()).includes('快照创建成功'));
   const text=await f.page.locator('#tool-log').innerText();await screenshot(f,'snapshot-create-false-success');return {actual:text,expected:'Retain lvcreate error; never append creation success'};
  });
  await test('UI-06 delete failure has no success log',async f=>{
   f.handlers['/api/snapshot/delete']=r=>json(r,{ok:false,msg:'fixture: lvremove failed'});
   await enter(f,'snapshot');await f.page.locator('[data-action="snap-delete"]').click();await f.page.locator('#snap-confirm').click();await f.page.waitForFunction(()=>document.getElementById('snap-result')?.textContent.includes('lvremove failed'));assert(!(await f.page.locator('#tool-log').innerText()).includes('快照已删除'));
   return {actual:await f.page.locator('#tool-log').innerText(),expected:'Deletion failure retained; no deletion success message'};
  });
  await test('UI-07 duplicate create is single flight',async f=>{
   const gate=deferred();f.handlers['/api/snapshot/create']=async r=>{await gate.promise;return json(r,{ok:false,msg:'fixture release'});};
   await prepareCreate(f);await f.page.locator('#snap-create').click();await f.page.locator('#snap-create').evaluate(el=>el.click());await f.page.waitForTimeout(100);
   const calls=f.calls.filter(x=>x.path==='/api/snapshot/create');assert.equal(calls.length,1);gate.resolve();await f.page.waitForTimeout(100);return {actual:calls,expected:'One in-flight snapshot mutation for the same target'};
  });
  await test('UI-08 session inputs and topology restored',async f=>{
   await prepareCreate(f);await f.page.fill('#snap-size','17G');await f.page.fill('#snap-img','/overlay/a-only.img');
   await selectSession(f,'fixture-b');await enter(f,'snapshot');await selectSession(f,'fixture-a');
   const before={vg:await f.page.inputValue('#snap-vg'),size:await f.page.inputValue('#snap-size'),img:await f.page.inputValue('#snap-img'),dataset:await f.page.locator('#tool-body').getAttribute('data-vgs')};
   await f.page.selectOption('#snap-vg','vg_a');const options=await f.page.locator('#snap-lv option').allTextContents();
   assert.equal(before.size,'17G');assert.equal(before.img,'/overlay/a-only.img');assert(before.dataset.includes('vg_a'));assert(options.some(x=>x.includes('data')));await screenshot(f,'snapshot-session-form-corrupted');return {actual:before,lvOptions:options,expected:'Restore 17G, a-only.img and vg_a/data metadata'};
  });
  await test('UI-09 create completion refreshes original NAS',async f=>{
   const gate=deferred(),seen=deferred();f.handlers['/api/snapshot/create']=async r=>{seen.resolve();await gate.promise;return json(r,{ok:true,msg:'created on A',img_path:'/overlay/a.img'});};
   await prepareCreate(f);await f.page.locator('#snap-create').click();await seen.promise;await selectSession(f,'fixture-b');await enter(f,'snapshot');const start=f.calls.length;gate.resolve();await f.page.waitForTimeout(250);
   const refresh=f.calls.slice(start).filter(x=>x.path==='/api/lvm/info');assert(refresh.some(x=>x.query.sid==='fixture-a'));assert(!refresh.some(x=>x.query.sid==='fixture-b'));assert(!(await f.page.locator('#tool-log').innerText()).includes('快照创建成功'));
   return {actual:refresh,expected:'A completion updates only A state, not B log or refresh'};
  });
  await test('UI-10 restore polling remains on original NAS',async f=>{
   f.handlers['/api/snapshot/restore']=r=>json(r,{ok:true,merging:true,msg:'fixture merging'});
   await enter(f,'snapshot');await f.page.locator('[data-action="snap-restore"]').click();await f.page.locator('#snap-confirm').click();await f.page.waitForFunction(()=>document.getElementById('tool-log')?.textContent.includes('正在监视进度'));
   await selectSession(f,'fixture-b');await enter(f,'snapshot');await f.page.waitForTimeout(2200);
   const calls=f.calls.filter(x=>x.path==='/api/snapshot/restore/progress');assert(calls.length&&calls[0].query.sid==='fixture-a');return {actual:calls,expected:'Restore progress polling stays on A'};
  });
  await test('UI-11 progressive buttons survive navigation',async f=>{
   await enter(f,'btrfs');await f.page.locator('#btrfs-prog').click();await f.page.locator('#btrfs-prog-go').waitFor();
   await f.page.locator('#tool-back').click();await f.page.locator('[data-module="btrfs"]').click();await f.page.locator('#btrfs-prog-go').click();await f.page.waitForTimeout(200);
   const starts=f.calls.filter(x=>x.path==='/api/btrfs/balance/start');assert.equal(starts.length,1);return {startRequests:0,buttonStillPresent:await f.page.locator('#btrfs-prog-go').count(),expected:'Restored progressive configuration retains working listeners'};
  });
  await test('UI-12 mount change invalidates scan',async f=>{
   f.handlers['/api/volume/occupants']=r=>json(r,vol(['volume1-only.service']));await enter(f,'volscan');await f.page.selectOption('#volscan-mount','/volume2');assert(await f.page.locator('#volscan-stopall').isDisabled());await f.page.locator('#volscan-stopall').evaluate(el=>el.click());await f.page.waitForTimeout(150);
   const stops=f.calls.filter(x=>x.path==='/api/volume/service');assert.equal(stops.length,0);
   return {selectedMountBeforeStop:'/volume2',actual:stops,expected:'Require a fresh scan or visibly bind operation to old /volume1 before stopping'};
  });
  await test('UI-13 NFS never accompanied by safe unmount promise',async f=>{
   f.handlers['/api/volume/occupants']=r=>json(r,{...vol([]),nfs:{exports:['/volume1/share'],active:true}});await enter(f,'volscan');
   const text=await f.page.locator('#volscan-result').innerText();assert(text.includes('NFS 导出占用')&&!text.includes('可直接 umount'));await screenshot(f,'nfs-contradictory-unmount');return {actual:text,expected:'No safe-unmount claim while NFS export involvement remains'};
  });
  await test('UI-14 delayed balance poll remains on original NAS',async f=>{
   await enter(f,'btrfs');await f.page.locator('#btrfs-start').click();await f.page.waitForFunction(()=>document.getElementById('tool-log')?.textContent.includes('balance 已启动'));
   await selectSession(f,'fixture-b');await enter(f,'btrfs');await f.page.waitForTimeout(3200);const polls=f.calls.filter(x=>x.path==='/api/btrfs/balance/status');assert(polls.some(x=>x.query.sid==='fixture-a'));assert(!polls.some(x=>x.query.sid==='fixture-b'));return {actual:polls,expected:'The delayed poll must retain A sid'};
  });
  await test('UI-15 reconnect generation stops remaining batch actions',async f=>{
   await f.page.evaluate(()=>{const original=window.__toolSessionInfo;window.__fixtureToken='generation-1';window.__toolSessionInfo=s=>({...original(s),toolToken:window.__fixtureToken});Tool.show('fixture-a');});
   const gate=deferred(),seen=deferred();f.handlers['/api/volume/service']=async r=>{seen.resolve();await gate.promise;return json(r,{ok:true,msg:'stopped'});};
   await enter(f,'volscan');await stopAll(f);await seen.promise;
   await f.page.evaluate(()=>{window.__fixtureToken='generation-2';Tool.show('fixture-a');});gate.resolve();await f.page.waitForTimeout(250);
   const requests=f.calls.filter(x=>x.path==='/api/volume/service');assert.equal(requests.length,1);assert.equal(requests[0].query.token,'generation-1');return {requests};
  });
  await test('UI-16 failed recovery remains available',async f=>{
   await enter(f,'volscan');await stopAll(f);await f.page.locator('#volscan-startlast').waitFor();
   f.handlers['/api/volume/service']=r=>json(r,{ok:false,msg:'fixture recovery failure'});
   await f.page.locator('#volscan-startlast').click();await f.page.waitForTimeout(250);
   assert((await f.page.locator('#volscan-startlast').innerText()).includes('2'));assert((await f.page.locator('#tool-log').innerText()).includes('fixture recovery failure'));return {retained:2};
  });
  await test('UI-17 incomplete scan blocks stop',async f=>{
   f.handlers['/api/volume/occupants']=r=>json(r,{...vol(),complete:false,issues:['fuser incomplete']});
   await enter(f,'volscan');assert(await f.page.locator('#volscan-stopall').isDisabled());assert((await f.page.locator('#volscan-result').innerText()).includes('扫描不完整'));return {blocked:true};
  });
  await test('UI-18 snapshot deletion requires explicit target confirmation',async f=>{
   await enter(f,'snapshot');await f.page.locator('[data-action="snap-delete"]').click();
   assert.equal(f.calls.filter(x=>x.path==='/api/snapshot/delete').length,0);
   const text=await f.page.locator('#snap-result').innerText();assert(text.includes('vg_a/older-snap')&&text.includes('other'));
   await f.page.locator('#snap-confirm-cancel').click();assert.equal(f.calls.filter(x=>x.path==='/api/snapshot/delete').length,0);return {cancelled:true};
  });
  await test('UI-19 failed progressive status stops automatic continuation',async f=>{
   await enter(f,'btrfs');await f.page.locator('#btrfs-prog').click();await f.page.locator('#btrfs-prog-go').click();
   await f.page.waitForTimeout(150);f.handlers['/api/btrfs/balance/status']=r=>json(r,{ok:false,msg:'fixture disconnected'});
   await f.page.locator('#btrfs-status-btn').click();await f.page.waitForTimeout(150);
   assert((await f.page.locator('#btrfs-result').innerText()).includes('状态查询失败'));assert.equal(f.calls.filter(x=>x.path==='/api/btrfs/balance/start').length,1);return {continuationStopped:true};
  });
  for(const automatic of [false,true])await test(`UI-${automatic?21:20} ${automatic?'automatic':'manual'} reconnect refreshes snapshot generation and topology`,async f=>{
   await prepareCreate(f);
   await f.context.route('**/api/sessions/fixture-a/reconnect',r=>json(r,{sid:'fixture-a',name:'工作 NAS',host:'192.0.2.22',port:22,username:'root',status:'connected',toolToken:'generation-new',sftpAvailable:true}));
   f.handlers['/api/lvm/info']=(r,u)=>json(r,lvm(u.searchParams.get('token')==='generation-new'?'vg_new':'vg_old'));
   if(automatic){
    await f.page.evaluate(()=>{const s=TermMgr.attach('fixture-a');s.ws.onmessage({data:JSON.stringify({type:'session_gone',reason:'fixture reconnect'})});});
   }else{
    await f.page.evaluate(()=>window.dispatchEvent(new CustomEvent('termstatus',{detail:{sid:'fixture-a',status:'error'}})));
    await f.page.locator('.session-item[data-sid="fixture-a"] .reconn').click();
   }
   await f.page.waitForFunction(()=>!!document.querySelector('#snap-vg option[value="vg_new"]'));
   await f.page.selectOption('#snap-vg','vg_new');await f.page.selectOption('#snap-lv','data');
   assert.equal(await f.page.evaluate(()=>window.__toolSessionInfo('fixture-a').toolToken),'generation-new');
   await f.page.locator('#snap-create').click();await f.page.waitForTimeout(180);
   const creates=f.calls.filter(x=>x.path==='/api/snapshot/create');
   assert.equal(creates.length,1);assert.equal(creates[0].query.token,'generation-new');assert.equal(creates[0].query.vg,'vg_new');
   return {creates};
  });
  await test('UI-22 stale probe cannot poison a new connection or block its fresh probe',async f=>{
   await prepareCreate(f);const gate=deferred(),seen=deferred();
   f.handlers['/api/lvm/info']=async(r,u)=>{
    if(u.searchParams.get('token')==='generation-new')return json(r,lvm('vg_new'));
    seen.resolve();await gate.promise;return json(r,lvm('vg_stale'));
   };
   await f.page.locator('#tool-detect').click();await seen.promise;
   await f.page.evaluate(()=>window.dispatchEvent(new CustomEvent('sessionreconnected',{detail:{sid:'fixture-a',data:{sid:'fixture-a',status:'connected',toolToken:'generation-new'}}})));
   await f.page.waitForFunction(()=>!!document.querySelector('#snap-vg option[value="vg_new"]'));
   await f.page.selectOption('#snap-vg','vg_new');
   gate.resolve();await f.page.waitForTimeout(150);
   assert.equal(await f.page.inputValue('#snap-vg'),'vg_new');return {freshProbeAccepted:true};
  });
  await test('UI-23 critical services remain visible and never enter batch stop requests',async f=>{
   const protectedUnits=['ssh.service','sshd.service','nginx.service','gateway_serv.service','entry_serv.service','nasagent_serv.service','net_serv.service','ctl_serv.service','ugos_serv.service','ugbus.service','redis-server.service','redis.service','storage_serv.service','systemd-networkd.service','redis-server@cache.service'];
   f.handlers['/api/volume/occupants']=r=>json(r,vol([...protectedUnits,'alpha.service']));
   await enter(f,'volscan');
   const rows=f.page.locator('#volscan-result .volscan-list-box');
   assert.equal(await rows.locator('.muted').count(),protectedUnits.length);
   for(const unit of protectedUnits)assert((await rows.innerText()).includes(unit));
   await f.page.locator('#volscan-stopall').click();
   assert((await f.page.locator('#volscan-stopall-go').innerText()).includes('1 项'));
   await f.page.locator('#volscan-stopall-go').click();
   await f.page.waitForFunction(()=>document.getElementById('tool-log')?.textContent.includes('成功 1/1'));
   const stops=f.calls.filter(x=>x.path==='/api/volume/service'&&x.query.action==='stop');
   assert.deepEqual(stops.map(x=>x.query.unit),['alpha.service']);
   await screenshot(f,'protected-critical-services');
   return {protectedUnits,stops};
  });
  await test('UI-24 backend-marked critical units leave no stop confirmation',async f=>{
   f.handlers['/api/volume/occupants']=r=>json(r,{...vol([]),services:[{unit:'future-core.service',count:1,protected:true,protection_reason:'管理入口依赖'}]});
   await enter(f,'volscan');
   assert((await f.page.locator('#volscan-result').innerText()).includes('已保护 · 管理入口依赖'));
   await f.page.locator('#volscan-stopall').click();
   assert.equal(await f.page.locator('#volscan-stopall-go').count(),0);
   assert((await f.page.locator('#volscan-result').innerText()).includes('当前没有可停用的应用'));
   assert.equal(f.calls.filter(x=>x.path==='/api/volume/service').length,0);
   return {stopRequests:0};
  });
  await test('UI-25 old ctl service recovery stays available as start only',async f=>{
   let restored=false;
   f.handlers['/api/volume/occupants']=r=>json(r,{...vol(['ctl_serv.service']),device:'253:1',recovery:restored?[]:[{unit:'ctl_serv.service',mount:'/volume1',device:'253:1',kind:'服务',status:'stopped'}]});
   f.handlers['/api/volume/service']=(r,u)=>{assert.equal(u.searchParams.get('unit'),'ctl_serv.service');assert.equal(u.searchParams.get('action'),'start');restored=true;return json(r,{ok:true,msg:'restored'});};
   await enter(f,'volscan');await f.page.locator('#volscan-startlast').click();
   await f.page.locator('#volscan-startlast').waitFor({state:'detached'});
   const actions=f.calls.filter(x=>x.path==='/api/volume/service');assert.equal(actions.length,1);
   return {actions};
  });
  await test('UI-27 only matching volume recovery; login scopes are display only',async f=>{
   f.handlers['/api/volume/occupants']=r=>json(r,{...vol(['demo.service']),device:'253:1',
    sessions:[{unit:'session-42.scope',comm:['sshd','bash']}],recovery:[
     {unit:'ok.service',mount:'/volume1',device:'253:1'},{unit:'other.service',mount:'/volume2',device:'253:2'},
     {unit:'replaced.service',mount:'/volume1',device:'253:9'},{unit:'unknown.service'}]});
   await enter(f,'volscan');
   assert.equal(f.calls.find(c=>c.path==='/api/volume/occupants').query.mount,'');
   assert.match(await f.page.locator('#volscan-result').innerText(),/session-42.scope/);
   await f.page.click('#volscan-startlast');
   await f.page.waitForFunction(()=>document.querySelector('#tool-log')?.textContent.includes('恢复完成'));
   await stopAll(f);
   await f.page.waitForFunction(()=>document.querySelector('#tool-log')?.textContent.includes('停用完成'));
   const actions=f.calls.filter(c=>c.path==='/api/volume/service').map(c=>[c.query.action,c.query.unit]);
   assert.deepEqual(actions,[['start','ok.service'],['stop','demo.service']]);return {actions};
  });
  for (const [module,loaded] of [['volscan','#volscan-mount'],['snapshot','#snap-size'],['btrfs','#btrfs-health']]) {
   await test(`UI-26 ${module} new session starts empty and restores its own state`,async f=>{
    await enter(f,module);assert.equal(await f.page.locator(loaded).count(),1);
    const field=module==='snapshot'?'#snap-size':module==='btrfs'?'#btrfs-dusage':'#volscan-mount';
    const aValue=await f.page.locator(field).inputValue();
    await selectSession(f,'fixture-b');
    assert.equal(await f.page.locator('#tool-title').innerText(),'工具列表','Untouched B must open the tool homepage');
    assert.equal(await f.page.locator('.tool-module-card').count(),5);
    assert.equal(await f.page.locator(loaded).count(),0,'A result must not appear on B homepage');
    await f.page.locator(`[data-module="${module}"]`).click();
    assert.equal(await f.page.locator(loaded).count(),0,'New session must not inherit the previous session DOM');
    await selectSession(f,'fixture-a');
    assert.equal(await f.page.locator(loaded).count(),1,'Original session keeps its own tool result');
    await selectSession(f,'fixture-b');
    assert.equal(await f.page.locator(loaded).count(),0,'Switching twice cannot leak the old result');
    await enter(f,module);
    const bValue=module==='snapshot'?'22G':module==='btrfs'?'42':'/volume2';
    if(module==='volscan')await f.page.locator(field).selectOption(bValue);else await f.page.locator(field).fill(bValue);
    await selectSession(f,'fixture-a');
    assert.equal(await f.page.locator(field).inputValue(),aValue,'A must retain its own form after B uses the tool');
    await selectSession(f,'fixture-b');
    assert.equal(await f.page.locator(field).inputValue(),bValue,'B must retain only its own form');
    if(module==='snapshot')assert.equal(await f.page.locator('#snap-vg option[value="vg_a"]').count(),0,'B topology cannot contain A volume group');
    return {isolated:true};
   });
  }
 }finally{await browser.close();fs.writeFileSync(path.join(output,'browser-results.json'),JSON.stringify(report,null,2));}
 if(report.cases.some(x=>x.status==='TEST_ERROR'))process.exitCode=1;
})().catch(e=>{console.error(e);process.exitCode=1;});
