import { defaults, limits, validatePolicy, validateModelRules, validModelID } from '../core/contracts.mjs';
import { createLedger, groupSessions } from './ledger.mjs';
import { createConnector } from './connector.mjs';
import { matchesSearch } from './search-select.mjs';
import product from '../core/product.json';
import releaseConfig from '../../release-config.json';
const api = window.cacheKeeper;
const $ = id => document.getElementById(id);
const phaseNames = { off: '已关闭', waiting: '等待建立缓存', working: '正常工作中', scheduled: '等待续热', sending: '正在续热', limit: '本轮次数用完', expired: '已错过窗口', tokens: '低于 token 门槛', miss: '未命中，已停止', error: '请求失败，已停止' };
let sessions = [], selected = null, editing = null, busy = false, installing = false;
let listSignature='';
let updateState=null, updateBusy=false, demo=false;
let guideStep=0, guideAutoChecked=false, guideSeen=false, guideSaving=false;
let modelRules = { schema: 1, models: [] }, modelsBusy = false;
let selectedModels = new Set(), modelChoicesSignature = '';
let modelCatalog = { models: [], source: 'unavailable' };
const modelLabel = id => modelCatalog.models.find(m => m.id === id)?.label || id;
const describeModel = id => modelLabel(id) === id ? id : `${modelLabel(id)} (${id})`;
const drafts = new Map();
const fields = ['minimum', 'maximum', 'maximum-attempts', 'token-threshold'];
for(const id of ['minimum','maximum','models-minimum','models-maximum']){$(id).min=String(limits.minSeconds);$(id).max=String(limits.maxSeconds);}
const ledger=createLedger({api,getSelected,getSessions:()=>sessions,getModels:()=>modelCatalog.models,refresh});
const connector=createConnector({api,getSessions:()=>sessions,refresh,onFeedback:(message,error)=>{if($('guide-dialog').open)tell(message,error);}});
function tell(message, error = false) {
  $('notice').textContent = message; $('notice').className = 'notice' + (error ? ' error' : ''); $('notice').hidden = Boolean(document.querySelector('dialog[open]'));
  for(const kind of ['guide','about'])if($(kind+'-dialog').open){$(kind+'-feedback').textContent=message;$(kind+'-feedback').className='support-feedback'+(error?' error':'');}
}
function getSelected() { return sessions.find(s => s.id === selected); }
function readDraft() { return { minSeconds: $('minimum').valueAsNumber, maxSeconds: $('maximum').valueAsNumber, maxAttempts: $('maximum-attempts').valueAsNumber, minCachedTokens: $('token-threshold').valueAsNumber }; }
function validDraft() { return validatePolicy(readDraft()); }
function currentPhase(s) {
  if(!s.online)return '会话离线';
  const keeper=s.enabled ? '保活已开启' : '保活已关闭';
  if(s.busy)return `工作中 · ${keeper}${s.current ? '' : ' · 旧版连接'}`;
  if(!s.current)return `在线 · 旧版连接 · ${keeper}`;
  return s.pending ? '在线 · 设置同步中' : `在线 · ${s.enabled ? phaseNames[s.phase] || keeper : keeper}`;
}
function basename(p) { return p.split(/[\\/]/).filter(Boolean).at(-1) || p; }
function fmt(n) { return Number(n || 0).toLocaleString('zh-CN'); }
function renderList() {
  const query = $('search').value.trim().toLowerCase();
  const list = sessions.filter(s => ($('offline').checked || s.online || s.id===selected) && `${s.title} ${s.project} ${s.sessionId}`.toLowerCase().includes(query));
  list.sort((a, b) => Number(b.online) - Number(a.online) || a.title.localeCompare(b.title, 'zh-CN'));
  const signature=JSON.stringify([selected,query,$('offline').checked,list.map(s=>[s.id,s.title,s.project,s.sessionId,currentPhase(s),s.enabled,s.online,s.current,s.phase])]);
  if (signature===listSignature) return;
  listSignature=signature;
  const focusedSession=document.activeElement?.dataset?.sessionId;
  const fragment = document.createDocumentFragment();
  for (const s of list) {
    const row = document.createElement('button'); row.type = 'button'; row.className = 'session-row' + (s.id === selected ? ' selected' : ''); row.setAttribute('aria-pressed', String(s.id === selected)); row.dataset.sessionId = s.sessionId;
    const phase = currentPhase(s);
    row.title = `${s.title}\n${s.project}\n${s.sessionId}\n${phase}`;
    row.setAttribute('aria-label',`${s.title}，${phase}，${basename(s.project)}，${s.sessionId}`);
    const name = document.createElement('span'); name.className='session-name'; name.textContent=s.title; row.append(name);
    const dot = document.createElement('i');
    const tone = !s.online ? '' : s.busy ? ' working' : ' online';
    dot.className='session-dot'+tone; dot.title=phase; dot.setAttribute('aria-hidden','true'); row.append(dot);
    row.addEventListener('click', () => { if (selected!==s.id) $('notice').hidden=true; selected = s.id; render(); }); fragment.append(row);
  }
  if (!list.length) { const empty = document.createElement('p'); empty.className = 'empty-list'; empty.textContent = query ? '没有匹配的会话。' : '还没有在线连接。安装插件后，在目标 Code 会话重载。'; fragment.append(empty); }
  $('sessions').replaceChildren(fragment);
  if (focusedSession) [...$('sessions').children].find(row=>row.dataset.sessionId===focusedSession)?.focus({preventScroll:true});
}
function renderDetail() {
  const s = getSelected(); $('empty').hidden = Boolean(s); $('detail').hidden = !s; if (!s) return;
  if (editing !== s.id) {
    editing = s.id; $('policy-feedback').textContent=''; const draft = drafts.get(s.id) || s.policy;
    for (const [id, value] of [['minimum', draft.minSeconds], ['maximum', draft.maxSeconds], ['maximum-attempts', draft.maxAttempts], ['token-threshold', draft.minCachedTokens]]) $(id).value = String(value);
  }
  $('session-title').textContent = s.title; $('project').textContent = basename(s.project); $('project-full').textContent=s.project;
  $('model').textContent = s.configuredModel && s.configuredModel !== s.model ? `会话模型 ${describeModel(s.configuredModel)} · 最近请求 ${describeModel(s.model)}` : `会话模型 ${describeModel(s.model) || '尚未获取'}`;
  $('executor').textContent = `执行器 ${s.pluginVersion || '旧版，未报告版本'}`; $('session-id').textContent = s.sessionId;
  $('phase').textContent = currentPhase(s); $('phase').className = 'phase' + (s.online ? s.busy ? ' blue' : s.enabled && s.current ? (['scheduled', 'sending'].includes(s.phase) ? ' green' : ' orange') : '' : '');
  $('status-strip').hidden=!s.enabled&&s.attempts===0;$('next-keepalive').hidden=s.phase!=='scheduled';
  $('attempts').textContent = `${s.attempts} / ${s.policy.maxAttempts}`;
  $('countdown').textContent = s.enabled && s.phase === 'scheduled' ? `${Math.max(0, Math.ceil((s.nextAt - Date.now()) / 1000))} 秒后` : '—';
  $('last-result').textContent = s.lastHit === true ? '最近一次续热命中缓存' : s.lastHit === false ? '最近一次未命中，已停止' : '';
  for (const [id, value] of [['cache-size', s.cacheTokens], ['cache-reads', s.readTokens], ['cache-writes', s.writeTokens], ['outputs', s.outputTokens]]) $(id).textContent = fmt(value);
  ledger.render(s);
  updateButtons();
}
function updateButtons() {
  const s = getSelected(); if (!s) return;
  const valid = validDraft(); $('validation').textContent = valid ? readDraft().maxSeconds>280 ? '间隔接近缓存时限，可能错过续热。' : '' : `间隔需为 ${limits.minSeconds}～${limits.maxSeconds} 秒的整数，最短不能大于最长；尝试次数需为正整数，token 门槛需为 0～1000 万的整数。`;
  $('save').disabled = busy || !valid || !s.current;
  $('toggle').textContent = s.enabled ? '停止保活' : '开启保活'; $('toggle').className = 'primary' + (s.enabled ? ' stop' : '');
  // Stop stays available even when a draft is invalid or the executor is old.
  $('toggle').disabled = busy || (!s.enabled && (!valid || !s.online || !s.current));
}
function render() { renderList(); renderDetail(); }
async function refresh() {
  try {
    const state = await api.state(); if(!globalThis.document)return; const previousKey=getSelected()?.sessionKey; sessions = groupSessions(state.sessions);ledger.update(state);
    modelRules = state.modelRules || { schema: 1, models: [] };
    modelCatalog = state.modelCatalog || { models: [], source: 'unavailable' };
    connector.update(state);
    demo=Boolean(state.demo); if(state.updates){updateState=state.updates;renderUpdates();}
    if (!selected || !sessions.some(s => s.id === selected)) selected = sessions.find(s=>s.sessionKey===previousKey)?.id || sessions.find(s => s.online)?.id || sessions[0]?.id || null;
    document.body.classList.toggle('mac', state.platform === 'darwin');
    $('connection-count').textContent = `${state.demo ? '演示数据 · ' : ''}${sessions.filter(s => s.online).length} 个在线连接`;
    if (state.demo) { $('install').disabled = true; $('empty-install').disabled = true; }
    $('version').textContent = `CacheKeeper ${state.version}`;
    $('about-version').textContent=`版本 ${state.version}`;
    $('guide-install').disabled=demo || installing;
    if(state.guideSeen===true)guideSeen=true;
    if(!guideAutoChecked){guideAutoChecked=true;if(state.guideSeen===false)showGuide();}
    if (state.warnings?.length) tell(state.warnings.join('；'), true);
    render(); if ($('models-dialog').open) renderModelChoices();
    await api.ready?.();
  } catch (e) { if(globalThis.document)tell(e.message, true); }
}
async function save(enable, stopping = false) {
  const s = getSelected(); if (!s || busy) return;
  busy = true; updateButtons();
  try {
    const policy = stopping ? s.policy : readDraft();
    await api.save(s.id, { enabled: enable, policy }); drafts.set(s.id, { ...policy });
    $('policy-feedback').textContent=stopping?'停止指令已发送':enable?'保活设置已发送':'设置已保存'; $('policy-feedback').classList.remove('error'); await refresh();
  } catch (e) { $('policy-feedback').textContent=e.message;$('policy-feedback').classList.add('error'); }
  finally { busy = false; updateButtons(); }
}
async function install() {
  if(installing||demo)return;installing=true;$('guide-install').disabled=true;
  try{await connector.install({allowPause:false});}finally{installing=false;$('guide-install').disabled=demo;}
}
for (const id of fields) $(id).addEventListener('input', () => { if (selected) drafts.set(selected, readDraft()); updateButtons(); });
$('policy-form').addEventListener('submit', e => { e.preventDefault(); const s = getSelected(); if (s) save(s.enabled); });
$('toggle').addEventListener('click', () => { const s = getSelected(); if (s) save(!s.enabled, s.enabled); });
$('refresh').addEventListener('click', refresh); $('search').addEventListener('input', renderList); $('offline').addEventListener('change', renderList);

