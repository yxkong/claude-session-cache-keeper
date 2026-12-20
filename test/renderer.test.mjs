import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { BridgeRepository } from './native-bridge.mjs';

async function until(check) {
  const end = Date.now() + 2000;
  while (!await check()) { if (Date.now() > end) throw new Error('Renderer condition timed out'); await new Promise(r => setTimeout(r, 10)); }
}
async function view(t,{demo=true,guideSeen=true,completeGuideError=null,updates=null,snapshot={},historyEvents=[],pricingCatalog=null,connector=null,installHandler=null,modelCatalog={models:[],source:'unavailable'},update=async()=>{throw new Error('No real update in component tests');}}={}) {
  const dir = await fs.mkdtemp(path.resolve('.tmp/renderer-test-'));
  await fs.mkdir(path.join(dir, 'sessions'), { recursive: true });
  const policy = { minSeconds: 260, maxSeconds: 280, maxAttempts: 6, minCachedTokens: 0 };
  for (const id of ['a', 'b']) await fs.writeFile(path.join(dir, 'sessions', id + '.json'), JSON.stringify({ schema: 1, id, sessionId: `SID-${id}`, pluginVersion: '0.2.0', title: id === 'a' ? '会话 A' : '会话 B', project: '/synthetic/project', model: 'model-test', active: true, heartbeat: Date.now(), enabled: false, controlRevision: '', policy, attempts: 0, nextAt: 0, lastCacheAt: 0, cacheTokens: 0, phase: 'off', readTokens: 0, writeTokens: 0, outputTokens: 0, lastHit: null }));
  if(Object.keys(snapshot).length)for(const id of ['a','b']){const f=path.join(dir,'sessions',id+'.json'),row=JSON.parse(await fs.readFile(f,'utf8'));await fs.writeFile(f,JSON.stringify({...row,...snapshot}));}
  if(pricingCatalog)await fs.writeFile(path.join(dir,'price-catalog.json'),JSON.stringify(pricingCatalog));
  if(historyEvents.length){await fs.mkdir(path.join(dir,'history'));for(const event of historyEvents){await fs.writeFile(path.join(dir,'history',event.id+'.json'),JSON.stringify(event));await fs.writeFile(path.join(dir,'history',event.id+'.commit'),JSON.stringify({id:event.id}));}}
  const repo = new BridgeRepository({ roots: [dir], transcriptsRoot: path.join(dir,'transcripts') });
  let stateCalls=0;
  const state = async () => { const sessions=await repo.refresh(); stateCalls++; return {sessions,prices:await repo.priceBook(),modelRules:await repo.modelRules(),modelCatalog,connector,warnings:[],version:'0.4.0',platform:'darwin',demo,updates,guideSeen}; };
  const dom = new JSDOM(await fs.readFile('app/renderer/index.html', 'utf8'), { runScripts: 'outside-only', url: 'https://synthetic.invalid/' });
  const calls = [], supportCalls=[]; const events={};
  dom.window.cacheKeeper = { state, history:(project,session,before)=>repo.history(project,session,before),prices:()=>repo.prices(),savePrices:async selection=>{await repo.savePrices(selection);return state();},saveModelRules:async rules=>{await repo.saveModelRules(rules);return state();}, update:async action=>{updates=await update(action);return updates;},save: async (id, input) => { calls.push({ id, input }); await repo.save(id, input); return state(); }, completeGuide:async()=>{supportCalls.push('complete-guide');if(completeGuideError)throw new Error(completeGuideError);guideSeen=true;},onShowHelp:fn=>{events.help=fn;},onShowAbout:fn=>{events.about=fn;},openResource:async resource=>{supportCalls.push(resource);},copyWechat:async()=>{supportCalls.push('copy-wechat');},copyReload: async () => {supportCalls.push('copy-reload');}, install: async () => { supportCalls.push('install');if(installHandler)return installHandler({dir,repo});throw new Error('No real installation in renderer tests'); },stopAll:async()=>{supportCalls.push('stop-all');await repo.stopAll();for(const id of ['a','b']){const f=path.join(dir,'sessions',id+'.json'),row=JSON.parse(await fs.readFile(f,'utf8'));const c=await fs.readFile(path.join(dir,'controls',id+'.json'),'utf8').then(JSON.parse).catch(()=>null);if(c)await fs.writeFile(f,JSON.stringify({...row,enabled:c.enabled,controlRevision:c.revision,heartbeat:Date.now()}));}}, openDocs: async () => {} };
  dom.window.eval(await fs.readFile('dist/renderer/renderer.js','utf8'));
  t.after(async () => { dom.window.close(); await repo.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await until(() => dom.window.document.querySelector('[data-session-id="SID-a"]'));
  dom.window.document.querySelector('[data-session-id="SID-a"]').click();
  await until(() => dom.window.document.getElementById('session-title').textContent === '会话 A');
  const field = (id, value) => { const el = dom.window.document.getElementById(id); el.value = String(value); el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  const control = async id => JSON.parse(await fs.readFile(path.join(dir,'controls',id+'.json'),'utf8'));
  return { dom, dir, calls, supportCalls, events, field, control, stateCalls:()=>stateCalls, $: id => dom.window.document.getElementById(id) };
}
test('saving an off session preserves the new draft without enabling any session', async t => {
  const v = await view(t);
  v.field('minimum',265); v.field('maximum',275); v.field('maximum-attempts',5); v.field('token-threshold',10000);
  v.$('save').click(); await until(() => v.calls.length === 1 && !v.$('save').disabled);
  const control = await v.control('a');
  assert.equal(control.enabled,false); assert.equal(control.policy.minSeconds,265); assert.equal(control.policy.maxAttempts,5);
  await assert.rejects(fs.access(path.join(v.dir,'controls/b.json')));
  v.dom.window.document.querySelector('[data-session-id="SID-b"]').click();
  assert.equal(v.$('notice').hidden,true,'a session-scoped confirmation must not follow the user into another session');
});
test('only the selected session enables, and invalid drafts never block Stop', async t => {
  const v = await view(t);
  v.$('toggle').click(); await until(() => v.$('toggle').textContent === '停止保活' && !v.$('toggle').disabled);
  assert.equal((await v.control('a')).enabled,true);
  await assert.rejects(fs.access(path.join(v.dir,'controls/b.json')));
  v.field('minimum',400);
  assert.equal(v.$('save').disabled,true); assert.equal(v.$('toggle').disabled,false);
  v.$('toggle').click(); await until(() => v.calls.length === 2 && !v.$('toggle').textContent.includes('停止'));
  const stopped = await v.control('a'); assert.equal(stopped.enabled,false); assert.equal(stopped.policy.minSeconds,260);
  assert.equal(v.$('install').disabled,true);
});
test('compact rows keep status in accessible hints and preserve focus on unchanged refresh', async t => {
  const v=await view(t), row=v.dom.window.document.querySelector('[data-session-id="SID-a"]');
  assert.equal(row.textContent,'会话 A'); assert.match(row.title,/SID-a/); assert.match(row.getAttribute('aria-label'),/已关闭/);
  row.focus(); const before=v.stateCalls(); v.$('refresh').click(); await until(()=>v.stateCalls()>before);
  assert.equal(v.dom.window.document.activeElement,row,'refresh must preserve keyboard focus and hover target');
});
test('online and working sessions remain visible when keepalive is off',async t=>{
  const v=await view(t);const a=JSON.parse(await fs.readFile(path.join(v.dir,'sessions/a.json'),'utf8'));
  a.busy=true;await fs.writeFile(path.join(v.dir,'sessions/a.json'),JSON.stringify(a));
  const before=v.stateCalls();v.$('refresh').click();await until(()=>v.stateCalls()>before);
  await until(()=>v.dom.window.document.querySelector('[data-session-id="SID-a"] .session-dot.working'));
  const b=v.dom.window.document.querySelector('[data-session-id="SID-b"] .session-dot');assert.ok(b.classList.contains('online'));
  const row=v.dom.window.document.querySelector('[data-session-id="SID-a"]');assert.match(row.getAttribute('aria-label'),/工作中/);assert.match(row.title,/保活已关闭/);
  v.field('maximum-attempts',12);assert.equal(v.$('save').disabled,false);assert.equal(v.$('maximum-attempts').hasAttribute('max'),false);
});
test('connection dots follow the legend across keepalive outcomes',async t=>{
  const v=await view(t), file=path.join(v.dir,'sessions/a.json');
  const a=JSON.parse(await fs.readFile(file,'utf8'));
  for(const phase of ['waiting','scheduled','sending','limit','expired','tokens','miss','error']){
    Object.assign(a,{enabled:true,busy:false,phase,heartbeat:Date.now()});
    await fs.writeFile(file,JSON.stringify(a));
    const before=v.stateCalls();v.$('refresh').click();await until(()=>v.stateCalls()>before);
    await until(()=>v.$('phase').textContent.includes({waiting:'建立缓存',scheduled:'等待续热',sending:'正在续热',limit:'次数用完',expired:'错过窗口',tokens:'门槛',miss:'未命中',error:'请求失败'}[phase]));
    const dot=v.dom.window.document.querySelector('[data-session-id="SID-a"] .session-dot');
    assert.equal(dot.className,'session-dot online',`${phase}: keepalive outcome must not change the connection legend`);
    assert.equal(v.dom.window.document.querySelector('.status-legend .online').parentElement.textContent,'在线');
  }
});
test('detail explains the actual stop reason and prioritizes current work',async t=>{
  const v=await view(t), file=path.join(v.dir,'sessions/a.json');
  const a=JSON.parse(await fs.readFile(file,'utf8'));
  for(const [phase,reason] of [['miss',/未命中/],['error',/请求失败/],['expired',/错过窗口/],['limit',/次数.*用完/],['tokens',/门槛/]]){
    Object.assign(a,{enabled:true,busy:false,phase,heartbeat:Date.now()});await fs.writeFile(file,JSON.stringify(a));
    const before=v.stateCalls();v.$('refresh').click();await until(()=>v.stateCalls()>before);
    await until(()=>v.$('phase').textContent.includes({miss:'未命中',error:'请求失败',expired:'错过窗口',limit:'次数用完',tokens:'门槛'}[phase]));
    assert.match(v.$('phase').textContent,reason);
  }
  Object.assign(a,{busy:true,phase:'waiting',heartbeat:Date.now()});await fs.writeFile(file,JSON.stringify(a));
  const before=v.stateCalls();v.$('refresh').click();await until(()=>v.stateCalls()>before);await until(()=>v.$('phase').textContent.includes('工作中'));
  assert.match(v.$('phase').textContent,/工作中/);
});
test('update dialog routes plugin-only actions and treats release notes as plain text',async t=>{
  const actions=[],u={phase:'checked',checkedAt:Date.now(),repository:'synthetic-owner/cachekeeper',notes:'<img src=x onerror=alert(1)>',app:{current:'0.3.0',latest:'0.4.0',available:true,downloadable:true,native:false,ready:false},plugin:{current:'0.2.1',bundled:'0.2.1',latest:'0.2.2',available:true,compatible:true,ready:false}};
  const v=await view(t,{demo:false,updates:u,update:async action=>{actions.push(action);if(action==='download-plugin'){u.plugin.ready=true;u.phase='downloaded';}if(action==='apply-plugin'){u.plugin.ready=false;u.plugin.available=false;u.plugin.current='0.2.2';u.message='插件已安装，请手动重载。';}return structuredClone(u);}});
  v.$('updates').click();assert.equal(v.$('updates-dialog').open,true);assert.equal(v.$('release-notes-text').querySelector('img'),null);
  assert.equal(v.$('app-apply').textContent,'打开下载目录');assert.equal(v.$('plugin-apply').disabled,true);
  v.$('plugin-download').click();await until(()=>!v.$('plugin-apply').disabled);v.$('plugin-apply').click();await until(()=>v.$('plugin-update-version').textContent.includes('已安装 0.2.2'));
  assert.deepEqual(actions,['download-plugin','apply-plugin']);assert.equal(v.calls.length,0);
});

test('first-run guide explains three steps and completion persists without installing or enabling',async t=>{
  const v=await view(t,{guideSeen:false});
  assert.equal(v.$('guide-dialog').open,true);
  assert.match(v.$('guide-panel-0').textContent,/Claude Code CLI/);assert.match(v.$('guide-panel-0').textContent,/Claude Desktop/);assert.equal(v.$('guide-panel-0').textContent.includes('请先安装 Claude Code CLI'),false);
  assert.match(v.$('guide-title').textContent,/连接/);
  assert.equal(v.$('guide-install').disabled,true,'demo cannot install a real plugin');
  v.$('guide-next').click();
  assert.match(v.$('guide-title').textContent,/会话/);
  v.$('guide-copy-reload').click();await until(()=>v.$('guide-feedback').textContent.includes('已复制'));
  assert.match(v.$('guide-feedback').textContent,/已复制/);assert.equal(v.$('notice').hidden,true,'feedback stays inside the active dialog');
  v.$('guide-next').click();
  assert.match(v.$('guide-title').textContent,/开启/);
  assert.match(v.$('guide-content').textContent,/260～280/);
  assert.match(v.$('guide-content').textContent,/6 次/);
  v.$('guide-next').click();await until(()=>!v.$('guide-dialog').open);
  assert.deepEqual(v.supportCalls,['copy-reload','complete-guide']);assert.equal(v.calls.length,0);
  v.$('refresh').click();await new Promise(r=>setTimeout(r,30));assert.equal(v.$('guide-dialog').open,false);
  v.$('help').click();assert.equal(v.$('guide-dialog').open,true);assert.match(v.$('guide-title').textContent,/连接/);
  v.$('guide-skip').click();await until(()=>!v.$('guide-dialog').open);
  assert.equal(v.supportCalls.filter(x=>x==='complete-guide').length,1,'rereading help need not save again');
});
test('skip and Escape dismiss and acknowledge first-run guide without changing controls',async t=>{
  const v=await view(t,{guideSeen:false});
  const event=new v.dom.window.Event('cancel',{cancelable:true});
  v.$('guide-dialog').dispatchEvent(event);await until(()=>!v.$('guide-dialog').open);
  assert.equal(event.defaultPrevented,true);assert.deepEqual(v.supportCalls,['complete-guide']);assert.equal(v.calls.length,0);
  const other=await view(t,{guideSeen:false});other.$('guide-skip').click();await until(()=>!other.$('guide-dialog').open);
  assert.deepEqual(other.supportCalls,['complete-guide']);assert.equal(other.calls.length,0);
});
test('about, footer links and native menu events share product information and reusable help',async t=>{
  const v=await view(t);
  assert.equal(v.$('guide-dialog').open,false);
  v.$('about').click();assert.equal(v.$('about-dialog').open,true);
  assert.match(v.$('about-version').textContent,/0.4.0/);
  assert.match(v.$('about-repository').textContent,/yxkong\/claude-session-cache-keeper/);
  assert.match(v.$('wechat-name').textContent,/5ycode/);
  v.$('about-github').click();v.$('about-issues').click();v.$('about-wechat-copy').click();
  await until(()=>v.supportCalls.length===3);
  assert.deepEqual(v.supportCalls,['repository','issues','copy-wechat']);
  v.$('about-help').click();assert.equal(v.$('about-dialog').open,false);assert.equal(v.$('guide-dialog').open,true);
  v.$('guide-skip').click();await until(()=>!v.$('guide-dialog').open);
  v.events.about();assert.equal(v.$('about-dialog').open,true);
  v.$('about-close').click();assert.equal(v.$('about-dialog').open,false);
  v.events.help();assert.equal(v.$('guide-dialog').open,true);
  assert.equal(v.calls.length,0);
});
test('guide preference write failure is visible and does not block access to the app',async t=>{
  const v=await view(t,{guideSeen:false,completeGuideError:'合成的写入失败'});
  v.$('guide-skip').click();await until(()=>!v.$('guide-dialog').open);
  assert.match(v.$('notice').textContent,/合成的写入失败/);
  assert.match(v.$('notice').textContent,/下次/);
  assert.equal(v.calls.length,0);
});

test('installation from guide requires a click and shows failure with retry available',async t=>{
  const v=await view(t,{demo:false,guideSeen:false});
  assert.deepEqual(v.supportCalls,[]);assert.equal(v.$('guide-install').disabled,false);
  v.$('guide-install').click();await until(()=>v.$('guide-feedback').textContent.includes('No real installation'));
  assert.deepEqual(v.supportCalls,['install']);assert.equal(v.$('guide-install').disabled,false);
  assert.equal(v.$('guide-dialog').open,true);assert.equal(v.calls.length,0);
});

test('model picker merges Claude choices, preserves selection drafts and saves exact IDs', async t => {
  const v = await view(t,{snapshot:{configuredModel:'model-alias',modelOptions:['model-test','provider/custom-model','<img>'],modelOptionsStatus:'available'}});
  v.$('model-rules').click(); assert.equal(v.$('models-dialog').open, true);
  assert.match(v.$('models-compatibility').textContent, /2 条连接.*重载/);
  assert.match(v.$('models-source').textContent,/Claude Code/);
  assert.equal(v.$('models-choices').querySelectorAll('input').length,4,'duplicate models from two sessions must merge');
  assert.equal(v.$('models-choices').querySelector('img'),null,'model IDs are text, never markup');
  const choice=id=>[...v.$('models-choices').querySelectorAll('input')].find(input=>input.dataset.modelId===id);
  assert.equal(choice('model-alias').checked,false,'discovery never opts a model in');
  choice('model-test').click(); choice('provider/custom-model').click();
  v.field('models-input', 'bad model'); assert.equal(v.$('models-save').disabled, true);
  v.field('models-input', 'provider/custom-model');
  const before = v.stateCalls(); v.$('refresh').click(); await until(() => v.stateCalls() > before);
  assert.equal(choice('model-test').checked,true); assert.equal(choice('provider/custom-model').checked,true);
  assert.equal(v.$('models-input').value,'provider/custom-model');
  v.field('models-attempts', 0); assert.equal(v.$('models-save').disabled, true);
  v.field('models-attempts', 12); v.field('models-minimum', 250);
  v.$('models-save').click(); await until(() => v.$('models-message').textContent.includes('已保存 2 个模型'));
  const saved = JSON.parse(await fs.readFile(path.join(v.dir, 'model-rules.json'), 'utf8'));
  assert.deepEqual(saved.models, ['model-test', 'provider/custom-model']);
  assert.equal(saved.policy.maxAttempts, 12); assert.equal(saved.policy.minSeconds, 250);
  assert.equal(v.calls.length, 0);
  v.$('models-close').click(); v.$('model-rules').click();
  assert.equal(v.$('models-input').value, '');
  assert.equal(choice('model-test').checked,true); assert.equal(choice('provider/custom-model').checked,true);
  assert.equal(v.$('models-attempts').value, '12');
  v.$('models-clear').click(); v.$('models-save').click();
  await until(() => v.$('models-message').textContent.includes('已关闭模型自动保活'));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(v.dir, 'model-rules.json'), 'utf8')).models, []);
});
test('unavailable model catalogs fall back to session models and retain saved custom choices', async t => {
  const v=await view(t); v.$('model-rules').click();
  assert.match(v.$('models-source').textContent,/最近使用/);
  assert.equal(v.$('models-choices').querySelectorAll('input').length,1);
  v.field('models-input','provider/manual');v.$('models-save').click();
  await until(()=>v.$('models-message').textContent.includes('已保存 1 个模型'));
  v.$('models-close').click();v.$('model-rules').click();
  const custom=[...v.$('models-choices').querySelectorAll('input')].find(i=>i.dataset.modelId==='provider/manual');
  assert.equal(custom.checked,true);custom.click();v.$('models-save').click();
  await until(()=>v.$('models-message').textContent.includes('已关闭模型自动保活'));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(v.dir,'model-rules.json'),'utf8')).models,[]);
});
test('Claude Desktop labels select the request ID rather than the display name or built-in aliases', async t => {
  const v=await view(t,{snapshot:{model:'request-model',configuredModel:'request-model',surface:'desktop',modelOptions:['opus','sonnet'],modelOptionsStatus:'available'},modelCatalog:{source:'desktop-config',models:[{id:'request-model',label:'Friendly custom model'}]}});
  assert.match(v.$('model').textContent,/Friendly custom model \(request-model\)/);
  v.$('model-rules').click();assert.match(v.$('models-source').textContent,/Claude Desktop/);
  const inputs=[...v.$('models-choices').querySelectorAll('input')];
  assert.equal(inputs.length,1);assert.equal(inputs[0].dataset.modelId,'request-model');
  assert.match(v.$('models-choices').textContent,/Friendly custom model/);
  inputs[0].click();v.$('models-save').click();await until(()=>v.$('models-message').textContent.includes('已保存 1 个模型'));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(v.dir,'model-rules.json'),'utf8')).models,['request-model']);
});

