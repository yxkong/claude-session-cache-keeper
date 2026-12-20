// Isolated real-browser acceptance. Uses the production Rust contract process;
// no user profile, real Claude executor, paid request, or installed app is used.
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import {spawn,execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {BridgeRepository} from './native-bridge.mjs';

const root=process.cwd(),directory=path.resolve('.tmp/history-browser');
const applicationVersion=JSON.parse(await fs.readFile('package.json','utf8')).version;
await fs.mkdir(directory,{recursive:true});
const chrome=process.env.CHROME_BIN || (process.platform==='darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome');
try{await fs.access(chrome);}catch{throw new Error('Set CHROME_BIN to an existing Chrome/Chromium binary; this test never installs a browser.');}
execFileSync('cargo',['build','--locked','--manifest-path','src-tauri/Cargo.toml','--example','bridge-contract'],{stdio:'pipe'});
const data=await fs.mkdtemp(path.join(directory,'data-'));
await fs.mkdir(path.join(data,'sessions'));await fs.mkdir(path.join(data,'history'));
const model='claude-sonnet-5-5',policy={minSeconds:260,maxSeconds:280,maxAttempts:6,minCachedTokens:0};
for(const id of ['a','b']){
 const common={schema:1,connectionId:id,sessionId:'SID-'+id,project:'/synthetic/browser-project',title:id==='a'?'【演示】缓存复用后的会话累计':'【演示】已结束，未再次复用缓存',model,configuredModel:model};
 const event=(sequence,kind,seconds,extra={})=>({...common,id:id+'_'+sequence,sequence,kind,at:Date.now()-400000+seconds*1000,...extra});
 const usage={input:10,read:100000,write:0,output:5};
 const events=[event(1,'start',0),event(2,'request',0,{usage}),event(3,'keepalive-start',270,{requestId:id+'_3'}),event(4,'keepalive-result',270,{requestId:id+'_3',status:'hit',eligible:true,usage:{input:2,read:100000,write:0,output:1}}),id==='a'?event(5,'request',310,{usage}):event(5,'end',320)];
 for(const e of events){await fs.writeFile(path.join(data,'history',e.id+'.json'),JSON.stringify(e));await fs.writeFile(path.join(data,'history',e.id+'.commit'),JSON.stringify({id:e.id}));}
 await fs.writeFile(path.join(data,'sessions',id+'.json'),JSON.stringify({...common,id,pluginVersion:'0.4.0',bridgeProtocol:1,capabilities:{customAttemptBudget:true,sessionHistory:true,maxIntervalSeconds:295},active:false,heartbeat:Date.now(),enabled:false,controlRevision:'',policy,attempts:0,nextAt:0,lastCacheAt:0,cacheTokens:100000,phase:'off',busy:false,inFlight:false,readTokens:0,writeTokens:0,outputTokens:0}));
}
const bridge=new BridgeRepository({roots:[data],transcriptsRoot:path.join(data,'transcripts')});
await fs.writeFile(path.join(data,'sessions/legacy.json'),JSON.stringify({schema:1,id:'legacy',sessionId:'SID-legacy',project:'/synthetic/browser-project',title:'【演示】长会话标题仍然保留当前状态和主要操作，可以展开连接信息查看完整模型、项目和会话标识',model,configuredModel:model,pluginVersion:'0.3.0',bridgeProtocol:1,capabilities:{customAttemptBudget:true,autoModelPolicy:true},active:true,heartbeat:Date.now(),enabled:true,controlRevision:'',policy,attempts:0,nextAt:0,lastCacheAt:0,cacheTokens:0,phase:'waiting',busy:false,inFlight:false,readTokens:0,writeTokens:0,outputTokens:0,lastHit:null}));
const state=async(scenario='')=>({sessions:(await bridge.refresh()).filter(r=>scenario.startsWith('setup')?r.sessionId==='SID-legacy':r.sessionId!=='SID-legacy'),prices:await bridge.priceBook(),modelRules:await bridge.modelRules(),modelCatalog:{models:[{id:model,label:'Claude Sonnet 5.5'},...Array.from({length:6},(_,i)=>({id:'synthetic-model-'+(i+1),label:'演示模型 '+(i+1)}))],source:'synthetic'},connector:scenario.startsWith('setup')?{installedVersion:'0.3.0',bundledVersion:'0.4.0',enabled:true}:{demo:true},warnings:bridge.warnings,version:applicationVersion,platform:'darwin',demo:!scenario.startsWith('setup'),guideSeen:true});
const rpc=async(method,args=[],scenario='')=>{
 if(method==='state'){if(scenario.startsWith('setup')){const f=path.join(data,'sessions/legacy.json'),row=JSON.parse(await fs.readFile(f,'utf8'));await fs.writeFile(f,JSON.stringify({...row,heartbeat:Date.now()}));}return state(scenario);}
 if(method==='history')return bridge.history(...args);
 if(method==='prices')return bridge.prices();
 if(method==='savePrices'){await bridge.savePrices(...args);return state();}
 if(method==='save'){await bridge.save(...args);return state();}
 if(method==='saveModelRules'){await bridge.saveModelRules(...args);return state();}
 if(['ready','completeGuide','copyReload'].includes(method))return true;
 throw new Error('Not available in isolated browser acceptance: '+method);
};
const adapter=`window.cacheKeeper=Object.fromEntries(['state','history','prices','savePrices','save','saveModelRules','ready','completeGuide','copyReload'].map(method=>[method,(...args)=>fetch('/rpc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({method,args,scenario:new URLSearchParams(location.search).get('view')})}).then(async r=>{const value=await r.json();if(value.error)throw new Error(value.error);return value.value;})]));`;
const scenario=`(async()=>{
 const $=id=>document.getElementById(id),until=async fn=>{for(let i=0;i<300;i++){if(fn())return;await new Promise(r=>setTimeout(r,20));}throw new Error('Browser acceptance timed out');};
 const change=(id,value)=>{$(id).value=value;$(id).dispatchEvent(new Event('change',{bubbles:true}));};
 try{
 const requestedView=new URLSearchParams(location.search).get('view');
 if(requestedView.startsWith('setup')){
 await until(()=>$('connector-title').textContent==='连接插件可更新');
 if($('connector-status').hidden || !$('history-metrics').hidden || !$('history-details').hidden)throw new Error('Legacy connections must show one actionable empty state, not empty metrics and tables');
 if(requestedView==='setup-dialog'){$('install').click();await until(()=>$('connector-dialog').open);if($('connector-primary').textContent!=='暂停保活并更新')throw new Error('The update action must explicitly explain that keepalive pauses');}
 document.documentElement.dataset.testResult='PASS';return;
 }
 await until(()=>$('history-attempts').textContent==='1 次');
 $('offline').checked=true;$('offline').dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('[data-session-id="SID-a"]').click();
 await until(()=>$('session-title').textContent.includes('缓存复用后的'));
 if($('history-cost').textContent!=='未知')throw new Error('Missing prices must remain unknown');
 const view=new URLSearchParams(location.search).get('view');
 if(view.startsWith('models')){
 $('model-rules').click();await until(()=>$('models-dialog').open);
 if($('models-choices').querySelectorAll('input').length!==7)throw new Error('Model selection must preserve the supplied choices');
 $('models-search').value='演示模型6';$('models-search').dispatchEvent(new Event('input',{bubbles:true}));
 const row=$('models-choices').querySelector('.model-choice:not([hidden])');if(!row||$('models-choices').querySelectorAll('.model-choice:not([hidden])').length!==1)throw new Error('Keepalive models must be searchable by name');row.querySelector('input').click();
 $('models-search').value='missing model';$('models-search').dispatchEvent(new Event('input',{bubbles:true}));if($('models-search-empty').hidden||!row.querySelector('input').checked)throw new Error('Hidden model selections must survive search');
 $('models-search').value='synthetic-model-6';$('models-search').dispatchEvent(new Event('input',{bubbles:true}));
 const action=$('models-save').getBoundingClientRect(),first=$('models-minimum').getBoundingClientRect(),second=$('models-maximum').getBoundingClientRect();
 if(action.bottom>innerHeight || Math.abs(first.height-second.height)>1)throw new Error('Model settings must share control sizing and keep Save visible');
 document.documentElement.dataset.testResult='PASS';return;
 }
 $('prices').click();await until(()=>$('price-candidate').options.length>1);
 if(!$('price-save').disabled)throw new Error('A directory model must be explicitly chosen');
 const searchChoice=(inputId,listId,query,value)=>{const input=$(inputId);input.focus();input.click();input.value=query;input.dispatchEvent(new Event('input',{bubbles:true}));const row=[...$(listId).querySelectorAll('[role=option]')].find(r=>r.dataset.value===value);if(!row)throw new Error('Search did not find '+value);row.click();};
 searchChoice('price-target-search','price-target-options','son55','claude-sonnet-5-5');
 if(view.startsWith('price-model')){
 const catalog=await window.cacheKeeper.prices(),model=catalog.models.at(-1);searchChoice('price-search','price-candidate-options',model.key,model.key);
 if($('price-candidate').value!==model.key)throw new Error('A model beyond the initial catalog page must remain selectable');
 const input=$('price-search');input.click();input.value=model.key;input.dispatchEvent(new Event('input',{bubbles:true}));
 const menu=$('price-candidate-options').getBoundingClientRect(),row=$('price-candidate-options').querySelector('[role=option]'),rect=row.getBoundingClientRect();
 if(menu.bottom>innerHeight||menu.top<0||!row.contains(document.elementFromPoint(rect.left+10,rect.top+10)))throw new Error('Price model choices must fit and remain clickable');
 document.documentElement.dataset.testResult='PASS';return;
 }
 const providerInput=$('price-provider-search'),providerList=$('price-provider-options');
 const searchProvider=query=>{providerInput.focus();providerInput.click();providerInput.value=query;providerInput.dispatchEvent(new Event('input',{bubbles:true}));};
 searchProvider('ANTH-RPC');providerList.querySelector('[data-value="anthropic"]').click();
 if($('price-provider').value!=='anthropic')throw new Error('Fuzzy provider selection must use its stable ID');
 if(view.startsWith('provider')){
 change('price-candidate','anthropic/claude-sonnet-5-5');$('price-input').value='13';$('price-input').dispatchEvent(new Event('input',{bubbles:true}));
 searchProvider('no matching supplier');
 if(!providerList.textContent.includes('没有匹配')||$('price-provider').value!=='anthropic'||$('price-input').value!=='13')throw new Error('An unmatched provider search must preserve the selection and price draft');
 providerInput.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
 if(!providerList.hidden||!$('prices-dialog').open)throw new Error('Escape must close provider choices before the dialog');
 searchProvider('anthrpc');
 const menu=providerList.getBoundingClientRect(),row=providerList.querySelector('[data-value="anthropic"]'),rect=row.getBoundingClientRect();
 if(menu.top<0||menu.bottom>innerHeight||Math.abs(menu.width-providerInput.getBoundingClientRect().width)>1)throw new Error('Provider choices must fit the viewport and align with the field');
 if(!row.contains(document.elementFromPoint(rect.left+10,rect.top+10)))throw new Error('Provider choices must be visible and clickable above the dialog content');
 document.documentElement.dataset.testResult='PASS';return;
 }
 searchChoice('price-search','price-candidate-options','SNT55','anthropic/claude-sonnet-5-5');
 if($('price-cacheRead').value!=='0.1' || $('price-cacheWrite1h').value!=='4')throw new Error('Source prices were not imported in USD/MTok units');
 const priceView=new URLSearchParams(location.search).get('view').startsWith('prices');
 const action=$('price-save').getBoundingClientRect(),select=$('price-provider-search').getBoundingClientRect(),input=$('price-search').getBoundingClientRect();
 if(action.bottom>innerHeight || action.top<0)throw new Error('Import action must remain visible at the target viewport');
 if(Math.abs(select.height-input.height)>1 || select.height<32)throw new Error('Form controls must share the same height');
 if(!priceView){
 $('price-save').click();await until(()=>$('price-feedback').textContent.includes('已导入'));
 if(!$('history-net').textContent.includes('0.229986'))throw new Error('Attributed savings must subtract keeper costs');
 $('prices-close').click();$('offline').checked=true;$('offline').dispatchEvent(new Event('change',{bubbles:true}));
 document.querySelector('[data-session-id="SID-b"]').click();await until(()=>$('history-net-label').textContent==='估算净支出');
 if(!$('history-net').textContent.includes('0.010014'))throw new Error('An ended session without reuse has a net expense');
 document.querySelector('[data-session-id="SID-a"]').click();await until(()=>$('history-net-label').textContent==='估算净节省');
 $('history-details').open=true;await until(()=>$('history-rows').rows.length===5);
 }
 document.documentElement.dataset.testResult='PASS';
 }catch(error){document.documentElement.dataset.testResult='FAIL';const p=document.createElement('pre');p.id='browser-failure';p.textContent=error.stack;document.body.prepend(p);}
})();`;
const files={'/renderer.js':'renderer.js','/tauri-api.js':'tauri-api.js','/styles.css':'styles.css','/logo.png':'logo.png'};
const server=http.createServer(async(req,res)=>{
 try{
 const route=new URL(req.url,'http://127.0.0.1').pathname;
 if(route==='/rpc'){
 let body='';for await(const chunk of req){body+=chunk;if(body.length>1000000)throw new Error('Oversized RPC');}
 const {method,args,scenario}=JSON.parse(body);res.setHeader('Content-Type','application/json');
 try{res.end(JSON.stringify({value:await rpc(method,args,scenario)}));}catch(error){res.end(JSON.stringify({error:error.message}));}return;
 }
 if(route==='/adapter.js'||route==='/scenario.js'){res.setHeader('Content-Type','application/javascript');res.end(route==='/adapter.js'?adapter:scenario);return;}
 if(route==='/'){
 let html=await fs.readFile('dist/renderer/index.html','utf8');
 html=html.replace('connect-src ipc: http://ipc.localhost',"connect-src 'self'").replace('<script src="tauri-api.js"','<script src="adapter.js"></script><script src="tauri-api.js"').replace('</body>','<script src="scenario.js" defer></script></body>');
 res.setHeader('Content-Type','text/html;charset=utf-8');res.end(html);return;
 }
 if(files[route]){res.setHeader('Content-Type',route.endsWith('.js')?'application/javascript':route.endsWith('.css')?'text/css': 'image/png');res.end(await fs.readFile(path.join('dist/renderer',files[route])));return;}
 res.statusCode=404;res.end();
 }catch(error){res.statusCode=500;res.end(error.message);}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin='http://127.0.0.1:'+server.address().port;
const results=[];
try{
 for(const view of ['prices','prices-compact','provider-search','provider-compact','price-model-search','price-model-compact','models','models-compact','setup','setup-dialog','history']){
  const profile=await fs.mkdtemp(path.join(directory,'chrome-'));
  const screenshot=path.join(directory,view+'.png');
  const args=['--headless','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-extensions','--disable-sync','--disable-background-networking','--hide-scrollbars','--user-data-dir='+profile,'--window-size='+(view.endsWith('compact')?'960,670':view==='history'?'1400,1600':'1080,820'),'--virtual-time-budget=12000','--dump-dom','--screenshot='+screenshot,origin+'/?view='+view];
  const child=spawn(chrome,args,{stdio:['ignore','pipe','pipe']});let output='',errors='';
  child.stdout.on('data',b=>{output+=b;});child.stderr.on('data',b=>{errors=(errors+b).slice(-12000);});
  const timer=setTimeout(()=>child.kill('SIGTERM'),45000);
  const code=await new Promise(resolve=>child.once('exit',resolve));clearTimeout(timer);
  await fs.writeFile(path.join(directory,view+'.html'),output);await fs.writeFile(path.join(directory,view+'.log'),errors);
  assert.equal(code,0);assert.ok(output.includes('data-test-result="PASS"'),output.match(/<pre id="browser-failure">([\s\S]*?)<\/pre>/)?.[1]||'Browser did not finish its scenario');
  results.push({view,result:'PASS',screenshot});
  await fs.rm(profile,{recursive:true,force:true});
 }
 const saved=JSON.parse(await fs.readFile(path.join(data,'prices.json'),'utf8'));assert.equal(saved.profiles[0].model,model);
 const restarted=new BridgeRepository({roots:[data],transcriptsRoot:path.join(data,'transcripts')});
 try{const rows=await restarted.refresh();assert.ok(rows.find(r=>r.sessionId==='SID-a').history.netSavingsEstimate>0);assert.ok(rows.find(r=>r.sessionId==='SID-b').history.netSavingsEstimate<0);}finally{await restarted.close();}
 const report={result:'PASS',engine:'Headless Chrome with production Rust history/pricing transport',results,restartPersistence:'PASS',realClaudeRequests:0,realUserStateChanged:false,nativeInteraction:'NOT_RUN: headless browser does not verify native interaction'};
 await fs.writeFile(path.join(directory,'verification.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
}finally{await new Promise(resolve=>server.close(resolve));await bridge.close();}