async function copyReload(){try{await api.copyReload();tell('已复制 /reload-plugins');}catch(e){tell(e.message,true);}}
$('copy-reload').addEventListener('click',copyReload);
$('docs').addEventListener('click',showGuide);
function readModels() { return { schema: 1, models: [...new Set([...selectedModels, ...$('models-input').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean)])], policy: { minSeconds: $('models-minimum').valueAsNumber, maxSeconds: $('models-maximum').valueAsNumber, maxAttempts: $('models-attempts').valueAsNumber, minCachedTokens: $('models-threshold').valueAsNumber } }; }
function renderModelChoices() {
  const choices = new Map();
  const add = (id, source) => {
    if (!validModelID(id)) return;
    if (!choices.has(id)) choices.set(id, new Set());
    if (source) choices.get(id).add(source);
  };
  const live = sessions.filter(s => s.online);
  for (const m of modelCatalog.models) add(m.id, 'Claude Desktop 本机配置');
  for (const s of live) { add(s.configuredModel || s.model, '会话正在使用'); if (s.configuredModel && s.model !== s.configuredModel) add(s.model, '最近请求使用'); }
  if (!modelCatalog.models.length) for (const s of live) for (const id of s.modelOptions || []) add(id, 'Claude Code 配置选项');
  for (const s of sessions.filter(s => !s.online)) for (const id of [s.configuredModel || s.model, s.model]) if (!choices.has(id)) add(id, '离线会话使用过');
  for (const id of [...selectedModels, ...modelRules.models]) add(id, choices.has(id) ? '' : '已保存');
  const entries = [...choices].map(([id, sources]) => [id, modelLabel(id), [...sources].join(' · ')]);
  const signature = JSON.stringify([entries, [...selectedModels], modelsBusy]);
  if (signature !== modelChoicesSignature) {
    modelChoicesSignature = signature;
    const focused = document.activeElement?.dataset?.modelId;
    const fragment = document.createDocumentFragment();
    for (const [id, display, source] of entries) {
      const label = document.createElement('label'); label.className = 'model-choice';label.dataset.search=display;
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.dataset.modelId = id; checkbox.checked = selectedModels.has(id); checkbox.disabled = modelsBusy;
      const description = document.createElement('span'), name = document.createElement('strong'), hint = document.createElement('small'); name.textContent = display; hint.textContent = [display !== id ? id : '', source.includes('会话正在使用') ? '正在使用' : ''].filter(Boolean).join(' · '); description.append(name, hint); label.append(checkbox, description);
      checkbox.addEventListener('change', () => { if (checkbox.checked) selectedModels.add(id); else selectedModels.delete(id); validateModels(); }); fragment.append(label);
    }
    if (!entries.length) { const empty = document.createElement('p'); empty.className = 'models-description'; empty.textContent = '尚未发现模型。连接 Claude 会话后自动显示，也可手动添加。'; fragment.append(empty); }
    $('models-choices').replaceChildren(fragment);
    if (focused) [...$('models-choices').querySelectorAll('input')].find(input => input.dataset.modelId === focused)?.focus({ preventScroll: true });
  }
  const hasOptions = live.some(s => s.modelOptionsStatus === 'available' && s.modelOptions?.length);
  $('models-source').textContent = modelCatalog.models.length ? `Claude Desktop · ${modelCatalog.models.length} 个模型` : modelCatalog.error || (hasOptions ? 'Claude Code 模型' : live.length ? '最近使用的模型' : '本机已保存的模型');
  $('models-selection-count').textContent = `已选 ${readModels().models.length} 个模型`;
  filterModelChoices();
}
function filterModelChoices(){const rows=[...$('models-choices').querySelectorAll('.model-choice')];for(const row of rows)row.hidden=!matchesSearch([row.dataset.search,row.querySelector('input').dataset.modelId],$('models-search').value);$('models-search-empty').hidden=!rows.length||rows.some(row=>!row.hidden);}
$('models-search').addEventListener('input',filterModelChoices);
$('models-search').addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.isComposing)event.preventDefault();});
function validateModels() {
  const valid = validateModelRules(readModels());
  $('models-save').disabled = modelsBusy || !valid;
  $('models-selection-count').textContent = `已选 ${readModels().models.length} 个模型`;
  $('models-message').textContent = valid ? readModels().policy.maxSeconds>280 ? '间隔接近缓存时限，可能错过续热。' : '' : `模型 ID 不能包含空白字符且不超过 256 字符；间隔须为 ${limits.minSeconds}～${limits.maxSeconds} 秒、最短不大于最长，次数须为正整数，token 门槛须为 0～1000 万的整数。`;
  return valid;
}
$('model-rules').addEventListener('click', () => {
  selectedModels = new Set(modelRules.models); $('models-input').value = ''; $('models-manual').open = false;
  $('models-search').value='';
  const p = modelRules.policy || defaults;
  for (const [id, value] of [['models-minimum', p.minSeconds], ['models-maximum', p.maxSeconds], ['models-attempts', p.maxAttempts], ['models-threshold', p.minCachedTokens]]) $(id).value = String(value);
  const old = sessions.filter(s => s.online && s.capabilities?.autoModelPolicy !== true).length;
  $('models-compatibility').textContent = old ? `${old} 条连接需更新并重载插件。` : '';
  renderModelChoices(); validateModels(); const dialog = $('models-dialog');
  if (dialog.showModal) dialog.showModal(); else dialog.setAttribute('open', '');
  $('models-search').focus({preventScroll:true});
});
$('models-close').addEventListener('click', () => { const dialog = $('models-dialog'); if (dialog.close) dialog.close(); else dialog.removeAttribute('open'); });
$('models-input').addEventListener('input', validateModels);
for (const id of ['models-minimum', 'models-maximum', 'models-attempts', 'models-threshold']) $(id).addEventListener('input', validateModels);
$('models-clear').addEventListener('click', () => {
  selectedModels.clear(); $('models-input').value = ''; renderModelChoices(); validateModels();
});
$('models-form').addEventListener('submit', async event => {
  event.preventDefault(); if (modelsBusy || !validateModels()) return;
  const rules = readModels(); modelsBusy = true;
  for (const input of $('models-form').querySelectorAll('input, textarea, button')) input.disabled = true;
  try {
    await api.saveModelRules(rules); await refresh();
    selectedModels = new Set(modelRules.models); $('models-input').value = ''; $('models-manual').open = false;
    $('models-message').textContent = modelRules.models.length ? `已保存 ${modelRules.models.length} 个模型` : '已关闭模型自动保活';
  } catch (error) { $('models-message').textContent = error.message; }
  finally { modelsBusy = false; for (const input of $('models-form').querySelectorAll('input, textarea, button')) input.disabled = false; renderModelChoices(); $('models-save').disabled = !validateModelRules(readModels()); }
});
function renderUpdates() {
  const u=updateState || {}, a=u.app || {}, p=u.plugin || {};
  const live=sessions.filter(s=>s.online),hasWork=live.some(s=>s.busy||s.inFlight),hasKeepalive=live.some(s=>s.enabled);
  const pending=updateBusy || ['checking','downloading-app','downloading-plugin','installing-plugin','installing-app'].includes(u.phase);
  $('updates').textContent=(a.ready||p.ready) ? '安装更新' : '检查更新';
  $('updates-source').textContent=u.repository ? `github.com/${u.repository}` : 'GitHub Release';
  $('app-update-version').textContent=`当前 ${a.current || '—'}${a.latest ? ` · 最新 ${a.latest}` : ''}${a.latest && !a.available ? ' · 已是最新或更高版本' : ''}`;
  $('plugin-update-version').textContent=`${p.current ? `已安装 ${p.current}` : 'current' in p ? '未安装或无法读取' : '尚未检查安装状态'} · 内置 ${p.bundled || '—'}${p.latest ? ` · 最新 ${p.latest}` : ''}`;
  $('app-update-mode').textContent=a.native ? hasWork?'有任务正在工作，暂不可安装':'安装时将重启 CacheKeeper' : '下载后手动安装';
  $('plugin-update-compatibility').textContent=p.compatible===false ? `需先将应用更新至 ${p.minimumApp} 或更高版本` : '安装后在目标会话手动重载，新连接默认关闭';
  $('app-download').disabled=demo || pending || !a.available || !a.downloadable || a.ready;
  $('app-apply').disabled=demo || pending || !a.ready || Boolean(a.native&&hasWork);
  $('app-apply').textContent=a.native ? hasKeepalive?'暂停保活并重启安装':'重启应用安装' : '打开下载目录';
  $('plugin-download').disabled=demo || pending || !p.available || !p.compatible || p.ready;
  $('plugin-apply').disabled=demo || pending || !p.ready || hasWork;
  $('plugin-apply').textContent=hasKeepalive?'暂停保活并安装':'安装插件';
  $('update-check').disabled=pending;
  $('update-progress').hidden=!u.phase?.startsWith('downloading-');$('update-progress').value=u.progress || 0;
  $('update-cancel').hidden=!u.phase?.startsWith('downloading-');
  $('updates-message').textContent=u.message || '';
  $('updates-message').className=u.phase==='error' ? 'update-error' : 'update-muted';
  $('release-notes').hidden=!u.notes;$('release-notes-text').textContent=u.notes || '';
}
async function updateAction(action) {
  if(updateBusy && action!=='cancel') return;
  if(action==='check')updateState={...updateState,phase:'checking',message:'正在检查 GitHub Release…'};
  if(action!=='cancel')updateBusy=true;renderUpdates();
  try { if(action==='apply-plugin'||(action==='apply-app'&&updateState?.app?.native)){updateState={...updateState,message:'正在确认会话已空闲…'};renderUpdates();await connector.prepareIdle();} updateState=await api.update(action); }
  catch(e){updateState={...updateState,phase:'error',message:e.message};}
  finally{if(action!=='cancel')updateBusy=false;renderUpdates();}
}
function showUpdates(){openDialog('updates-dialog');renderUpdates();if((!updateState?.checkedAt || Date.now()-updateState.checkedAt>60000) && !updateState?.app?.ready && !updateState?.plugin?.ready && !updateBusy)updateAction('check');}
$('updates').addEventListener('click',showUpdates);
$('updates-close').addEventListener('click',()=>{const d=$('updates-dialog');if(d.close)d.close();else d.removeAttribute('open');});
for(const [id,action] of [['update-check','check'],['app-download','download-app'],['app-apply','apply-app'],['plugin-download','download-plugin'],['plugin-apply','apply-plugin'],['update-cancel','cancel'],['release-page','release']])$(id).addEventListener('click',()=>updateAction(action));
api.onShowUpdates?.(showUpdates);
function closeDialog(id){const d=$(id);if(d.close)d.close();else d.removeAttribute('open');}
function openDialog(id){for(const d of document.querySelectorAll('dialog[open]'))if(d.id!==id)closeDialog(d.id);const d=$(id);if(!d.open){if(d.showModal)d.showModal();else d.setAttribute('open','');}}
const guideTitles=['先安装连接插件','让目标会话连接进来','只开启你需要的会话'];
const guideDescriptions=['三步完成连接，之后按会话管理缓存续热。','每条会话独立连接，名称来自实际会话。','先从建议值开始，随时可以停止。'];
function renderGuide(){
  $('guide-default-interval').textContent=`${defaults.minSeconds}～${defaults.maxSeconds} 秒`;$('guide-default-attempts').textContent=`${defaults.maxAttempts} 次`;$('guide-default-tokens').textContent=defaults.minCachedTokens===0?'0 表示不限':`${defaults.minCachedTokens} token`;
  $('guide-title').textContent=guideTitles[guideStep];$('guide-description').textContent=guideDescriptions[guideStep];
  for(let i=0;i<3;i++)$('guide-panel-'+i).hidden=i!==guideStep;
  for(const button of document.querySelectorAll('[data-guide-step]')){if(Number(button.dataset.guideStep)===guideStep)button.setAttribute('aria-current','step');else button.removeAttribute('aria-current');}
  $('guide-back').disabled=guideStep===0 || guideSaving;
  $('guide-next').textContent=guideStep===2?'开始使用':'下一步';$('guide-next').disabled=guideSaving;$('guide-skip').disabled=guideSaving;
  $('guide-progress').textContent=`${guideStep+1} / 3`;
}
function showGuide(){guideStep=0;$('guide-feedback').textContent='';renderGuide();openDialog('guide-dialog');}
async function finishGuide(){
  if(guideSaving)return;guideSaving=true;renderGuide();let error;
  try{if(!guideSeen){await api.completeGuide();guideSeen=true;}}catch(e){error=`引导状态未能保存：${e.message}。你仍可继续使用，下次打开时会再次提示。`;}
  finally{guideSaving=false;closeDialog('guide-dialog');renderGuide();if(error)tell(error,true);}
}
function changeGuideStep(step){if(guideSaving)return;guideStep=step;$('guide-feedback').textContent='';renderGuide();$('guide-title').focus();}
function showAbout(){
  $('about-title').textContent=product.name;$('product-description').textContent=product.description;
  $('about-repository').textContent=releaseConfig.repository;$('wechat-name').textContent=product.wechatName;$('about-author').textContent=product.author;
  $('about-feedback').textContent='';openDialog('about-dialog');
}
async function openSupport(resource){try{if(resource==='docs')await api.openDocs();else await api.openResource(resource);}catch(e){tell(e.message,true);}}
async function copyWechat(){try{await api.copyWechat();tell(`已复制 ${product.wechatName}`);}catch(e){tell(e.message,true);}}
$('help').addEventListener('click',showGuide);$('about').addEventListener('click',showAbout);
$('github').addEventListener('click',()=>openSupport('repository'));
$('wechat').addEventListener('click',()=>{showAbout();$('about-wechat-copy').focus();});
$('guide-next').addEventListener('click',()=>guideStep===2?finishGuide():changeGuideStep(guideStep+1));
$('guide-back').addEventListener('click',()=>changeGuideStep(Math.max(0,guideStep-1)));
for(const button of document.querySelectorAll('[data-guide-step]'))button.addEventListener('click',()=>changeGuideStep(Number(button.dataset.guideStep)));
$('guide-skip').addEventListener('click',finishGuide);
$('guide-dialog').addEventListener('cancel',event=>{event.preventDefault();finishGuide();});
$('guide-install').addEventListener('click',install);$('guide-docs').addEventListener('click',()=>openSupport('docs'));$('guide-copy-reload').addEventListener('click',copyReload);
$('about-close').addEventListener('click',()=>closeDialog('about-dialog'));
$('about-github').addEventListener('click',()=>openSupport('repository'));$('about-issues').addEventListener('click',()=>openSupport('issues'));$('about-author').addEventListener('click',()=>openSupport('author'));
$('about-wechat-copy').addEventListener('click',copyWechat);$('about-help').addEventListener('click',showGuide);$('about-updates').addEventListener('click',showUpdates);
api.onShowHelp?.(showGuide);api.onShowAbout?.(showAbout);
setInterval(refresh, 2000); refresh();