test('opening prefetched updates preserves verified packages without checking and downloading again',async t=>{
 const actions=[],updates={phase:'downloaded',checkedAt:Date.now()-120000,app:{current:'0.4.0',latest:'0.5.0',available:true,downloadable:true,native:true,ready:true},plugin:{}};
 const v=await view(t,{demo:false,updates,update:async action=>{actions.push(action);return updates;}});
 assert.equal(v.$('updates').textContent,'安装更新');v.$('updates').click();
 assert.equal(v.$('updates-dialog').open,true);assert.deepEqual(actions,[]);assert.equal(v.$('app-apply').disabled,false);
});

const ledgerEvents=()=>{
 const event=(n,kind,seconds,extra={})=>({schema:1,id:`H_${n}`,connectionId:'H',sequence:n,sessionId:'SID-a',project:'/synthetic/project',title:'会话 A',model:'model-test',configuredModel:'model-test',kind,at:1_000_000+seconds*1000,...extra});
 const normal={input:10,read:100000,write:0,output:5};
 return [event(1,'start',0),event(2,'request',0,{usage:normal}),event(3,'keepalive-start',270,{requestId:'H_3'}),event(4,'keepalive-result',270,{requestId:'H_3',status:'hit',eligible:true,usage:{input:2,read:100000,write:0,output:1}}),event(5,'request',310,{usage:normal}),event(6,'end',320)];
};
const priceCatalogue=()=>({schema:1,revision:'synthetic-test',source:'models.dev',models:[
 {key:'provider/test',providerId:'provider',providerName:'Synthetic Provider',modelId:'test',name:'Test model',rates:{input:2,output:10,cacheRead:0.2,cacheWrite:2.5},tiers:[]},
 {key:'provider/free',providerId:'provider',providerName:'Synthetic Provider',modelId:'free',name:'Free <img src=x>',rates:{input:0,output:0,cacheRead:0,cacheWrite:0},tiers:[]},
 {key:'provider/sparse',providerId:'provider',providerName:'Synthetic Provider',modelId:'sparse',name:'Unknown cache rates',rates:{input:2,output:10},tiers:[]}
]});
function pick(v,id,value){v.$(id).value=value;v.$(id).dispatchEvent(new v.dom.window.Event('change',{bubbles:true}));}

