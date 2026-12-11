import { strokePath } from './ink.js';
import { buildWidgetDoc } from './widget-shell.js';
import { renderMarkdown, typesetMathElement, isolateMath } from './markdown.js';
import { escapeHtml,decodeHtmlEntities,boardPageTitle } from './text-utils.js';
import { boardReferenceFormulaTargets, boardReferenceSource } from './board-reference.js';
import { bindBoardSelection } from './board-selection.js';
export { escapeHtml } from './text-utils.js';
export const BOARD_WIDTH = 1000;
export const clone = value => structuredClone(value);
export const uid = (prefix='id') => `${prefix}-${crypto.randomUUID()}`;
export function emptyBoard(){const id=uid('page');return {version:0,currentPageId:id,pages:[{id,title:'第一块黑板',width:1000,height:720,blocks:[],ink:[],notes:[]}]};}
export function activePage(board){return board?.pages?.find(p=>p.id===board.currentPageId)||board?.pages?.[0];}
export function normalizeBoard(value){const board=clone(value||emptyBoard());if(!board.pages?.length)return emptyBoard();board.currentPageId||=board.pages[0].id;for(const p of board.pages){p.width||=1000;p.height||=720;p.blocks||=[];p.ink||=[];p.notes||=[];}return board;}
export function safeHtml(html){
  const math=isolateMath(String(html||''));const doc=new DOMParser().parseFromString(math.text,'text/html');
  for(const el of doc.querySelectorAll('script,style,iframe,object,embed,form,base,link,meta'))el.remove();
  for(const el of doc.body.querySelectorAll('*'))for(const attr of [...el.attributes]){
    if(/^on/i.test(attr.name)||['srcdoc','formaction'].includes(attr.name))el.removeAttribute(attr.name);
    if(['href','src','xlink:href'].includes(attr.name)&&! /^(https?:|data:image\/|\/|#|blob:)/i.test(attr.value))el.removeAttribute(attr.name);
    if(attr.name==='style'){if(/url\(|expression\(|position\s*:\s*(?:fixed|absolute|sticky)/i.test(attr.value))el.removeAttribute('style');else{for(const prop of Array.from(el.style)){const value=el.style.getPropertyValue(prop);if(prop==='z-index'||(/^(?:(?:min|max)-)?(?:width|height)$|^(?:top|bottom|left|right|inset)$/.test(prop)&&(/[\d.]+(?:vh|vw|vmax|vmin)/i.test(value)||parseFloat(value)>3000)))el.style.removeProperty(prop);}}}
  }
  let result=doc.body.innerHTML;for(const formula of math.formulas)result=result.replaceAll(formula.token,()=>escapeHtml(decodeHtmlEntities(formula.raw)));return result;
}
export function typeset(element){typesetMathElement(element);}
function renderStoredWidget(wrap,widget,state){
  const content=document.createElement('div');
  content.className='board-prose';
  if(widget.title && !wrap.querySelector('h3')){
    const title=document.createElement('h3');
    title.textContent=widget.title;
    content.append(title);
  }
  const description=document.createElement('p');
  description.textContent=widget.description||'这张教具保存于较早的课堂。';
  content.append(description);

  const values=new Map();
  function include(entries){
    for(const [key,value] of Object.entries(entries??{})){
      const saved=value && typeof value==='object' ? value.value : value;
      if(typeof saved==='string' || typeof saved==='number' || typeof saved==='boolean')values.set(key,saved);
    }
  }
  include(state);
  include(state.inputs);
  include(state.observation?.controls);
  include(state.observation?.readouts);
  if(values.size){
    const list=document.createElement('dl');
    for(const [label,value] of values){
      const name=document.createElement('dt'), reading=document.createElement('dd');
      name.textContent=label;
      reading.textContent=String(value);
      list.append(name,reading);
    }
    content.append(list);
  }
  wrap.append(content);
}
function stepsHtml(widget){const steps=widget.steps;return `<!doctype html><html><head><meta charset="utf-8"><style>body{font:22px system-ui;color:var(--mindalong-ink,#202731);padding:24px;background:var(--mindalong-paper,#ffffff);margin:0}h3{margin-top:0}li{padding:12px 0;line-height:1.8}button{background:var(--mindalong-accent,#4f5bc9);color:white;border:0;border-radius:8px;padding:10px 18px;font:inherit}input{width:100%;accent-color:var(--mindalong-accent,#4f5bc9)}.tip{font-size:17px;color:var(--mindalong-muted,#49596a)}button:disabled{opacity:.45;cursor:not-allowed}</style></head><body><h3>${escapeHtml(widget.title||'一步一步推导')}</h3><label class="tip">显示到第 <output id="count">1</output> 步 <input id="step" type="range" min="1" max="${steps.length}" value="1" step="1"></label><ol>${steps.map((s,i)=>`<li data-i="${i}">${safeHtml(s)}</li>`).join('')}</ol><button id="next">下一步 →</button><script>function update(){count.value=step.value;document.querySelectorAll('li').forEach((el,i)=>el.style.display=i<+step.value?'list-item':'none');next.disabled=+step.value>=+step.max;next.textContent=next.disabled?'已到最后一步':'下一步 →';window.MindAlong?.setState({step:+step.value});}step.oninput=update;next.onclick=()=>{step.value=Math.min(+step.max,+step.value+1);update();step.dispatchEvent(new Event('input',{bubbles:true}))};update();</script></body></html>`;}
// Keep the live iframe in its original DOM node so its sandbox and state survive
// expansion. The popover escapes the scaled, scrollable blackboard on phones.
function enableWidgetExpansion(wrap, frame) {
  if (typeof wrap.showPopover !== 'function') return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'expand-widget';
  button.setAttribute('aria-label','展开教具');
  button.setAttribute('aria-expanded','false');
  button.title = '展开教具';
  button.innerHTML = '<svg class="ui-glyph" viewBox="0 0 24 24" aria-hidden="true"><path class="expand-mark" d="M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5"/><path class="close-mark" d="m6 6 12 12M18 6 6 18"/></svg>';
  let boardHeight;
  button.onclick = () => {
    if (wrap.matches(':popover-open')) { wrap.hidePopover(); return; }
    boardHeight = frame.style.height;
    wrap.popover = 'auto';
    wrap.setAttribute('role','dialog');
    wrap.setAttribute('aria-label',frame.title);
    wrap.showPopover();
    button.focus({preventScroll:true});
  };
  wrap.addEventListener('toggle', () => {
    const open = wrap.matches(':popover-open');
    button.setAttribute('aria-expanded',String(open));
    button.title = open ? '回到黑板' : '展开教具';
    button.setAttribute('aria-label',button.title);
    if (!open) {
      wrap.removeAttribute('popover');
      wrap.removeAttribute('role');
      wrap.removeAttribute('aria-label');
      frame.style.height = boardHeight;
    }
  });
  wrap.prepend(button);
}

export class BoardRenderer {
 constructor(host,{onChange=()=>{},onResize=()=>{},onQuote,onPassage,readOnly=false,snapshot=false}={}){this.host=host;this.onChange=onChange;this.onResize=onResize;this.onQuote=onQuote;this.onPassage=onPassage;this.readOnly=readOnly;this.snapshot=snapshot;this.frames=new Map();this.captureRequests=new Map();this.pending=[];this.onMessage=this.handleMessage.bind(this);window.addEventListener('message',this.onMessage);if(onPassage)this.selection=bindBoardSelection(this);}
 destroy(){window.removeEventListener('message',this.onMessage);this.selection?.destroy();this.observer?.disconnect();this.host.replaceChildren();}
 render(value){this.selection?.clear();this.board=normalizeBoard(value);this.frames.clear();this.pending=[];const page=activePage(this.board);this.page=page;const surface=document.createElement('div');if(this.host.id==='board-host')surface.id='board-surface';surface.className='board-surface';surface.style.width=`${page.width}px`;surface.style.minHeight=`${page.height}px`;surface.dataset.pageId=page.id;surface.innerHTML=`<header class="sheet-heading"><span class="sheet-eyebrow" aria-hidden="true">Mentory 学习黑板</span><h2>${escapeHtml(boardPageTitle(page,'当前问题'))}</h2></header><div class="board-blocks"></div><svg class="ink-layer" viewBox="0 0 ${page.width} ${page.height}" preserveAspectRatio="none"></svg><div class="note-layer"></div>`;
 this.host.replaceChildren(surface);this.surface=surface;typesetMathElement(surface.querySelector('.sheet-heading h2'),{inlineMarkdown:true});const blocks=surface.querySelector('.board-blocks');
 if(!page.blocks.length){blocks.innerHTML='<div class="board-empty"><p>可以先在这里写下你的想法，<br>或在对话里请老师把这道题画出来。</p></div>';}
 for(const block of page.blocks){const wrap=document.createElement('section');wrap.className='board-block';wrap.dataset.blockId=block.id;
 if(block.title){const h=document.createElement('h3');h.textContent=block.title;typesetMathElement(h,{inlineMarkdown:true});wrap.append(h);}if(block.type==='widget'||block.widget){const widget=block.widget||block;
 const saved=widget.state||block.state||{};
 const kind=widget.kind||widget.widgetType;
 const html=widget.html||block.html||(kind==='steps'&&widget.steps?.length?stepsHtml(widget):'');
 if(!html){renderStoredWidget(wrap,widget,saved);blocks.append(wrap);continue;}
 const frame=document.createElement('iframe');frame.title=widget.title||block.title||'互动教具';frame.setAttribute('sandbox','allow-scripts');frame.referrerPolicy='no-referrer';frame.className='widget-frame';frame.inert=true;frame.style.height=`${widget.height||block.height||420}px`;const token=uid('widget');let resolve;this.pending.push(new Promise(r=>resolve=r));this.frames.set(token,{frame,block,widget,resolve,ready:false});frame.srcdoc=buildWidgetDoc(html,token,saved);const loading=document.createElement('div');loading.className='widget-loading';loading.textContent='正在准备教具…';wrap.classList.add('widget-wrap');wrap.append(loading,frame);if(!this.snapshot)enableWidgetExpansion(wrap,frame);this.frames.get(token).loading=loading;}else if(block.type==='image'){const img=document.createElement('img');img.src=block.url||block.src;img.alt=block.alt||block.title||'课程图片';wrap.append(img);}else{const content=document.createElement('div');content.className='board-prose';content.innerHTML=block.type==='markdown' ? renderMarkdown(block.markdown || block.content || '') : safeHtml(block.html||block.content||'');wrap.append(content);if(block.type!=='markdown')typesetMathElement(content,{inlineMarkdown:true});}blocks.append(wrap);}
 if(this.onQuote){
   for(const [index,block] of page.blocks.entries()){
     if(!boardReferenceSource(block))continue;
     const wrap=blocks.children[index];
     const button=document.createElement('button');
     button.type='button';
     button.dataset.boardQuote=block.id;
     button.className='board-quote-button';
     button.textContent='引用这一步';
     button.title=block.title?'引用到提问 · '+block.title:'引用到提问';
     button.disabled=this.readOnly;
     button.onclick=()=>this.onQuote(this,page,block,wrap);
     wrap.append(button);
     for(const {element,formula} of boardReferenceFormulaTargets(block,wrap)){
       if(element.closest('a,button'))continue;
       const position=document.createElement('span');
       position.className='board-formula-quote';
       const quote=document.createElement('button');
       quote.type='button';
       quote.dataset.boardQuoteFormula=String(formula.ordinal);
       quote.className='board-quote-button';
       quote.textContent='引用这条公式';
       quote.title='引用到提问 · '+formula.tex;
       quote.disabled=this.readOnly;
       quote.onclick=()=>this.onQuote(this,page,block,wrap,formula);
       element.before(position);
       position.append(element,quote);
     }
   }
 }
 this.renderInk();this.observer?.disconnect();this.observer=new ResizeObserver(()=>this.measure());this.observer.observe(surface.querySelector('.board-blocks'));this.measure();return this;}
 setScale(scale) {
   this.surface.style.transform = `scale(${scale})`;
   // Keep a one-pixel KaTeX rule legible after board scaling and antialiasing.
   const pixelsPerBoardPixel = scale * window.devicePixelRatio;
   const outset = scale < 1 ? Math.max(0, (1.35 / pixelsPerBoardPixel - 1) / 2) : 0;
   this.surface.toggleAttribute('data-thin-fraction-rules', outset > 0);
   this.surface.style.setProperty('--fraction-rule-outset', `${outset}px`);
 }
 measure(){if(!this.surface)return;const height=Math.max(this.page.height||720,this.surface.scrollHeight);this.surface.style.minHeight=`${height}px`;const svg=this.surface.querySelector('.ink-layer');svg.setAttribute('viewBox',`0 0 ${this.page.width} ${height}`);this.page.height=height;this.onResize();}
 updateStroke(stroke){
   const path=this.surface?.querySelector('.ink-layer')?.lastElementChild;
   if(path)path.setAttribute('d',strokePath(stroke));
 }
 renderInk(){const svg=this.surface?.querySelector('.ink-layer');if(!svg)return;
 const invitation=this.surface.querySelector('.board-empty');
 if(invitation)invitation.hidden=Boolean(this.page.ink.length||this.page.notes.length);
 svg.replaceChildren();for(const stroke of this.page.ink||[]){if(!stroke.points?.length)continue;const path=document.createElementNS('http://www.w3.org/2000/svg','path');path.setAttribute('d',strokePath(stroke));path.setAttribute('stroke',stroke.color||'#d85d53');path.setAttribute('stroke-width',stroke.width||3);path.setAttribute('fill','none');path.setAttribute('stroke-linecap','round');path.setAttribute('stroke-linejoin','round');svg.append(path);}const notes=this.surface.querySelector('.note-layer');notes.replaceChildren();for(const note of this.page.notes||[]){const el=document.createElement('div');el.className='student-note';el.textContent=note.text;el.style.cssText=`left:${Number(note.x)||32}px;top:${Number(note.y)||100}px;color:${/^#[0-9a-f]{3,8}$/i.test(note.color)?note.color:'#c76444'}`;notes.append(el);typesetMathElement(el,{inlineMarkdown:true});}}
 handleMessage(event){const d=event.data;if(d?.type!=='mindalong:widget')return;const item=this.frames.get(d.token);if(!item||event.source!==item.frame.contentWindow)return;if(d.event==='captured')this.captureRequests.get(d.requestId)?.(d.token,d.state);
   if(d.state&&typeof d.state==='object'){
     const changed=JSON.stringify(item.widget.state||{})!==JSON.stringify(d.state);
     const studentAction=item.ready&&d.studentAction===true;
     // The initial observation belongs to this view. After an interaction,
     // retain later asynchronous updates from the same live widget.
     if(studentAction&&!this.readOnly)item.operated=true;
     item.widget.state=d.state;
     if(changed&&item.operated&&!this.readOnly)this.onChange(this.board,{kind:'widget',blockId:item.block.id,studentAction});
   }
   if(Number.isFinite(d.height)){
   // The bridge measures the child viewport. A border-box iframe also needs
   // its own borders or each remeasure shrinks the saved viewport by two pixels.
   const style=getComputedStyle(item.frame);
   const border=style.boxSizing==='border-box' ? parseFloat(style.borderTopWidth)+parseFloat(style.borderBottomWidth) : 0;
   const height=Math.min(1800,Math.max(180,Math.ceil(d.height+border)));item.frame.style.height=`${height}px`;if(!item.frame.parentElement.hasAttribute('popover'))item.widget.height=height;}if(d.event==='ready'){item.ready=true;item.loading.hidden=true;item.frame.inert=this.readOnly;item.frame.contentWindow?.postMessage({type:'mindalong:lock',locked:this.readOnly},'*');item.resolve?.();}this.measure();}
 async ready(){await Promise.race([Promise.all(this.pending),new Promise(r=>setTimeout(r,6000))]);await Promise.allSettled([...this.surface.querySelectorAll('img')].map(img=>img.decode?.()||Promise.resolve()));await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));this.measure();return this;}
 async captureState(){
   const board=clone(this.board), page=activePage(board), requestId=uid('capture');
   const pending=new Set(this.frames.keys()), received=new Map();
   // A saved observation on a different page belongs to its last visit.
   for(const sheet of board.pages)for(const block of sheet.blocks){
     const widget=block.widget||block;
     const kind=widget.kind||widget.widgetType;
     if(!widget.html && !block.html && !(kind==='steps'&&widget.steps?.length))continue;
     const observation=widget.state?.observation;
     if(observation)delete observation.status;
   }
   if(!pending.size)return board;
   let timer;
   try{
     await new Promise(resolve=>{
       this.captureRequests.set(requestId,(token,state)=>{
         if(!pending.has(token)||!state?.observation)return;
         received.set(this.frames.get(token).block.id,state);
         pending.delete(token);
         if(!pending.size)resolve();
       });
       timer=setTimeout(resolve,1200);
       for(const [token,item] of this.frames){
         if(item.ready)item.frame.contentWindow?.postMessage({type:'mindalong:capture',requestId},'*');
         else pending.delete(token);
       }
       if(!pending.size)resolve();
     });
   } finally {clearTimeout(timer);this.captureRequests.delete(requestId);}
   const liveBlocks=new Set([...this.frames.values()].map(item=>item.block.id));
   for(const block of page.blocks.filter(block=>liveBlocks.has(block.id))){
     const widget=block.widget||block, captured=received.get(block.id);
     if(captured)widget.state={...captured,observation:{...captured.observation,status:'captured'}};
     else widget.state={...widget.state,observation:{version:2,status:'unconfirmed'}};
   }
   return board;
 }
 async compareSubmittedReadings(page){
   const expected=page?.blocks.filter(block=>(block.widget||block).state?.observation?.status==='captured')||[];
   if(!expected.length)return [];
   const rebuilt=activePage(await this.captureState());
   const observed=new Map(rebuilt.blocks.map(block=>[block.id,(block.widget||block).state?.observation]));
   const values=x=>Object.entries(x||{}).sort(([a],[b])=>a.localeCompare(b));
   const sample=x=>JSON.stringify([values(x.controls),values(x.readouts)]);
   const differences=[];
   for(const block of expected){
     const actual=observed.get(block.id), prior=(block.widget||block).state.observation;
     if(actual?.status!=='captured'||sample(actual)!==sample(prior))
       differences.push({pageId:page.id,blockId:block.id,reason:actual?.status==='captured'?'different':'unavailable'});
   }
   return differences;
 }
 setReadOnly(value){this.readOnly=value;if(value)this.selection?.clear();this.surface?.classList.toggle('board-locked',value);this.surface?.querySelectorAll('.board-quote-button').forEach(button=>{button.disabled=value;});for(const item of this.frames.values()){item.frame.inert=value||!item.ready;if(value&&document.activeElement===item.frame)item.frame.blur();item.frame.contentWindow?.postMessage({type:'mindalong:lock',locked:!!value},'*');}}
}
