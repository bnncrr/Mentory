'use strict';

(() => {
  const nonce=document.currentScript.nonce;
  const params=new URLSearchParams(location.search);
  const artifact=params.get('artifact'),instance=params.get('instance');
  const route=artifact?.match(/^(\/api\/courses\/((?:[\w-]|%[\dA-Fa-f]{2})+)\/videos\/([\w-]+)\/classroom)\?artifactId=[a-f0-9]{64}&version=[1-9]\d*$/);
  const roomId=route?.[3];
  const hostOrigin=new URL(location.href).origin;
  if(!route || !/^[a-f0-9]{32}$/.test(instance) || parent===window)return;

  const stageLifetime=new AbortController();
  const post=(type,detail={})=>parent.postMessage({type,...detail,artifact,instance},hostOrigin);
  const requests=new Map();
  const discussionReplacements=new WeakMap();
  let lastDiscussionId,sceneEpoch=0;
  const clips=new Map();
  const focusListeners=new Set();
  const timelineListeners=new Set();
  const archiveListeners=new Set();
  let archiveCursor=null;
  function setArchiveCursor(clip){
    const next=clip??null;
    if(archiveCursor===next)return;
    archiveCursor=next;
    for(const listener of archiveListeners)listener();
  }
  const narrationListeners=new Set();
  let duration=0,timelineTime=0,pendingHold=0;
  const setTimeline=time=>{
    timelineTime=time;
    for(const listener of timelineListeners)listener();
  };
  const voiceListeners=new Map();
  let focused=false;
  let editAllowed=false, canChangeAccess=false, showcase=false;
  let initialStop,sceneId,currentAudio,cancelAudioEvents,finishedAudio,completedPlayback,started=false,ready=false;
  let startupTarget,startupAttempt,startupAudioStatus=null,narrationFailure;
  const notifyNarration=()=>{for(const listener of narrationListeners)listener();};
  const setStartupAudioStatus=status=>{
    startupAudioStatus=status;
    notifyNarration();
  };

  function cancelStartupAudio(){
    startupTarget=undefined;
    startupAttempt?.abort();
    startupAttempt=undefined;
    if(startupAudioStatus)setStartupAudioStatus(null);
  }

  function clearNarrationPosition(){
    cancelStartupAudio();
    ++pendingHold;
    cancelAudioEvents?.abort();
    const old=document.getElementById('mentory-narration');
    old?.pause();
    old?.remove();
    initialStop=currentAudio=finishedAudio=completedPlayback=undefined;
  }

  function clipForSpeech(id,action){
    if(action?.type!=='speech')return;
    const clip=clips.get(action.audioId);
    if(clip?.sceneId===id && clip.clipId===action.id && clip.url===action.audioUrl)return clip;
  }

  function showReturnPoint(scene,clip,audio,signal){
    const bar=document.querySelector('.mentory-archive-seek');
    if(!bar || scene?.id!==sceneId || window.mentoryStage.isEditing?.())return;
    const notice=document.createElement('span');
    notice.className='mentory-return-point';
    notice.setAttribute('role','status');
    notice.textContent=`继续第 ${clip.page+1} 页讲解 · 第 ${clip.turn+1} 段`;
    bar.append(notice);
    // Only indicate the cue attached to this sentence. Never replay widget actions.
    const cue=scene.actions[clip.index-1];
    const target=scene.type==='slide' && ['spotlight','laser'].includes(cue?.type) && cue.elementId
      ? document.getElementById('screen-element-'+cue.elementId)?.querySelector('.element-content')
      : null;
    target?.setAttribute('data-mentory-return','');
    const timer=setTimeout(clear,3000);
    function clear(){
      clearTimeout(timer);
      notice.remove();
      target?.removeAttribute('data-mentory-return');
      signal.removeEventListener('abort',clear);
      audio.removeEventListener('pause',clear);
      audio.removeEventListener('ended',clear);
      window.removeEventListener('pagehide',clear);
    }
    signal.addEventListener('abort',clear);
    audio.addEventListener('pause',clear);
    audio.addEventListener('ended',clear);
    window.addEventListener('pagehide',clear);
  }

  async function probeStartupAudio(){
    const target=startupTarget;
    if(!target || startupAttempt)return;
    const attempt=startupAttempt=new AbortController();
    const {signal}=attempt;
    const audio=new Audio();
    audio.preload='metadata';
    setStartupAudioStatus('loading');
    const loaded=await new Promise(resolve=>{
      const timer=setTimeout(()=>resolve(false),8000);
      const finish=success=>{clearTimeout(timer);resolve(success);};
      signal.addEventListener('abort',()=>finish(false),{once:true});
      audio.addEventListener('error',()=>finish(false),{once:true,signal});
      audio.addEventListener('loadedmetadata',()=>{
        if(!target.time){finish(true);return;}
        audio.addEventListener('seeked',()=>finish(Math.abs(audio.currentTime-target.time)<.05),{once:true,signal});
        audio.currentTime=target.time;
        if(!audio.seeking)finish(Math.abs(audio.currentTime-target.time)<.05);
      },{once:true,signal});
      audio.src=target.clip.url;
    });
    attempt.abort();
    let retained=false;
    if(startupAttempt===attempt){
      startupAttempt=undefined;
      if(loaded){
        if(target.time!==undefined && !currentAudio){
          audio.id='mentory-narration';
          audio.hidden=true;
          document.body.append(audio);
          retained=true;
        }
        cancelStartupAudio();
      }else setStartupAudioStatus('failed');
    }
    if(!retained){
      audio.removeAttribute('src');
      audio.load();
    }
  }
  const bindStorage=quizJournal=>{
    let journal;
    if(quizJournal)try{journal=window.sessionStorage;}catch{}
    for(const name of ['localStorage','sessionStorage']){
      const records=new Map();
      const nativeQuizKey=key=>name==='localStorage' && journal && /^(quizDraft|quizAttemptId):/.test(key)
        ? quizJournal+':'+artifact+':'+key : null;
      Object.defineProperty(window,name,{value:{
        get length(){return records.size;},
        key:index=>[...records.keys()][index] ?? null,
        getItem(key){
          const persisted=nativeQuizKey(key);
          return persisted?journal.getItem(persisted):records.get(String(key))??null;
        },
        setItem(key,value){
          const persisted=nativeQuizKey(key);
          if(persisted)journal.setItem(persisted,value);
          else records.set(String(key),String(value));
        },
        removeItem(key){
          const persisted=nativeQuizKey(key);
          if(persisted)journal.removeItem(persisted);
          else records.delete(String(key));
        },
        clear:()=>records.clear(),
      }});
    }
  };

  const report=(force=false)=>{
    if(window.mentoryStage?.isEditing?.() || currentAudio?.interrupted)return;
    const clip=clips.get(currentAudio?.id);
    const audio=currentAudio?.audio;
    if(!clip || clip.sceneId!==sceneId || completedPlayback===sceneId || !audio.readyState || audio.seeking || audio.error || !Number.isFinite(audio.currentTime))return;
    const time=currentAudio.time=Math.min(audio.currentTime,clip.duration);
    setTimeline(clip.offset+time);
    if(!force){
      if(time<currentAudio.nextReport)return;
      currentAudio.nextReport=time+5;
    }
    reportPosition(clip,time,false);
  };
  const reportPosition=(clip,time,completed)=>post('classroom-progress',{
    page:clip.page,sceneId:clip.sceneId,turn:clip.turn,clipId:clip.clipId,time,completed,
  });
  const call=(operation,value,signal)=>new Promise((resolve,reject)=>{
    if(showcase){resolve({ok:false,status:405,error:'展厅课堂只可回看。'});return;}
    if(signal?.aborted){reject(signal.reason);return;}
    const id=crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(16)).join('-');
    let stream;
    const clean=()=>{
      requests.delete(id);
      clearTimeout(timeout);
      signal?.removeEventListener('abort',abort);
    };
    const abort=()=>{
      const reason=signal?.reason ?? Error('课堂操作已结束');
      clean();
      if(stream)stream.error(reason);
      else reject(reason);
      post('stage-cancel',{id});
    };
    const timeout=operation==='save'?undefined:setTimeout(abort,operation==='assets' || operation==='project' && value.endpoint==='events'?310000:125000);
    signal?.addEventListener('abort',abort,{once:true});
    requests.set(id,{operation,abort,receive(data){
      if(data.type==='stage-stream-start'){
        const body=new ReadableStream({start(controller){stream=controller;},cancel(){
          clean();
          post('stage-cancel',{id});
        }});
        resolve(new Response(body,{headers:{'Content-Type':'text/event-stream'}}));
      }else if(data.type==='stage-stream-chunk' && stream && data.chunk instanceof Uint8Array){
        stream.enqueue(data.chunk);
      }else if(data.type==='stage-stream-end' && stream){
        clean();
        if(data.error)stream.error(Error(data.error));
        else stream.close();
      }else if(data.type==='stage-response' && !stream){
        clean();
        resolve(data.response);
      }
    }});
    if(operation==='discussion')lastDiscussionId=id;
    post('stage-request',{id,operation,value});
  });

  async function localFetch(input,init={}){
    const url=typeof input==='string'?input:input.url;
    const method=init.method ?? 'GET';
    if(showcase)return Response.json({error:'展厅课堂只可回看。'},{status:405});
    if(url.startsWith('/api/persistence/') && window.mentoryStage?.archivePreview!==true){
      const response=await call('quiz-runtime',{method,route:url.slice('/api/persistence'.length),
        payload:init.body?JSON.parse(init.body):undefined},init.signal);
      const runtime=response.runtime ?? {status:response.status,body:{error:{message:response.error}}};
      return runtime.status===204?new Response(null,{status:204}):Response.json(runtime.body,{status:runtime.status});
    }
    if(url==='/api/chat/pi' && method==='POST'){
      const value=JSON.parse(init.body);
      const messages=value.messages?.map(({id,role,content,parts,metadata})=>({
        id,role,content,parts:(Array.isArray(parts)?parts:[]).filter(part=>part.type==='text').map(({type,text})=>({type,text})),
        metadata:{agentId:metadata?.agentId},
      }));
      const config=Object.fromEntries(['sessionType','discussionTopic','discussionPrompt','triggerAgentId']
        .flatMap(key=>typeof value.config?.[key]==='string'?[[key,value.config[key]]]:[]));
      const replacement=discussionReplacements.get(init.signal);
      discussionReplacements.delete(init.signal);
      if(replacement && (stageLifetime.signal.aborted || replacement.epoch!==sceneEpoch))
        throw new DOMException('Aborted','AbortError');
      // Stage pauses on input, then clears the media source on submission.
      // Keep the last reported pause on this clip through all follow-up turns.
      const clip=clips.get(currentAudio?.id);
      if(clip && clip.sceneId===sceneId && currentAudio.audio.paused &&
        currentAudio.time>0 && currentAudio.time<clip.duration && !init.signal?.aborted)
        currentAudio.interrupted=true;
      const state=value.directorState;
      const directorState=state && {turnCount:state.turnCount,agentResponses:state.agentResponses?.map(
        ({agentId,contentPreview,actionCount})=>({agentId,contentPreview,actionCount}))};
      const response=await call('discussion',{sceneId,messages,config,directorState,replaces:replacement?.id},init.signal);
      return response instanceof Response ? response : Response.json({error:response.error},{status:response.status});
    }
    const projectUrl=new URL(url,hostOrigin);
    if(projectUrl.pathname==='/api/pbl/v3' || /^\/api\/pbl\/v3\/(?:events|workspace|report)$/.test(projectUrl.pathname)){
      const endpoint=projectUrl.pathname.split('/')[4] || 'study';
      const response=await call('project',{sceneId,endpoint,method,params:Object.fromEntries(projectUrl.searchParams),
        payload:init.body?JSON.parse(init.body):undefined},init.signal);
      return response instanceof Response ? response :
        Response.json(response.ok?response:{error:response.error},{status:response.status});
    }
    if(url==='/api/pbl/v2/task/update' && method==='POST' && window.mentoryUpdatePblTask)
      return window.mentoryUpdatePblTask(new Request(hostOrigin+url,init));
    const projectAction=/^\/api\/pbl\/v2\/(instructor|open-task|simulator|evaluate)$/.exec(url)?.[1];
    if(projectAction && method==='POST'){
      const value=JSON.parse(init.body);
      const milestone=value.project?.milestones?.find(item=>item.status==='active');
      const task=milestone?.microtasks?.find(item=>item.status==='in_progress') ??
        milestone?.microtasks?.find(item=>item.status==='todo');
      const evaluating=projectAction==='evaluate';
      const response=await call('project-discussion',{sceneId,projectAction,
        taskId:evaluating?value.microtaskId:task?.id,milestoneId:evaluating?value.milestoneId:milestone?.id,
        ...(evaluating && {kind:value.kind,submissions:value.project?.submissions?.map(item=>({
          milestoneId:item.milestoneId,microtaskId:item.microtaskId,content:item.content,
        }))}),
        messages:evaluating?[]:[{role:'user',content:value.userMessage || '请根据项目要求引导我开始当前任务。'}]},init.signal);
      if(!response.ok)return Response.json({error:response.error},{status:response.status});
      const events=response.evaluation?[{type:'project_patch',patch:{kind:'evaluation',evaluation:response.evaluation}}]:
        response.turns.flatMap(turn=>[{type:'token',delta:turn.text},{type:'project_patch',patch:{kind:'message',message:{
          id:turn.messageId,agentId:turn.agentId,roleType:turn.roleType,characterId:turn.characterId,microtaskId:task?.id,
          milestoneId:milestone?.id,content:turn.text,ts:new Date().toISOString(),
        }}}]);
      events.push({type:'done'});
      return new Response(events.map(({type,...event})=>'event: '+type+'\ndata: '+JSON.stringify(event)+'\n\n').join(''),
        {headers:{'Content-Type':'text/event-stream'}});
    }
    if(url==='/api/quiz-grade' && method==='POST'){
      const {questionId,userAnswer}=JSON.parse(init.body);
      const response=await call('grade',{sceneId,questionId,userAnswer},init.signal);
      return Response.json(response.result ?? {error:response.error},{status:response.status});
    }
    return Response.json({error:'此课堂只使用 Mentory 提供的本地服务。'},{status:404});
  }

  function fetchStageBundle(signal){
    signal.throwIfAborted();
    return new Promise(resolve=>{
      const script=document.createElement('script');
      script.src='/vendor/openmaic-stage/stage.js';
      script.nonce=nonce;
      const finish=loaded=>{
        signal.removeEventListener('abort',cancel);
        script.onload=script.onerror=null;
        if(!loaded)script.remove();
        resolve(loaded);
      };
      const cancel=()=>finish(false);
      script.onload=()=>finish(true);
      script.onerror=cancel;
      signal.addEventListener('abort',cancel,{once:true});
      document.head.append(script);
    });
  }

  function convert(classroom,playback){
    const scenes=classroom.scenes.map((scene,page)=>{
      let turn=0;
      const actions=scene.actions.map((action,index)=>{
        if(action.type!=='speech')return action;
        const audio=classroom.audio[action.audioId];
        if(!/^audio\/[\w-]+\.wav$/.test(audio?.path))throw Error('Invalid classroom audio');
        const staticAudio=audio.showcaseUrl;
        if(showcase && !/^\/showcase-data\/media\/[a-f0-9]{64}\.mp3$/.test(staticAudio))throw Error('Invalid showcase audio');
        const url=hostOrigin+(showcase?staticAudio:route[1]+'/'+audio.path+artifact.slice(route[1].length));
        const audioId=scene.id+'/'+action.id;
        const clip={url,page,turn:turn++,index,sceneId:scene.id,clipId:action.id,agentId:action.agentId,
          offset:duration,duration:audio.durationSeconds,
          last:page===classroom.scenes.length-1 && index===scene.actions.findLastIndex(item=>item.type==='speech')};
        clips.set(audioId,clip);
        duration+=clip.duration;
        if(playback?.page===page && playback.turn===clip.turn && (!playback.clipId || playback.clipId===clip.clipId) &&
          Number.isFinite(playback.time) && playback.time>=0 && playback.time<=clip.duration && !playback.completed)
          initialStop={...clip,time:playback.time,audioId};
        return {type:'speech',id:action.id,text:action.text,agentId:action.agentId,audioId,audioUrl:url};
      });
      return {...scene,content:window.mentoryHydrateSceneContent(scene.content),actions};
    });
    return {stage:{...classroom.stage,
      generatedAgentConfigs:classroom.agents},
      scenes,sceneId:initialStop?.sceneId};
  }

  function renderShowcaseDiscussion(rounds = []){
    const dialog=document.createElement('dialog');
    dialog.id='showcase-discussion';
    dialog.setAttribute('aria-labelledby','showcase-discussion-title');
    const header=document.createElement('header');
    const title=document.createElement('h2');
    title.id='showcase-discussion-title';
    title.textContent='历史讨论';
    const close=document.createElement('button');
    close.type='button';
    close.textContent='关闭';
    close.onclick=()=>dialog.close();
    header.append(title,close);
    dialog.append(header);
    if(!rounds.length){
      const empty=document.createElement('p');
      empty.textContent='这个版本没有保存课堂讨论。';
      dialog.append(empty);
    }
    for(const round of rounds){
      const article=document.createElement('article');
      const question=document.createElement('h3');
      question.textContent=round.question;
      article.append(question);
      for(const answer of round.answers){
        const speaker=document.createElement('strong');
        speaker.textContent=answer.speaker;
        const text=document.createElement('p');
        text.textContent=answer.text;
        article.append(speaker,text);
      }
      dialog.append(article);
    }
    document.body.append(dialog);
  }

  document.addEventListener('keydown',event=>{
    if(showcase && ['t','v'].includes(event.key.toLowerCase()) &&
      !event.ctrlKey && !event.metaKey && !event.altKey){
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  },true);

  async function mount({classroom,playback,recording,archivePreview,projectProgress,quizJournal}){
    const {signal}=stageLifetime;
    if(classroom?.formatVersion!==4 || classroom.courseId!==decodeURIComponent(route[2]) ||
      classroom.classroomId!==roomId)throw Error('Classroom identity');
    if(showcase){
      document.body.dataset.showcase='';
      renderShowcaseDiscussion(classroom.showcaseDiscussion);
    }
    bindStorage(archivePreview || recording || showcase?undefined:quizJournal);
    window.fetch=localFetch;
    if(classroom.scenes.some(scene=>scene.content.html?.includes('data-mentory-widget-math="1"')))
      await window.mentoryLoadWidgetMath().catch(()=>{});
    signal.throwIfAborted();
    const data=convert(classroom,playback);
    window.mentoryStage={
      post,recording:recording===true,archivePreview:archivePreview===true,
      getFocus:()=>focused,
      onFocusChange(listener){focusListeners.add(listener);return ()=>focusListeners.delete(listener);},
      startupAudioStatus:()=>startupAudioStatus,
      narrationStatus:()=>narrationFailure?'failed':startupAudioStatus,
      onNarrationStatus(listener){narrationListeners.add(listener);return ()=>narrationListeners.delete(listener);},
      retryNarration(){return narrationFailure?window.mentoryStage.resumeNarration?.():probeStartupAudio();},
      narrationPosition(audio,id){
        if(currentAudio?.audio!==audio || currentAudio.id!==id)return null;
        return audio.readyState && !audio.seeking && Number.isFinite(audio.currentTime) ? audio.currentTime : currentAudio.time;
      },
      failNarration(id,position,owner){
        const clip=clips.get(id);
        if(!clip || clip.sceneId!==sceneId)return;
        if(currentAudio?.id===id){
          cancelAudioEvents?.abort();
          currentAudio=undefined;
        }
        const time=Math.max(0,Math.min(position,clip.duration));
        setTimeline(clip.offset+time);
        reportPosition(clip,time,false);
        narrationFailure=owner;
        notifyNarration();
      },
      hasNarrationFailure:()=>Boolean(narrationFailure),
      clearNarrationFailure(owner){
        if(narrationFailure!==owner)return;
        narrationFailure=undefined;
        notifyNarration();
      },
      widgetDocument(html){
        return html?window.mentoryWrapWidgetDocument(html,recording===true):html;
      },
      preparePlayback(canRestore,from=data.sceneId){
        if(initialStop && !canRestore(data.scenes.find(scene=>scene.id===initialStop.sceneId)?.actions ?? [],0,initialStop.index))
          initialStop=undefined; // Keep the page, but do not skip its native stateful prefix.
        const clip=initialStop ?? [...clips.values()].find(clip=>clip.sceneId===from) ?? clips.values().next().value;
        if(clip && !archivePreview && !recording){
          startupTarget={clip,time:initialStop?.time};
          void probeStartupAudio();
        }
      },
      capturePlayback(id=sceneId){
        if(id!==sceneId)return {sceneId:id,completed:false};
        const completed=Boolean(sceneId && completedPlayback===sceneId);
        if(completed && finishedAudio?.sceneId===id)return {sceneId:id,completed,stop:{...finishedAudio,time:finishedAudio.duration}};
        const {id:audioId,audio,time}=currentAudio??{};
        const clip=clips.get(audioId);
        const stop=clip?.sceneId===id ? {...clip,audioId,
          time:Math.max(0,Math.min(clip.duration,audio.src===clip.url ? window.mentoryStage.narrationPosition(audio,audioId) ?? time : time))} :
          initialStop?.sceneId===id?initialStop:undefined;
        return {sceneId:id,stop,completed};
      },
      restorePlayback({sceneId:id,stop,completed},canRestore){
        clearNarrationPosition();
        initialStop=!completed && stop?.sceneId===id?stop:undefined;
        sceneId=id;
        const sceneClips=[...clips.values()].filter(clip=>clip.sceneId===id);
        if(completed){
          completedPlayback=id;
          finishedAudio=sceneClips.at(-1);
        }else window.mentoryStage.preparePlayback(canRestore,id);
        const cursor=completed?finishedAudio:initialStop?clips.get(initialStop.audioId):sceneClips[0];
        setArchiveCursor(cursor);
        if(cursor)setTimeline(cursor.offset+(completed?cursor.duration:initialStop?.time??0));
      },
      completedScene:id=>completedPlayback===id,
      playbackFinished(id){
        const clip=finishedAudio;
        if(archivePreview || recording || id!==sceneId || completedPlayback===id || clip?.sceneId!==id)return;
        completedPlayback=id;
        reportPosition(clip,clip.duration,true);
        post('classroom-ended');
      },
      narrationEnded(audio,id){
        const clip=clips.get(id);
        if(currentAudio?.audio===audio && currentAudio.id===id && clip?.last && clip.sceneId===sceneId && audio.ended && !audio.error)
          finishedAudio=clip;
      },
      scene(id){
        if(!id)return;
        if(sceneId!==id){
          report(true);
          sceneEpoch++;
          lastDiscussionId=undefined;
          ++pendingHold;
          if(startupTarget && startupTarget.clip.sceneId!==id)cancelStartupAudio();
          if(initialStop && initialStop.sceneId!==id)initialStop=undefined;
          cancelAudioEvents?.abort();
          currentAudio=undefined;
          if(sceneId)for(const request of requests.values())
            if(!['project-progress','quiz-runtime','save'].includes(request.operation))request.abort();
          sceneId=id;
          finishedAudio=completedPlayback=undefined;
          const first=[...clips.values()].find(clip=>clip.sceneId===id);
          setArchiveCursor(initialStop?.sceneId===id?clips.get(initialStop.audioId):first);
          if(initialStop?.sceneId===id)setTimeline(initialStop.offset+initialStop.time);
          else if(first)setTimeline(first.offset);
        }
        post('classroom-page',{sceneId:id});
      },
      resumeActionIndex(scene,nativeIndex,canRestore){
        if(!initialStop || initialStop.sceneId!==scene.id)return nativeIndex ?? 0;
        const actions=scene.actions ?? [];
        const clip=clips.get(initialStop.audioId);
        const index=actions.findIndex(action=>clip && clipForSpeech(scene.id,action)===clip);
        if(index>=0 && (nativeIndex===undefined || nativeIndex===index) && canRestore(actions,0,index))return index;
        // The native cursor chose a different position (or the speech no longer
        // matches this projection). Don't apply these seconds to a later play.
        clearNarrationPosition();
        const first=clipForSpeech(scene.id,actions[nativeIndex ?? 0]) ?? [...clips.values()].find(item=>item.sceneId===scene.id);
        setArchiveCursor(first);
        if(first)setTimeline(first.offset);
        return nativeIndex ?? 0;
      },
      selectNarration(id,action){
        if(id!==sceneId || recording || archivePreview)return;
        const clip=clipForSpeech(id,action);
        clearNarrationPosition();
        setArchiveCursor(clip);
        if(clip){
          setTimeline(clip.offset);
          return {clip,audioId:action.audioId,time:0};
        }
      },
      archiveCursor:()=>archiveCursor,
      onArchiveCursor(listener){archiveListeners.add(listener);return ()=>archiveListeners.delete(listener);},
      timelineDuration:duration,
      timelineTime:()=>timelineTime,
      onTimeline(listener){timelineListeners.add(listener);return ()=>timelineListeners.delete(listener);},
      async seekTimeline(seconds){
        const target=Math.min(Math.max(0,seconds),Math.max(0,duration-.02));
        if(!Number.isFinite(target))return false;
        const selected=[...clips].find(([,clip])=>target<clip.offset+clip.duration);
        if(!selected)return false;
        const [audioId,clip]=selected;
        const time=Math.max(0,target-clip.offset);
        return window.mentoryStage.seekRecordedAction?.({clip,audioId,time});
      },
      ...(recording===true && {async seekRecordingClip(scene,action){
        const audioId=scene+'/'+action;
        const clip=clips.get(audioId);
        if(!clip || !await window.mentoryStage.seekRecordedAction?.({clip,audioId,time:0}))return false;
        setTimeline(clip.offset);
        return true;
      }}),
      async holdTimeline({clip,audioId,time},owns){
        if(startupTarget)cancelStartupAudio();
        const ticket=++pendingHold;
        const audio=new Audio();
        audio.preload='metadata';
        try{
          await new Promise((resolve,reject)=>{
            const alarm=setTimeout(()=>reject(Error('课堂语音未就绪')),8000);
            audio.onloadedmetadata=()=>{clearTimeout(alarm);resolve();};
            audio.onerror=()=>{clearTimeout(alarm);reject(Error('课堂语音未就绪'));};
            audio.src=clip.url;
          });
          if(ticket!==pendingHold || sceneId!==clip.sceneId || !owns())return false;
          finishedAudio=completedPlayback=undefined;
          audio.currentTime=Math.min(time,Math.max(0,audio.duration-.02));
          initialStop={...clip,time:audio.currentTime,audioId};
          window.mentoryStage.observeAudio(audio,audioId,true);
          report(true);
          return true;
        }catch{return false;}
      },
      audio:id=>clips.get(id)?.url,
      observeAudio(audio,id,holding=false,position){
        if(startupTarget)cancelStartupAudio();
        const old=document.getElementById('mentory-narration');
        if(old && old!==audio)old.remove();
        audio.id='mentory-narration';
        audio.hidden=true;
        if(!audio.isConnected)document.body.append(audio);
        cancelAudioEvents?.abort();
        cancelAudioEvents=new AbortController();
        const {signal}=cancelAudioEvents;
        const saved=initialStop?.audioId===id?initialStop:undefined;
        const resume=currentAudio?.interrupted && currentAudio.id===id ? currentAudio.time : undefined;
        const time=holding?audio.currentTime:position??saved?.time??resume??0;
        currentAudio={audio,id,time,nextReport:Infinity};
        const clip=clips.get(id);
        if(clip?.sceneId===sceneId)setArchiveCursor(clip);
        if(resume>0 && !holding && !saved && position==null && !recording && !archivePreview){
          audio.addEventListener('playing',()=>{
            if(clip?.sceneId===sceneId && !audio.paused)
              showReturnPoint(data.scenes[clip.page],clip,audio,signal);
          },{signal,once:true});
        }
        audio.addEventListener('playing',()=>{
          if(clip?.sceneId!==sceneId)return;
          finishedAudio=completedPlayback=undefined;
          // Save the first real advance of each resumed clip before throttling
          // periodic writes. The previous pause may be less than five seconds ago.
          currentAudio.nextReport=audio.currentTime+.25;
          post('classroom-started');
        },{signal});
        for(const event of ['pause','seeked','ended','timeupdate']){
          audio.addEventListener(event,()=>report(event!=='timeupdate'),{signal});
        }
        if(!holding){
          // Keep the intended offset in the observed source until media is seekable.
          if(saved)initialStop=undefined;
          if(time>0){
            const seek=()=>{audio.currentTime=time;};
            if(audio.readyState)seek();
            else audio.addEventListener('loadedmetadata',seek,{once:true,signal});
          }
        }
      },
      save:(operationId,nativeDraft)=>call('save',{operationId,nativeDraft},signal),
      record(onStatus){
        if(showcase)return {stop(){},cancel(){}};
        const id=crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-');
        voiceListeners.set(id,onStatus);
        post('stage-voice-command',{id,command:'start'});
        return {
          stop:()=>post('stage-voice-command',{id,command:'stop'}),
          cancel(){voiceListeners.delete(id);post('stage-voice-command',{id,command:'cancel'});},
        };
      },
      prepareDiscussionReplacement(){
        const id=lastDiscussionId;
        const epoch=sceneEpoch;
        return signal=>{
          if(stageLifetime.signal.aborted || epoch!==sceneEpoch)return false;
          discussionReplacements.set(signal,{id,epoch});
          return true;
        };
      },
      assets:(value,signal)=>call('assets',value,signal),
      saveProjectProgress:(sceneId,project)=>call('project-progress',{sceneId,project}),
      async speak(text,agentId,signal){
        const response=await call('speech',{sceneId,text,agentId},signal);
        if(!response.ok)throw Error(response.error);
        return 'data:audio/wav;base64,'+response.base64;
      },
      loaded(){if(!ready){ready=true;post('classroom-ready');}},
    };
    // Only a script resource error is retryable. A loaded bundle runs once.
    if(!await fetchStageBundle(signal) && !await fetchStageBundle(signal))
      throw Error('Could not load /vendor/openmaic-stage/stage.js after two attempts');
    signal.throwIfAborted();
    const sidebarCollapsed=innerWidth<520,sidebarWidth=innerWidth<760?120:154;
    window.mentoryMountStage({...data,editable:editAllowed,projectProgress,settings:{sidebarCollapsed,sidebarWidth,dockHeight:150,ttsMuted:false}});

  }

  addEventListener('message',event=>{
    const data=event.data;
    if(event.source!==parent || event.origin!==hostOrigin || data?.artifact!==artifact || data.instance!==instance)return;
    if(data.type==='stage-response' || data.type?.startsWith('stage-stream-')){
      requests.get(data.id)?.receive(data);
    }else if(data.type==='stage-voice-status'){
      voiceListeners.get(data.id)?.(data.phase,data.value);
      if(['transcript','error','cancelled'].includes(data.phase))voiceListeners.delete(data.id);
    }else if(data.type==='classroom-focus-state'){
      focused=data.focused===true;
      for(const listener of focusListeners)listener();
    }else if(data.type==='classroom-access' && canChangeAccess){
      editAllowed=data.editable===true;
      window.mentoryStage?.setAccess?.(editAllowed);
      if(!editAllowed)for(const request of requests.values())if(request.operation==='assets')request.abort();
    }else if(data.type==='showcase-discussion' && showcase){
      const dialog=document.querySelector('#showcase-discussion');
      if(dialog&&!dialog.open)dialog.showModal();
    }else if(data.type==='classroom-pause'){
      window.mentoryStage?.pause?.();
      report(true);
      if(data.acknowledge)post('classroom-paused');
    }else if(!started && data.type==='classroom-data'){
      started=true;
      showcase=data.showcase===true;
      canChangeAccess=!showcase && !data.recording && !data.archivePreview;
      editAllowed=data.editable===true && canChangeAccess;
      void mount(data).catch(error=>{
        if(stageLifetime.signal.aborted)return;
        console.error('OpenMAIC Stage:',error);
        post('classroom-player-failed');
      });
    }
  });
  addEventListener('keydown',event=>{
    if(event.key==='Escape' && !event.defaultPrevented && !document.querySelector('dialog[open], [role="dialog"]')){
      post('classroom-exit-focus');
    }
  });
  addEventListener('visibilitychange',()=>{if(document.hidden)report(true);});
  addEventListener('pagehide',event=>{
    report(true);
    if(currentAudio)currentAudio.interrupted=false;
    sceneEpoch++;
    lastDiscussionId=undefined;
    if(event.persisted)return;
    stageLifetime.abort();
    cancelStartupAudio();
  });
  post('classroom-bootstrap');
})();