test('provider search matches names and IDs without changing a selection or price draft while searching',async t=>{
 const catalog=priceCatalogue();catalog.models.push({...catalog.models[0],key:'openai-main/test',providerId:'openai-main',providerName:'OpenAI'});
 const v=await view(t,{pricingCatalog:catalog});v.$('prices').click();await until(()=>v.$('price-candidate').options.length>1);
 const search=v.$('price-provider-search'),options=v.$('price-provider-options');
 search.focus();v.field('price-provider-search','SYNPROV');
 assert.equal(options.querySelectorAll('[role=option]').length,1);options.querySelector('button').click();
 assert.equal(v.$('price-provider').value,'provider');assert.equal(search.value,'Synthetic Provider');
 pick(v,'price-candidate','provider/test');v.field('price-input',13);
 search.focus();v.field('price-provider-search','no such provider');
 assert.match(options.textContent,/没有匹配/);assert.equal(v.$('price-provider').value,'provider');assert.equal(v.$('price-input').value,'13');
 const escape=new v.dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true});search.dispatchEvent(escape);
 assert.equal(escape.defaultPrevented,true);assert.equal(options.hidden,true);assert.equal(v.$('prices-dialog').open,true);assert.equal(search.value,'Synthetic Provider');
 search.click();v.field('price-provider-search','OPENAI_MAIN');options.querySelector('button').click();
 assert.equal(v.$('price-provider').value,'openai-main');assert.equal(v.$('price-candidate').options.length,2);
 assert.equal(v.$('price-save').disabled,true,'choosing a new provider requires choosing its model');
 search.click();v.field('price-provider-search','全部');options.querySelector('button').click();
 assert.equal(v.$('price-provider').value,'');assert.equal(search.value,'');
 assert.equal(v.calls.length,0);
});

