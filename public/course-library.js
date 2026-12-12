import {showcase,showCopyrightNotice} from './showcase-mode.js';
import { createLibraryReader } from './library-reader.js';
import { workspaceKey } from './workspace-context.js';
import { escapeHtml as esc } from './text-utils.js';
import { renderReadingMarkdown } from './tutor-reader.js';
import { openCourseProgress } from './learning-notebook.js';
import { linkedMaterial, physicalPage, courseFileCount, pathParts, parentDirectory, joinDirectory, withinDirectory } from './material-index.js';

const fileKinds = {
  pdf: ['pdf', 'PDF'], doc: ['word', 'DOC'], docx: ['word', 'DOC'],
  ppt: ['slides', 'PPT'], pptx: ['slides', 'PPT'], xls: ['sheet', 'XLS'], xlsx: ['sheet', 'XLS'],
  csv: ['sheet', 'CSV'], tsv: ['sheet', 'TSV'], png: ['image', 'PNG'], jpg: ['photo', 'JPG'],
  jpeg: ['photo', 'JPG'], webp: ['image', 'IMG'], gif: ['image', 'GIF'], md: ['note', 'MD'], txt: ['text', 'TXT'], zip: ['text', 'ZIP'],
};
const ext = name => String(name).split('.').at(-1).toLowerCase();

export function openAttachmentDirectory(url,name,{api,showModal}) {
  showModal(name,'','<div data-attachment-directory aria-live="polite">正在打开文件夹…</div>');
  const panel=document.querySelector('[data-attachment-directory]');
  async function open(relative){
    const address=new URL(url,location.href);
    if(relative)address.searchParams.set('path',relative);
    panel.setAttribute('aria-busy','true');
    try{
      const directory=await api(address.pathname+address.search);
      if(!panel.isConnected)return;
      const caption=relative?name+'/'+relative:name;
      panel.innerHTML=`<p class="lib-meta">${esc(caption)}</p>${relative?'<button type="button" class="ui-control ui-control--quiet" data-directory-up>返回上一级</button>':''}
        <ul class="lib-files">${directory.entries.map(entry=>{
          const key=relative?relative+'/'+entry.name:entry.name;
          const leaf=new URL(address);leaf.searchParams.set('path',key);
          const control=entry.directory
            ? `<button type="button" class="lib-file-name" data-directory-child="${esc(key)}">${esc(entry.name)}/</button>`
            : `<a class="lib-file-name" href="${esc(leaf.pathname+leaf.search)}" download>${esc(entry.name)}</a>`;
          return `<li class="lib-file">${control}</li>`;
        }).join('')||'<li class="lib-empty">文件夹为空</li>'}</ul>`;
      panel.querySelector('[data-directory-up]')?.addEventListener('click',()=>void open(parentDirectory(relative)));
      panel.querySelectorAll('[data-directory-child]').forEach(button=>button.onclick=()=>void open(button.dataset.directoryChild));
    }catch(error){if(panel.isConnected)panel.textContent=error.message;}
    finally{panel.removeAttribute('aria-busy');}
  }
  return open('');
}
export function fileIcon(name) {
  const extension = ext(name);
  const [kind, label] = Object.hasOwn(fileKinds, extension) ? fileKinds[extension] : ['text', 'FILE'];
  return `<span class="lib-icon type-${kind}" aria-hidden="true"><b>${label}</b></span>`;
}
function fileSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}
const shortDate = value => value && Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat('zh-CN', {year:'numeric',month:'numeric',day:'numeric'}).format(new Date(value)) : '';
const fileNumber = n => n.toLocaleString('zh-CN');
const clearSearch = '<button type="button" class="ui-control ui-control--secondary" data-lib-clear-filter>清空搜索</button>';
const folderIcon = '<svg class="ui-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.8l2.3 2.5h7.9A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5Z"/></svg>';
const searchIcon = '<svg class="ui-glyph" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>';
const moreIcon='<svg viewBox="0 0 20 20" width="20" height="20" fill="currentColor" aria-hidden="true"><circle cx="4" cy="10" r="1.5"/><circle cx="10" cy="10" r="1.5"/><circle cx="16" cy="10" r="1.5"/></svg>';
const rawLink = (url, name) => `<a class="ui-control ui-control--secondary" href="${esc(url)}" target="_blank" rel="noopener noreferrer">打开原件</a><a class="ui-control ui-control--secondary" href="${esc(url)}" download="${esc(name)}">下载</a>`;

const planFile={name:'study-plan.json',title:'学习安排',url:'/api/plan'};
export const planLibraryAddress='#files/advisor/study-plan';

function renderPlan(plan, courses) {
  const article=document.createElement('article');
  article.className='message-content lib-prose lib-plan-preview';
  if (!plan.items.length) {
    const empty=document.createElement('p');
    empty.className='lib-empty';empty.textContent='还没有学习安排。';
    article.append(empty);
    return article;
  }
  const names=new Map(courses.map(course=>[course.id,course.name]));
  const children=Map.groupBy(plan.items,item=>item.parentId||'');
  const pending=[{container:article,items:children.get('')||[],course:''}];
  while (pending.length) {
    const group=pending.pop(), list=document.createElement('ul');
    group.container.append(list);
    for (const item of group.items) {
      const row=document.createElement('li');
      row.className='lib-plan-item';row.dataset.planItemId=item.id;
      const mark=document.createElement('span');
      mark.className='lib-plan-mark';mark.setAttribute('role','img');
      mark.setAttribute('aria-label',item.done?'已完成':'待完成');mark.textContent=item.done?'☑':'☐';
      row.append(mark,renderReadingMarkdown(item.title,location.href));
      const course=names.get(item.courseId)||item.courseLabel||group.course;
      const details=[course,item.dateLabel,item.scheduledDate && '计划 '+item.scheduledDate,item.dueDate && '截止 '+item.dueDate,item.duration && item.duration+' 分钟'].filter(Boolean);
      if(details.length) {
        const meta=document.createElement('p');meta.className='lib-meta';
        meta.textContent=details.join(' · ');row.append(meta);
      }
      if(children.has(item.id))pending.push({container:row,items:children.get(item.id),course});
      list.append(row);
    }
  }
  return article;
}

