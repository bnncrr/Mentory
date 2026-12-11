// Geometry is measured in the paper's coordinates, including content outside the
// scrollport. This describes what a mark touches, not what the student meant.
const finitePoint = p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]);
const inside = ([x,y],r) => x>=r.left && x<=r.right && y>=r.top && y<=r.bottom;
const overlap = (a,b) => a.left<=b.right && a.right>=b.left && a.top<=b.bottom && a.bottom>=b.top;

function segmentHits(a,b,r) {
  let from=0,to=1;
  for (const [axis,min,max] of [[0,r.left,r.right],[1,r.top,r.bottom]]) {
    const delta=b[axis]-a[axis];
    if (!delta) { if(a[axis]<min || a[axis]>max)return false; continue; }
    const lo=(min-a[axis])/delta, hi=(max-a[axis])/delta;
    from=Math.max(from,Math.min(lo,hi));to=Math.min(to,Math.max(lo,hi));
    if (from>to)return false;
  }
  return true;
}

function enclosed(points,x,y) {
  let crossed=false;
  for(let i=0,j=points.length-1;i<points.length;j=i++){
    const [x1,y1]=points[i],[x2,y2]=points[j];
    if ((y1>y)!==(y2>y) && x < (x2-x1)*(y-y1)/(y2-y1)+x1)crossed=!crossed;
  }
  return crossed;
}

function markGeometry(mark) {
  let points=(mark.points || [mark.anchorPoint || [mark.x,mark.y]]).filter(finitePoint);
  const basis=mark.kind==='arrow'?'tip':points.length<=1?'point':'extent';
  if (basis==='tip')points=points.slice(-1);
  const bounds={left:Infinity,top:Infinity,right:-Infinity,bottom:-Infinity};
  for(const [x,y] of points){
    bounds.left=Math.min(bounds.left,x);bounds.right=Math.max(bounds.right,x);
    bounds.top=Math.min(bounds.top,y);bounds.bottom=Math.max(bounds.bottom,y);
  }
  const span=Math.min(bounds.right-bounds.left,bounds.bottom-bounds.top);
  const loop=points.length>3 && span>4 && Math.hypot(points[0][0]-points.at(-1)[0],points[0][1]-points.at(-1)[1])<=Math.max(5,span*.24);
  const hits=rect=>{
    if(!overlap(bounds,rect))return false;
    if (points.length===1)return inside(points[0],rect);
    if (loop && enclosed(points,(rect.left+rect.right)/2,(rect.top+rect.bottom)/2))return true;
    return points.some((p,i)=>i>0 && segmentHits(points[i-1],p,rect));
  };
  return {basis,hits};
}

function quote(element) {
  const copy=element.cloneNode(true);
  for(const formula of copy.querySelectorAll('.mindalong-math[data-tex]'))formula.replaceWith(' '+formula.dataset.tex+' ');
  for(const omit of copy.querySelectorAll('button,[hidden],script,style'))omit.remove();
  return (copy.textContent||'').replace(/\s+/g,' ').trim();
}

// A long paragraph can wrap across most of a page. Locate the marked visual
// line in its text node instead of attaching the first words of the paragraph.
function lineQuote(part,fragment,hits,coords) {
  const whole=fragment.quote ??= quote(part);
  if(whole.length<=360)return whole;
  for(const {text,boxes} of fragment.runs){
    const line=boxes.find(hits);
    if(!line)continue;
    const range=document.createRange();
    const firstAt=top=>{
      let lo=0,hi=text.length;
      while(lo<hi){
        const mid=Math.floor((lo+hi)/2);
        range.setStart(text,mid);range.setEnd(text,mid+1);
        if(coords(range.getBoundingClientRect()).top<top)lo=mid+1;else hi=mid;
      }
      return lo;
    };
    const raw=text.textContent.slice(firstAt(line.top-.5),firstAt(line.bottom-.5)).trim();
    if(raw)return raw.length>360?raw.slice(0,359)+'…':raw;
  }
  return whole.slice(0,359)+'…';
}