test('provider keyboard selection supports IME and never submits a price import',async t=>{
 const catalog=priceCatalogue();catalog.models.push({...catalog.models[0],key:'other/test',providerId:'synthetic-other',providerName:'Synthetic Other'});
 const v=await view(t,{pricingCatalog:catalog});v.$('prices').click();await until(()=>v.$('price-candidate').options.length>1);
 const input=v.$('price-provider-search'),list=v.$('price-provider-options');input.focus();
 input.dispatchEvent(new v.dom.window.CompositionEvent('compositionstart'));v.field('price-provider-search','synthetic');
 input.dispatchEvent(new v.dom.window.KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}));assert.equal(v.$('price-provider').value,'');
 input.dispatchEvent(new v.dom.window.CompositionEvent('compositionend'));
 assert.equal(list.querySelectorAll('[role=option]').length,2);
 input.dispatchEvent(new v.dom.window.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));
 const enter=new v.dom.window.KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true});input.dispatchEvent(enter);
 assert.equal(enter.defaultPrevented,true);assert.equal(v.$('price-provider').value,'provider');assert.equal(list.hidden,true);
 await assert.rejects(fs.access(path.join(v.dir,'prices.json')),{code:'ENOENT'});
});

test('all price selectors search names and IDs, including catalog models outside the first 300 choices',async t=>{
 const catalog=priceCatalogue();catalog.models.push(...Array.from({length:350},(_,i)=>({...catalog.models[0],key:`bulk/model-${i}`,providerId:'bulk',providerName:'Bulk',modelId:`model-${i}`,name:`Large model ${i}`})));
 catalog.models.push({...catalog.models[0],key:'bulk/zz-final',providerId:'bulk',providerName:'Bulk',modelId:'zz-final',name:'ZZ Final model'});
 const v=await view(t,{pricingCatalog:catalog,modelCatalog:{models:[{id:'model-test',label:'Local Friendly'}]}});
 v.$('prices').click();await until(()=>v.$('price-candidate').options.length>1);
 const target=v.$('price-target-search');target.focus();target.setSelectionRange(target.value.length,target.value.length);target.click();
 assert.equal(target.value,'','opening starts a fresh query rather than relying on browser text selection');assert.equal(v.$('price-target').value,'model-test');
 target.dispatchEvent(new v.dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));assert.equal(target.value,'Local Friendly');
 target.dispatchEvent(new v.dom.window.InputEvent('beforeinput',{inputType:'insertText',data:'L',bubbles:true}));assert.equal(target.value,'','typing after Escape also starts a fresh query');
 const search=(input,list,query,value)=>{v.$(input).focus();v.$(input).click();v.field(input,query);const row=[...v.$(list).querySelectorAll('[role=option]')].find(r=>r.dataset.value===value);assert.ok(row);row.click();};
 search('price-target-search','price-target-options','LCLFR','model-test');assert.equal(v.$('price-target').value,'model-test');
 assert.equal([...v.$('price-candidate').options].some(o=>o.value==='bulk/zz-final'),false);
 search('price-search','price-candidate-options','ZZFNL','bulk/zz-final');assert.equal(v.$('price-candidate').value,'bulk/zz-final');
 v.field('price-input',13);v.$('price-search').click();v.field('price-search','missing price model');
 assert.match(v.$('price-candidate-options').textContent,/没有匹配/);v.$('price-provider-search').focus();
 assert.equal(v.$('price-candidate').value,'bulk/zz-final');assert.equal(v.$('price-input').value,'13');assert.match(v.$('price-search').value,/Final/);
 search('price-provider-search','price-provider-options','BULK','bulk');assert.equal(v.$('price-input').value,'13','an applicable model survives provider filtering');
 search('price-provider-search','price-provider-options','全部','');assert.equal(v.$('price-candidate').value,'bulk/zz-final');assert.equal(v.$('price-input').value,'13');
 await assert.rejects(fs.access(path.join(v.dir,'prices.json')),{code:'ENOENT'});
});

