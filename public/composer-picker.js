import {formatTopicPreview} from './text-utils.js';
import {escapeHtml as esc} from './text-utils.js';
import {teacherGlyph} from './teacher-avatar.js';

const labels={course:'课程',teacher:'老师',group:'群聊','learning-record':'学习记录','plan-basis':'安排依据'};
const everyoneAliases=['all','everyone','所有人','全体'];
const commands=[
  {id:'file',name:'上传附件',shortcut:'上传附件',aliases:['file','upload','附件'],icon:'file'},
  {id:'course',name:'引用课程空间',shortcut:'课程',aliases:['course'],icon:'course'},
  {id:'teacher',name:'引用老师',shortcut:'老师',aliases:['teacher'],icon:'teacher'},
  {id:'group',name:'引用群聊',shortcut:'群聊',aliases:['group'],icon:'group'},
];
const schedule={id:'schedule',name:'定时任务',shortcut:'定时任务',aliases:['scheduled-task','schedule'],icon:'schedule'};
const folder={id:'folder',name:'上传文件夹',shortcut:'上传文件夹',aliases:['folder','目录'],icon:'course'};
const goal={id:'goal',name:'群目标',shortcut:'群目标',aliases:['goal'],icon:'goal'};
const video={id:'video',name:'视频课堂',shortcut:'视频课堂',aliases:['video','视频'],icon:'video'};
const paths={
  file:'M8 13l6-6a3 3 0 0 1 4 4l-8 8a5 5 0 1 1-7-7l8-8',
  'learning-record':'M6 4h12v16H6zM9 8h6M9 12h6M9 16h3',
  'plan-basis':'M6 4h12v16H6zM9 8h6M9 12h6M9 16h3',
  course:'M3 6h7l2 2h9v11H3z',
  teacher:'M15.5 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0zM5 20v-2a7 7 0 0 1 14 0v2',
  group:'M3 4h15v11H9l-4 4v-4H3zM20 8h1v11h-1v2l-3-2h-4',
  schedule:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0zM12 7v5l3 2',
  goal:'M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0zM16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM12 12h.01',
  video:'M9 5l11 7-11 7z',
};
export function contextGlyph(type){
  return '<svg class="ui-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="'+paths[type==='everyone'?'group':type]+'"/></svg>';
}
export function contextLabel(ref){
  if(ref.type==='everyone')return ref.name;
  return (labels[ref.type]||'引用')+' · '+ref.name;
}

export function availableReferences(snapshot,contact) {
  const courses=snapshot.courses||[],teachers=snapshot.teachers||[],groups=snapshot.groups||[];
  const scope=courses.filter(c=>!contact?.courseId||c.id===contact.courseId);
  const recipients=contact?.role==='group'?new Set(contact.teacherIds||groups.find(g=>g.id===contact.id)?.teacherIds||[]):null;
  const rows=[],speakers=[];
  for(const course of scope){
    const note=course.archived?' · 已归档':'';
    rows.push({type:'course',id:course.id,courseId:course.id,name:course.name,detail:'课程空间'+note});
    const members=teachers.filter(t=>t.courseId===course.id&&t.role!=='group');
    for(const member of members){
      if(recipients&&!recipients.has(member.id))continue;
      const info=member.description||formatTopicPreview(member.recentTopic);
      const duplicates=members.filter(t=>t.name===member.name);
      const index=duplicates.findIndex(t=>t.id===member.id);
      const suffix=duplicates.length>1?' · '+(index+1)+' 号':'';
      const row={type:'teacher',id:member.id,courseId:course.id,name:member.name,avatar:member.avatar,detail:course.name+note+suffix+(info?' · '+info:'')};
      (recipients?speakers:rows).push(row);
    }
    for(const group of groups.filter(g=>g.courseId===course.id)){
      rows.push({type:'group',id:group.id,courseId:course.id,name:group.name,detail:course.name+note+' · '+group.teacherIds.length+' 位老师'});
    }
  }
  if(speakers.length>1)speakers.push({type:'everyone',id:contact.id,name:'点名所有老师',aliases:everyoneAliases,icon:'group',detail:speakers.length+' 位群成员'});
  return [...speakers,...rows];
}