export function measureBoardTargets(surface) {
  const base=surface.getBoundingClientRect(),scale=base.width/surface.offsetWidth;
  if(!Number.isFinite(scale)||scale<=0)return null;
  // An empty measurement on a hidden mobile pane must never erase a previous hit.
  const coords=rect=>({left:(rect.left-base.left)/scale,right:(rect.right-base.left)/scale,
    top:(rect.top-base.top)/scale,bottom:(rect.bottom-base.top)/scale});
  const rects=list=>Array.from(list).filter(r=>r.width && r.height).map(coords);
  return Array.from(surface.querySelector('.board-blocks').children).filter(el=>el.classList.contains('board-block')).map(block=>{
    const fragments=[];
    for(const [index,formula] of block.querySelectorAll('.mindalong-math[data-tex]').entries()){
      // A displayed formula's wrapper spans the paper. Hit-test the inked
      // math boxes so a circle in the empty margin cannot select the formula.
      const viewport=formula.getBoundingClientRect();
      const boxes=Array.from(formula.querySelectorAll('.katex-html > .base,.katex-html > .tag'),el=>el.getBoundingClientRect())
        .map(r=>({left:Math.max(viewport.left,r.left),right:Math.min(viewport.right,r.right),top:Math.max(viewport.top,r.top),bottom:Math.min(viewport.bottom,r.bottom)}))
        .filter(r=>r.right>r.left && r.bottom>r.top).map(coords);
      fragments.push({rects:boxes,kind:'formula',ordinal:index+1,excerpt:()=>formula.dataset.tex.trim().slice(0,600)});
    }
    const sections=new Map(),range=document.createRange();
    const walker=document.createTreeWalker(block,NodeFilter.SHOW_TEXT);
    while(walker.nextNode()){
      const text=walker.currentNode, el=text.parentElement;
      if(!text.textContent.trim() || el.closest('.mindalong-math,button,svg,[hidden],script,style,figcaption,.widget-loading'))continue;
      const part=el.closest('p,li,pre,h1,h2,h3,h4,h5,h6,td,th,blockquote,div')||el;
      range.selectNodeContents(text);
      const boxes=rects(range.getClientRects());
      if(!boxes.length)continue;
      let fragment=sections.get(part);
      if(!fragment){
        fragment={rects:[],runs:[],kind:'text',ordinal:sections.size+1,excerpt:hits=>lineQuote(part,fragment,hits,coords)};
        sections.set(part,fragment);fragments.push(fragment);
      }
      fragment.rects.push(...boxes);fragment.runs.push({text,boxes});
    }
    return {blockId:block.dataset.blockId,box:coords(block.getBoundingClientRect()),fragments};
  });
}

export function locateBoardMark(mark,layout,observedAt) {
  if(!layout)return;
  const {basis,hits}=markGeometry(mark),targets=[];
  for(const block of layout){
    if(!hits(block.box))continue;
    const fragments=block.fragments.filter(fragment=>fragment.rects.some(hits));
    if(!fragments.length)targets.push({blockId:block.blockId,kind:'block'});
    for(const fragment of fragments){
      targets.push({blockId:block.blockId,kind:fragment.kind,ordinal:fragment.ordinal,excerpt:fragment.excerpt(hits)});
    }
  }
  const result={status:targets.length===1?'matched':targets.length?'ambiguous':'unlocated',basis,observedAt,targets};
  const original=mark.anchor?.drawnTargets || (mark.anchor?.fromDrawing ? mark.anchor.targets : undefined);
  if(original && JSON.stringify(original)!==JSON.stringify(result.targets))result.drawnTargets=original;
  else if(observedAt==='drawing' || original)result.fromDrawing=true;
  if(original && (mark.anchor.drawnIncomplete || mark.anchor.moreTargets))result.drawnIncomplete=true;
  return result;
}

// Retain old pages as last-observed evidence. Only visible layout from this
// capture can identify what is under an absolute-position stroke right now.
export function annotateBoardSubmission(board,surface) {
  const visible=board.pages.find(page=>page.id===surface.dataset.pageId);
  const layout=visible && (visible.ink?.length || visible.notes?.length) ? measureBoardTargets(surface) : null;
  for(const page of board.pages){
    for(const mark of [...(page.ink||[]),...(page.notes||[])]){
      if(page.id===surface.dataset.pageId && layout)mark.anchor=locateBoardMark(mark,layout,'submission');
      else if(mark.anchor)mark.anchor={...mark.anchor,observedAt:'last-view'};
    }
  }
  return board;
}
