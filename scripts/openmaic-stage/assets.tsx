import {useEffect,useRef,useState} from 'react';
import {useStageStore} from '@/lib/store';

function encode(bytes:Uint8Array){
  const chunks=[];
  for(let offset=0;offset<bytes.length;offset+=8192)
    chunks.push(String.fromCharCode(...bytes.subarray(offset,offset+8192)));
  return btoa(chunks.join(''));
}

export function StageAssets(){
  const scene=useStageStore(state=>state.scenes.find(item=>item.id===state.currentSceneId));
  const [open,setOpen]=useState(false);
  const [kind,setKind]=useState('image');
  const [prompt,setPrompt]=useState('');
  const [choice,setChoice]=useState(0);
  const [slides,setSlides]=useState([]);
  const [media,setMedia]=useState({image:false,video:false});
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const request=useRef<AbortController|null>(null);
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const panel=dialog.current;
    if(open && panel && !panel.open)panel.showModal();
    return ()=>{if(panel?.open)panel.close();};
  },[open]);
  useEffect(()=>{
    setOpen(false);
    setSlides([]);
    setError('');
    return ()=>request.current?.abort();
  },[scene?.id]);
  if(scene?.content.type!=='slide')return null;
  const canvas=scene.content.canvas;
  const update=next=>useStageStore.getState().updateScene(scene.id,{content:{type:'slide',canvas:next}});
  async function perform(value,success){
    const controller=new AbortController();
    request.current?.abort();
    request.current=controller;
    setBusy(true);
    setError('');
    try{
      const response=await window.mentoryStage.assets(value,controller.signal);
      if(!response.ok)throw Error(response.error);
      if(!controller.signal.aborted)success(response);
    }catch(reason){
      if(!controller.signal.aborted)setError(reason.message||'舞台素材暂时不可用。');
    }finally{if(request.current===controller){request.current=null;setBusy(false);}}
  }
  return <>
    <button type="button" className="mentory-stage-action shrink-0 rounded-md px-2 text-xs hover:bg-muted" onClick={()=>{
      setOpen(true);void perform({action:'capabilities'},response=>{
        setMedia(response.media);
        setKind(response.media.image?'image':'video');
      });
    }}>课件素材</button>
    {open && <dialog ref={dialog} className="rounded-xl border bg-background p-5 text-foreground shadow-xl"
      onCancel={event=>{event.preventDefault();request.current?.abort();setOpen(false);}} aria-label="课件素材">
      <div className="flex w-96 max-w-full flex-col gap-3">
        <header className="flex items-center justify-between gap-4"><strong>课件素材</strong>
          <button type="button" className="h-9 rounded-md border px-3" onClick={()=>{
            request.current?.abort();setOpen(false);
          }}>关闭</button></header>
        <label className="flex flex-col gap-2 text-sm">导入 PowerPoint
          <input type="file" accept=".pptx" disabled={busy} onChange={async event=>{
            const file=event.target.files?.[0];
            if(!file)return;
            if(file.size>8*1024*1024){setError('请选择 8 MiB 以内的 PPTX。');return;}
            const bytes=new Uint8Array(await file.arrayBuffer());
            void perform({action:'pptx',base64:encode(bytes)},response=>{
              setSlides(response.slides);setChoice(0);
            });
          }}/></label>
        {slides.length>0 && <div className="flex flex-col gap-2 border-b pb-3 text-sm">
          <label>页码 <select aria-label="导入页码" value={choice} onChange={event=>setChoice(Number(event.target.value))}>
            {slides.map((_item,index)=><option key={index} value={index}>第 {index+1} 页</option>)}
          </select></label>
          <p>替换当前画布。已录讲稿保留，画布经过校验后可保存为新版本。</p>
          <button type="button" className="h-9 rounded-md border" disabled={busy} onClick={()=>{
            const page=slides[choice];
            if(!page?.elements?.length){setError('这一页没有可导入的元素。');return;}
            if(page.layoutError){setError(page.layoutError);return;}
            update({...page,id:canvas.id});
            setOpen(false);
          }}>替换当前画布</button>
        </div>}
        {(media.image || media.video) && <>
          <label className="text-sm">生成素材 <select value={kind} onChange={e=>setKind(e.target.value)}>
            {media.image && <option value="image">图片</option>}{media.video && <option value="video">短视频</option>}
          </select></label>
          <label className="text-sm">生成要求
            <textarea className="mt-1 min-h-20 w-full rounded border bg-background p-2" value={prompt}
              onChange={e=>setPrompt(e.target.value)} maxLength={1500}/>
          </label>
          <button type="button" className="h-9 rounded-md border" disabled={busy||!prompt.trim()} onClick={()=>{
            void perform({action:'media',kind,prompt},response=>{
              const width=Math.min(canvas.viewportSize*.36,320);
              const height=Math.min(canvas.viewportRatio*canvas.viewportSize*.44,width*(response.height||360)/(response.width||640));
              const id='media-'+crypto.getRandomValues(new Uint32Array(2)).join('-');
              const element={id,type:kind,left:canvas.viewportSize-width-24,top:24,width,height,rotate:0,
                src:response.src,autoplay:false,alt:prompt.slice(0,160)};
              update({...canvas,elements:[...canvas.elements,element]});
              setOpen(false);
            });
          }}>生成并加入画布</button>
        </>}
        {busy && <p role="status" className="text-sm">正在准备课件素材…</p>}
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      </div>
    </dialog>}
  </>;
}