test('keepalive model search retains hidden selections through refresh and explicit save',async t=>{
 const v=await view(t,{modelCatalog:{models:[{id:'chosen-id',label:'Friendly Chosen'},{id:'other-id',label:'Other Model'}]}});
 v.$('model-rules').click();v.field('models-search','FRNDCH');
 const checkbox=[...v.$('models-choices').querySelectorAll('input')].find(i=>i.dataset.modelId==='chosen-id');
 assert.equal(checkbox.closest('label').hidden,false);checkbox.click();v.field('models-search','OTHER_ID');
 assert.equal(checkbox.closest('label').hidden,true);assert.equal(checkbox.checked,true);assert.match(v.$('models-selection-count').textContent,/已选 1/);
 v.field('models-search','no matching model');assert.equal(v.$('models-search-empty').hidden,false);
 const before=v.stateCalls();v.$('refresh').click();await until(()=>v.stateCalls()>before);assert.equal(v.$('models-search').value,'no matching model');
 v.field('models-search','');assert.equal(v.$('models-search-empty').hidden,true);
 v.$('models-save').click();await until(()=>v.$('models-message').textContent.includes('已保存 1 个模型'));
 assert.deepEqual(JSON.parse(await fs.readFile(path.join(v.dir,'model-rules.json'),'utf8')).models,['chosen-id']);assert.equal(v.calls.length,0);
});

