import {workspaceFetch} from './workspace-context.js';
// Audio is held in browser memory until a single same-origin transcription request.
async function waveform(blob) {
  const decoder = new OfflineAudioContext(1, 1, 16000);
  const original = await decoder.decodeAudioData(await blob.arrayBuffer());
  const count = Math.max(1,Math.min(Math.round(original.duration * 16000),120 * 16000));
  const offline = new OfflineAudioContext(1,count,16000);
  const source = offline.createBufferSource();
  source.buffer = original; source.connect(offline.destination); source.start();
  const samples = (await offline.startRendering()).getChannelData(0);
  const bytes = new ArrayBuffer(44 + samples.length * 2), header = new DataView(bytes);
  const tag = (at,value) => [...value].forEach((c,i)=>header.setUint8(at+i,c.charCodeAt(0)));
  tag(0,'RIFF');header.setUint32(4,bytes.byteLength-8,true);tag(8,'WAVE');tag(12,'fmt ');
  header.setUint32(16,16,true);header.setUint16(20,1,true);header.setUint16(22,1,true);
  header.setUint32(24,16000,true);header.setUint32(28,32000,true);header.setUint16(32,2,true);header.setUint16(34,16,true);
  tag(36,'data');header.setUint32(40,samples.length*2,true);
  for(let i=0;i<samples.length;i++){
    const sample=Math.max(-1,Math.min(1,samples[i]));
    header.setInt16(44+i*2,sample*(sample<0?32768:32767),true);
  }
  return bytes;
}

export function bindVoiceInput({input,button,panel,context,locked,toast,openSettings,micTitle='语音输入',onTranscript}) {
  const label=panel.querySelector('[role="status"]'), action=panel.querySelector('[data-voice-action]');
  const dismiss=panel.querySelector('[data-voice-dismiss]');
  let session;
  function display(message, actionText, callback) {
    panel.hidden=false;if(label.textContent!==message)label.textContent=message;
    action.hidden=!actionText;action.textContent=actionText||'';action.onclick=callback||null;
  }
  function reset(){
    const current=session;session=null;
    if(current){
      current.controller.abort(); clearTimeout(current.limit);clearTimeout(current.poll);clearInterval(current.clock);
      if(current.recorder?.state==='recording')current.recorder.stop();
      current.stream?.getTracks().forEach(t=>t.stop());
    }
    label.setAttribute('aria-live','polite');
    button.classList.remove('recording');button.setAttribute('aria-pressed','false');button.title=micTitle;
    button.setAttribute('aria-label',micTitle);panel.hidden=true;
  }
  const valid = s => session===s && !s.controller.signal.aborted && context()===s.context;
  async function api(s,path,method='GET',audio) {
    const res=await workspaceFetch('/api/speech/'+path,{method,signal:s.controller.signal,...(audio?{body:audio,headers:{'content-type':'audio/wav',...(s.providerId?{'x-mindalong-speech-model':s.providerId,'x-mindalong-speech-language':s.language}:{})}}:{})});
    const value=await res.json();if(!res.ok)throw new Error(value.error||'语音服务暂时不可用。');return value;
  }
  function failed(s,error){
    if(!valid(s))return;
    reset();
    const help={NotAllowedError:'麦克风权限未开启。请在浏览器的网站权限中允许麦克风。',NotFoundError:'未发现麦克风，请接入录音设备。',NotReadableError:'无法读取麦克风，请检查设备是否被占用。'};
    toast(help[error.name]||error.message||'语音输入未完成。',true);
  }
  async function transcribe(s,chunks) {
    clearInterval(s.clock);clearTimeout(s.limit);s.stream?.getTracks().forEach(t=>t.stop());
    if(!valid(s))return;
    button.classList.remove('recording');button.setAttribute('aria-pressed','false');button.setAttribute('aria-label','正在转写');button.title='正在转写';
    label.setAttribute('aria-live','polite');display('正在本机转写…');
    const bytes=await waveform(new Blob(chunks,{type:s.recorder.mimeType}));
    if(!valid(s))return;
    const result=await api(s,'transcribe','POST',bytes);
    if(!valid(s))return;
    if(!result.text?.trim()){reset();toast('没有识别到讲话，请靠近麦克风再试一次。');return;}
    if(onTranscript){const text=result.text.trim();reset();onTranscript(text);return;}
    // Preserve subsequent typing. Only replace the original selection when the draft is unchanged.
    const unchanged=input.value===s.draft;
    const start=unchanged?s.start:input.value.length,end=unchanged?s.end:start;
    input.setRangeText(result.text.trim(),start,end,'end');
    input.dispatchEvent(new Event('input',{bubbles:true}));
    reset();input.focus();toast('语音已写入草稿，可以校对后发送。');
  }
  async function record(s) {
    if(!valid(s))return;
    if(!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder || !window.OfflineAudioContext)throw new Error('此浏览器缺少录音支持，请在本机使用支持麦克风的浏览器。');
    display('等待麦克风权限…');
    const stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true},video:false});
    if(!valid(s)){stream.getTracks().forEach(t=>t.stop());return;}
    s.stream=stream;
    const recorder=new MediaRecorder(stream),chunks=[];
    s.recorder=recorder;
    recorder.ondataavailable=event=>{if(valid(s)&&event.data.size)chunks.push(event.data);};
    recorder.onstop=()=>{void transcribe(s,chunks).catch(err=>failed(s,err));};
    recorder.onerror=()=>failed(s,new Error('录音设备中断，请检查麦克风后重试。'));
    const started=Date.now();
    const tick=()=>{const sec=Math.floor((Date.now()-started)/1000);display('正在录音　'+Math.floor(sec/60)+':'+String(sec%60).padStart(2,'0'),'完成录音',()=>{if(recorder.state==='recording')recorder.stop();});};
    for(const track of stream.getAudioTracks())track.onended=()=>{if(valid(s)&&recorder.state==='recording')recorder.stop();};
    label.setAttribute('aria-live','off');recorder.start(250);tick();
    button.classList.add('recording');button.title='完成录音';button.setAttribute('aria-label','完成录音');button.setAttribute('aria-pressed','true');
    s.clock=setInterval(tick,500);s.limit=setTimeout(()=>{if(recorder.state==='recording')recorder.stop();},120000);
  }
  async function check(s,allowRecord) {
    const info=await api(s,'status');if(!valid(s))return;
    if(['ready','standby'].includes(info.phase)){
      s.providerId=info.providerId;s.language=info.language||'auto';
      if(allowRecord)await record(s);
      else display('本地语音模型已就绪。','开始录音',()=>record(s).catch(err=>failed(s,err)));
      return;
    }
    if(['unprepared','cancelled','failed'].includes(info.phase)){
      const message=info.phase==='failed'?'模型准备失败，可以换一个下载源再试。':'先准备本机语音模型，即可在这里录音。';
      display(message,'语音设置',()=>{reset();openSettings?.();});return;
    }
    const progress=Number.isFinite(info.completedBytes)?'　'+Math.round(info.completedBytes/1048576)+' MB':'';
    const phase={checking:'正在核对本机模型',downloading:'正在下载语音模型',loading:'正在加载语音模型',waking:'正在唤醒识别器',cancelling:'正在取消下载'};
    const cancellable=info.phase==='downloading'||info.phase==='loading';
    display((phase[info.phase]||'正在准备本地语音模型')+progress,cancellable?'取消准备':null,async()=>{
      try{await api(s,'cancel','POST');if(valid(s))reset();}catch(err){failed(s,err);}
    });
    s.poll=setTimeout(()=>check(s,allowRecord).catch(err=>failed(s,err)),450);
  }
  button.onclick=()=>{
    if(locked())return;
    if(session){if(session.recorder?.state==='recording')session.recorder.stop();return;}
    const s={context:context(),draft:input.value,start:input.selectionStart,end:input.selectionEnd,controller:new AbortController()};
    session=s;display('正在检查本地语音模型…');void check(s,true).catch(err=>failed(s,err));
  };
  dismiss.onclick=reset;
  window.addEventListener('pagehide',reset);
  return {cancel:reset,dispose(){reset();window.removeEventListener('pagehide',reset);}};
}

