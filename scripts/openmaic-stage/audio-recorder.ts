import {useEffect,useRef,useState} from 'react';

export function useAudioRecorder(options:{onTranscription?:(text:string)=>void,onError?:(reason:string)=>void}={}){
  const [phase,setPhase]=useState('idle');
  const [recordingTime,setTime]=useState(0);
  const current=useRef(null);
  const callbacks=useRef(options);
  callbacks.current=options;
  useEffect(()=>()=>current.current?.cancel(),[]);
  useEffect(()=>{
    if(phase!=='recording')return;
    const clock=setInterval(()=>setTime(time=>time+1),1000);
    return ()=>clearInterval(clock);
  },[phase]);
  const startRecording=()=>{
    if(current.current)return;
    setPhase('starting');
    setTime(0);
    current.current=window.mentoryStage.record((next,value)=>{
      if(['transcript','error','cancelled'].includes(next)){
        setPhase('idle');
        current.current=null;
        if(next==='transcript')callbacks.current.onTranscription?.(value);
        else if(next==='error')callbacks.current.onError?.(value);
      }else setPhase(next);
    });
  };
  const stopRecording=()=>{
    if(phase==='recording')current.current?.stop();
  };
  const cancelRecording=()=>{
    current.current?.cancel();
    current.current=null;
    setPhase('idle');
  };
  return {isStarting:phase==='starting',isRecording:phase==='recording',isProcessing:phase==='processing',
    recordingTime,startRecording,stopRecording,cancelRecording};
}