test('model version searches cannot combine repeated digits across display names and IDs',async t=>{
 const catalog=priceCatalogue();catalog.models=[{...catalog.models[0],key:'provider/claude-sonnet-5',modelId:'claude-sonnet-5',name:'Claude Sonnet 5'},{...catalog.models[0],key:'provider/claude-sonnet-5-5',modelId:'claude-sonnet-5-5',name:'Claude Sonnet 5.5'}];
 const v=await view(t,{pricingCatalog:catalog});v.$('prices').click();await until(()=>v.$('price-candidate').options.length>1);
 v.$('price-search').focus();v.field('price-search','SNT55');
 assert.deepEqual([...v.$('price-candidate-options').querySelectorAll('[role=option]')].map(row=>row.dataset.value),['provider/claude-sonnet-5-5']);
});

test('user-selected provider prices persist and the Rust ledger computes attributable net savings',async t=>{
 const v=await view(t,{historyEvents:ledgerEvents(),pricingCatalog:priceCatalogue()});
 assert.equal(v.$('history-cost').textContent,'未知');
 v.$('prices').click();await until(()=>v.$('price-candidate').options.length>1);
 assert.equal(v.$('price-save').disabled,true,'the directory must not automatically choose a price for a Claude alias');
 pick(v,'price-provider','provider');pick(v,'price-candidate','provider/test');
 assert.equal(v.$('price-target').value,'model-test');assert.equal(v.$('price-input').value,'2');
 v.$('price-save').click();await until(()=>v.$('price-feedback').textContent.includes('已导入'));
 assert.match(v.$('history-cost').textContent,/0\.020014/);assert.match(v.$('history-net').textContent,/0\.209986/);
 assert.equal(v.calls.length,0,'importing prices cannot enable or modify session controls');
 const saved=JSON.parse(await fs.readFile(path.join(v.dir,'prices.json'),'utf8'));
 assert.equal(saved.profiles[0].model,'model-test');assert.equal(saved.profiles[0].providerName,'Synthetic Provider');
 await until(()=>v.$('history-rows').rows.length===6);
 assert.match(v.$('history-rows').textContent,/100,000 token/);
 const before=v.stateCalls();v.field('price-input',13);v.$('refresh').click();await until(()=>v.stateCalls()>before);
 assert.equal(v.$('price-input').value,'13','normal refresh preserves an unsubmitted price draft');
 v.$('prices-close').click();v.$('prices').click();
 await until(()=>v.$('price-input').value==='2');
 assert.equal(v.$('price-candidate').value,'provider/test','reopening returns the saved model and rates');
});
test('price mapping offers known models and preserves an explicit custom ID',async t=>{
 const v=await view(t,{historyEvents:ledgerEvents(),pricingCatalog:priceCatalogue()});
 v.$('prices').click();await until(()=>v.$('price-candidate').options.length>1);
 assert.equal(v.$('price-target').tagName,'SELECT');
 pick(v,'price-target','');assert.equal(v.$('price-custom-target').hidden,false);
 v.field('price-custom-target','custom/selected-model');pick(v,'price-candidate','provider/test');
 v.$('price-save').click();await until(()=>v.$('price-feedback').textContent==='已导入');
 const saved=JSON.parse(await fs.readFile(path.join(v.dir,'prices.json'),'utf8'));
 assert.equal(saved.profiles[0].model,'custom/selected-model');
 assert.equal(v.$('history-cost').textContent,'未知','another model must not inherit the custom mapping');
 assert.equal(v.calls.length,0);
});
test('connector workflow pauses keepalive, installs, then confirms real loaded-history state',async t=>{
 const c={installedVersion:'0.3.0',bundledVersion:'0.4.0',enabled:true};
 const v=await view(t,{demo:false,connector:c,snapshot:{enabled:true,busy:false,inFlight:false},installHandler:async()=>{c.installedVersion='0.4.0';}});
 assert.equal(v.$('history-metrics').hidden,true);assert.equal(v.$('history-details').hidden,true);
 v.$('history-connect').click();assert.equal(v.$('connector-dialog').open,true);
 assert.equal(v.$('connector-primary').textContent,'暂停保活并更新');
 assert.equal(v.$('connection-reload-help').hidden,true);
 v.$('connector-primary').click();await until(()=>v.$('connector-primary').textContent==='检查连接');
 assert.deepEqual(v.supportCalls,['stop-all','install']);assert.equal((await v.control('a')).enabled,false);
 assert.equal(v.$('connection-command').hidden,false);v.$('connection-copy').click();await until(()=>v.supportCalls.includes('copy-reload'));
 assert.equal(v.$('connection-reload-help').hidden,false);
 assert.equal(v.$('connector-status').hidden,false,'installation alone cannot claim that sessions loaded the new plugin');
 await fs.mkdir(path.join(v.dir,'history'),{recursive:true});
 for(const id of ['a','b']){
  const f=path.join(v.dir,'sessions',id+'.json'),row=JSON.parse(await fs.readFile(f,'utf8'));
  await fs.writeFile(f,JSON.stringify({...row,pluginVersion:'0.4.0',bridgeProtocol:1,capabilities:{sessionHistory:true,autoModelPolicy:true},heartbeat:Date.now()}));
  const event={...ledgerEvents()[0],id:'loaded-'+id+'_1',connectionId:'loaded-'+id,sessionId:'SID-'+id,sequence:1,kind:'start',at:Date.now()};
  await fs.writeFile(path.join(v.dir,'history',event.id+'.json'),JSON.stringify(event));await fs.writeFile(path.join(v.dir,'history',event.id+'.commit'),JSON.stringify({id:event.id}));
 }
 v.$('connector-check').click();await until(()=>v.$('connector-primary').textContent==='完成');
 assert.equal(v.$('connector-status').hidden,true);assert.equal(v.$('history-metrics').hidden,false);
 assert.equal(v.$('connection-reload-help').hidden,true);
});
test('connector workflow explains active work before any pause or install',async t=>{
 const v=await view(t,{demo:false,connector:{installedVersion:'0.3.0',bundledVersion:'0.4.0',enabled:true},snapshot:{busy:true,inFlight:false}});
 v.$('install').click();assert.equal(v.$('connector-dialog').open,true);
 assert.equal(v.$('connector-primary').disabled,true);assert.match(v.$('connection-blocker').textContent,/任务正在工作/);
 assert.deepEqual(v.supportCalls,[]);assert.equal(v.$('notice').hidden,true);
});
test('a failed connector install retains a visible reason and a working retry action',async t=>{
 let attempts=0;const c={installedVersion:'0.3.0',bundledVersion:'0.4.0',enabled:true};
 const v=await view(t,{demo:false,connector:c,snapshot:{busy:false,inFlight:false},installHandler:async()=>{if(++attempts===1)throw new Error('Synthetic installer unavailable');c.installedVersion='0.4.0';}});
 v.$('install').click();v.$('connector-primary').click();await until(()=>v.$('connector-primary').textContent==='重试安装');
 assert.equal(v.$('connector-error').hidden,false);assert.match(v.$('connector-error-text').textContent,/Synthetic installer/);
 assert.equal(v.$('notice').hidden,true);v.$('connector-primary').click();await until(()=>v.$('connector-primary').textContent==='检查连接');
 assert.equal(attempts,2);
});
test('zero and missing cache prices stay distinct and directory labels are inert text',async t=>{
 const v=await view(t,{historyEvents:ledgerEvents(),pricingCatalog:priceCatalogue()});
 v.$('prices').click();await until(()=>v.$('price-candidate').options.length>1);
 pick(v,'price-candidate','provider/free');assert.equal(v.$('price-cacheRead').value,'0');
 assert.equal(v.$('prices-dialog').querySelector('img'),null);
 v.$('price-save').click();await until(()=>v.$('price-feedback').textContent.includes('已导入'));
 assert.match(v.$('history-net').textContent,/0\.0000/);
 pick(v,'price-candidate','provider/sparse');assert.equal(v.$('price-cacheRead').value,'');
 v.$('price-save').click();await until(()=>v.$('history-cost').textContent==='未知');
 assert.equal(v.$('history-net').textContent,'未知');assert.equal(v.calls.length,0);
});
test('295-second drafts are accepted only by capable executors and expose the reduced margin',async t=>{
 const v=await view(t,{snapshot:{capabilities:{customAttemptBudget:true,maxIntervalSeconds:295}}});
 v.field('minimum',290);v.field('maximum',295);
 assert.equal(v.$('maximum').max,'295');assert.equal(v.$('save').disabled,false);assert.match(v.$('validation').textContent,/错过续热/);
 v.$('save').click();await until(()=>v.calls.length===1 && !v.$('save').disabled);
 assert.equal((await v.control('a')).policy.maxSeconds,295);
});