export function createCourseLibrary({ api, readPage, onPosition, libraryReturn, showModal, closeModal, toast, handleError, refresh, isVisible, openReader, openConversation, changeScope, getSnapshot, openGlobalAgreement, openCourseAgreement, editPlanDocument, onScopeChange }) {
  let scope, course, records=[], docs=[], trash=[], allCourses=[], filter='', version=0, listVersion=0;
  let tree=null, currentPath='', searchTimer;
  const reader=createLibraryReader({api,onPosition});
  const memoryDirectories=new Map(), memoryRequests=new Map();
  const paths=new Map(), view=document.querySelector('#content-view'), modal=document.querySelector('#modal-content');
  function rememberDirectory(id,path){
    paths.set(id,path);
    try{sessionStorage.setItem(workspaceKey('library-folder.'+id),path);}catch{}
  }
  function rememberedDirectory(id){
    if(paths.has(id))return paths.get(id);
    try{return sessionStorage.getItem(workspaceKey('library-folder.'+id))||'';}catch{return '';}
  }
  const route=id=>id==='advisor'?'/api/advisor/library-directory':'/api/courses/'+encodeURIComponent(id)+'/library-directory';
  const directoryName=()=>course?.name||'班主任空间';
  const queryPath=(id,path,query,offset=0)=>route(id)+'?'+new URLSearchParams({path,query,offset});
  function setScope(id){
    if(scope===id)return;
    scope=id;
    onScopeChange(id);
  }
  const filename=id=>tree?.files.find(f=>f.id===id)||records.find(f=>f.id===id);
  function fileRow(file){
    const label=esc(file.name);
    const meta=[filter?file.path:'',fileSize(file.size),file.pages?file.pages+' 页':''].filter(Boolean).join(' · ');
    const title=`<button class="lib-file-name" data-library-key="${esc(file.url)}" data-lib-preview="${esc(file.id)}">${label}</button>`;
    const study=course?'和私教共读':'在对话中引用';
    const action=scope==='advisor' && file.directory
      ? `<button class="ui-control ui-control--quiet lib-study" data-assign-material="${esc(file.id)}" aria-label="将 ${label} 归入课程">归入课程</button>`
      : `<button class="ui-control ui-control--quiet lib-study" data-lib-study="${esc(file.id)}" aria-label="${study} ${label}">${course?'共读':'在对话中引用'}</button>`;
    return `<li class="lib-file"${file.redacted?' data-showcase-protected':''}>${fileIcon(file.name)}<div class="lib-file-info">${title}${meta?'<small>'+esc(meta)+'</small>':''}</div>${file.redacted?'':action}<button class="ui-icon lib-more" data-lib-edit="${esc(file.id)}" aria-label="管理 ${label}" title="管理文件">${moreIcon}</button></li>`;
  }
  function drawDirectory(){
    const target=view.querySelector('.lib-materials > .lib-files');
    if(!target||!tree)return;
    const crumbs=view.querySelector('.lib-breadcrumb');
    const levels=pathParts(currentPath);
    crumbs.innerHTML=['全部文件',...levels].map((name,i)=>i===levels.length&&!filter?`<span aria-current="location">${esc(name)}</span>`:`<button class="ui-control ui-control--quiet" data-lib-dir="${esc(levels.slice(0,i).join('/'))}">${esc(name)}</button>`).join('<span class="lib-separator" aria-hidden="true">›</span>')+(filter?'<span class="lib-separator" aria-hidden="true">›</span><span aria-current="location">搜索结果</span>':'');
    const panel=target.parentElement;
    const upload=panel.querySelector('[data-course-upload]');
    const actions=panel.querySelector('.lib-actions');
    upload.dataset.folder=currentPath;
    const folders=tree.folders.map(f=>`<li class="lib-file lib-dir-row"><button class="lib-directory" data-lib-dir="${esc(f.path)}"><span class="lib-folder-mark">${folderIcon}</span><span><strong>${esc(f.name)}</strong>${filter?'<small>'+esc(f.path)+'</small>':''}</span></button><small class="lib-dir-count">${fileNumber(f.count)} 个文件</small><button class="ui-icon lib-more" data-dir-edit="${esc(f.path)}" aria-label="管理文件夹 ${esc(f.name)}">${moreIcon}</button></li>`);
    const entries=[...folders,...tree.files.map(fileRow)].join('');
    const uploadFocused=upload===document.activeElement;
    if(upload.parentElement!==actions)actions.append(upload);
    const empty=course?'上传讲义、作业或其他学习资料。':'上传考试通知、复习资料等跨科文件。';
    target.innerHTML=entries||(filter
      ? '<li class="ui-state" data-control-region="library-search-empty"><strong>没有搜索结果</strong><p>换一个关键词，或清空搜索查看文件。</p>'+clearSearch+'</li>'
      : '<li class="ui-state" data-library-empty data-control-region="library-empty"><strong>'+ (currentPath?'这个文件夹还是空的':'还没有文件')+'</strong><p>'+empty+'</p></li>');
    target.querySelector('[data-library-empty]')?.append(upload);
    if(uploadFocused)upload.focus({preventScroll:true});
    view.querySelector('[data-tree-more]').hidden=!tree.more;
    reader.syncSelection();
  }
  async function turnDirectory({append=false}={}){
    if(!tree){drawDirectory();return;}
    const ticket=++listVersion, id=scope, offset=append?tree.files.length+tree.folders.length:0;
    const result=await api(queryPath(id,currentPath,filter,offset));
    if(ticket!==listVersion||scope!==id||!isVisible())return;
    if(append&&tree.revision===result.revision&&tree.path===result.path){
      result.folders=[...tree.folders,...result.folders];result.files=[...tree.files,...result.files];
    }else if(append){return turnDirectory();}
    tree=result;currentPath=result.path;rememberDirectory(id,currentPath);drawDirectory();
  }
  async function enterDirectory(dir){
    const previous=tree.path,id=scope, panel=view.querySelector('.lib-materials');
    const rows=panel.querySelector('.lib-files'),search=panel.querySelector('[data-lib-filter]');
    currentPath=dir;filter='';rememberDirectory(id,dir);clearTimeout(searchTimer);search.value='';
    panel.inert=true;panel.setAttribute('aria-busy','true');
    const upload=panel.querySelector('[data-course-upload]');
    if(rows.contains(upload))panel.querySelector('.lib-actions').append(upload);
    rows.innerHTML='<li class="ui-state ui-state--loading" role="status"><strong>正在打开文件夹…</strong></li>';
    try {
      await turnDirectory();
    } catch(error){
      if(panel.isConnected && scope===id){
        currentPath=previous;rememberDirectory(id,previous);drawDirectory();
        handleError(error);
      }
    } finally {
      panel.inert=false;panel.removeAttribute('aria-busy');
      if(panel.isConnected)view.querySelector('.lib-breadcrumb')?.focus({preventScroll:true});
    }
  }
  function scopeNavigation(courses) {
    const visible=courses.filter(course=>!course.archived || course.id===scope);
    const entries=[{id:'advisor',name:'班主任空间'},...visible];
    return '<nav class="lib-courses" aria-label="资料位置">'+entries.map(({id,name,accent})=>
      `<button type="button" class="ui-tab lib-tab" data-lib-scope="${esc(id)}" aria-pressed="${id===scope}">
        ${accent?`<i class="course-dot" data-accent="${esc(accent)}" aria-hidden="true"></i>`:''}<span>${esc(name)}</span>
      </button>`).join('')+'</nav>';
  }
  function scopePosition() {
    const nav=view.querySelector('.lib-courses');
    return {left:nav?.scrollLeft||0, selected:nav?.querySelector('[aria-pressed="true"]')?.dataset.libScope,
      focused:nav?.contains(document.activeElement)?document.activeElement.dataset.libScope:undefined};
  }
  function restoreScopePosition(nav,{left,selected,focused}) {
    nav.scrollLeft=left;
    const tab=(focused && nav.querySelector('[data-lib-scope="'+CSS.escape(focused)+'"]')) ??
      nav.querySelector('[aria-pressed="true"]');
    if(!tab || !focused && selected===tab.dataset.libScope)return;
    if(focused)tab.focus({preventScroll:true});
    if(nav.scrollWidth<=nav.clientWidth)return;
    const bounds=nav.getBoundingClientRect(), item=tab.getBoundingClientRect();
    if(item.left<bounds.left)nav.scrollLeft+=item.left-bounds.left;
    else if(item.right>bounds.right)nav.scrollLeft+=item.right-bounds.right;
  }
  const agreementFile={name:'AGENTS.md',title:'全局学习约定',url:'/files/AGENTS.md'};
  function fileButton(file, description, attributes, label = file.name) {
    return `<li><button type="button" class="ui-row" data-library-key="${esc(file.url)}" ${attributes} aria-label="${esc(label+' · '+description)}">${fileIcon(file.name)}<span class="lib-space-copy"><strong>${esc(label)}</strong><span class="lib-space-preview">${esc(description)}</span></span></button></li>`;
  }
  const listedMemory=()=>memoryDirectories.get(scope)||[];
  function memoryOwner(file) {
    if(file.scope==='personal')return '班主任';
    if(file.scope==='team')return '全队记忆';
    const peers=(getSnapshot().teachers||[]).filter(t=>t.courseId===scope && t.name===file.ownerName);
    return peers.length>1 ? file.ownerName+'（'+(peers.findIndex(t=>t.id===file.scope)+1)+'）' : file.ownerName;
  }
  function memoryTitle(file) {
    const label=file.scope==='team' ? memoryOwner(file) : memoryOwner(file)+'的长期记忆';
    return file.name==='MEMORY.md' ? label : label+' · '+file.name.slice(0,-3);
  }
  const emptyMemoryFile={name:'MEMORY.md'};
  const emptyMemoryLabel=()=>scope==='advisor'?'班主任的长期记忆':'本课长期记忆';
  function memoryRows(files) {
    if(!files.length && memoryDirectories.has(scope))
      return fileButton(emptyMemoryFile,'MEMORY.md · 尚未记录','data-empty-memory',emptyMemoryLabel());
    return files.map(file=>fileButton(file,file.name,
      `data-memory-scope="${esc(file.scope)}" data-memory-name="${esc(file.name)}"`,memoryTitle(file))).join('');
  }
  function memoryOptions(file) {
    return {
      displayTitle:memoryTitle(file), subtitle:file.name, revision:file.revision,
      formatMarkdown:fragment=>{
        if(file.name==='MEMORY.md'){
          const headings=[...fragment.children];
          if(headings.length===2 && headings[0].matches('h1') && headings[0].textContent==='Memory' && headings[1].matches('h2') && headings[1].textContent==='Index'){
            const empty=document.createElement('p');empty.className='lib-reader-status';
            empty.textContent='文件已创建，还没有长期记忆条目。';fragment.replaceChildren(empty);
            return;
          }
        }
        const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format();
        const topics=new Map(listedMemory().filter(item=>item.scope===file.scope).map(item=>[item.name,item]));
        for(const li of fragment.querySelectorAll('li')){
          const match=/^\[\[([^\]]+)\]\]$/.exec(li.textContent.trim());
          const topic=match && topics.get(match[1]+'.md');
          if(topic){
            const link=document.createElement('a'); link.href=topic.url;link.textContent=topic.name;li.replaceChildren(link);
            continue;
          }
          // Native DS Bot metadata stays in the source; give it a quieter line in the reader.
          const tail=li.lastChild;
          if(tail?.nodeType!==Node.TEXT_NODE)continue;
          const meta=/\s+\[([A-Za-z][\w-]*:[^\[\]]+)\]$/.exec(tail.data);
          if(!meta)continue;
          const labels={source:'来源',confirmed:'确认',added:'记录于',until:'有效至',by:'记录者'};
          const fields=meta[1].split(';').map(pair=>/^\s*([\w-]+):\s*(.+)$/.exec(pair)).filter(Boolean);
          if(!fields.some(field=>Object.hasOwn(labels,field[1])))continue;
          const expiry=fields.find(([,kind])=>kind==='until')?.[2].trim();
          if(/^\d{4}-\d{2}-\d{2}$/.test(expiry??'') && expiry<today){li.remove();continue;}
          const details=document.createElement('small');details.className='lib-entry-source';
          fields.filter(field=>Object.hasOwn(labels,field[1])).forEach(([,kind,raw],index)=>{
            if(index)details.append(' · ');
            const value=raw.trim();
            const current=/^student-message:[\p{L}\p{N}_-]+:[\w-]{1,128}$/u.test(value);
            if(kind!=='source' || !current){
              details.append(labels[kind]+' '+value);
              return;
            }
            const link=document.createElement('a');
            const source=new URL(file.url,location.origin);
            source.pathname=source.pathname.replace(/\/file$/,'/source');
            source.searchParams.set('source',value);
            link.href=source.href;
            link.textContent=kind==='confirmed'?'查看学生确认':'查看原话';
            details.append(link);
          });
          tail.deleteData(meta.index,tail.length-meta.index);li.append(details);
        }
      },
      onLink:value=>{
        const url=new URL(value,location.href);
        if(url.origin!==location.origin)return false;
        const sourceRoute=new URL(file.url,location.origin).pathname.replace(/\/file$/,'/source');
        if(url.pathname===sourceRoute && url.searchParams.has('source')){
          const ticket=version;
          void readPage(url.pathname+url.search).then(({teacherId,messageId})=>{
            if(ticket===version&&isVisible())return openConversation('#chat/'+[teacherId,messageId].map(encodeURIComponent).join('/'));
          }).catch(error=>{if(error.name!=='AbortError')handleError(error);});
          return true;
        }
        let target=listedMemory().find(item=>item.scope===file.scope && new URL(item.url,location.origin).href===url.href);
        if(!target && url.pathname.startsWith(new URL(file.url,location.origin).pathname.replace(/[^/]+$/,''))){
          let name;
          try{name=decodeURIComponent(url.pathname.split('/').at(-1));}catch{return false;}
          target=listedMemory().find(item=>item.scope===file.scope && item.name===name);
        }
        if(!target)return false;
        reader.open(target,memoryOptions(target));return true;
      },
    };
  }
  async function loadMemory(list,id) {
    const endpoint=id==='advisor'?'/api/advisor/memory/files':'/api/courses/'+encodeURIComponent(id)+'/memory/files';
    const notice=list.nextElementSibling;
    const retry=notice.querySelector('[data-retry-memory]');
    if(retry)retry.disabled=true;
    let request=memoryRequests.get(id);
    if(!request){
      request=api(endpoint).finally(()=>memoryRequests.delete(id));
      memoryRequests.set(id,request);
    }
    let files;
    try{({files}=await request);if(!Array.isArray(files))throw Error();}
    catch{
      if(list.isConnected && isVisible() && scope===id){
        notice.innerHTML='<span>记忆文件暂时无法读取。</span><button type="button" class="link-control" data-retry-memory>重新读取</button>';
        if(retry)notice.querySelector('button').focus({preventScroll:true});
      }
      return;
    }
    if(!list.isConnected || !isVisible() || scope!==id)return;
    const prior=listedMemory();
    memoryDirectories.set(id,files);
    const urls=new Set(files.map(file=>file.url));
    const remembered=reader.pending().filter(file=>new URL(file.url,location.origin).pathname===endpoint.replace(/files$/,'file'));
    for(const file of [...prior,...remembered]){
      if(!urls.has(file.url) && reader.has(file.url))reader.update(file,{subtitle:file.name,emptyMessage:'这份记忆已清空或移除。'});
    }
    for(const file of files){if(reader.has(file.url))reader.update(file,memoryOptions(file));}
    const html=memoryRows(files);
    if(list.innerHTML!==html){
      const focused=list.contains(document.activeElement)?documentControl(document.activeElement):'';
      list.innerHTML=html;
      if(focused)list.querySelector(focused)?.focus({preventScroll:true});
    }
    reader.syncSelection();
    notice.replaceChildren();
    if(retry)list.querySelector('button')?.focus({preventScroll:true});
  }
  function memoryList() {
    return `<ul class="lib-space-documents lib-memory-files" aria-label="记忆文件" data-memory-files>${memoryRows(listedMemory())}</ul><div class="lib-memory-notice" aria-live="polite"></div>`;
  }
  function advisorContent(){
    return `<div class="lib-heading"><h2>班主任空间</h2></div><div class="lib-document-directory"><ul class="lib-space-documents" aria-label="班主任空间文档">${fileButton(agreementFile,'全局学习约定','data-space-document="agreement"')}${fileButton(planFile,'查看清单与日期','data-space-document="plan"',planFile.title)}</ul>${memoryList()}</div>
      ${tree?directoryContent('班主任文件',records.length):''}
      <footer class="lib-footer">${trashButton()}</footer>`;
  }
  function courseContent(){
    const target=libraryReturn(course);
    return `<div class="lib-heading"><h2>${esc(course.name)}${course.archived?' <small class="course-status-badge">已归档</small>':''}</h2><button class="ui-control ui-control--secondary" data-course-chat="${esc(target?.id??course.teacherId)}">${target?.role==='group'?'返回群聊 · '+esc(target.name):'回到私教'}</button></div>
      <section class="lib-course-docs"><h3>课程文档</h3><div class="lib-document-directory"><ul class="lib-space-documents" aria-label="课程文档">${docs.map(doc=>fileButton(doc,doc.title,`data-lib-document="${esc(doc.name)}"`)).join('')}</ul>${memoryList()}</div></section>
      ${directoryContent('课程文件',courseFileCount(course))}
      <footer class="lib-footer"><button class="ui-control ui-control--quiet" data-course-record="${esc(course.id)}">查看学习记录与原答</button>${trashButton()}</footer>`;
  }
  function trashButton(){return `<button class="ui-control ui-control--quiet" data-lib-trash>回收站${trash.length?` (${trash.length})`:''}</button>`;}
  function directoryContent(title,count){
    const search=course?'搜索课程资料':'搜索班主任文件';
    return `<section class="lib-materials${course?'':' lib-advisor-files'}"><header><h3>${esc(title)} <small>${fileNumber(count)}</small></h3><div class="lib-actions" data-control-region="library-actions"><button class="ui-control ui-control--secondary" data-new-dir>新建文件夹</button>${course?'<button class="ui-control ui-control--secondary" data-course-scan="'+esc(course.id)+'">扫描本课资料</button>':''}<button class="ui-control ui-control--primary" data-course-upload="${esc(scope)}" data-folder="${esc(currentPath)}">上传文件</button></div></header>
      <div class="lib-tree-tools"><nav class="lib-breadcrumb" tabindex="-1" aria-label="目录位置"></nav><label class="lib-filter-field">${searchIcon}<input type="search" class="lib-search ui-input" data-lib-filter aria-label="${search}" placeholder="${course?'搜索本课文件':search}" value="${esc(filter)}"></label></div>
      <ul class="lib-files" aria-live="polite"></ul><button type="button" class="ui-control ui-control--quiet" data-tree-more hidden>显示更多</button></section>`;
  }
  function documentControl(element){
    if(element?.hasAttribute('data-empty-memory'))return '[data-empty-memory]';
    if(element?.hasAttribute('data-memory-scope'))return '[data-memory-scope="'+CSS.escape(element.dataset.memoryScope)+'"][data-memory-name="'+CSS.escape(element.dataset.memoryName)+'"]';
    if(element?.hasAttribute('data-space-document'))return '[data-space-document="'+CSS.escape(element.dataset.spaceDocument)+'"]';
    if(element?.hasAttribute('data-lib-document'))return '[data-lib-document="'+CSS.escape(element.dataset.libDocument)+'"]';
    return '';
  }
  async function render(courses, advisorFiles, currentCourseId, signal) {
    const ticket=++version;
    allCourses=courses;
    if(scope!=='advisor'&&!courses.some(c=>c.id===scope))setScope(courses.find(c=>c.id===currentCourseId)?.id||'advisor');
    const selected=courses.find(c=>c.id===scope);
    ++listVersion;
    let data={},directory=null;
    if(selected){
      [data,directory]=await Promise.all([readPage('/api/courses/'+encodeURIComponent(scope)+'/library'),readPage(queryPath(scope,rememberedDirectory(scope),filter))]);
    }else if(scope==='advisor'){
      directory=await readPage(queryPath(scope,rememberedDirectory(scope),filter));
      data.trash=directory.trash;
    }
    if(ticket!==version||!isVisible()||signal.aborted)return;
    course=selected;tree=directory;currentPath=directory?.path||'';
    if(directory)rememberDirectory(scope,currentPath);
    records=scope==='advisor'?advisorFiles.map(file=>({...file,folder:file.indexSection??''})):[];
    docs=data.documents||[];trash=data.trash||[];
    const focusFilter=document.activeElement?.matches('[data-lib-filter]');
    const position=scopePosition();
    const focusedDocument=documentControl(document.activeElement);
    const content=course?courseContent():advisorContent();
    const browser=reader.mount(view,scope);
    browser.innerHTML=scopeNavigation(courses)+content;
    restoreScopePosition(browser.querySelector('.lib-courses'),position);
    drawDirectory();
    reader.syncSelection();
    void loadMemory(browser.querySelector('[data-memory-files]'),scope);
    if(scope==='advisor') {
      for(const file of [agreementFile,planFile])reader.update(file,previewOptions(file));
    }else if(course){
      const prefix='/files/courses/'+encodeURIComponent(course.id)+'/';
      for(const file of reader.pending()){
        const path=new URL(file.url,location.origin).pathname;
        if(path.startsWith(prefix) && !path.slice(prefix.length).includes('/') && !docs.some(doc=>doc.url===path)){
          reader.update(file,{subtitle:course.name,emptyMessage:'这份课程文档已移除。'});
        }
      }
      for(const file of docs){if(reader.has(file.url))reader.update(file,previewOptions(file,{courseDocument:true}));}
    }
    for(const file of course?tree.files:records){if(reader.has(file.url))reader.update(file,previewOptions(file));}
    if(focusFilter)view.querySelector('[data-lib-filter]')?.focus({preventScroll:true});
    if(focusedDocument)view.querySelector(focusedDocument)?.focus({preventScroll:true});
  }
  function previewOptions(file,{courseDocument=false,page,baseUrl}={}) {
    const owner=course, snapshot=getSnapshot(), actions=[];
    const advisorFile=scope==='advisor' && Boolean(file.id);
    const options={actions,subtitle:file.title||owner?.name||(advisorFile?'班主任文件':'班主任空间'),revision:file.revision,page,baseUrl};
    const add=(label,attribute,run)=>actions.push({label,attribute,run});
    const returnToFile=async()=>{
      closeModal();
      if(isVisible() && (owner?.id||'advisor')===scope)await reader.open(file,{...previewOptions(file,{courseDocument}),reload:true});
    };
    if(file===planFile){
      options.subtitle='点「编辑学习安排」修改条目，清单和日历会同步。';
      options.displayTitle=planFile.title;
      options.renderDocument=plan=>renderPlan(plan,snapshot.courses||[]);
      options.downloadUrl=planFile.url+'?download=1';
      // A running pre-upgrade service can still serve these static client files.
      options.revision=snapshot.plan?.updatedAt;
      add('编辑学习安排','data-edit-plan-file',()=>editPlanDocument(returnToFile));
    }else if(file===agreementFile){
      options.revision=snapshot.preferencesVersion;
      add('编辑全局约定','data-edit-agreement',()=>openGlobalAgreement());
    }else if(courseDocument && file.name==='AGENTS.md'){
      add('编辑授课约定','data-edit-agreement',()=>openCourseAgreement(owner.id));
    }else if(courseDocument && file.name==='LEARNING.md'){
      add('订正进度','data-correct-progress',()=>openCourseProgress({course:owner,showModal,api,refresh,toast,returnToDocument:returnToFile}));
    }
    if(file.id)options.excerptQuery=new URLSearchParams({courseId:owner?.id||(advisorFile?'advisor':''),id:file.id});
    if(owner && file.id && !file.directory && !file.redacted && !showcase)add('和私教共读','data-preview-read',(_event,position)=>openReader(owner,file,position.page).catch(handleError));
    if(advisorFile)add('在对话中引用','data-quote-advisor-file',(_event,position)=>openReader(null,file,position.page).catch(handleError));
    options.onLink=value=>{
      const url=new URL(value,location.href);
      if(url.origin!==location.origin)return false;
      if(courseDocument&&file.name==='LEARNING.md'&&url.pathname==='/'&&url.hash.startsWith('#chat/')){
        openConversation(url.hash);
        return true;
      }
      const matches=href=>href && new URL(href,location.origin).pathname===url.pathname;
      if (url.pathname==='/'&&url.hash===planLibraryAddress) {
        if (scope==='advisor')preview(planFile);
        else openConversation(planLibraryAddress);
        return true;
      }
      const linked=(owner?docs:[agreementFile,planFile]).find(item=>matches(item.url));
      if(linked){preview(linked,{courseDocument:Boolean(owner)});return true;}
      const materials=owner?.materials||snapshot.advisorFiles||records;
      const material=linkedMaterial(materials,url);
      if(!material)return false;
      preview(material,{page:physicalPage(url),baseUrl:url.pathname});
      return true;
    };
    return options;
  }
  function preview(file,options){
    if(file?.redacted)return showCopyrightNotice();
    if(file?.directory)return openAttachmentDirectory(file.url,file.name,{api,showModal});
    if(file)return reader.open(file,previewOptions(file,options));
  }
  async function mutateDirectory(action,details,form,expectedRevision,next){
    const id=scope, buttons=[...form.querySelectorAll('button')];
    buttons.forEach(b=>b.disabled=true);
    try{
      await api(route(id),{action,...details,expectedRevision});
      if(!form.isConnected||scope!==id)return;
      next?.();closeModal();await refresh();
    }catch(error){
      const status=form.querySelector('[role=status]');if(status)status.textContent=error.message;else handleError(error);
      buttons.forEach(b=>b.disabled=false);
    }
  }
  function folderOptions(exclude){
    return (tree.directories||[]).filter(path=>exclude===undefined||!withinDirectory(path,exclude)).map(dir=>`<option value="${esc(dir)}">${esc(dir||'全部文件')}</option>`).join('');
  }
  function askRemove(name,action,details,expectedRevision){
    showModal('移至回收站',action==='trashFolder'?'文件夹及其中的文件可以一起恢复。历史引用仍可打开原件。':'历史引用仍可打开原件，可以随时恢复这份资料。',
      `<form><p>${esc(name)}</p><p role="status" class="form-status"></p><div class="modal-actions"><button type="button" data-close-modal class="ui-control ui-control--secondary">取消</button><button type="submit" class="ui-control ui-control--primary" data-lib-confirm>移至回收站</button></div></form>`);
    const form=modal.querySelector('form');form.onsubmit=e=>{e.preventDefault();mutateDirectory(action,details,form,expectedRevision);};
  }
  function folderForm(original){
    const expectedRevision=tree.revision;
    const active=original!==undefined, parent=active?parentDirectory(original):currentPath;
    showModal(active?'管理文件夹':'新建文件夹',directoryName(),`<form><label class="field">文件夹名称<input required name="name" maxlength="180" autofocus value="${esc(active?pathParts(original).at(-1):'')}"></label>
      <label class="field">所在位置<select name="parent">${folderOptions(original)}</select></label><p role="status" class="form-status"></p>
      <div class="modal-actions">${active?'<button type="button" class="ui-control ui-control--danger lib-remove" data-remove-folder>移至回收站</button>':'<button class="ui-control ui-control--secondary" type="button" data-close-modal>取消</button>'}<button class="ui-control ui-control--primary">${active?'保存更改':'创建文件夹'}</button></div></form>`);
    const form=modal.querySelector('form');form.elements.parent.value=parent;
    form.onsubmit=e=>{
      e.preventDefault();const name=form.elements.name.value.trim(),to=joinDirectory(form.elements.parent.value,name);
      if(!name||name.includes('/')){form.querySelector('[role=status]').textContent='请输入单个文件夹的名称。';return;}
      mutateDirectory(active?'moveFolder':'mkdir',active?{path:original,to}:{path:to},form,expectedRevision,()=>{
        if(!active||withinDirectory(currentPath,original))rememberDirectory(scope,to+(active?currentPath.slice(original.length):''));
        filter='';
      });
    };
    if(active)form.querySelector('[data-remove-folder]').onclick=()=>askRemove(original,'trashFolder',{path:original},expectedRevision);
  }
  function moveFile(file,expectedRevision){
    showModal('移动文件',file.name,`<form><label class="field">移到文件夹<select name="folder">${folderOptions()}</select></label><p role="status" class="form-status"></p><div class="modal-actions"><button type="button" class="ui-control ui-control--secondary" data-close-modal>取消</button><button class="ui-control ui-control--primary">移动</button></div></form>`);
    const form=modal.querySelector('form');form.elements.folder.value=file.folder;
    form.onsubmit=e=>{e.preventDefault();const to=form.elements.folder.value;mutateDirectory('moveFile',{id:file.id,to,expectedFolder:file.folder},form,expectedRevision,()=>{rememberDirectory(scope,to);filter='';});};
  }
  async function manage(file, action, expectedRevision, name) {
    if(tree)
      await api(route(scope),{action:({rename:'renameFile',trash:'trashFile',restore:file.folder===true?'restoreFolder':'restoreFile'})[action],id:file.id,name,expectedRevision});
    else await api('/api/materials/manage', { courseId: course?.id, materialId: file.id, action, name });
    closeModal(); await refresh();
    toast({rename:'资料名称已更新。',trash:'已移至回收站。',restore:'资料已恢复。'}[action]);
  }
  function editFile(file) {
    const expectedRevision=tree?.revision;
    showModal('管理资料', '', `<form id="lib-edit"><label class="field">文件名<input name="name" required maxlength="180" value="${esc(file.name)}" autofocus></label><p class="lib-meta">${esc([fileSize(file.size), file.extractionStatus].filter(Boolean).join(' · '))}</p><div class="lib-edit-links">${rawLink(file.url, file.name)}${tree?'<button type="button" class="ui-control ui-control--secondary" data-edit-section>移动到文件夹</button>':''}${scope==='advisor'?'<button type="button" class="ui-control ui-control--secondary" data-assign-managed>归入课程</button>':''}</div><div class="modal-actions"><button type="button" class="ui-control ui-control--danger lib-remove">移至回收站</button><button class="ui-control ui-control--primary">保存名称</button></div><p class="form-status" role="status"></p></form>`);
    const form = modal.querySelector('form');
    form.onsubmit = async e => {
      e.preventDefault(); const button = e.submitter; button.disabled = true;
      try { await manage(file, 'rename', expectedRevision, form.elements.name.value); } catch (error) { form.querySelector('.form-status').textContent = error.message; button.disabled = false; }
    };
    const section = form.querySelector('[data-edit-section]');
    if (section){
      section.onclick = () => moveFile(file,expectedRevision);
    }
    const assign=form.querySelector('[data-assign-managed]');
    if(assign)assign.onclick=()=>assignMaterial(file);
    form.querySelector('.lib-remove').onclick = () => {
      showModal('移至回收站', `「${file.name}」会从当前目录和资料索引移除。历史作答里的原件可以继续打开，你也可以随时恢复。`, `<div class="modal-actions"><button class="ui-control ui-control--secondary" data-close-modal>取消</button><button class="ui-control ui-control--primary" data-lib-confirm>移至回收站</button></div>`);
      modal.querySelector('[data-lib-confirm]').onclick = e => { e.currentTarget.disabled = true; manage(file, 'trash', expectedRevision).catch(error => { modal.querySelector('[data-lib-confirm]')?.removeAttribute('disabled'); handleError(error); }); };
    };
  }
  function showTrash() {
    const expectedRevision=tree?.revision, items=trash;
    showModal('回收站', directoryName(), `<ul class="lib-files">${trash.length ? trash.map(file=>`<li class="lib-file">${file.folder?folderIcon:fileIcon(file.name)}<div class="lib-file-info"><strong>${esc(file.name)}</strong><small>${esc(shortDate(file.removedAt))} 移除</small></div><button class="ui-control ui-control--secondary" data-lib-restore="${esc(file.id)}">恢复</button></li>`).join('') : '<li class="lib-empty">回收站是空的。</li>'}</ul>`);
    for (const button of modal.querySelectorAll('[data-lib-restore]')) button.onclick = () => {
      button.disabled = true; manage(items.find(f=>f.id===button.dataset.libRestore), 'restore', expectedRevision).catch(error=>{ button.disabled = false; handleError(error); });
    };
  }
  view.addEventListener('input',event=>{
    if(!event.target.matches('[data-lib-filter]'))return;
    filter=event.target.value.trim();++listVersion;++version;clearTimeout(searchTimer);
    searchTimer=setTimeout(()=>turnDirectory().catch(handleError),100);
  });
  async function selectScope(id,path,showDirectory=false,fromTab=false){
    if(typeof path==='string')rememberDirectory(id,path);
    const position=scopePosition();
    if(fromTab)position.focused=id;
    const focusHeading=view.contains(document.activeElement) && !position.focused;
    setScope(id);filter='';++version;++listVersion;clearTimeout(searchTimer);
    allCourses=getSnapshot().courses||allCourses;
    const directory=reader.mount(view,id);
    if(showDirectory || typeof path==='string')reader.showDirectory();
    directory.innerHTML=scopeNavigation(allCourses);
    const nav=directory.querySelector('.lib-courses');
    const notice=document.createElement('section');
    notice.className='ui-state ui-state--loading';notice.setAttribute('role','status');
    notice.innerHTML='<strong>正在打开资料…</strong><p>可以切换到其他资料位置。</p>';
    nav.after(notice);
    restoreScopePosition(nav,position);
    try {
      await refresh();
      if(focusHeading && id===scope && isVisible() && document.activeElement===document.body){
        const heading=view.querySelector('.lib-heading h2');
        if(heading){heading.tabIndex=-1;heading.focus({preventScroll:true});}
      }
    }
    catch(error) {
      if(!notice.isConnected||id!==scope||!isVisible())return;
      notice.className='ui-state ui-state--error';
      notice.innerHTML='<strong>资料暂时无法打开</strong><p>'+esc(error.message)+'</p><button type="button" class="ui-control ui-control--secondary">重新打开</button>';
      notice.querySelector('button').onclick=()=>selectScope(id);
    }
  }
  function assignMaterial(file){
    if(!file)return;
    const choices=allCourses.filter(c=>!c.archived);
    if(!choices.length){toast('先建立一门在学课程，再将资料归入其中。');return;}
    showModal('归入课程',file.name,`<form><label class="field">所属课程<select name="course" required><option value="">选择课程</option>${choices.map(c=>`<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</select></label><p class="form-status" role="status"></p><div class="modal-actions"><button type="button" class="ui-control ui-control--secondary" data-close-modal>取消</button><button class="ui-control ui-control--primary">归入课程</button></div></form>`);
    const form=modal.querySelector('form');
    if(choices.length===1)form.elements.course.value=choices[0].id;
    form.onsubmit=async event=>{
      event.preventDefault();const submit=form.querySelector('.ui-control--primary'),id=form.elements.course.value;
      submit.disabled=true;
      try{
        const result=await api('/api/materials/route',{materialId:file.id,courseId:id});
        if(form.isConnected)closeModal();
        await refresh();
        toast('文件已移入「'+choices.find(c=>c.id===id).name+'」。'+
          (result.skipped?`本次登记 ${result.registered} 项，跳过 ${result.skipped} 项。`:''));
      }catch(error){if(form.isConnected){form.querySelector('[role="status"]').textContent=error.message;submit.disabled=false;}}
    };
  }
  function click(e) {
    const button = e.target.closest('button');
    if (!button) return;
    const data = button.dataset;
    if ('libClearFilter' in data) {
      const input=view.querySelector('[data-lib-filter]');
      input.value='';filter='';clearTimeout(searchTimer);++listVersion;++version;
      input.focus({preventScroll:true});
      turnDirectory().catch(handleError);
    }
    if ('libDir' in data)enterDirectory(data.libDir);
    if ('dirEdit' in data)folderForm(data.dirEdit);
    if ('newDir' in data)folderForm();
    if ('treeMore' in data)turnDirectory({append:true}).catch(handleError);
    if (data.libScope) {
      const fromTab=Boolean(button.closest('.lib-courses'));
      if(!fromTab || scope!==data.libScope)changeScope(data.libScope,fromTab).catch(handleError);
      return;
    }
    if ('retryMemory' in data)void loadMemory(view.querySelector('[data-memory-files]'),scope);
    if('emptyMemory' in data)openMemory();
    if(data.memoryScope){
      const file=listedMemory().find(item=>item.scope===data.memoryScope && item.name===data.memoryName);
      if(file)reader.open(file,memoryOptions(file));
    }
    if(data.spaceDocument==='agreement')preview(agreementFile);
    if(data.spaceDocument==='plan')preview(planFile);
    if (data.assignMaterial) assignMaterial(filename(data.assignMaterial));
    if (data.libEdit) editFile(filename(data.libEdit));
    if (data.libPreview) preview(filename(data.libPreview));
    if (data.libDocument)preview(docs.find(d=>d.name === data.libDocument),{courseDocument:true});

    if(data.libStudy){
      const file=filename(data.libStudy);
      if(file?.directory)preview(file);
      else openReader(course,file).catch(handleError);
    }
    if ('libTrash' in data) showTrash();
  }
  async function openMemory() {
    const id=scope;
    const list=view.querySelector('[data-memory-files]');
    if(!memoryDirectories.has(id)&&list)await loadMemory(list,id);
    if(scope!==id||!isVisible()||!memoryDirectories.has(id))return;
    const files=listedMemory();
    const file=files.find(item=>item.name==='MEMORY.md')||files[0];
    if(file)return reader.open(file,memoryOptions(file));
    return reader.open(emptyMemoryFile,{
      key:'empty-memory:'+id, displayTitle:emptyMemoryLabel(), subtitle:'MEMORY.md',
      emptyMessage:'还没有长期记忆条目。你和老师确认过的学习习惯、薄弱点和重要事项会整理到这里，你可以查看来源并请老师更正。'
    });
  }
  function openDocument(id,page){
    const file=filename(id);
    if(!file){toast('当前目录中没有这份资料。');return false;}
    return preview(file,{page});
  }
  return { render, click, selectScope, openDocument, openPlan:()=>preview(planFile), openAgreement:()=>preview(agreementFile),
    openMemory, currentScope:()=>scope };
}
