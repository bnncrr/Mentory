import {workspaceKey} from './workspace-context.js';
import {showcase, showcaseMedia} from './showcase-mode.js';
import {escapeHtml as esc, omitReadingMarkers} from './text-utils.js';
import {renderMarkdown} from './markdown.js';
import {directoryRows, directoryCrumbs} from './tutor-reader-directory.js';
import {directoryEntries,linkedMaterial,physicalPage} from './material-index.js';

export const citationLabel = ref => ref.name+(ref.page ? ' · 第 '+ref.page+' 页' : ref.offset!=null ? ' · 字符 '+(ref.offset+1)+' 起' : '')+(ref.region?' · 框选区域':'');
const sameRef=(a,b)=>a.materialId===b.materialId&&a.page===b.page&&a.offset===b.offset&&(a.quote||'')===(b.quote||'')&&(a.quoteStart??null)===(b.quoteStart??null)&&(a.comment||'')===(b.comment||'')&&JSON.stringify(a.region)===JSON.stringify(b.region);
const key=id=>workspaceKey('reading-quotes.'+id);
function stored(name,fallback) {try {return JSON.parse(localStorage.getItem(name)) ?? fallback;}catch{return fallback;}}
export function renderReadingMarkdown(text,base) {
  const template=document.createElement('template');template.innerHTML=renderMarkdown(omitReadingMarkers(text));
  for (const node of template.content.querySelectorAll('a[href],img[src]')) {
    const attr=node.matches('img')?'src':'href';
    try {
      const url=new URL(node.getAttribute(attr),new URL(base,location.origin));
      if (url.origin===location.origin && url.pathname.startsWith('/files/') || attr==='href' && /^(https?):$/.test(url.protocol)) node.setAttribute(attr,url.href);
      else node.removeAttribute(attr);
    }catch{node.removeAttribute(attr);}
  }
  return template.content;
}

