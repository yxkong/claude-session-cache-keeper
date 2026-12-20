export function groupSessions(rows) {
  const groups = new Map();
  for (const row of rows) {
    row.sessionKey ||= JSON.stringify([row.project,row.sessionId]);
    if (!groups.has(row.sessionKey)) groups.set(row.sessionKey,[]);
    groups.get(row.sessionKey).push(row);
  }
  return [...groups.values()].flatMap(group => {
    const live=group.filter(row=>row.online);
    return live.length ? live : [group.sort((a,b)=>(b.heartbeat||b.history?.lastAt||0)-(a.heartbeat||a.history?.lastAt||0))[0]];
  });
}
const money=value=>typeof value!=='number' || !Number.isFinite(value) ? '未知' : value!==0 && Math.abs(value)<0.000001 ? `${value<0 ? '−' : ''}不足 US$0.000001` : new Intl.NumberFormat('zh-CN',{style:'currency',currency:'USD',minimumFractionDigits:4,maximumFractionDigits:6}).format(value);
const count=value=>Number(value||0).toLocaleString('zh-CN');
const date=value=>value ? new Date(value).toLocaleString('zh-CN') : '—';
const kinds={start:'连接开始',end:'连接结束',request:'正常请求','keepalive-start':'保活开始','keepalive-result':'保活结果','cache-reset':'缓存失效'};
const statuses={hit:'命中',miss:'未命中',error:'失败',unknown:'结果未知',cancelled:'取消，未发送'};
const priceFields=['input','output','cacheRead','cacheWrite','cacheWrite1h'];

