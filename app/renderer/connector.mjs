// Installation and loaded-session readiness are separate, observable steps.
export function createConnector({api,getSessions,refresh,onFeedback}) {
  const $=id=>document.getElementById(id);
  let state=null,working=false,progress='',feedback='',feedbackError=false,errorText='';
  function status(){
    const c=state?.connector||{},live=getSessions().filter(s=>s.online);
    const installed=Boolean(c.installedVersion&&c.enabled);
    const needsInstall=!installed || Boolean(c.bundledVersion&&c.installedVersion!==c.bundledVersion);
    const stale=live.filter(s=>s.capabilities?.sessionHistory!==true||s.capabilities?.autoModelPolicy!==true);
    const busy=live.filter(s=>s.busy||s.inFlight).length,enabled=live.filter(s=>s.enabled).length;
    const recorded=live.filter(s=>s.history?.events>0&&!s.historyError).length,pending=live.filter(s=>s.pending).length;
    const phase=needsInstall?'install':!live.length||stale.length?'reload':recorded===live.length?'ready':'record';
    return {c,live,installed,needsInstall,stale,busy,enabled,pending,recorded,phase,demo:Boolean(state?.demo)};
  }
  function render(){
    const s=status(),title=s.phase==='install'?(s.installed?'连接插件可更新':'连接插件未安装'):s.phase==='reload'?'会话需要重载':s.phase==='record'?'等待记录上报':'连接已就绪';
    $('connector-status').hidden=s.demo||!s.live.length||s.phase==='ready';
    $('connector-title').textContent=title;
    $('connector-detail').textContent=s.phase==='install'?s.installed?`${s.c.installedVersion} → ${s.c.bundledVersion}`:'安装后可记录会话用量':s.phase==='reload'?`${s.stale.length} 条会话待重载`:'已加载插件，等待首条记录';
    $('connector-action').textContent=s.phase==='install'?(s.installed?'更新插件':'安装插件'):'连接指引';
    $('install').textContent='连接插件';$('install').disabled=s.demo;
    $('empty-install').textContent=s.needsInstall?'安装插件':'连接指引';$('empty-install').disabled=s.demo;
    $('connection-installed').textContent=s.c.error?'检查失败，请重试':s.needsInstall?s.installed?`${s.c.installedVersion} → ${s.c.bundledVersion}`:`待安装 ${s.c.bundledVersion||''}`:`已安装 ${s.c.installedVersion}`;
    $('connection-loaded').textContent=s.needsInstall?'安装后，回到 Claude Code 重载':s.stale.length?`${s.stale.length} 条会话仍使用旧插件` : s.live.length?'会话已加载新版插件':'在 Claude Code 会话中执行下方命令';
    $('connection-recorded').textContent=s.recorded?`${s.recorded} 条会话已有历史记录`:'加载后自动记录会话用量';
    $('connection-command').hidden=s.needsInstall||s.phase!=='reload';
    $('connection-reload-help').hidden=s.needsInstall||s.phase!=='reload';
    for(const [id,done] of [['install',!s.needsInstall],['reload',!s.needsInstall&&s.live.length>0&&!s.stale.length],['record',s.recorded>0]]){
      const row=$('connection-step-'+id);row.classList.toggle('done',Boolean(done));row.classList.toggle('current',s.phase===id);
    }
    $('connection-blocker').hidden=!s.needsInstall||!s.busy;
    $('connection-blocker').textContent=`${s.busy} 个任务正在工作，结束后可更新。`;
    $('connector-error').hidden=!errorText;$('connector-error-text').textContent=errorText;
    $('connector-feedback').textContent=feedback;$('connector-feedback').className='support-feedback'+(feedbackError?' error':'');
    $('connector-primary').textContent=working?progress:s.phase==='install'?s.busy?'等待任务结束':s.enabled?'暂停保活并更新':feedbackError?'重试安装':s.installed?'更新插件':'安装插件':s.phase==='ready'?'完成':'检查连接';
    $('connector-primary').disabled=!state||working||s.demo||(s.needsInstall&&s.busy>0);
    $('connector-check').disabled=working;
  }
  function close(){const d=$('connector-dialog');if(d.close)d.close();else d.removeAttribute('open');}
  function open(){
    for(const id of ['guide-dialog','models-dialog']){const d=$(id);if(d.open){if(d.close)d.close();else d.removeAttribute('open');}}
    feedback='';feedbackError=false;errorText='';render();const d=$('connector-dialog');if(d.showModal)d.showModal();else d.setAttribute('open','');$('connector-primary').focus({preventScroll:true});
  }
  async function prepareIdle(){
    const s=status();if(s.busy)throw new Error('请等待当前任务结束。');
    if(s.enabled)await api.stopAll();
    const end=Date.now()+15000;
    do{await refresh();const v=status();if(!v.busy&&!v.enabled&&!v.pending)return;if(Date.now()>=end)throw new Error('会话尚未暂停，请稍后重试。');await new Promise(r=>setTimeout(r,500));}while(true);
  }
  async function install({allowPause=true}={}){
    const s=status();if(working||s.demo)return;
    if(s.busy||(!allowPause&&s.enabled)){open();return;}
    working=true;feedback='';feedbackError=false;errorText='';progress=s.enabled?'正在暂停保活…':'正在安装…';render();
    try{
      await prepareIdle();
      progress='正在安装…';render();await api.install();await refresh();feedback='插件已安装，重载会话后生效。';
      onFeedback?.(feedback,false);
    }catch(error){errorText=error.message;feedback=/权限|Permission denied|EACCES/i.test(errorText)?'没有安装权限，请检查本机权限。':/未找到|找不到.*Claude/i.test(errorText)?'未找到 Claude Code，请先安装或打开 Code 本地会话。':'安装失败，请查看原因后重试。';feedbackError=true;onFeedback?.(errorText,true);}
    finally{working=false;render();}
  }
  $('install').addEventListener('click',open);$('empty-install').addEventListener('click',open);
  $('connector-action').addEventListener('click',open);$('history-connect').addEventListener('click',open);
  $('connector-close').addEventListener('click',close);$('connector-check').addEventListener('click',refresh);
  $('connector-primary').addEventListener('click',()=>{const s=status();if(s.phase==='install')install();else if(s.phase==='ready')close();else refresh();});
  $('connection-copy').addEventListener('click',async()=>{try{await api.copyReload();feedbackError=false;feedback='命令已复制，回到 Claude Code 执行。';}catch(e){feedback=e.message;feedbackError=true;}render();});
  return {update(value){state=value;render();},open,install,prepareIdle};
}