// Classroom iframes stay microphone-denied. Recording takes place here in the
// trusted host, using the same local WAV and speech API as the tutor composer.
export function startClassroomVoice(notify) {
  const controller=new AbortController(), {signal}=controller;
  let stream,recorder,timer;
  const release=()=>{
    clearTimeout(timer);
    stream?.getTracks().forEach(track=>track.stop());
  };
  const finish=()=>{if(recorder?.state==='recording')recorder.stop();};
  const cancel=()=>{
    controller.abort();
    finish();
    release();
  };
  const error=reason=>{
    if(signal.aborted)return;
    const message={NotAllowedError:'请在浏览器中允许麦克风。',NotFoundError:'没有找到可用的麦克风。'}[reason.name];
    release();
    notify('error',message||reason.message||'本地语音转写未完成。');
  };
  void (async()=>{
    if(!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder || !window.OfflineAudioContext)
      throw Error('此浏览器不支持本地语音录入。');
    let info;
    for(let attempt=0;attempt<12;attempt++){
      const readiness=await workspaceFetch('/api/speech/status',{signal});
      info=await readiness.json();
      if(!readiness.ok)throw Error(info.error||'本地语音服务暂时不可用。');
      if(info.phase!=='checking')break;
      await new Promise(resolve=>setTimeout(resolve,250));
    }
    signal.throwIfAborted();
    if(!['ready','standby','waking'].includes(info.phase))
      throw Error('请先在 Mentory 语音设置里准备本机语音识别模型。');
    stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true},video:false});
    if(signal.aborted){release();return;}
    const chunks=[];
    recorder=new MediaRecorder(stream);
    recorder.ondataavailable=event=>{if(!signal.aborted&&event.data.size)chunks.push(event.data);};
    recorder.onerror=()=>error(Error('麦克风录音已中断。'));
    recorder.onstop=()=>{
      release();
      if(signal.aborted)return;
      notify('processing');
      void (async()=>{
        const audio=await waveform(new Blob(chunks,{type:recorder.mimeType}));
        signal.throwIfAborted();
        const response=await workspaceFetch('/api/speech/transcribe',{method:'POST',body:audio,signal,
          headers:{'Content-Type':'audio/wav','X-MindAlong-Speech-Model':info.providerId,
            'X-MindAlong-Speech-Language':info.language||'auto'}});
        const result=await response.json();
        if(!response.ok)throw Error(result.error||'本地语音转写未完成。');
        if(!signal.aborted)notify('transcript',result.text||'');
      })().catch(error);
    };
    recorder.start(250);
    timer=setTimeout(finish,60000);
    notify('recording');
  })().catch(error);
  return {finish,cancel};
}
