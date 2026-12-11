import {useEffect,useRef,useState,useSyncExternalStore} from 'react';

let following=true;

export function useArchiveCursor(){
  const bridge=window.mentoryStage;
  return useSyncExternalStore(bridge.onArchiveCursor,bridge.archiveCursor);
}

export function useArchiveTranscript(sceneId:string|null|undefined){
  const cursor=useArchiveCursor();
  const activeScene=cursor?.sceneId ?? sceneId;
  const clipId=cursor?.clipId;
  const viewport=useRef<HTMLDivElement>(null);
  const automaticUntil=useRef(0);
  const [follow,setFollow]=useState(following);
  const setFollowing=(value:boolean)=>{following=value;setFollow(value);};
  const suspend=()=>setFollowing(false);
  const ignoreAutomaticScroll=()=>{automaticUntil.current=performance.now()+150;};

  useEffect(()=>{
    const scroll=viewport.current;
    if(!follow || !activeScene || !scroll)return;
    const alignActive=(cancelPreviousScroll=false)=>{
      if(!following || !scroll.clientHeight)return;
      const section=scroll.querySelector('[data-scene-id="'+CSS.escape(activeScene)+'"]');
      const row=clipId && section?.querySelector('[data-clip-id="'+CSS.escape(clipId)+'"]');
      const active=row || section;
      if(!active)return;
      const view=scroll.getBoundingClientRect(), line=active.getBoundingClientRect();
      const visible=line.top>=view.top && line.bottom<=view.bottom;
      if(visible && !cancelPreviousScroll)return;
      const align=Math.max(6,(scroll.clientHeight-line.height)/2);
      const top=visible?scroll.scrollTop:scroll.scrollTop+line.top-view.top-align;
      ignoreAutomaticScroll();
      // An explicit resume also cancels in-flight native keyboard scrolling.
      scroll.scrollTo({top,behavior:'instant'});
    };
    alignActive(true);
    const resize=new ResizeObserver(()=>alignActive());
    resize.observe(scroll);
    return ()=>resize.disconnect();
  },[follow,activeScene,clipId]);

  useEffect(()=>{
    const onSelection=()=>{
      const selected=window.getSelection();
      const scroll=viewport.current;
      if(scroll && selected && !selected.isCollapsed &&
        (scroll.contains(selected.anchorNode) || scroll.contains(selected.focusNode)))suspend();
    };
    document.addEventListener('selectionchange',onSelection);
    return ()=>document.removeEventListener('selectionchange',onSelection);
  },[]);

  return {
    sceneId:activeScene,clipId,following:follow,resume:()=>{ignoreAutomaticScroll();setFollowing(true);},
    viewport:{
      ref:viewport,
      onWheel:suspend,onTouchMove:suspend,
      onKeyDown(event:React.KeyboardEvent){
        if(['ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(event.key) ||
          event.key===' ' && event.target===viewport.current)suspend();
      },
      onPointerDown(event:React.PointerEvent<HTMLDivElement>){
        const el=event.currentTarget, bounds=el.getBoundingClientRect();
        if(event.pointerType==='mouse' && event.clientX>=bounds.left+el.clientWidth &&
          el.scrollHeight>el.clientHeight)suspend();
      },
      onScroll(event:React.UIEvent<HTMLDivElement>){
        if(performance.now()>=automaticUntil.current && event.currentTarget.clientHeight)suspend();
      },
    },
  };
}