function triggerAt(input){
  if(input.selectionStart!==input.selectionEnd)return null;
  const left=input.value.slice(0,input.selectionStart);
  const lineStart=left.lastIndexOf('\n')+1;
  const line=left.slice(lineStart);
  const fencedCode=(left.slice(0,lineStart).match(/^[ \t]{0,3}(?:`{3,}|~{3,})/gm)?.length??0)%2;
  if(fencedCode)return null;
  const mention=line.match(/[@＠]([^@＠\r\n]{0,90})$/u);
  if(mention){
    const before=line.slice(0,mention.index);
    const inlineCode=(before.match(/(?<!\\)`+/g)?.length??0)%2;
    if(/[A-Za-z0-9._%+\\/\-]$/.test(before)||/[`/\\]/.test(mention[1])||inlineCode)return null;
    return {mode:'refs',query:mention[1],start:lineStart+mention.index,end:left.length};
  }
  const slash=line.match(/^( {0,3})[/／]([\p{L}\p{N}-]{0,60})$/u);
  if(slash && !/^[./／\\]|^[-\p{L}\p{N}]+[/／\\]/u.test(input.value.slice(input.selectionStart))) {
    return {mode:'actions',query:slash[2],start:lineStart+slash[1].length,end:left.length};
  }
  return null;
}
const normalize=term=>term.normalize('NFKC').trim().toLocaleLowerCase();
const matches=(row,term)=>[row.name,row.detail,row.shortcut,...(row.aliases||[]),labels[row.type]].filter(Boolean).some(value=>normalize(value).includes(term));
const isCommand=(row,query)=>[row.shortcut,...(row.aliases||[])].includes(normalize(query));

export function bindComposerPicker({input,button,panel,items,selected,onSelect,onUpload,onUploadFolder,onSchedule,onGoal,canGoal,onVideo,canVideo,onUnavailableVideo}){
  let mode='',source='',filter='',trigger=null,index=0,rows=[],composing=false,editingToken=false,lastList='';
  const search=panel.querySelector('[data-picker-search]'),list=panel.querySelector('[role=listbox]');
  const back=panel.querySelector('[data-picker-back]'),title=panel.querySelector('[data-picker-title]');
  const empty=panel.querySelector('[data-picker-empty]');
  const viewport=window.visualViewport;
  const wrap=panel.parentElement;
  button.setAttribute('aria-controls',list.id);
  empty.setAttribute('role','status');
  function activeField(){return source==='text'?input:source==='search'?search:null;}
  function fit(){
    if(panel.hidden)return;
    const top=viewport?.offsetTop??0;
    const bottom=top+(viewport?.height??window.innerHeight);
    const anchor=wrap.getBoundingClientRect().top+6;
    let edge=Math.min(anchor,bottom-8);
    if(edge-top<140)edge=Math.min(anchor+wrap.offsetHeight/2,bottom-8);
    panel.style.setProperty('--picker-lift',anchor-edge+'px');
    panel.style.setProperty('--picker-room',Math.max(0,edge-top-8)+'px');
  }
  function close(){
    panel.hidden=true;button.setAttribute('aria-expanded','false');
    for(const field of [input,search]){
      field.removeAttribute('aria-activedescendant');
      field.removeAttribute('aria-controls');
      field.removeAttribute('aria-autocomplete');
    }
    mode='';source='';trigger=null;lastList='';
  }
  function highlight(scroll=false){
    const field=activeField();
    const options=[...list.children];
    for(const [i,option] of options.entries())option.classList.toggle('highlight',i===index);
    if(options[index]){
      field?.setAttribute('aria-activedescendant',options[index].id);
      if(scroll){
        if(!field)options[index].focus({preventScroll:true});
        options[index].scrollIntoView({block:'nearest',inline:'nearest'});
      }
    }else field?.removeAttribute('aria-activedescendant');
  }
  function optionsFor(nextMode,kind,query){
    const needle=normalize(query);
    const actions=[...commands,onVideo&&canVideo?.()&&video,onSchedule&&schedule,canGoal?.()&&goal,onUploadFolder&&folder].filter(Boolean);
    const choices=nextMode==='actions'?actions:items().filter(row=>!kind||row.type===kind||kind==='teacher'&&row.type==='everyone');
    const results=choices.filter(row=>matches(row,needle));
    const everyone=results.findIndex(row=>row.aliases?.includes(needle));
    if(everyone>0)results.unshift(...results.splice(everyone,1));
    return results;
  }
  function render(query=''){
    rows=optionsFor(mode,filter,query);
    const chosen=selected();
    const html=rows.map((row,i)=>{
      const picked=chosen.some(ref=>ref.type===row.type&&ref.id===row.id);
      const mark=row.type==='teacher'?teacherGlyph(row):contextGlyph(row.icon||row.type);
      const detail=mode==='actions'?'<kbd>/'+row.shortcut+'</kbd>':'<small>'+esc(row.detail)+'</small>';
      return '<button type="button" tabindex="-1" role="option" aria-selected="'+picked+'" id="composer-choice-'+i+'" data-picker-index="'+i+'"><span class="picker-mark" aria-hidden="true">'+mark+'</span><span class="picker-label"><strong>'+esc(row.name)+'</strong>'+detail+'</span>'+(picked?'<span class="picker-check" aria-label="已引用">✓</span>':'')+'</button>';
    }).join('');
    if(html!==lastList){list.innerHTML=html;lastList=html;}else if(!html)list.replaceChildren();
    empty.hidden=rows.length>0;
    empty.textContent=unavailableGoal()?'「/群目标」只用于课程群聊。'
      :mode==='actions'&&!canVideo?.()&&isCommand(video,query)?'「/视频课堂」只用于课程老师的私聊。'
      :query?'没有找到匹配的'+(mode==='actions'?'操作':labels[filter]||'引用'):'还没有可引用的'+(labels[filter]||'课程、老师或群聊');
    index=0;list.scrollTop=0;highlight();
  }
  function open(nextMode,from,type='',token=null){
    const oldField=activeField();
    mode=nextMode;source=from;filter=type;trigger=token;panel.hidden=false;
    const field=activeField();
    if(oldField&&oldField!==field){
      for(const name of ['aria-controls','aria-autocomplete','aria-activedescendant'])oldField.removeAttribute(name);
    }
    button.setAttribute('aria-expanded','true');
    field?.setAttribute('aria-controls',list.id);
    field?.setAttribute('aria-autocomplete','list');
    back.hidden=source!=='search';
    search.hidden=source!=='search';
    title.textContent=mode==='actions'?'附件、引用和操作':filter?'引用'+(filter==='course'?'课程空间':labels[filter]):'引用课程、老师或群聊';
    search.placeholder=filter?'搜索'+(filter==='course'?'课程':labels[filter]):'搜索名称或课程';
    render(source==='text'?token?.query:'');
    fit();
    if(source==='search'){search.value='';search.focus({preventScroll:true});}
    if(source==='button')button.focus({preventScroll:true});
  }
  function removeTrigger(token){
    if(!token)return;
    input.setRangeText('',token.start,token.end,'end');
    editingToken=true;
    try{input.dispatchEvent(new Event('input',{bubbles:true}));}
    finally{editingToken=false;}
  }
  function choose(row){
    if(!row)return;
    const token=trigger;
    const run={file:onUpload,folder:onUploadFolder,schedule:onSchedule,goal:onGoal,video:onVideo}[row.id];
    if(mode==='actions'&&!run){
      open('refs','search',row.id,token);return;
    }
    const action=mode==='actions';
    if(!action&&onSelect(row)===false)return;
    close();
    removeTrigger(token);
    if(action){
      run();
      return;
    }
    input.focus({preventScroll:true});
  }
  function submitAction(){
    const command=/^[/／](\S+)$/u.exec(input.value.trim())?.[1];
    if(!onVideo||!command||!isCommand(video,command))return false;
    close();
    removeTrigger({start:0,end:input.value.length});
    if(canVideo?.())onVideo();
    else onUnavailableVideo?.();
    return true;
  }
  function unavailableGoal(){
    return mode==='actions'&&isCommand(goal,trigger?.query||'')&&!canGoal?.();
  }
  function syncToken(){
    if(composing||editingToken||input.disabled)return;
    const token=triggerAt(input);
    if(token&&(!/\s/u.test(token.query)||optionsFor(token.mode,'',token.query).length))open(token.mode,'text','',token);
    else if(source==='text')close();
  }
  function keys(e){
    if(e.isComposing||composing||e.keyCode===229)return true;
    if(!mode)return false;
    if(e.key==='Escape'){
      const opener=source==='text'||trigger?input:button;
      e.preventDefault();e.stopPropagation();close();opener.focus({preventScroll:true});return true;
    }
    if(e.key==='Tab')return false;
    if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return false;
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){
      if(e.target===back)return false;
      e.preventDefault();
      if(rows.length){
        const step=e.key==='ArrowDown'?1:-1;
        const previous=e.target===button?(step===1?-1:0):index;
        index=(previous+step+rows.length)%rows.length;
      }
      highlight(true);return true;
    }
    if(e.key==='Enter'&&e.target!==button&&e.target!==back){
      e.preventDefault();
      if(rows[index])choose(rows[index]);
      else if(!unavailableGoal() && !submitAction())close();
      return true;
    }
    return false;
  }
  button.onclick=()=>mode==='actions'&&source==='button'?close():open('actions','button');
  button.addEventListener('keydown',e=>{
    if(!mode&&['ArrowDown','ArrowUp'].includes(e.key))open('actions','button');
    keys(e);
  });
  search.oninput=()=>render(search.value);
  back.onclick=()=>{
    if(trigger){input.focus({preventScroll:true});syncToken();}
    else open('actions','button');
  };
  panel.addEventListener('keydown',keys);
  panel.addEventListener('pointerdown',e=>{if(e.pointerType==='mouse'&&e.target.closest('[data-picker-index]'))e.preventDefault();});
  panel.addEventListener('click',e=>{const choice=e.target.closest('[data-picker-index]');if(choice)choose(rows[Number(choice.dataset.pickerIndex)]);});
  input.addEventListener('input',e=>{if(!e.isComposing)syncToken();});
  input.addEventListener('compositionstart',()=>{composing=true;});
  input.addEventListener('compositionend',()=>{composing=false;syncToken();});
  input.addEventListener('click',()=>{if(source==='text')syncToken();});
  input.addEventListener('keyup',e=>{if(source==='text'&&['ArrowLeft','ArrowRight','Home','End'].includes(e.key))syncToken();});
  document.addEventListener('pointerdown',e=>{if(mode&&!panel.contains(e.target)&&!button.contains(e.target)&&e.target!==input)close();});
  document.addEventListener('focusin',e=>{
    if(mode&&!panel.contains(e.target)&&e.target!==(source==='text'?input:button))close();
  });
  viewport?.addEventListener('resize',fit);
  viewport?.addEventListener('scroll',fit);
  window.addEventListener('resize',fit);
  new ResizeObserver(fit).observe(wrap);
  return {close,keys,submitAction};
}
