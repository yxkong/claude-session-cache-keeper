const fold=value=>value.normalize('NFKC').toLowerCase().replace(/[\s._/-]+/g,'');
function rank(text,key){
  if(!key||text.startsWith(key))return 0;
  if(text.includes(key))return 1;
  let i=0;for(const char of text)if(char===key[i])i++;
  return i===key.length?2:-1;
}
function optionRank(fields,key){const scores=fields.map(text=>rank(fold(text),key)).filter(score=>score>=0);return scores.length?Math.min(...scores):-1;}
export const matchesSearch=(text,query)=>optionRank(Array.isArray(text)?text:[text],fold(query))>=0;

// The native select owns the selected ID; typing only filters its visible choices.
export function createSearchSelect({select,input,list,getOptions,emptyLabel=false,emptyMessage='没有匹配的选项',limit=100}){
  let opened=false,query='',matches=[],active=-1,composing=false;
  const dialog=input.closest('dialog');
  function label(){return select.value||emptyLabel?select.selectedOptions[0]?.textContent||select.value:'';}
  function position(){
    if(!opened)return;
    const rect=input.getBoundingClientRect(),body=input.closest('.dialog-body')?.getBoundingClientRect();
    if(body&&(rect.bottom<body.top||rect.top>body.bottom)){close();return;}
    const below=innerHeight-rect.bottom-12,above=rect.top-12;
    const height=Math.min(240,Math.max(below,above));
    list.style.width=rect.width+'px';list.style.left=Math.max(8,Math.min(rect.left,innerWidth-rect.width-8))+'px';
    list.style.maxHeight=Math.max(36,height)+'px';
    list.style.top=(below>=Math.min(240,list.scrollHeight)||below>=above?rect.bottom+4:Math.max(8,rect.top-Math.min(list.scrollHeight,height)-4))+'px';
  }
  function highlight(scroll=false){
    [...list.querySelectorAll('[role=option]')].forEach((row,i)=>row.classList.toggle('active',i===active));
    const row=list.querySelectorAll('[role=option]')[active];
    if(row){input.setAttribute('aria-activedescendant',row.id);if(scroll)row.scrollIntoView?.({block:'nearest'});}
    else input.removeAttribute('aria-activedescendant');
  }
  function choose(index){
    const option=matches[index];if(!option)return;
    const changed=select.value!==option.value;
    if(![...select.options].some(o=>o.value===option.value))select.add(new Option(option.label,option.value));
    select.value=option.value;close();
    if(changed)select.dispatchEvent(new Event('change',{bubbles:true}));
  }
  function render(){
    const key=fold(query),options=getOptions?getOptions():[...select.options].map(o=>({value:o.value,label:o.textContent}));
    const found=options.map((option,index)=>({option,index,rank:optionRank([option.value,...(option.search||[option.label])],key)})).filter(x=>x.rank>=0).sort((a,b)=>a.rank-b.rank||a.index-b.index);
    matches=found.slice(0,limit).map(x=>x.option);
    const selected=found.find(x=>x.option.value===select.value)?.option;
    if(selected&&!matches.some(o=>o.value===selected.value))matches.unshift(selected);
    const nodes=matches.map((option,index)=>{
      const row=document.createElement('button');row.type='button';row.tabIndex=-1;row.id=`${list.id}-${index}`;
      row.dataset.value=option.value;
      row.setAttribute('role','option');row.setAttribute('aria-selected',String(option.value===select.value));
      const name=document.createElement('span');name.textContent=option.label;row.append(name);
      if(option.value&&option.label!==option.value){const id=document.createElement('small');id.textContent=option.value;row.append(id);}
      row.addEventListener('pointerdown',event=>event.preventDefault());row.addEventListener('click',()=>choose(index));return row;
    });
    if(!nodes.length||found.length>limit){const note=document.createElement('p');note.className='search-select-empty';note.setAttribute('role','status');note.textContent=!nodes.length?emptyMessage:`${found.length.toLocaleString('zh-CN')} 个匹配，请输入更多关键词`;nodes.push(note);}
    list.replaceChildren(...nodes);active=query?matches.length?0:-1:Math.max(0,matches.findIndex(o=>o.value===select.value));
    position();highlight(true);
  }
  function open(){
    if(opened)return;opened=true;query='';input.value='';list.hidden=false;input.setAttribute('aria-expanded','true');render();
  }
  function close(){opened=false;query='';list.hidden=true;input.value=label();input.setAttribute('aria-expanded','false');input.removeAttribute('aria-activedescendant');}
  input.addEventListener('focus',open);input.addEventListener('click',open);
  input.addEventListener('beforeinput',()=>{if(!opened)open();});
  input.addEventListener('input',()=>{if(composing)return;if(!opened){opened=true;list.hidden=false;input.setAttribute('aria-expanded','true');}query=input.value;render();});
  input.addEventListener('compositionstart',()=>{if(!opened)open();composing=true;});input.addEventListener('compositionend',()=>{composing=false;query=input.value;render();});
  input.addEventListener('keydown',event=>{
    if(composing||event.isComposing)return;
    if(event.key==='Escape'&&opened){event.preventDefault();event.stopPropagation();close();}
    else if(event.key==='Tab')close();
    else if(event.key==='ArrowDown'||event.key==='ArrowUp'){
      event.preventDefault();if(!opened){open();return;}
      if(matches.length){active=(active+(event.key==='ArrowDown'?1:-1)+matches.length)%matches.length;highlight(true);}
    }else if(event.key==='Enter'){event.preventDefault();if(opened)choose(active);else open();}
  });
  input.addEventListener('blur',close);
  document.addEventListener('pointerdown',event=>{if(opened&&!input.parentElement.contains(event.target))close();});
  window.addEventListener('resize',position);window.addEventListener('scroll',position,true);
  dialog?.addEventListener('close',close);select.addEventListener('change',close);
  return {sync(){if(opened)render();else input.value=label();},close};
}
