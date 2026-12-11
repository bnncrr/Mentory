import {useEffect,useRef,useState,useSyncExternalStore} from 'react';

const clock=seconds=>Math.floor(seconds/60)+':'+String(Math.floor(seconds%60)).padStart(2,'0');

export function ArchiveSeek(){
  const bridge=window.mentoryStage;
  if(!bridge)return null;
  return <ArchiveSlider bridge={bridge}/>;
}

function ArchiveSlider({bridge}){
  const time=useSyncExternalStore(bridge.onTimeline,bridge.timelineTime);
  const narration=useSyncExternalStore(bridge.onNarrationStatus,bridge.narrationStatus);
  const total=bridge.timelineDuration;
  const [draft,setDraft]=useState<number|null>(null);
  const [message,setMessage]=useState('');
  const timer=useRef<ReturnType<typeof setTimeout>>();
  const revision=useRef(0);
  useEffect(()=>()=>{clearTimeout(timer.current);revision.current++;},[]);
  if(!total)return null;
  const value=draft??time;
  return <div className="mentory-archive-seek">
    <span aria-hidden="true">{clock(value)}</span>
    <input id="classroom-seek" type="range" min={0} max={total} step={.1} value={value}
      aria-label="课堂播放进度" aria-valuetext={clock(value)+' / '+clock(total)}
      onChange={event=>{
        const next=Number(event.target.value),ticket=++revision.current;
        setMessage('');
        setDraft(next);
        clearTimeout(timer.current);
        timer.current=setTimeout(async()=>{
          let moved=false;
          try{moved=await bridge.seekTimeline(next);}catch{}
          if(ticket!==revision.current)return;
          setDraft(null);
          if(!moved)setMessage('这段包含现场讨论或互动，请从场景开头播放。');
        },130);
      }}/>
    <span aria-hidden="true">{clock(total)}</span>
    {narration && <div className="mentory-seek-notice mentory-startup-audio">
      <span role="status">{narration==='failed'?'这段课堂语音暂时无法播放。':'正在加载这段课堂语音…'}</span>
      {narration==='failed' && <button type="button" onClick={()=>void bridge.retryNarration()}>重试语音</button>}
    </div>}
    {message && <span className="mentory-seek-notice" role="status">{message}</span>}
  </div>;
}
