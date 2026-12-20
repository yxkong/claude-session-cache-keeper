import {createSearchSelect} from './search-select.mjs';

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
  let priceOptions=[];
  const targetPicker=createSearchSelect({select:$('price-target'),input:$('price-target-search'),list:$('price-target-options'),emptyLabel:true,emptyMessage:'没有匹配的会话模型'});
  const providerPicker=createSearchSelect({select:$('price-provider'),input:$('price-provider-search'),list:$('price-provider-options'),emptyMessage:'没有匹配的提供商'});
  const candidatePicker=createSearchSelect({select:$('price-candidate'),input:$('price-search'),list:$('price-candidate-options'),getOptions:()=>priceOptions,emptyMessage:'没有匹配的价格模型'});
  let profiles=[],catalog=null,candidate=null,tiers=[],loadingPrices=false,saving=false;
  let historySignature='',requestGeneration=0,nextCursor=null,historyEvents=[];
  const targetModel=()=>$('price-target').value || $('price-custom-target').value.trim();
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
    for(const id of ['history-metrics','history-details','history-pricing-note'])$(id).hidden=!h;
    $('history-connect').hidden=Boolean(h)||!session?.online;
    $('history-attempts').textContent=h ? `${count(h.attempts)} 次` : '—';
    $('history-hits').textContent=h ? `${count(h.hits)} 命中 · ${count(h.misses)} 未命中 · ${count(h.failures)} 失败 · ${count(h.unknown)} 未知${h.cancelled ? ' · '+count(h.cancelled)+' 取消' : ''}` : '尚无完整记录';
    $('history-cost').textContent=h ? money(h.costEstimate) : '未知';
    $('history-avoided').textContent=h ? money(h.avoidedCostEstimate) : '未知';
    const net=h?.netSavingsEstimate;
    $('history-net-label').textContent=typeof net==='number' && net<0 ? '估算净支出' : '估算净节省';
    $('history-net').textContent=money(typeof net==='number' ? Math.abs(net) : null);
    $('history-period').textContent=h ? `${session.online ? '进行中' : h.latest?.kind==='end' ? '已结束' : '已离线'} · ${date(h.firstAt)} ～ ${date(h.lastAt)} · ${count(h.normalRequests)} 次正常请求` : session?.online ? '尚未开始记录会话用量' : '该会话未记录历史';
    $('history-warning').textContent=session?.historyError || h?.attributionWarning || (h && !h.complete ? '记录不完整，净金额未知。' : h?.costEstimate===null ? '缺少单价，请导入模型价格。' : '');
    const names=[...new Set((h?.priceSources||[]).map(p=>`${p.providerName||p.model}${p.overridden ? '（已调整）' : ''}`))];
    $('history-pricing-note').textContent=`USD · ${names.length ? names.slice(0,3).join('、')+(names.length>3 ? `等 ${names.length} 份价格` : '') : '尚未配置价格'}`;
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
    for(const [id,label] of ids)fragment.append(new Option(label,id));
    fragment.append(new Option('自定义模型 ID…',''));
    $('price-target').replaceChildren(fragment);
  }
  function providerOptions(){
    const values=new Map((catalog?.models||[]).map(m=>[m.providerId,m.providerName]));
    const current=$('price-provider').value;
    $('price-provider').replaceChildren(new Option('全部提供商',''),...[...values].sort((a,b)=>a[1].localeCompare(b[1])).map(([id,name])=>new Option(name,id)));
    if(values.has(current))$('price-provider').value=current;
    providerPicker.sync();
  }
  function catalogueOptions(){
    const provider=$('price-provider').value;
    const matches=(catalog?.models||[]).filter(m=>!provider||m.providerId===provider);
    const label=m=>`${provider?'':m.providerName+' · '}${m.name}${m.name!==m.modelId?' ('+m.modelId+')':''}`;
    priceOptions=matches.map(m=>({value:m.key,label:label(m),search:[m.providerName,m.providerId,m.name,m.modelId]}));
    const shown=matches.slice(0,300);
    if(candidate && matches.some(m=>m.key===candidate.key) && !shown.some(m=>m.key===candidate.key))shown.unshift(candidate);
    $('price-candidate').replaceChildren(new Option('请选择模型',''),...shown.map(m=>new Option(label(m),m.key)));
    if(candidate && shown.some(m=>m.key===candidate.key))$('price-candidate').value=candidate.key;
    candidatePicker.sync();
  }
  function selection(){
    const rates={};for(const key of priceFields){const el=$('price-'+key);rates[key]=el.value.trim()==='' ? null : el.valueAsNumber;}
    return {model:targetModel(),key:candidate?.key,rates,tiers,multiplier:$('price-multiplier').valueAsNumber};
  }
  function currentBinding(){
    const profile=profiles.find(p=>p.model===targetModel());
    $('price-binding').hidden=!profile;
    $('price-load-saved').hidden=!profile;
    $('price-current').textContent=profile ? `已保存 · ${profile.providerName} · ${profile.modelName}${profile.overridden ? '（已调整）' : ''}` : '';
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
    $('price-tier-note').textContent=[tiers.length ? '含上下文阶梯价格' : '',candidate?.conditional ? '价格可能因地区或模式不同' : ''].filter(Boolean).join(' · ');
    validate();
  }
  async function loadPrices(force=false){
    if(loadingPrices)return;loadingPrices=true;$('price-refresh').disabled=true;$('price-feedback').textContent='正在读取价格目录…';
    try {
      if(!api.prices)throw new Error('当前应用未提供价格导入功能。');
      catalog=await api.prices(force);providerOptions();catalogueOptions();
      $('price-source').textContent=`models.dev · ${catalog.origin==='bundled' ? '内置价格' : '本地目录'}`;
      $('price-feedback').textContent=catalog.warning||'';
    } catch(error){$('price-feedback').textContent=error.message;}
    finally {loadingPrices=false;$('price-refresh').disabled=false;validate();}
  }
  async function openPrices(){
    targetPicker.close();providerPicker.close();candidatePicker.close();
    modelOptions();const session=getSelected();$('price-target').value=[session?.model,session?.configuredModel].find(id=>id && profiles.some(p=>p.model===id))||session?.configuredModel||session?.model||'';
    targetPicker.sync();$('price-custom-target').value='';$('price-custom-target').hidden=Boolean($('price-target').value);$('price-advanced').open=false;
    candidate=null;tiers=[];$('price-provider').value='';$('price-search').value='';
    for(const key of priceFields)$('price-'+key).value='';$('price-multiplier').value='1';
    $('price-feedback').textContent='';$('price-tier-note').textContent='';currentBinding();validate();showDialog('prices-dialog');$('price-target-search').focus({preventScroll:true});targetPicker.close();
    if(catalog){providerOptions();catalogueOptions();}else await loadPrices();
    if(currentBinding())await loadSaved();
  }
  $('prices').addEventListener('click',openPrices);$('history-prices').addEventListener('click',openPrices);
  $('prices-close').addEventListener('click',()=>closeDialog('prices-dialog'));
  $('price-provider').addEventListener('change',()=>{if(candidate&&(!$('price-provider').value||candidate.providerId===$('price-provider').value)){catalogueOptions();validate();return;}candidate=null;catalogueOptions();chooseCandidate();});
  $('price-candidate').addEventListener('change',chooseCandidate);
  $('price-target').addEventListener('change',()=>{$('price-custom-target').hidden=Boolean($('price-target').value);candidate=null;catalogueOptions();chooseCandidate();currentBinding();if(currentBinding())loadSaved();validate();});
  $('price-custom-target').addEventListener('input',()=>{currentBinding();validate();});$('price-multiplier').addEventListener('input',validate);
  async function loadSaved(){
    const saved=currentBinding();if(!saved)return;if(!catalog)await loadPrices();
    candidate=catalog?.models?.find(m=>m.key===saved.key)||null;
    if(!candidate){$('price-feedback').textContent='已存模型不在当前目录，请重新选择。';return;}
    $('price-provider').value=candidate.providerId;providerPicker.sync();catalogueOptions();$('price-candidate').value=candidate.key;candidatePicker.sync();
    for(const key of priceFields)$('price-'+key).value=saved.rates[key]??'';tiers=saved.tiers;$('price-multiplier').value=String(saved.multiplier);
    $('price-advanced').open=saved.multiplier!==1;
    $('price-tier-note').textContent=tiers.length ? '含上下文阶梯价格' : '';validate();
  }
  $('price-load-saved').addEventListener('click',loadSaved);
  for(const key of priceFields)$('price-'+key).addEventListener('input',()=>{tiers=[];$('price-tier-note').textContent='使用手动单价';validate();});
  $('price-refresh').addEventListener('click',()=>loadPrices(true));
  $('prices-form').addEventListener('submit',async event=>{
    event.preventDefault();if(saving || !validate())return;
    saving=true;validate();
    try{const result=await api.savePrices(selection());await refresh();currentBinding();$('price-feedback').textContent=result?.priceImportRecovered ? '已导入；损坏配置已备份，请补齐其他模型价格。' : '已导入';}
    catch(error){$('price-feedback').textContent=error.message;}
    finally{saving=false;validate();}
  });
  return {update(state){profiles=state.prices?.profiles||[];},render};
}
