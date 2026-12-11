// One text stream for the live selection, its server verification, and replay.
// KaTeX has separate visual and accessibility trees. A formula contributes
// its source exactly once and has no selectable offsets inside the formula.
const ignoredTags=new Set(['button','figcaption','script','style','iframe','object','embed','form','base','link','meta',
  'svg','math','img','input','select','textarea','template','noscript','audio','video','canvas']);
const paragraphTags=new Set(['p','div','section','article','li','tr','blockquote','pre','h1','h2','h3','h4','h5','h6','details','summary']);
const texWrapper=(tex,display)=>display?'\\['+tex+'\\]':'\\('+tex+'\\)';
export const MAX_BOARD_PASSAGE=3000;

export function boardPassageProjection(roots, tree) {
  let text='';
  const pieces=[],boundaries=[];
  const separate=()=>{
    if(text && !text.endsWith('\n'))text+='\n';
  };
  const append=(node,value,math=false)=>{
    if(!value)return;
    pieces.push({node,start:text.length,end:text.length+value.length,math});
    text+=value;
  };
  function walk(node) {
    const tag=tree.tag(node);
    if(!tag){
      append(node,tree.text(node));
      return;
    }
    if(ignoredTags.has(tag)||tree.attr(node,'hidden')!==null||
       /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\s*(?:!important\s*)?(?:;|$)/i.test(tree.attr(node,'style')||''))return;
    const classes=(tree.attr(node,'class')||'').split(/\s+/);
    if(classes.includes('math-invalid')||classes.includes('math-pending')||classes.includes('math-loading'))return;
    const tex=classes.includes('mindalong-math') && tree.attr(node,'data-tex');
    if(tex){
      const display=classes.includes('mindalong-math-display');
      const dollarRatio=tree.attr(node,'data-dollar-ratio')!==null;
      if(display)separate();
      append(node,dollarRatio?'$'+tex+'$':texWrapper(tex,display),true);
      if(display)separate();
      return;
    }
    const separateNode=paragraphTags.has(tag);
    if(separateNode||tag==='br')separate();
    if(tag==='details')boundaries.push(text.length);
    for(const child of tree.children(node))walk(child);
    if(separateNode||tag==='td'||tag==='th')separate();
    if(tag==='details'||tag==='summary')boundaries.push(text.length);
  }
  for(const root of roots) {
    for(const node of tree.children(root)){
      if(!tree.tag(node)&&/^\s*\n\s*$/.test(tree.text(node)))continue;
      walk(node);
    }
    separate();
  }
  return {text,pieces,boundaries};
}

const dom={
  tag:node=>node.nodeType===1?node.localName:null,
  text:node=>node.nodeType===3?node.data:'',
  attr:(node,name)=>node.getAttribute(name),
  children:node=>node.childNodes,
};
const blockProjection=block=>boardPassageProjection(block.querySelectorAll(':scope > h3, :scope > .board-prose'),dom);
const summaryOf=details=>details.querySelector(':scope > summary');
function hiddenByDisclosure(node) {
  const element=node.nodeType===Node.ELEMENT_NODE?node:node.parentElement;
  for(let details=element?.closest('details:not([open])');details;details=details.parentElement?.closest('details:not([open])')){
    if(!summaryOf(details)?.contains(node))return true;
  }
  return false;
}

export function validBoardPassage({text,pieces},passage) {
  const {start,end}=passage;
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<=start||
     end>text.length||end-start>MAX_BOARD_PASSAGE)return null;
  const first=pieces.find(piece=>piece.end>start);
  const last=pieces.findLast(piece=>piece.start<end);
  // A rendered formula is selected as a whole.
  if(!first||!last||start<first.start||end>last.end||
     (first.math&&first.start!==start)||(last.math&&last.end!==end))return null;
  const quote=text.slice(start,end);
  return quote.trim()?{start,end,quote}:null;
}

export function selectedBoardPassage(block,range) {
  const projection=blockProjection(block);
  let start,end;
  for(const piece of projection.pieces) {
    if(!range.intersectsNode(piece.node))continue;
    const from=piece.start+(!piece.math&&range.startContainer===piece.node?range.startOffset:0);
    const to=!piece.math&&range.endContainer===piece.node?piece.start+range.endOffset:piece.end;
    if(from>=to)continue;
    if(hiddenByDisclosure(piece.node))return null;
    start??=from;
    end=to;
  }
  return validBoardPassage(projection,{start,end});
}

export function locateBoardPassage(block,passage) {
  const projection=blockProjection(block);
  const verified=validBoardPassage(projection,passage);
  if(!verified||verified.quote!==passage.quote)return null;
  const first=projection.pieces.find(piece=>piece.end>passage.start);
  const last=projection.pieces.findLast(piece=>piece.start<passage.end);
  const range=document.createRange();
  if(first.math)range.setStartBefore(first.node);
  else range.setStart(first.node,passage.start-first.start);
  if(last.math)range.setEndAfter(last.node);
  else range.setEnd(last.node,passage.end-last.start);
  return range;
}

export function revealBoardPassage(block,range) {
  for(const details of block.querySelectorAll('details:not([open])')) {
    const summary=summaryOf(details);
    if([...details.childNodes].some(node=>node!==summary&&node.textContent?.trim()&&range.intersectsNode(node)))details.open=true;
  }
}