export function createLedger({api,getSelected,getSessions,getModels,refresh}) {
  const $=id=>document.getElementById(id);
  let profiles=[],catalog=null,candidate=null,tiers=[],loadingPrices=false,saving=false;
  let historySignature='',requestGeneration=0,nextCursor=null,historyEvents=[];
  function showDialog(id){const dialog=$(id);if(dialog.showModal)dialog.showModal();else dialog.setAttribute('open','');}
  function closeDialog(id){const dialog=$(id);if(dialog.close)dialog.close();else dialog.removeAttribute('open');}
  function showEvents() {
    const fragment=document.createDocumentFragment();
    for (const event of historyEvents) {
      const tr=document.createElement('tr');
      const usage=event.usage;
      for (const text of [date(event.at),`${kinds[event.kind]||event.kind}${event.status ? ' · '+(statuses[event.status]||event.status) : ''}`,event.model,usage ? `${count(usage.input)} / ${count(usage.read)} / ${count(usage.write)} / ${count(usage.output)}` : '—',Object.hasOwn(event,'costEstimate') ? money(event.costEstimate) : '—',event.avoidedTokens ? `${count(event.avoidedTokens)} token · ${money(event.avoidedCostEstimate)}` : '—']) {
        const td=document.createElement('td');td.textContent=text;tr.append(td);
      }
      fragment.append(tr);
    }
    $('history-rows').replaceChildren(fragment);
    $('history-more').hidden=!nextCursor;
    $('history-empty').hidden=historyEvents.length>0;
  }
  async function loadHistory(more=false) {
    const session=getSelected();if(!session || !api.history)return;
    const generation=++requestGeneration,key=session.sessionKey;
    $('history-error').textContent='';$('history-more').disabled=true;
    try {
      const value=await api.history(session.project,session.sessionId,more ? nextCursor : null);
      if(!globalThis.document || generation!==requestGeneration || getSelected()?.sessionKey!==key)return;
      historyEvents=more ? [...historyEvents,...value.events] : value.events;
      nextCursor=value.nextCursor;showEvents();
    } catch(error){if(globalThis.document && generation===requestGeneration)$('history-error').textContent=error.message;}
    finally {if(globalThis.document && generation===requestGeneration)$('history-more').disabled=false;}
  }
  function render(session) {
    const h=session?.history;
    $('history-attempts').textContent=h ? `${count(h.attempts)} 次` : '—';
    $('history-hits').textContent=h ? `${count(h.hits)} 命中 · ${count(h.misses)} 未命中 · ${count(h.failures)} 失败 · ${count(h.unknown)} 未知${h.cancelled ? ' · '+count(h.cancelled)+' 取消' : ''}` : '尚无完整记录';
    $('history-cost').textContent=h ? money(h.costEstimate) : '未知';
    $('history-avoided').textContent=h ? money(h.avoidedCostEstimate) : '未知';
    const net=h?.netSavingsEstimate;
    $('history-net-label').textContent=typeof net==='number' && net<0 ? '估算净支出' : '估算净节省';
    $('history-net').textContent=money(typeof net==='number' ? Math.abs(net) : null);
    $('history-period').textContent=h ? `${session.online ? '进行中' : h.latest?.kind==='end' ? '已结束' : '已离线'} · ${date(h.firstAt)} ～ ${date(h.lastAt)} · ${count(h.normalRequests)} 次正常请求` : '更新连接插件后开始记录；旧快照无法还原完整历史。';
    $('history-warning').textContent=session?.historyError || h?.attributionWarning || (h && !h.complete ? '记录存在缺口或有结果未知的请求，净金额暂不可确定。' : !h ? '当前连接尚未提供持久历史。' : h.costEstimate===null ? '部分用量缺少单价，费用与净金额暂不可确定。' : '');
    const names=[...new Set((h?.priceSources||[]).map(p=>`${p.providerName||p.model}${p.overridden ? '（已调整）' : ''}`))];
    $('history-pricing-note').textContent=`USD，按当前导入价格估算${names.length ? '（'+names.slice(0,3).join('、')+(names.length>3 ? `等 ${names.length} 份价格` : '')+'）' : '；可导入模型价格'}。重新导入会重算历史估算；不含订阅、工具及其他附加费用。`;
    const signature=JSON.stringify([session?.sessionKey,h?.events,h?.lastAt,profiles.map(p=>p.id)]);
    if(signature!==historySignature){historySignature=signature;historyEvents=[];nextCursor=null;showEvents();loadHistory();}
  }
  $('history-more').addEventListener('click',()=>loadHistory(true));
  function modelOptions(){
    const ids=new Map();
    for(const model of getModels())ids.set(model.id,model.label||model.id);
    for(const session of getSessions())for(const id of [session.configuredModel,session.model])if(id && !ids.has(id))ids.set(id,id);
    for(const p of profiles)if(!ids.has(p.model))ids.set(p.model,p.model);
    const fragment=document.createDocumentFragment();
    for(const [id,label] of ids){const option=document.createElement('option');option.value=id;option.label=label;fragment.append(option);}
    $('price-target-options').replaceChildren(fragment);
  }
  function providerOptions(){
    const values=new Map((catalog?.models||[]).map(m=>[m.providerId,m.providerName]));
    const current=$('price-provider').value;
    $('price-provider').replaceChildren(new Option('全部提供商',''),...[...values].sort((a,b)=>a[1].localeCompare(b[1])).map(([id,name])=>new Option(name,id)));
    if(values.has(current))$('price-provider').value=current;
  }
  function catalogueOptions(){
    const provider=$('price-provider').value,query=$('price-search').value.trim().toLowerCase();
    const matches=(catalog?.models||[]).filter(m=>(!provider || m.providerId===provider) && `${m.modelId} ${m.name} ${m.providerName}`.toLowerCase().includes(query));
    const shown=matches.slice(0,300);
    if(candidate && matches.some(m=>m.key===candidate.key) && !shown.some(m=>m.key===candidate.key))shown.unshift(candidate);
    $('price-candidate').replaceChildren(new Option('请选择目录模型',''),...shown.map(m=>new Option(`${m.providerName} · ${m.name} (${m.modelId})`,m.key)));
    if(candidate && shown.some(m=>m.key===candidate.key))$('price-candidate').value=candidate.key;
    $('price-count').textContent=`匹配 ${count(matches.length)} 项${matches.length>300 ? '，显示前 300 项，请缩小搜索' : ''}`;
  }
  function selection(){
    const rates={};for(const key of priceFields){const el=$('price-'+key);rates[key]=el.value.trim()==='' ? null : el.valueAsNumber;}
    return {model:$('price-target').value.trim(),key:candidate?.key,rates,tiers,multiplier:$('price-multiplier').valueAsNumber};
  }
  function currentBinding(){
    const profile=profiles.find(p=>p.model===$('price-target').value.trim());
    $('price-load-saved').hidden=!profile;
    $('price-current').textContent=profile ? `当前已导入：${profile.providerName} · ${profile.modelName}${profile.overridden ? '（已手工调整）' : ''} · ${date(profile.importedAt)}。输入 ${profile.rates.input??'未知'}，输出 ${profile.rates.output??'未知'}，缓存读 ${profile.rates.cacheRead??'未知'}，五分钟写 ${profile.rates.cacheWrite??'未知'}，一小时写 ${profile.rates.cacheWrite1h??'未知'}，倍率 ${profile.multiplier}。` : '此模型 ID 尚未导入价格。';
    return profile;
  }
  function validate(){
    const value=selection();
    const valid=Boolean(candidate) && value.model.length>0 && value.model.length<=256 && !/[\s\x00-\x1f\x7f]/.test(value.model)
      && Object.values(value.rates).some(n=>n!==null) && Object.values(value.rates).every(n=>n===null || Number.isFinite(n)&&n>=0)
      && Number.isFinite(value.multiplier)&&value.multiplier>=0;
    $('price-save').disabled=saving || !valid;
    return valid;
  }
  function chooseCandidate(){
    candidate=(catalog?.models||[]).find(m=>m.key===$('price-candidate').value)||null;
    tiers=candidate?.tiers||[];
    for(const key of priceFields)$('price-'+key).value=candidate?.rates?.[key]??'';
    $('price-multiplier').value='1';
    $('price-tier-note').textContent=candidate ? `${tiers.length ? `已包含 ${tiers.length} 个上下文阶梯。` : '使用所示单价。'}${candidate.conditional ? '目录含地区、模式等额外条件，请按你的实际服务确认。' : ''} 留空字段保持未知，0 表示免费。` : '请选择提供商和目录模型，再确认价格。';
    validate();
  }
  async function loadPrices(force=false){
    if(loadingPrices)return;loadingPrices=true;$('price-refresh').disabled=true;$('price-feedback').textContent='正在读取价格目录…';
    try {
      if(!api.prices)throw new Error('当前应用未提供价格导入功能。');
      catalog=await api.prices(force);providerOptions();catalogueOptions();
      $('price-source').textContent=`models.dev · ${catalog.origin==='bundled' ? '内置官方快照' : '本机缓存'} · ${catalog.revision?.slice(0,12)||'在线目录'}`;
      $('price-feedback').textContent=catalog.warning||'';
    } catch(error){$('price-feedback').textContent=error.message;}
    finally {loadingPrices=false;$('price-refresh').disabled=false;validate();}
  }
  function openPrices(){
    modelOptions();const session=getSelected();$('price-target').value=[session?.model,session?.configuredModel].find(id=>id && profiles.some(p=>p.model===id))||session?.configuredModel||session?.model||'';
    candidate=null;tiers=[];$('price-provider').value='';$('price-search').value='';
    for(const key of priceFields)$('price-'+key).value='';$('price-multiplier').value='1';
    $('price-feedback').textContent='';$('price-tier-note').textContent='选择提供商和目录模型，确认价格后导入。';currentBinding();validate();showDialog('prices-dialog');
    if(catalog){providerOptions();catalogueOptions();}else loadPrices();
  }
  $('prices').addEventListener('click',openPrices);$('history-prices').addEventListener('click',openPrices);
  $('prices-close').addEventListener('click',()=>closeDialog('prices-dialog'));
  $('price-provider').addEventListener('change',()=>{candidate=null;catalogueOptions();chooseCandidate();});
  $('price-search').addEventListener('input',()=>{candidate=null;catalogueOptions();chooseCandidate();});
  $('price-candidate').addEventListener('change',chooseCandidate);
  $('price-target').addEventListener('input',()=>{currentBinding();validate();});$('price-multiplier').addEventListener('input',validate);
  $('price-load-saved').addEventListener('click',async()=>{
    const saved=currentBinding();if(!saved)return;if(!catalog)await loadPrices();
    candidate=catalog?.models?.find(m=>m.key===saved.key)||null;
    if(!candidate){$('price-feedback').textContent='已保存的目录模型不在当前目录中，原价格仍保留；请选择新的目录模型。';return;}
    $('price-provider').value=candidate.providerId;$('price-search').value='';catalogueOptions();$('price-candidate').value=candidate.key;
    for(const key of priceFields)$('price-'+key).value=saved.rates[key]??'';tiers=saved.tiers;$('price-multiplier').value=String(saved.multiplier);
    $('price-tier-note').textContent=`已载入保存的价格${tiers.length ? `，含 ${tiers.length} 个上下文阶梯` : ''}。修改后需点击导入。`;validate();
  });
  for(const key of priceFields)$('price-'+key).addEventListener('input',()=>{tiers=[];$('price-tier-note').textContent='按自填单价估算，目录阶梯已停用；重新选择目录模型可恢复阶梯。';validate();});
  $('price-refresh').addEventListener('click',()=>loadPrices(true));
  $('prices-form').addEventListener('submit',async event=>{
    event.preventDefault();if(saving || !validate())return;
    saving=true;validate();
    try{const result=await api.savePrices(selection());await refresh();currentBinding();$('price-feedback').textContent='已导入，本机历史金额已按该价格重新估算。'+(result?.priceImportRecovered ? '损坏的旧配置已备份，其他模型价格需重新确认。' : '');}
    catch(error){$('price-feedback').textContent=error.message;}
    finally{saving=false;validate();}
  });
  return {update(state){profiles=state.prices?.profiles||[];},render};
}
