import {boardReferenceSource} from './board-reference.js';
import {selectedBoardPassage} from './board-passage.js';

export function bindBoardSelection(renderer) {
  const signalController=new AbortController();
  const {signal}=signalController;
  const viewport=renderer.host.closest('.board-viewport');
  const button=document.createElement('button');
  button.type='button';
  button.className='board-selection-action';
  button.textContent='引用到对话';
  button.hidden=true;
  document.body.append(button);
  let dragging=false,frame=0,selection;

  function hide() {
    selection?.surface.classList.remove('board-quoting-selection');
    selection=null;
    button.hidden=true;
  }
  function capture() {
    const {page,surface}=renderer;
    const picked=window.getSelection();
    if(dragging||renderer.readOnly||!surface?.isConnected||surface.closest('[hidden],[inert]')||
       surface.classList.contains('board-drawing')||!picked?.rangeCount||picked.isCollapsed||
       !surface.contains(picked.anchorNode)||!surface.contains(picked.focusNode))return hide();
    const range=picked.getRangeAt(0);
    const bound=container=>(container.nodeType===Node.ELEMENT_NODE?container:container.parentElement)
      ?.closest('.board-prose,.board-block > h3')?.closest('.board-block');
    const first=bound(range.startContainer),last=bound(range.endContainer);
    if(!first||!last)return hide();
    const references=[];
    const blocks=[...surface.querySelector('.board-blocks').children];
    for(const element of blocks.slice(blocks.indexOf(first),blocks.indexOf(last)+1)) {
      const block=page.blocks.find(block=>block.id===element.dataset.blockId);
      if(!boardReferenceSource(block))return hide();
      const passage=selectedBoardPassage(element,range);
      if(!passage)return hide();
      references.push({block,passage});
    }
    if(!references.length)return hide();
    const bounds=viewport.getBoundingClientRect();
    const rect=[...range.getClientRects()].findLast(item=>
      item.width&&item.height&&item.top<bounds.bottom&&item.bottom>bounds.top&&item.left<bounds.right&&item.right>bounds.left);
    if(!rect || bounds.height<36 || bounds.width<112)return hide();
    selection={page,surface,references};
    surface.classList.add('board-quoting-selection');
    button.hidden=false;
    const right=rect.right+8;
    const above=rect.top-button.offsetHeight-7;
    const below=rect.bottom+6;
    const rightSpace=right+button.offsetWidth<=bounds.right-6;
    const hasAbove=above>=bounds.top+3;
    const hasBelow=below+button.offsetHeight<=bounds.bottom-3;
    const left=rightSpace?right:Math.max(bounds.left+6,Math.min(rect.right,bounds.right-6)-button.offsetWidth);
    button.style.left=left+'px';
    button.style.top=((rightSpace||!hasBelow)&&hasAbove?above:Math.min(bounds.bottom-button.offsetHeight-3,below))+'px';
  }
  function schedule() {
    cancelAnimationFrame(frame);
    frame=requestAnimationFrame(capture);
  }
  const on=(target,name,fn,options={})=>target.addEventListener(name,fn,{...options,signal});
  on(document,'selectionchange',schedule);
  on(document,'pointerdown',event=>{
    if(button.contains(event.target))return;
    dragging=renderer.surface?.contains(event.target)&&event.button===0;
    hide();
  });
  on(document,'pointerup',()=>{
    if(!dragging)return;
    dragging=false;
    schedule();
  });
  on(document,'pointercancel',()=>{dragging=false;hide();});
  on(document,'keydown',event=>{if(event.key==='Escape')hide();});
  on(document,'contextmenu',hide);
  on(viewport,'scroll',schedule,{passive:true});
  on(window,'resize',schedule);
  on(button,'pointerdown',event=>event.preventDefault());
  on(button,'click',()=>{
    if(!selection)return;
    const {page,surface,references}=selection;
    hide();
    if(surface!==renderer.surface||page!==renderer.page||renderer.readOnly)return;
    window.getSelection()?.removeAllRanges();
    renderer.onPassage(renderer,page,references);
  });
  const observer=new ResizeObserver(()=>{if(selection)schedule();});
  observer.observe(viewport);
  return {
    clear(){hide();cancelAnimationFrame(frame);dragging=false;},
    destroy(){signalController.abort();observer.disconnect();cancelAnimationFrame(frame);button.remove();},
  };
}