export function createTutorReader({api,onPosition,onOpen,onSurface,isGroup,isAdvisor,course,teacherId,locked,toast,refresh,onDraft,onQuote,openFileLibrary,uploadAdvisorFile,openAdvisorDocument}) {
  const panel=document.querySelector('#tutor-reader'), toggle=document.querySelector('#open-reader');
  const board=panel.closest('#board-panel'), fileRow=board.querySelector('.reader-file-row');
  const rail=fileRow.querySelector('.reader-file-tabs');
  const body=panel.querySelector('.reader-body'), expand=board.querySelector('#board-expand');
  const boardActions=expand.parentElement;
  const boardTab=document.querySelector('[data-reader-close]');
  const groupFiles=document.querySelector('#group-files');
  const directory='@directory';
  let owner='', draftOwner='', active='', tabs=[], directoryPath='', search='';
  let selected='', position={page:1,offset:0},quote='',quoteStart=null,region=null,refs=[],data=null,sequence=0,raw=false,review=null;
  let drawing=false, drag=null, listing=null, directoryTicket=0, catalogVersion='';
  // A citation reuses the tab label while keeping the file's working position and drafts separate.
  let preview=null,currentPreview=null,suspended='';
  let lastFile='', zoom=100;
  const current=()=>tabs.find(t=>t.id===selected);
  const reading=()=>currentPreview||current();
  const downloadOnly=()=>data?.kind==='binary' && data.archiveDownload===true && Boolean(reading()?.originalAttachment);
  const locationKey=({page,offset}=position)=>page+':'+offset;
  const workKey=()=>workspaceKey('reading-tabs.'+draftOwner);
  function persist() {
    if(!draftOwner)return;
    try{localStorage.setItem(workKey(),JSON.stringify({active,lastFile,tabs,directoryPath,preview,...(suspended&&{suspended})}));}catch{}
  }
  function syncDraft() {try{if(draftOwner)localStorage.setItem(key(draftOwner),JSON.stringify(refs));}catch{}onDraft();}
  function tabBar() {
    const boardLabel=isAdvisor()?'返回总览':isGroup()?'返回群聊':'学习黑板';
    boardTab.title=boardLabel;boardTab.setAttribute('aria-label',boardLabel);boardTab.querySelector('span').textContent=boardLabel;
    toggle.setAttribute('aria-expanded',String(active===directory));
    fileRow.querySelector('[data-reader-directory]').hidden=active===directory;
    (active?fileRow:boardActions).append(expand);
    const focused=fileRow.contains(document.activeElement)?document.activeElement.dataset:null;
    const activeFile=active&&active!==directory?active:null;
    const priority=tabs.find(tab=>tab.id===(activeFile||suspended));
    const focusable=priority?.id||tabs[0]?.id;
    if(activeFile){
      panel.setAttribute('role','tabpanel');
      panel.setAttribute('aria-labelledby','classroom-file-'+encodeURIComponent(activeFile));
    }else{
      panel.removeAttribute('role');
      panel.removeAttribute('aria-labelledby');
    }
    const labelFor=t=>{
      const others=tabs.filter(other=>other.id!==t.id&&other.name===t.name);
      const parts=(t.path||'').split('/').slice(0,-1);
      let suffix='';
      for(let depth=1;others.length&&depth<=parts.length;depth++){
        suffix=parts.slice(-depth).join('/');
        if(others.every(other=>!(other.path||'').endsWith(suffix+'/'+t.name)))break;
      }
      return t.name+(suffix?' · '+suffix:'');
    };
    rail.innerHTML=tabs.map(t=>{
      const label=labelFor(t);
      return `<span role="presentation" class="reader-tab${activeFile===t.id?' current':''}"><button type="button" role="tab" id="classroom-file-${esc(encodeURIComponent(t.id))}" data-reader-tab="${esc(t.id)}" title="${esc(t.path||t.name)}" aria-controls="tutor-reader" aria-selected="${activeFile===t.id}" tabindex="${focusable===t.id?0:-1}">${esc(label)}</button><button type="button" data-reader-dismiss="${esc(t.id)}" aria-label="关闭 ${esc(label)}" tabindex="${focusable===t.id?0:-1}">×</button></span>`;
    }).join('');
    if(focused?.readerTab || focused?.readerDismiss){
      const key=focused.readerDismiss?'readerDismiss':'readerTab';
      [...rail.querySelectorAll('button')].find(button=>button.dataset[key]===focused[key])?.focus({preventScroll:true});
    }
    const visible=rail.querySelector('.current');
    if(visible)rail.scrollLeft+=Math.max(0,visible.getBoundingClientRect().right-rail.getBoundingClientRect().right)+Math.min(0,visible.getBoundingClientRect().left-rail.getBoundingClientRect().left);
  }
  function setSurface(next) {
    globalThis.CSS?.highlights?.delete('reader-passage');
    if(next)suspended='';
    if(next && next!==directory)lastFile=next;
    ++sequence;active=next;selected=next===directory?'':next;data=null;review=null;currentPreview=null;drawing=false;drag=null;
    panel.hidden=!next;board.classList.toggle('reading',!!next);
    tabBar();persist();onSurface?.(!!next);
  }
  function suspend() {
    if(!active)return;
    suspended=active;
    remember();setSurface('');
  }
  function resume() {
    if(active)return;
    const tab=tabs.find(item=>item.id===suspended);
    if(tab)void activate(tab);
    else showDirectory();
  }
  function close() {
    onPosition?.();
    suspended='';
    const restoreFocus=board.contains(document.activeElement);
    remember();setSurface('');
    if(restoreFocus)(isAdvisor()?document.querySelector('#advisor-overview-tab'):isGroup()?groupFiles:boardTab).focus({preventScroll:true});
  }
  function reconcileOpenTabs() {
    const library=course();
    if (!library || !tabs.length) return;
    // A saved tab already identifies its archived figure. Resolve its display
    // name and folder with the same rules as the directory without fetching a manifest.
    const figures=[];
    for (const tab of tabs) {
      const source=/^entry:([0-9a-f]{64}):(.+)$/s.exec(tab.id);
      if (source) figures.push({id:source[1],files:[{asset:true,relative:source[2]}]});
    }
    const rows=new Map(directoryEntries(library,figures).map(row=>[row.id,row]));
    let changed=false;
    for (const tab of tabs) {
      const row=rows.get(tab.id);
      if (!row || (row.name===tab.name && row.path===tab.path)) continue;
      tab.name=row.name; tab.path=row.path; changed=true;
    }
    if (changed) {
      tabBar(); persist();
    }
  }
  function sync(enabled) {
    const id=enabled?course()?.id || '':'';
    toggle.hidden=!id;
    const advisor=isAdvisor();
    const title=advisor?'打开班主任文件目录':'打开本课资料目录';
    toggle.setAttribute('aria-label',title);toggle.title=title;
    toggle.querySelector('span').textContent=advisor?'班主任文件':'本课资料';
    panel.setAttribute('aria-label',advisor?'班主任文件阅读与批注':'本课资料阅读与批注');
    const contact=teacherId();
    const nextDraft=id?(course().teacherId===contact?id:contact):'';
    const version=course()?.updatedAt || '';
    if(owner===id&&draftOwner===nextDraft){
      if(version!==catalogVersion){
        reconcileOpenTabs();
        if(active===directory)void drawDirectoryList();
      }
      catalogVersion=version;return;
    }
    catalogVersion=version;
    remember();++sequence;owner=id;draftOwner=nextDraft;selected='';data=null;
    ++directoryTicket;listing=null;search='';
    const saved=draftOwner?stored(workKey(),{}):{};
    const available=new Set([...(course()?.materials||[]),...(course()?.materialHistory||[])].map(file=>file.id));
    tabs=(Array.isArray(saved.tabs)?saved.tabs:[]).filter(t=>t.id&&(available.has(t.id)||t.asset));
    preview=saved.preview?.position&&tabs.some(t=>t.id===saved.preview.id)?saved.preview:null;
    refs=draftOwner?stored(key(draftOwner),[]):[];if(!Array.isArray(refs))refs=[];
    directoryPath=saved.directoryPath||'';
    lastFile=saved.lastFile||'';
    suspended=saved.suspended||'';
    const previous=tabs.find(t=>t.id===saved.active);
    if(previous) activate(previous);
    else if(suspended && tabs.some(t=>t.id===suspended)) resume();
    else if(id&&saved.active===directory) showDirectory();
    else setSurface('');
    reconcileOpenTabs();
    onDraft();
  }
  function remember() {
    const input=panel.querySelector('[data-reader-note]'), tab=reading();
    if(input&&data&&tab){
      const sheet=panel.querySelector('[data-reader-sheet]');
      const saved={comment:input.value,quote,quoteStart,region,scroll:sheet.scrollTop,scrollX:sheet.scrollLeft};
      if(review){review=saved;return;}
      tab.pages ||= {};
      if(saved.comment||quote||region||saved.scroll||saved.scrollX)tab.pages[locationKey()]=saved;
      else delete tab.pages[locationKey()];
      tab.raw=raw;persist();
    }
  }
  function messageArea(error) {
    const status=panel.querySelector('[data-reader-status]');
    if(status)status.textContent=error.message||String(error);else toast(error.message||String(error),true);
  }
  async function drawDirectoryList(append=false) {
    if(active!==directory)return;
    const ticket=++directoryTicket, root=panel.querySelector('.reader-directory-list'), status=panel.querySelector('[data-catalog-status]');
    const offset=append&&listing?listing.folders.length+listing.files.length:0;
    if(!offset){listing=null;root.replaceChildren();}
    panel.querySelector('.reader-breadcrumb').innerHTML=directoryCrumbs(directoryPath);
    status.textContent='正在读取目录…';
    try {
      const query=new URLSearchParams({path:directoryPath,query:search,offset});
      const route=owner==='advisor'?'/api/advisor/library-directory':'/api/courses/'+encodeURIComponent(owner)+'/library-directory';
      const result=await api(route+'?'+query);
      if(ticket!==directoryTicket || active!==directory)return;
      if(offset && listing?.revision!==result.revision){void drawDirectoryList();return;}
      if(offset){result.folders=listing.folders.concat(result.folders);result.files=listing.files.concat(result.files);}
      listing=result;
      if(directoryPath!==result.path){directoryPath=result.path;persist();}
      panel.querySelector('.reader-breadcrumb').innerHTML=directoryCrumbs(directoryPath);
      const empty=search?'没有找到匹配的文件。':isAdvisor()
        ?'这里还没有上传的普通文件。可以点「上传文件」，也可以在对话框拖入资料。':'这个文件夹还没有资料。';
      root.innerHTML=directoryRows(listing,search)||'<p class="lib-empty">'+empty+'</p>';
      panel.querySelector('.reader-space-documents')?.toggleAttribute('hidden',!!directoryPath||!!search);
      status.textContent='';
    }catch(error){
      if(ticket!==directoryTicket || active!==directory)return;
      status.textContent=(error.message||'暂时无法读取目录。')+' ';
      const retry=document.createElement('button');retry.dataset.readerRetry='';retry.textContent='重新读取';status.append(retry);
    }
  }
  const advisorDocuments='<section class="reader-space-documents" aria-label="空间文档"><span>空间文档</span><button type="button" data-reader-advisor-document="agreement">AGENTS.md · 全局学习约定</button><button type="button" data-reader-advisor-document="plan">学习安排</button><button type="button" data-reader-advisor-document="memory">MEMORY.md · 长期记忆</button></section>';
  function showDirectory(){
    remember();setSurface(directory);
    body.innerHTML=`<div class="reader-directory-heading"><input class="reader-search" type="search" aria-label="${isAdvisor()?'搜索班主任文件':'搜索本课资料'}" placeholder="搜索文件名或目录" value="${esc(search)}">${isAdvisor()&&!showcase?'<button type="button" data-reader-upload>上传文件</button>':''}<button data-reader-library>${showcase?'浏览资料库':'管理资料'}</button></div><nav class="reader-breadcrumb" aria-label="目录位置"></nav>${isAdvisor()&&!showcase?advisorDocuments:''}<div class="reader-directory-list"></div><div data-catalog-status role="status"></div>`;
    void drawDirectoryList();
  }
  function returnButton() {
    return tabs.some(t=>t.id===currentPreview?.origin?.id)
      ? '<button type="button" data-reader-return>返回刚才阅读的位置</button>' : '';
  }
  function renderShell() {
    body.innerHTML=`<div class="reader-navigation">${returnButton()}</div><div class="reader-sheet" data-reader-sheet tabindex="0">正在读取…</div><div class="reader-float" hidden><button data-reader-ask>问老师</button><button data-reader-cite>引用到输入框</button><button data-reader-annotate>存为批注</button></div><section class="reader-annotation" hidden><blockquote data-reader-quote hidden></blockquote><label>我的批注<textarea data-reader-note disabled rows="2" placeholder="选段、框选图像，或直接写下问题"></textarea></label><div class="reader-note-actions"><button data-reader-save hidden class="secondary-button">保存批注</button><button data-reader-part hidden class="secondary-button"></button><button data-reader-add disabled class="primary-button">引用整份文件</button></div><details data-reader-annotations><summary>本份资料的批注</summary><div></div></details></section><div data-reader-status role="status"></div>`;
  }
  function updateActions() {
    const note=panel.querySelector('[data-reader-note]').value.trim();
    const annotated=Boolean(quote||region||note);
    const part=panel.querySelector('[data-reader-part]');
    const hasPart=data.kind==='pdf'||data.previous!=null||data.next!=null;
    part.hidden=annotated||!hasPart;
    part.textContent=data.kind==='pdf'?'引用本页':'引用当前段';
    panel.querySelector('[data-reader-save]').hidden=!annotated;
    panel.querySelector('[data-reader-add]').textContent=region?'引用框选区域':quote?'引用选文':note?'引用批注':'引用整份文件';
  }
  function hideActions(){
    const bar=body.querySelector('.reader-float');
    if(bar)bar.hidden=true;
  }
  function selectionActions(rect){
    if(showcase||!rect||(!quote&&!region))return;
    const bar=body.querySelector('.reader-float'), bounds=body.getBoundingClientRect();
    bar.hidden=false;
    const x=rect.left-bounds.left+(rect.width-bar.offsetWidth)/2;
    const above=rect.top-bounds.top-bar.offsetHeight-8;
    bar.style.left=Math.max(0,Math.min(x,bounds.width-bar.offsetWidth))+'px';
    bar.style.top=Math.max(0,Math.min(above>=0?above:rect.bottom-bounds.top+8,bounds.height-bar.offsetHeight))+'px';
  }
  function toggleNotes(open){
    const drawer=body.querySelector('.reader-annotation');
    if(!drawer)return;
    hideActions();
    drawer.hidden=!open;
    body.querySelector('[data-reader-drawer]')?.setAttribute('aria-expanded',String(open));
    if(open&&!showcase)drawer.querySelector('textarea').focus({preventScroll:true});
  }
  function resizePage(value){
    const sheet=body.querySelector('[data-reader-sheet]'), surface=sheet.querySelector('.reader-region-surface');
    if(!surface)return;
    hideActions();
    const ratio=value/zoom;
    const x=sheet.scrollLeft+sheet.clientWidth/2,y=sheet.scrollTop+sheet.clientHeight/2;
    reading().zoom=zoom=value;
    surface.style.width=zoom+'%';
    const center=()=>{
      sheet.scrollLeft=x*ratio-sheet.clientWidth/2;
      sheet.scrollTop=y*ratio-sheet.clientHeight/2;
    };
    if(surface.getAnimations().length)surface.ontransitionend=()=>{center();surface.ontransitionend=null;};
    else center();
    const output=body.querySelector('[data-reader-percent]');
    output.textContent=zoom+'%';
    body.querySelector('[data-reader-zoom="-1"]').disabled=zoom<=50;
    body.querySelector('[data-reader-zoom="1"]').disabled=zoom>=300;
    remember();
  }
  function captureQuote() {
    const sel=getSelection(),sheet=panel.querySelector('[data-reader-sheet]');
    if(drawing||!data||downloadOnly()||!sel?.rangeCount || !sheet?.contains(sel.anchorNode)||!sheet.contains(sel.focusNode) || !sel.toString().trim())return;
    const range=sel.getRangeAt(0);
    const bound=(node,offset)=>{
      const element=node.nodeType===Node.TEXT_NODE?node.parentElement:node;
      const el=element?.closest('[data-word-start],.reader-plain pre,.reader-sheet > pre');
      if(!el)return null;
      const prefix=document.createRange();prefix.selectNodeContents(el);prefix.setEnd(node,offset);
      return Number(el.dataset.wordStart||0)+prefix.toString().length;
    };
    const start=bound(range.startContainer,range.startOffset), end=bound(range.endContainer,range.endOffset);
    const picked=start!=null&&end!=null?data.text.slice(start,end):sel.toString();
    if(!picked.trim())return;
    const nextQuote=picked.trim(),nextStart=start==null?null:start+picked.length-picked.trimStart().length;
    if(nextQuote===quote&&nextStart===quoteStart&&!region){selectionActions(range.getBoundingClientRect());return;}
    quote=nextQuote;quoteStart=nextStart;
    region=null;showRegion();showQuote();remember();selectionActions(range.getBoundingClientRect());
  }
  function highlightQuote() {
    const sheet=panel.querySelector('[data-reader-sheet]');
    if(!sheet||!data)return;
    const highlighted=globalThis.CSS?.highlights;
    highlighted?.delete('reader-passage');
    if(data.kind==='pdf'){
      const start=quote?(quoteStart??data.text.indexOf(quote)):-1,end=start+quote.length;
      for(const word of sheet.querySelectorAll('[data-word-start]')){
        const i=Number(word.dataset.wordStart);
        word.classList.toggle('picked-word',start>=0&&i<end&&i+word.textContent.length>start);
      }
      return;
    }
    if(!quote||!highlighted)return;
    const root=sheet.querySelector('article,pre');if(!root)return;
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT),nodes=[];
    let source='',node;
    while(node=walker.nextNode()){nodes.push([node,source.length]);source+=node.textContent;}
    const from=quoteStart!=null&&source.slice(quoteStart,quoteStart+quote.length)===quote?quoteStart:source.indexOf(quote);if(from<0)return;
    const to=from+quote.length,range=document.createRange();
    const first=nodes.findLast(([,i])=>i<=from),last=nodes.findLast(([,i])=>i<to);
    range.setStart(first[0],from-first[1]);range.setEnd(last[0],to-last[1]);
    highlighted.set('reader-passage',new Highlight(range));
  }
  function showQuote() {
    highlightQuote();
    const box=panel.querySelector('[data-reader-quote]');if(!box)return;
    box.hidden=!quote&&!region;box.replaceChildren();
    if(quote||region){const text=document.createElement('span'),remove=document.createElement('button');text.textContent=quote||'已框选图像区域';remove.textContent='取消选择';remove.dataset.readerUnselect='';box.append(text,remove);}
    updateActions();
  }
  function navLine() {
    const loc=data.kind==='pdf' ? `<button data-reader-prev aria-label="上一页"${position.page<=1?' disabled':''}>‹</button><label>第 <input data-reader-page type="number" min="1" max="${Number(data.pages)}" value="${Number(position.page)}" aria-label="PDF 物理页码"> / ${Number(data.pages)} 页</label><button data-reader-next aria-label="下一页"${position.page>=data.pages?' disabled':''}>›</button>` :
      data.offset!=null ? `<button data-reader-prev aria-label="上一段"${data.previous==null?' disabled':''}>‹</button><span>字符 ${data.offset+1}–${data.offset+data.text.length} / ${data.total}</span><button data-reader-next aria-label="下一段"${data.next==null?' disabled':''}>›</button>${data.kind==='markdown'?`<button data-reader-raw>${raw?'排版预览':'选读原文'}</button>`:''}`:'';
    const selectArea=['pdf','image'].includes(data.kind)?`<button data-reader-region aria-pressed="${drawing}">框选区域</button>`:'';
    const source=reading();
    const navigation=panel.querySelector('.reader-navigation');
    const returnFocused=navigation.contains(document.activeElement)&&document.activeElement.hasAttribute('data-reader-return');
    const staticOriginal=showcaseMedia(source.originalAttachment || source.url);
    const originalLink=showcase ? (staticOriginal
      ? `<a href="${esc(staticOriginal+(data.kind==='pdf'?'#page='+position.page:''))}" target="_blank" rel="noopener noreferrer">打开原件 ↗</a><a href="${esc(staticOriginal)}" download="${esc(current().name)}">下载原件</a>` : '') : downloadOnly()
      ? `<a href="${esc(source.originalAttachment)}" download>下载原件</a>`
      : `<a href="${esc((source.originalAttachment || source.url || data.image) + (data.kind==='pdf'?'#page='+position.page:''))}" target="_blank" rel="noopener noreferrer">打开原件 ↗</a>`;
    const tools=selectArea?`<button data-reader-zoom="-1" aria-label="缩小资料" ${zoom<=50?'disabled':''}>−</button><span data-reader-percent>${zoom}%</span><button data-reader-zoom="1" aria-label="放大资料" ${zoom>=300?'disabled':''}>+</button><button data-reader-zoom="0">适应</button>`:'';
    const drawer=downloadOnly()?'':`<button data-reader-drawer aria-expanded="${!body.querySelector('.reader-annotation').hidden}">批注</button>`;
    navigation.innerHTML=`<div>${returnButton()}${tools}</div><div>${loc}</div><div>${selectArea}${drawer}${originalLink}</div>`;
    if(returnFocused)navigation.querySelector('[data-reader-return]')?.focus({preventScroll:true});
  }
  function display(locate=false) {
    navLine(); const sheet=panel.querySelector('[data-reader-sheet]');sheet.dataset.kind=data.kind;sheet.replaceChildren();
    if(downloadOnly()){
      sheet.textContent='压缩包不在这里预览。';
      panel.querySelector('.reader-annotation')?.remove();
      return;
    }
    if(data.kind==='pdf') {
      const words=data.words.map(w=>`<span data-word-start="${w.start}" style="left:${100*w.x/data.width}%;top:${100*w.y/data.height}%;width:${100*w.w/data.width}%;height:${100*w.h/data.height}%;font-size:${100*w.h/data.width}cqw">${esc(w.text)}</span>`).join('');
      sheet.innerHTML=`<div class="reader-pdf reader-region-surface" style="aspect-ratio:${data.width||1}/${data.height||1}"><img src="${esc(data.image)}" draggable="false" alt="PDF 物理第 ${position.page} 页"><div class="reader-text-layer">${words}</div></div>${data.text?'<details class="reader-plain"><summary>本页可选文字</summary><pre></pre></details>':'<p class="lib-meta">此页没有可选文字，可以按原页批注提问。</p>'}`;
      const pre=sheet.querySelector('pre');if(pre)pre.textContent=data.text;
    } else if(data.kind==='image'){const img=new Image();img.src=data.image;img.alt=current().name;const surface=document.createElement('div');surface.className='reader-region-surface';surface.append(img);sheet.append(surface);}
    else if(data.kind==='markdown'&&!raw){const article=document.createElement('article');article.className='message-content';article.append(renderReadingMarkdown(data.text,reading().sourceUrl||data.baseUrl));sheet.append(article);}
    else if(data.kind==='binary')sheet.textContent='当前格式可打开原件阅读，并将资料引用到提问。';
    else {const pre=document.createElement('pre');pre.textContent=data.text;sheet.append(pre);}
    const surface=sheet.querySelector('.reader-region-surface');
    if(surface)surface.style.width=zoom+'%';
    sheet.onscroll=hideActions;
    const saved=review||reading().pages?.[locationKey()];
    sheet.scrollTop=saved?.scroll||0;sheet.scrollLeft=saved?.scrollX||0;
    quote=saved?.quote||'';quoteStart=saved?.quoteStart??null;region=saved?.region||null;showQuote();showRegion();
    if(locate){
      const selected=sheet.querySelector('.reader-area,.picked-word')||globalThis.CSS?.highlights?.get('reader-passage')?.values().next().value;
      if(selected)sheet.scrollTop+=selected.getBoundingClientRect().top-sheet.getBoundingClientRect().top-sheet.clientHeight*.28;
    }
    panel.querySelector('[data-reader-note]').value=saved?.comment||'';
    updateActions();
    for(const control of panel.querySelectorAll('[data-reader-note],[data-reader-add],[data-reader-save]'))control.disabled=false;
    for(const img of sheet.querySelectorAll('article img[src]')){
      if(!img.closest('a')){const link=document.createElement('a');link.href=img.src;link.title='打开配图';img.replaceWith(link);link.append(img);}
    }
    const annotations=(course()?.annotations||[]).filter(n=>n.materialId===selected);
    const target=panel.querySelector('[data-reader-annotations] > div');
    target.innerHTML=annotations.length?annotations.map(n=>`<button data-reader-recall="${esc(n.id)}">${esc(n.page?'第 '+n.page+' 页':n.offset!=null?'字符 '+(n.offset+1)+' 起':n.name)} · ${esc(n.comment||n.quote||'整页引用')}</button>`).join(''):'<p class="lib-meta">还没有保存批注。</p>';
  }
  async function load(nextId,next,{recalled,historical,locate=Boolean(recalled)}={}) {
    remember();setSurface(nextId);currentPreview=historical||null;position=next;const t=reading(),ticket=sequence;
    zoom=Math.min(300,Math.max(50,Number(t.zoom)||100));
    t.position=position;raw=!!t.raw;quote='';quoteStart=null;region=null;
    if(recalled && (recalled.materialId||recalled.quote||recalled.comment||recalled.region))review={quote:recalled.quote,quoteStart:recalled.quoteStart,comment:recalled.comment,
      region:recalled.region,scroll:recalled.scroll,scrollX:recalled.scrollX};
    persist();renderShell();
    try {
      const original=t.originalAttachment;
      const query=new URLSearchParams(original ? position : {courseId:owner,id:selected,...position});
      const page=await api((original ? original+'/page?' : '/api/materials/page?')+query);
      if(ticket!==sequence||panel.hidden)return;
      if(!historical)onPosition?.(nextId,page.kind==='pdf'?page.page:null);
      data=page;display(locate);
    }catch(error){if(ticket===sequence){panel.querySelector('[data-reader-sheet]').innerHTML='预览未能打开。 <button data-reader-reload>重试</button>';messageArea(error);}}
  }
  function activate(tab,ref) {
    const historical=preview?.id===tab.id?preview:null;
    const position=historical?.position||(ref&&ref.scope!=='file'?{page:ref.page||1,offset:ref.offset||0}:tab.position||{page:1,offset:0});
    void load(tab.id,position,{recalled:ref,historical});
  }
  function open(id,ref,entry,{fromMessage=false,originalAttachment}={}) {
    if(!id){showDirectory();onOpen?.();toggle.focus({preventScroll:true});return;}
    const file=course()?.materials?.find(f=>f.id===id) || course()?.materialHistory?.find(f=>f.id===id);
    const explicitlyOpened=Boolean(entry||ref);
    if(!entry && course())entry=directoryEntries(course()).find(f=>f.id===id);
    let tab=tabs.find(t=>t.id===id);
    if(!tab){
      const item=entry||file||ref;
      if(!item){toast('这份资料已移除。');return;}
      const path=entry?.path||entry?.locations?.[0]?.relative||file?.locations?.[0]?.relative||item.name;
      tab={id,name:item.name,path,url:entry?.url||file?.url||ref?.url,sourceUrl:ref?.url||entry?.sourceUrl||entry?.sourceUrls?.[0],asset:!file};
      tabs.push(tab);
    }else if(!fromMessage&&explicitlyOpened&&entry){
      Object.assign(tab,{name:entry.name||tab.name,path:entry.path||tab.path,sourceUrl:ref?.url||entry.sourceUrl||entry.sourceUrls?.[0]||tab.sourceUrl,url:entry.url||tab.url});
      delete tab.originalAttachment;
    }
    if(fromMessage){
      if(review)remember();
      const working=current()?{id:selected,position:{...position},review}:
        tab.position&&{id,position:{...tab.position}};
      const origin=currentPreview?currentPreview.origin:working;
      const next=ref&&ref.scope!=='file'?{page:ref.page||1,offset:ref.offset||0}:tab.position||{page:1,offset:0};
      if(!currentPreview&&selected===id&&ref?.scope==='file'&&!originalAttachment){
        onOpen?.();
        return;
      }
      preview={id,position:next,origin,originalAttachment,url:ref?.url||tab.url,
        sourceUrl:ref?.url||tab.sourceUrl,raw:tab.raw,
        pages:ref&&ref.scope!=='file'?{[locationKey(next)]:{quote:ref.quote,quoteStart:ref.quoteStart,comment:ref.comment,region:ref.region}}:{}};
      void load(id,next,{historical:preview,locate:Boolean(ref)});
    }else{
      if(preview?.id===id&&(explicitlyOpened||currentPreview?.id===id&&(tab.position||file||entry)))preview=null;
      activate(tab,ref);
    }
    onOpen?.();
    rail.querySelector('.current [data-reader-tab]')?.focus({preventScroll:true});
  }
  function returnToReading() {
    const origin=currentPreview?.origin;
    if(!origin||!tabs.some(tab=>tab.id===origin.id))return;
    preview=null;
    void load(origin.id,origin.position,{recalled:origin.review,locate:false});
    panel.querySelector('[data-reader-sheet]')?.focus({preventScroll:true});
  }
  function dismiss(id){
    const index=tabs.findIndex(t=>t.id===id);
    if(index<0)return;
    remember();tabs.splice(index,1);
    if(preview?.id===id)preview=null;
    if(preview?.origin?.id===id){preview.origin=null;panel.querySelector('[data-reader-return]')?.remove();}
    if(active===id){const next=tabs[index]||tabs[index-1];if(next)activate(next);else close();}
    else{tabBar();persist();}
    if(!board.hidden)(rail.querySelector('.current button')||(active===directory?toggle:boardTab)).focus({preventScroll:true});
  }
  function showRegion() {
    const surface=panel.querySelector('.reader-region-surface');
    if(!surface)return;
    surface.classList.toggle('drawing',drawing);
    let mark=surface.querySelector('.reader-area');
    if(!region){mark?.remove();return;}
    if(!mark){mark=document.createElement('div');mark.className='reader-area';surface.append(mark);}
    Object.assign(mark.style,{left:region.x*100+'%',top:region.y*100+'%',width:region.width*100+'%',height:region.height*100+'%'});
  }
  function point(event,surface){
    const r=surface.getBoundingClientRect(),clamp=v=>Math.min(1,Math.max(0,v));
    return {x:clamp((event.clientX-r.left)/r.width),y:clamp((event.clientY-r.top)/r.height)};
  }
  panel.addEventListener('pointerdown',e=>{
    const surface=e.target.closest('.reader-region-surface');
    if(!drawing||!surface||drag||e.button!==0||!surface.querySelector('img')?.naturalWidth)return;
    e.preventDefault();surface.setPointerCapture(e.pointerId);
    drag={surface,id:e.pointerId,start:point(e,surface),previous:region};
  });
  function dragArea(e){
    const end=point(e,drag.surface),start=drag.start;
    return {x:Math.min(start.x,end.x),y:Math.min(start.y,end.y),width:Math.abs(start.x-end.x),height:Math.abs(start.y-end.y)};
  }
  panel.addEventListener('pointermove',e=>{
    if(!drag||e.pointerId!==drag.id)return;region=dragArea(e);showRegion();
  });
  panel.addEventListener('pointerup',e=>{
    if(!drag||e.pointerId!==drag.id)return;
    const r=dragArea(e),rect=drag.surface.getBoundingClientRect();
    if(r.width*rect.width>=4&&r.height*rect.height>=4){region=r;quote='';quoteStart=null;drawing=false;}
    else region=drag.previous;
    drag=null;showRegion();showQuote();navLine();remember();
    selectionActions(panel.querySelector('.reader-area')?.getBoundingClientRect());
  });
  function cancelDrag(){if(drag)region=drag.previous;drag=null;drawing=false;showRegion();if(data)navLine();}
  panel.addEventListener('pointercancel',cancelDrag);
  panel.addEventListener('keydown',e=>{
    if(e.key==='Escape' && (drawing||body.querySelector('.reader-float:not([hidden]),.reader-annotation:not([hidden])'))){
      hideActions();
      if(drawing)cancelDrag();
      else toggleNotes(false);
      e.stopPropagation();
    }
    if(e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||!data||e.target.closest('input,textarea,[role=tablist]'))return;
    const key={ArrowLeft:'prev',ArrowRight:'next'}[e.key];
    if(!key)return;
    const button=body.querySelector('[data-reader-'+key+']:enabled');
    if(button){e.preventDefault();button.click();body.querySelector('[data-reader-sheet]')?.focus({preventScroll:true});}
  });
  panel.addEventListener('pointerdown',event=>{
    if(!event.target.closest('.reader-float'))hideActions();
  });
  function citation(partOnly=false) {
    if(downloadOnly())return null;
    captureQuote();hideActions();
    if(!data||!current())return null;
    const comment=panel.querySelector('[data-reader-note]').value.trim();
    if(!partOnly&&!quote&&!region&&!comment)return {scope:'file',materialId:selected,name:current().name};
    return {materialId:selected,name:current().name,quote,comment,...(quote&&quoteStart!=null?{quoteStart}:{}),...(region?{region}:{}),...(data.kind==='pdf'?{page:data.page}:data.offset!=null?{offset:data.offset}:{})};
  }
  for(const event of ['mouseup','keyup'])panel.addEventListener(event,e=>{
    if(e.key!=='Escape'&&e.target.closest('[data-reader-sheet]'))captureQuote();
  });
  let selectionFrame=0;
  document.addEventListener('selectionchange',()=>{
    if(!data||panel.hidden||board.inert||selectionFrame)return;
    selectionFrame=requestAnimationFrame(()=>{selectionFrame=0;captureQuote();});
  });
  panel.addEventListener('change',e=>{
    if(e.target.matches('[data-reader-page]')&&e.target.reportValidity())load(selected,{page:Number(e.target.value),offset:0},{historical:currentPreview});
  });
  panel.addEventListener('input',e=>{if(e.target.matches('[data-reader-note]')){updateActions();remember();}
    if(e.target.matches('.reader-search')){search=e.target.value;void drawDirectoryList();}});
  panel.addEventListener('click',async e=>{
    const link=e.target.closest('[data-reader-sheet] a[href]');
    if(link&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&!e.altKey) {
      const url=link.href;
      if(url&&new URL(url).origin===location.origin&&new URL(url).pathname.startsWith('/files/')) {
        // Inline figures and relative links open beside the source that led to them.
        const courseData=course(),address=new URL(url),pathname=address.pathname;
        const page=physicalPage(address);
        const document=linkedMaterial(directoryEntries(courseData),address);
        if(document){e.preventDefault();open(document.id,page?{page}:null,{...document,sourceUrl:pathname});return;}
        const parts=pathname.split('/').map(decodeURIComponent);
        const collection=parts[4]==='source-collections' && [...courseData.collections||[],...courseData.collectionHistory||[]].find(c=>c.id===parts[5]);
        if(!collection)return;
        e.preventDefault();const ticket=sequence;
        try {
          const manifest=await api('/api/materials/collection?'+new URLSearchParams({courseId:owner,id:collection.id}));
          if(ticket!==sequence)return;
          const entry=linkedMaterial(directoryEntries(courseData,[manifest]),address);
          if(entry){open(entry.id,page?{page}:null,entry);return;}
          // Archived figures keep their original address in the document.
          const original=manifest.files.find(f=>f.relative===parts.slice(6).join('/')&&f.materialId);
          if(original){open(original.materialId,page?{page}:null,{id:original.materialId,name:parts.at(-1),path:original.relative,url:pathname,sourceUrl:pathname});return;}
          window.open(url,'_blank','noopener');
        }catch(error){if(ticket===sequence)messageArea(error);}
        return;
      }
    }
    const button=e.target.closest('button');if(!button)return;
    const tags=button.dataset;
    if('readerDirectory' in tags){showDirectory();return;}
    if('readerFolder' in tags){directoryPath=tags.readerFolder;search='';panel.querySelector('.reader-search').value='';drawDirectoryList();persist();return;}
    if('readerMore' in tags){void drawDirectoryList(true);return;}
    if('readerRetry' in tags){void drawDirectoryList();return;}
    if(tags.readerOpen){open(tags.readerOpen,null,listing?.files.find(f=>f.id===tags.readerOpen&&f.path===tags.entryPath));return;}
    if('readerReload' in tags){activate(current());return;}
    if('readerReturn' in tags){returnToReading();return;}
    if('readerUpload' in tags){uploadAdvisorFile(directoryPath);return;}
    if(tags.readerAdvisorDocument){void openAdvisorDocument(tags.readerAdvisorDocument).catch(toast);return;}
    if('readerLibrary' in tags){close();openFileLibrary(directoryPath);return;}
    if(!data)return;
    if('readerDrawer' in tags){toggleNotes(body.querySelector('.reader-annotation').hidden);return;}
    if('readerZoom' in tags){resizePage(Number(tags.readerZoom)?zoom+Number(tags.readerZoom)*10:100);return;}
    if('readerRegion' in tags){drawing=!drawing;showRegion();navLine();if(drawing)getSelection()?.removeAllRanges();if(drawing)messageArea('在图或原页上拖动，圈出要讨论的区域。');return;}
    if('readerRaw' in tags){remember();raw=!raw;display();return;}
    if('readerUnselect' in tags){quote='';quoteStart=null;region=null;showRegion();getSelection()?.removeAllRanges();showQuote();remember();return;}
    if('readerNext' in tags||'readerPrev' in tags){const forward='readerNext' in tags;load(selected,data.kind==='pdf'?{page:data.page+(forward?1:-1),offset:0}:{page:1,offset:forward?data.next:data.previous},{historical:currentPreview});return;}
    if(tags.readerRecall){const n=(course().annotations||[]).find(n=>n.id===tags.readerRecall);if(n)open(n.materialId,n);return;}
    const floating=button.closest('.reader-float');
    if(floating){if(showcase)return;hideActions();}
    if(floating || 'readerSave' in tags || 'readerAdd' in tags || 'readerPart' in tags){
      const ref=citation('readerPart' in tags);if(!ref)return;
      if('readerSave' in tags || 'readerAnnotate' in tags){
        if(!ref.comment&&!ref.quote&&!ref.region){messageArea('先写下批注，或选中一段原文。');return;}
        const savedTeacher=draftOwner;
        button.disabled=true;
        try{await api('/api/materials/annotate',{courseId:owner,reference:ref});await refresh();if(savedTeacher===draftOwner&&data&&!panel.hidden){remember();display();messageArea('批注已保存。');}}catch(error){messageArea(error);}finally{button.disabled=false;}
      }else{
        if(locked()){messageArea('本轮辅导结束后可以引用到下一条提问。');return;}
        if(!refs.some(r=>sameRef(r,ref))){refs.push(ref);syncDraft();}
        onQuote('readerAsk' in tags);messageArea('已放入输入框。');
      }
    }
  });
  boardTab.onclick=close;
  rail.onclick=e=>{const button=e.target.closest('button');if(!button)return;if(button.dataset.readerDismiss)dismiss(button.dataset.readerDismiss);else open(button.dataset.readerTab);};
  rail.addEventListener('keydown',event=>{
    const id=event.target.closest('[data-reader-tab]')?.dataset.readerTab;
    const index=tabs.findIndex(tab=>tab.id===id);
    if(index<0)return;
    if(event.key==='Delete'){
      event.preventDefault();
      dismiss(id);
      return;
    }
    const movement={ArrowLeft:(index-1+tabs.length)%tabs.length,ArrowRight:(index+1)%tabs.length,Home:0,End:tabs.length-1};
    if(Object.hasOwn(movement,event.key)){
      event.preventDefault();
      open(tabs[movement[event.key]].id);
    }
  });
  toggle.onclick=()=>{
    if(active===directory){onOpen?.();return;}
    if(!active && suspended && board.matches('.video-classroom,.course-video-gallery')){
      resume();onOpen?.();return;
    }
    if(!active && tabs.length){activate(tabs.find(t=>t.id===lastFile)||tabs.at(-1));onOpen?.();return;}
    open();
  };
  window.addEventListener('pagehide',remember);
  return {sync,open,openHistory:(id,ref,originalAttachment,entry)=>open(id,ref,entry,{fromMessage:true,originalAttachment}),
    close,suspend,resume,visible:()=>!panel.hidden,refs:()=>refs,clear(){refs=[];syncDraft();},remove(i){refs.splice(i,1);syncDraft();},
    chips:()=>refs.map((r,i)=>`<span class="attachment-chip reader-chip"><button data-draft-ref="${i}" title="${esc(r.quote||r.comment||r.name)}">引 · ${esc(citationLabel(r))}</button><button data-remove-ref="${i}" aria-label="移除这处资料引用">×</button></span>`).join('')};
}
