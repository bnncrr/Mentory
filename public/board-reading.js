import {workspaceKey} from './workspace-context.js';

const origin = {x:0,y:0};
const coordinate = value => Number.isFinite(value) && value >= 0;
const signatures = new WeakMap();

function fingerprint(value) {
  let hash=2166136261;
  for(let i=0;i<value.length;i++)hash=Math.imul(hash^value.charCodeAt(i),16777619);
  return value.length+':'+(hash>>>0);
}

function blockSignature(block) {
  if(!signatures.has(block)){
    const widget=block.widget||block;
    // Student marks, widget controls and review state can change without moving the source.
    signatures.set(block,fingerprint(JSON.stringify([block.type,block.title,block.markdown,block.content,
      block.html,block.url,block.src,widget.kind,widget.title,widget.html,widget.steps])));
  }
  return signatures.get(block);
}

function pageSignature(page) {
  return fingerprint(JSON.stringify([page.title,page.width,page.blocks.map(block=>[block.id,blockSignature(block)])]));
}

export function createBoardReading(viewport,{current,changed,remember:rememberView=()=>true}) {
  let mounted,timer;
  const key = id => workspaceKey('board-reading.'+id);
  const pixels = () => ({x:viewport.scrollLeft,y:viewport.scrollTop});
  const active = view => view && viewport.clientWidth && viewport.clientHeight && current()?.renderer === view.renderer
    && view.surface === view.renderer.surface;

  function stored(id) {
    try{return JSON.parse(localStorage.getItem(key(id)));}catch{return null;}
  }

  function bookmark(saved,pageId) {
    // The most recent page keeps the same shape as in older versions.
    const record=pageId===undefined||saved?.pageId===pageId?saved:saved?.bookmarks?.[pageId];
    if(typeof record?.pageId!=='string'||pageId!==undefined&&record.pageId!==pageId||!coordinate(record.x)||!coordinate(record.y))return null;
    const {zoom,bookmarks,...reading}=record;
    return {...reading,zoom:Number.isFinite(zoom)&&zoom>=.2&&zoom<=1.8?zoom:0};
  }

  function load(id,pageId) {
    return bookmark(stored(id),pageId);
  }

  function measure() {
    if(!active(mounted))return null;
    const {renderer,scale,zoom,fitWidth}=current(), {page,surface}=renderer;
    const {x,y}=pixels(),top=viewport.getBoundingClientRect().top+viewport.clientTop;
    const reading={pageId:page.id,x:x/scale,y:y/scale,zoom,fitWidth};
    if(!y)return reading;
    const nodes=surface.querySelector('.board-blocks').children;
    // Use the block the reader has reached, including the gap before its first line.
    for(const block of nodes){
      const rect=block.getBoundingClientRect();
      if(!block.dataset.blockId||rect.bottom<=top+4)continue;
      const source=page.blocks.find(item=>item.id===block.dataset.blockId);
      if(source)reading.anchor={id:source.id,signature:blockSignature(source),offset:(top-rect.top)/scale};
      break;
    }
    if(!reading.anchor)reading.pageSignature=pageSignature(page);
    return reading;
  }

  function write() {
    if(!mounted?.remember)return;
    const reading=measure();
    if(!reading)return;
    const {teacherId,board}=mounted.renderer;
    const saved=stored(teacherId),bookmarks=[];
    for(const page of board.pages){
      if(page.id===reading.pageId)continue;
      const previous=bookmark(saved,page.id);
      if(previous)bookmarks.push([page.id,previous]);
    }
    try{localStorage.setItem(key(teacherId),JSON.stringify({...reading,bookmarks:Object.fromEntries(bookmarks)}));}catch{}
  }

  function flush() {
    clearTimeout(timer);timer=undefined;
    if(!active(mounted)||!mounted.seen)return;
    const {x,y}=pixels(),previous=mounted.seen;
    if(mounted.dirty||x!==previous.x||y!==previous.y){
      mounted.seen={x,y};mounted.dirty=false;mounted.position=null;
      write();
    }
  }

  function setScroll(x,y) {
    viewport.scrollLeft=x;
    viewport.scrollTop=y;
    if(mounted)mounted.seen=pixels();
  }

  function scroll(x,y) {
    if(mounted){mounted.position=null;mounted.dirty=false;}
    setScroll(x,y);
  }

  function layout() {
    const view=mounted;
    if(!active(view)||!view.position)return;
    const {renderer,scale}=current(), {page,surface}=renderer;
    const {position}=view;
    let target=origin;
    const anchor=position.anchor;
    let stale=Boolean(position.pageId&&position.pageId!==page.id);
    if(!stale){
      target={x:position.x*scale,y:position.y*scale};
      if(anchor){
        const source=page.blocks.find(item=>item.id===anchor.id);
        const node=[...surface.querySelector('.board-blocks').children].find(item=>item.dataset.blockId===anchor.id);
        stale=!source||!node||anchor.signature!==blockSignature(source)||!Number.isFinite(anchor.offset);
        if(!stale)target.y=viewport.scrollTop+node.getBoundingClientRect().top-viewport.getBoundingClientRect().top-viewport.clientTop+anchor.offset*scale;
      }else if(position.pageSignature)stale=position.pageSignature!==pageSignature(page);
      if(stale)target=origin;
    }
    setScroll(target.x,target.y);
    if(stale){
      view.position=null;
      if(view.passive){
        changed(position.pageId===page.id?'上次看到的板书内容已更新，已回到这一页开头。':'上次阅读的板书页已移除，已打开当前板书。');
        write();
      }
    }
    if(view.write){view.write=false;write();}
  }

  function mount(renderer,position,{passive=false,save=false,settle=true,remember=rememberView()}={}) {
    clearTimeout(timer);timer=undefined;
    const view=mounted={renderer,surface:renderer.surface,position:position||origin,passive,write:save,remember};
    layout();
    if(!position?.y||!settle){if(view.seen)view.position=null;return;}
    // Images, fonts and inline widgets can change the distance to the block after first paint.
    void renderer.ready().then(()=>{
      if(mounted!==view||view.surface!==renderer.surface)return;
      layout();
      if(view.seen)view.position=null;
    }).catch(()=>{});
  }

  viewport.addEventListener('scroll',()=>{
    if(!active(mounted)||!mounted.seen)return;
    const {x,y}=pixels();
    if(x===mounted.seen.x&&y===mounted.seen.y)return;
    mounted.seen={x,y};mounted.position=null;mounted.dirty=true;
    if(!timer)timer=setTimeout(flush,120);
  },{passive:true});

  // Never let a pending font or widget reflow move the viewport after the reader takes over.
  const stopSettling=()=>{
    if(active(mounted)&&mounted.seen)mounted.position=null;
  };
  viewport.addEventListener('wheel',stopSettling,{passive:true});
  viewport.addEventListener('pointerdown',stopSettling);
  viewport.addEventListener('keydown',event=>{
    if(['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','PageUp','PageDown','Home','End',' '].includes(event.key))stopSettling();
  });

  return {load,measure,flush,layout,mount,scroll,write};
}
