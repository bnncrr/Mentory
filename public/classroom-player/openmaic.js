'use strict';

(() => {
  const nonce=document.currentScript.nonce;
  const exportData=document.getElementById('classroom-export-data');
  if(window!==parent || !exportData)return;
  const offline=true;
  const post=()=>{};
  function fail(type='classroom-player-failed') {
    const status=document.getElementById('openmaic-status');
    if(status)status.textContent=type==='classroom-audio-error'?'这段课堂语音未能就绪。':'画面和讲稿未能就绪。';
    post(type);
  }
  let resolveAudio;
  let pause, reportPosition;

  async function mount(classroom,playback) {
    if(classroom.scenes.some(scene=>scene.type==='interactive' &&
      (scene.content.html??scene.content.widget?.document)?.includes('data-mentory-widget-math="1"')))
      await window.mentoryLoadWidgetMath().catch(()=>{});
    if(classroom?.formatVersion!==4)throw Error('Classroom identity');
    const {manifest,media,clips}=convert(classroom);
    const savedPage=Number.isSafeInteger(playback?.page) && clips[playback.page];
    const saved=Number.isSafeInteger(playback?.turn) && savedPage?.[playback.turn];
    const valid=Boolean(saved && Number.isFinite(playback.time) && playback.time>=0 && playback.time<=saved.duration &&
      (playback.sceneId===undefined || playback.sceneId===saved.sceneId) &&
      (playback.clipId===undefined || playback.clipId===saved.clipId));
    const completed=valid && playback.completed===true && playback.page===clips.length-1 &&
      playback.turn===savedPage.length-1 && playback.time===saved.duration;
    const initialPage=valid?playback.page:0;
    const restore=valid && !completed ? {
      page:initialPage,actionIndex:saved.actionIndex,clipId:saved.clipId,audioRef:saved.audioRef,
      seconds:playback.time,atEnd:playback.time===saved.duration,
    } : undefined;
    writeData('openmaic-classroom',manifest);
    writeData('openmaic-media',media);

    let page, current, audio, pendingOffset, lastReport=0;
    let lastPosition=valid ? {
      page:initialPage,turn:saved.turn,time:playback.time,sceneId:saved.sceneId,clipId:saved.clipId,completed,
    } : undefined;
    const quizzes=new Map(), projectChecks=new Map();
    const roster=offline ? document.createElement('details') : undefined;
    if(roster){
      roster.className='offline-roster';
      const heading=document.createElement('summary');
      heading.textContent='课堂成员';
      const people=document.createElement('ul');
      for(const agent of manifest.agents){
        const item=document.createElement('li');
        item.textContent=agent.name+' · '+window.mentoryClassroomRoleLabel(agent.role);
        people.append(item);
      }
      roster.append(heading,people);
    }
    const seek=document.getElementById('classroom-seek');
    const audioNotice=offline ? document.getElementById('openmaic-audio-status') : null;
    const completionNotice=offline ? document.getElementById('openmaic-completion') : null;
    const timeline=offline ? clips.flat() : undefined;
    const end=timeline?.at(-1);
    const total=end ? end.offset+end.duration : 0;
    if(timeline)seek.closest('label').firstChild.textContent='课堂进度 ';
    let seekTimeline;
    let draggingSeek=false;
    let archiveComplete=false;
    function markCompletion(finished){
      if(!completionNotice)return;
      archiveComplete=finished;
      completionNotice.hidden=!finished;
    }
    function syncSeek(){
      const time=current && readTime(current);
      if(timeline){
        seek.disabled=!seekTimeline;
        seek.max=total;
        if(!draggingSeek)seek.value=archiveComplete ? total : current ? current.offset+(time ?? pendingOffset ?? 0) :
          (clips[page]?.[0].offset ?? 0);
        return;
      }
      seek.disabled=!(current && audio?.readyState>=1 && audio.currentSrc===media[current.audioRef]?.src);
      seek.max=current?.duration ?? 1;
      if(!draggingSeek && Number.isFinite(time))seek.value=time;
    }
    seek.addEventListener('pointerdown',()=>{draggingSeek=true;});
    function endSeek(event){
      if(!draggingSeek)return;
      draggingSeek=false;
      if(!timeline || event.type==='pointercancel')syncSeek();
    }
    window.addEventListener('pointerup',endSeek);
    window.addEventListener('pointercancel',endSeek);
    seek.addEventListener('input',()=>{
      if(!offline && !seek.disabled && current && audio?.currentSrc===media[current.audioRef]?.src)
        audio.currentTime=Math.min(Number(seek.value),current.duration);
    });
    if(timeline)seek.addEventListener('change',()=>{
      const time=Number(seek.value);
      const clip=timeline.find(item=>time<item.offset+item.duration) ?? end;
      if(!clip || !seekTimeline)return;
      const seconds=Math.max(0,Math.min(time-clip.offset,clip.duration));
      markCompletion(false);
      seekTimeline({page:clip.page,actionIndex:clip.actionIndex,clipId:clip.clipId,audioRef:clip.audioRef,
        seconds,atEnd:seconds===clip.duration});
    });

    let mode='idle', activeId=null, ready=false, restoring=Boolean(restore);
    const position=(clip,time,completed=false)=>{
      const prev=lastPosition;
      if(prev?.page===page && prev.turn===clip.turn && prev.time===time && prev.completed===completed)return;
      lastPosition={page,turn:clip.turn,time,sceneId:clip.sceneId,clipId:clip.clipId,completed};
      lastReport=Date.now();
      post('classroom-progress',lastPosition);
    };
    const readTime=clip=>{
      if(!audio || audio.error || audioNotice?.hidden===false || audio.readyState<1 || audio.seeking ||
        audio.currentSrc!==media[clip.audioRef]?.src)return;
      const time=Math.min(clip.duration,Math.max(0,audio.currentTime));
      if(pendingOffset!==undefined){
        if(Math.abs(time-pendingOffset)>.12)return;
        pendingOffset=undefined;
      }
      return time;
    };
    reportPosition=(force=false)=>{
      if(!current || !force && Date.now()-lastReport<1000)return;
      const time=readTime(current);
      if(Number.isFinite(time))position(current,time);
    };
    const showDialogue=()=>{
      const scene=manifest.scenes[page];
      if(!scene)return;
      const speech=scene.actions.find(action=>action.id===activeId && action.type==='speech');
      const time=speech && current?.clipId===speech.id ? readTime(current) : undefined;
      post('classroom-dialogue',{sceneId:scene.id,page,mode,clipId:speech?.id ?? null,agentIndex:speech?.agentIndex,
        caption:speech?.text ?? '',time:Number.isFinite(time)?time:0,
        waiting:scene.type==='quiz' && !quizzes.get(page)?.submitted && mode!=='playing' && !speech});
    };
    window.mentoryOpenMaicHost={
      ...(!offline && {initialPage}),restore,completed,
      ...(offline && {quizPracticeControls:{choice:'揭晓答案',shortAnswer:'参考要点',check:'检查本题',submit:'提交测验',
        feedback:{empty:'请选择答案。',correct:'回答正确。',incorrect:'答案暂不正确。'}}}),
      ...(audioNotice && {narrationStatus(failedAt){
        audioNotice.hidden=failedAt===undefined;
        if(failedAt!==undefined)pendingOffset=failedAt;
        syncSeek();
      }}),
      bindTimelineSeek(seek){
        seekTimeline=seek;
        syncSeek();
        return ()=>{seekTimeline=undefined;};
      },
      observeAudio(node){
        audio=node;
        audio.hidden=true;
        if(!offline)audio.addEventListener('error',()=>{if(audio.error && current)fail('classroom-audio-error');});
        document.body.append(audio);
        for(const type of ['loadedmetadata','timeupdate','seeked','pause','ended','playing']){
          audio.addEventListener(type,()=>{
            if(type==='ended' && audio.currentSrc===media[current?.audioRef]?.src && audio.ended)
              position(current,current.duration);
            else if(type!=='pause' || mode==='paused')reportPosition(type!=='timeupdate');
            syncSeek();
            if(activeId)showDialogue();
          });
        }
      },
      sceneShown(index,hold){
        pause=hold;
        const changed=page!==undefined && page!==index;
        if(page===index)return;
        markCompletion(false);
        page=index;
        current=undefined;
        pendingOffset=undefined;
        activeId=null;
        syncSeek();
        const scene=manifest.scenes[index];
        const canvas=scene.content.canvas;
        const root=document.documentElement;
        root.toggleAttribute('data-scroll-slide',canvas?.layoutScrollable===true);
        if(canvas?.layoutScrollable)root.style.setProperty('--scroll-slide-ratio',canvas.viewportRatio);
        else root.style.removeProperty('--scroll-slide-ratio');
        const stage=document.querySelector('[data-testid=scene]');
        if(stage)stage.scrollTop=0;
        post('classroom-page',{sceneId:scene.id});
        if(changed){
          post('classroom-started');
          position(clips[page][0],0);
        }
      },
      speech(actionId,ref,offset){
        current=clips[page]?.find(clip=>clip.clipId===actionId && clip.audioRef===ref);
        if(current)markCompletion(false);
        pendingOffset=offset;
        if(current && !restoring && offset===undefined)position(current,0);
        restoring=false;
      },
      playback(index,nextMode,clipId){
        if(page!==index)return;
        if(nextMode==='playing' && mode!=='playing')post('classroom-started');
        mode=nextMode;
        activeId=clipId;
        if(mode==='paused'){
          reportPosition(true);
        }
        showDialogue();
        if(!ready){
          ready=true;
          const fallback=document.querySelector('.openmaic-fallback');
          if(fallback)fallback.hidden=true;
          const seekLabel=seek.closest('label');
          document.querySelector('#openmaic-player [data-testid=counter]')?.before(seekLabel);
          if(audioNotice)document.querySelector('#openmaic-player header')?.after(audioNotice,completionNotice);
          if(roster)document.querySelector('#openmaic-player header > button')?.before(roster);
          seekLabel.hidden=false;
          post('classroom-ready');
        }
        syncSeek();
      },
      quizState:index=>quizzes.get(index),
      quiz(index,state){
        quizzes.set(index,state);
        if(ready && page===index)showDialogue();
      },
      projectChecks(index){
        if(!projectChecks.has(index))projectChecks.set(index,new Set());
        return projectChecks.get(index);
      },
      caption(index,id,text){
        const speech=manifest.scenes[index]?.actions.find(action=>action.id===id);
        const agent=manifest.agents[speech?.agentIndex];
        return agent && text ? agent.name+'：'+text : text;
      },
      complete(){
        const clip=clips[page].at(-1);
        if(clip)position(clip,clip.duration,true);
        current=undefined;
        if(offline){
          markCompletion(true);
          syncSeek();
        }
        post('classroom-ended');
      },
      fail:()=>fail(),
    };
    document.addEventListener('visibilitychange',()=>{if(document.hidden)reportPosition(true);});
    if(offline){
      const runtime=document.createElement('script');
      runtime.nonce=nonce;
      runtime.textContent=JSON.parse(document.getElementById('standalone-runtime').textContent);
      document.head.append(runtime);
    }else await loadAsset(assets+'player.min.js');
  }

  if(offline){
    try {
      const {manifest,audio}=JSON.parse(exportData.textContent);
      resolveAudio=pathname=>audio ? audio[pathname] : new URL(pathname,location.href).href;
      void mount(manifest).catch(()=>fail());
    }catch{fail();}
  }

  function writeData(id,value) {
    document.getElementById(id).textContent=JSON.stringify(value);
  }

  function convert(classroom) {
    const media=Object.create(null), mediaIndex=Object.create(null);
    const agents=classroom.agents.map(({id,name,role,persona},priority)=>({id,name,role,priority,persona:persona??'',avatar:'',color:''}));
    const agentIndices=new Map(agents.map((agent,index)=>[agent.id,index]));
    const clips=[];
    let offset=0;
    const scenes=classroom.scenes.map((scene,order)=>{
      const sceneClips=[];
      const actions=scene.actions.map((action,actionIndex)=>{
        if(action.type!=='speech'){
          if(action.type.startsWith('wb_'))return null;
          if(!['spotlight','laser','discussion','widget_highlight','widget_setState','widget_annotation','widget_reveal'].includes(action.type))
            throw Error('Unsupported classroom action');
          return {...action};
        }
        const audio=classroom.audio[action.audioId], agentIndex=agentIndices.get(action.agentId);
        if(!/^audio\/[\w-]{1,100}\.wav$/.test(audio?.path) || !Number.isFinite(audio.durationSeconds) ||
            audio.durationSeconds<=0 || agentIndex===undefined)throw Error('Invalid narration');
        const audioRef=audio.path;
        media[audioRef]={src:resolveAudio(audioRef),mimeType:'audio/wav'};
        mediaIndex[audioRef]={type:'audio',sourceRef:action.audioId,format:'wav',mimeType:'audio/wav',duration:audio.durationSeconds};
        sceneClips.push({actionIndex:scene.actions.slice(0,actionIndex).filter(item=>!item.type.startsWith('wb_')).length,turn:sceneClips.length,
          page:order,sceneId:scene.id,clipId:action.id,audioRef,offset,duration:audio.durationSeconds});
        offset+=audio.durationSeconds;
        return {id:action.id,type:'speech',text:action.text,agentIndex,audioRef};
      });
      if(!sceneClips.length)throw Error('Missing classroom narration');
      clips.push(sceneClips);
      let content=window.mentoryHydrateSceneContent(scene.content);
      if(scene.type==='interactive')
        content={...content,html:window.mentoryClassroomWidgetDocument({document:content.html})};
      if(scene.type==='pbl' && content.projectV2 && !content.mentoryProject)
        content={...content,mentoryProject:{resources:[],deliverable:''}};
      return {id:scene.id,type:scene.type,title:scene.title,order,actions:actions.filter(Boolean),content};
    });
    if(!scenes.length)throw Error('Missing classroom scenes');
    return {manifest:{formatVersion:1,exportedAt:new Date(0).toISOString(),appVersion:'1.5.0-rc.3',
      stage:classroom.stage,agents,scenes,mediaIndex},media,clips};
  }

})();
