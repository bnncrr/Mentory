'use strict';

(() => {
  const nonce=document.currentScript?.nonce;
  let mathLoading;
  const widgetMessages={widget_highlight:'HIGHLIGHT_ELEMENT',widget_setState:'SET_WIDGET_STATE',
    widget_annotation:'ANNOTATE_ELEMENT',widget_reveal:'REVEAL_ELEMENT'};
  const select = selector => document.querySelector(selector);
  const roles={teacher:'主讲老师',assistant:'助教',student:'同学',companion:'同伴',guest:'嘉宾'};
  window.mentoryClassroomRoleLabel=role=>roles[role]??'';
  const brandPalette = new Map([
    ['#eef5f6', '#f7f7fb'], ['#f6f8fc', '#f7f7fb'], ['#202d40', '#20273a'],
    ['#142f45', '#20273a'], ['#00685f', '#4f5bc9'], ['#27519b', '#4f5bc9'],
    ['#3565b4', '#4f5bc9'], ['#cfd8e8', '#e2e4ec'], ['#d7deeb', '#e2e4ec'],
    ['#e6eefc', '#eef0ff'], ['#455674', '#5d6478'],
    ['#1a1a2e', '#20273a'], ['#2d2d44', '#20273a'], ['#4a4a6a', '#5d6478'],
    ['#3a86ff', '#4f5bc9'], ['#3b82f6', '#4f5bc9'], ['#2563eb', '#4f5bc9'],
    ['#0f766e', '#4f5bc9'], ['#0d9488', '#4f5bc9'],
  ['#333333', '#20273a'], ['#444444', '#20273a'], ['#555555', '#5d6478'],
  ['#888888', '#5d6478'], ['#111111', '#20273a'], ['#222222', '#20273a'], ['#666666', '#5d6478'], ['#999999', '#5d6478'],
  ]);
  const brandColor = value => brandPalette.get(String(value ?? '').toLowerCase()) || value;
  const brandHtml = value => String(value ?? '').replace(/#(?:eef5f6|f6f8fc|202d40|142f45|00685f|27519b|3565b4|cfd8e8|d7deeb|e6eefc|455674|1a1a2e|2d2d44|4a4a6a|3a86ff|3b82f6|2563eb|0f766e|0d9488|333333|444444|555555|888888|111111|222222|666666|999999)\b/gi,
    match => brandPalette.get(match.toLowerCase()) || match);
  const status = select('#status');
  const offline=select('#classroom-data');
  if(offline) {
    try {
      const {manifest,audio}=JSON.parse(offline.textContent);
      if (!Array.isArray(manifest?.scenes))throw Error();
      document.title=manifest.title;
      mount(manifest,{resolveAudio:path=>audio ? audio[path] : new URL(path,location.href).href});
    }catch (error) {
      console.error('offline classroom failed',error);
      status.textContent='离线课堂暂时无法打开。';
    }
  } else {
    window.mountMentoryClassroom=mount;
    window.mentoryClassroomWidgetDocument=widgetDocument;
    window.mentoryWrapWidgetDocument=wrapWidgetDocument;
    window.mentoryLoadWidgetMath=loadWidgetMath;
  }

  function mount(classroom,{playback,resolveAudio,post=()=>{}}) {
    const main = select('main'), audio = select('audio'), screen = select('#screen'), slide = select('#slide');
    const slideScroll=element('div');
    slideScroll.className='slide-scroll';
    const playButton = select('#toggle'), previous = select('#previous'), next = select('#next'), replay=select('#replay');
    const progress = select('#progress'), time = select('#time'), caption = select('#caption'), error = select('#error');

    const speakers = new Map(classroom.agents.map(agent=>{
      const item = document.createElement('li');
      const role = document.createElement('small');
      item.dataset.role = agent.role;
      item.append(document.createTextNode(agent.name),role);
      role.textContent = window.mentoryClassroomRoleLabel(agent.role);
      select('#speakers').append(item);
      return [agent.id,item];
    }));
    let total = 0;
    const pageOffsets=[];
    const localScenes=new Map();
    const playlist = classroom.scenes.map(scene=>{
      pageOffsets.push(total);
      let effects = [];
      let speechIndex=0;
      return (scene.actions ?? []).flatMap(action=>{
        if (action.type!=='speech') {
          effects.push(action);
          return [];
        }
        const turn=speechIndex++;
        const {path,durationSeconds} = classroom.audio?.[action.audioId] ?? {};
        if (!/^audio\/[\w-]{1,100}\.wav$/.test(path) || !Number.isFinite(durationSeconds) || durationSeconds<=0)return [];
        const src=resolveAudio(path);
        if (!src)return [];
        const clip = {...action,effects,turn,offset:total,durationSeconds,src};
        total += durationSeconds;
        effects = [];
        return [clip];
      });
    });
    let page=0, turn=0, position=0, active=false, complete=false, token=0;
    let mediaReady=false, restoring=false, touched=false, opened=false, userSeeking=false, lastReport=0;
    const ready=()=>{if(!opened){opened=true;post('classroom-ready');}};
    const savedIndex=Number.isSafeInteger(playback?.page) && Number.isSafeInteger(playback.turn)
      ? playlist[playback.page]?.findIndex(item=>item.turn===playback.turn) : -1;
    const allClips=playlist.flat();
    const saved=playlist[playback?.page]?.[savedIndex];
    if (saved && Number.isFinite(playback.time) && playback.time>=0 && playback.time<=saved.durationSeconds &&
        (playback.sceneId===undefined || playback.sceneId===classroom.scenes[playback.page].id) &&
        (playback.clipId===undefined || playback.clipId===saved.id)) {
      ({page,time:position}=playback);
      turn=savedIndex;
      complete=playback.completed===true && page===playlist.length-1 && turn===playlist[page].length-1;
      if (complete)position=saved.durationSeconds;
    }
    const clip = () => playlist[page][turn];
    const fmt = seconds => Math.floor(seconds/60)+':'+String(Math.floor(seconds%60)).padStart(2,'0');
    const fit = () => {
      const canvas=classroom.scenes[page].content.canvas;
      if(!canvas)return;
      const canvasHeight=canvas.viewportSize*canvas.viewportRatio;
      const widthScale=screen.clientWidth/canvas.viewportSize;
      const scale=canvas.layoutScrollable ? widthScale : Math.min(widthScale,screen.clientHeight/canvasHeight);
      slide.style.transform='scale('+scale+')';
      slide.style.left=(screen.clientWidth-canvas.viewportSize*scale)/2+'px';
      slide.style.top=canvas.layoutScrollable?'0px':(screen.clientHeight-canvasHeight*scale)/2+'px';
      if(canvas.layoutScrollable)slideScroll.style.height=canvasHeight*scale+'px';
    };
    const setError = message => {error.textContent = message;error.hidden = !message;};
    function report() {
      const current=clip();
      if (!touched || !current) return;
      lastReport=Date.now();
      post('classroom-progress',{page,turn:current.turn,time:position,sceneId:classroom.scenes[page].id,clipId:current.id,completed:complete});
    }

    function showPage() {
      const scene = classroom.scenes[page];
      const expanded=scene.content.canvas?.layoutScrollable===true;
      screen.toggleAttribute('data-scroll-slide',expanded);
      if(expanded && slide.parentElement!==slideScroll){
        slideScroll.append(slide);
        screen.append(slideScroll);
      }else if(!expanded && slide.parentElement===slideScroll){
        screen.append(slide);
        slideScroll.remove();
      }
      renderScene(scene,screen,slide,localScenes);
      screen.scrollTop=0;
      select('#page').textContent = (page+1)+' / '+playlist.length;
      previous.disabled = page===0;
      next.disabled = page===playlist.length-1;
      fit();
      post('classroom-page',{sceneId:scene.id});
    }

    function showTime() {
      const seconds = complete ? total : Math.min(total,(clip()?.offset ?? pageOffsets[page])+position);
      progress.value = seconds;
      progress.setAttribute('aria-valuetext',fmt(seconds)+' / '+fmt(total));
      time.textContent = fmt(seconds)+' / '+fmt(total);
    }

    function showClip() {
      const current = clip();
      playButton.disabled=!current;
      replay.disabled=!current;
      playButton.textContent = active?'暂停':'播放';
      caption.textContent = complete?'视频课堂已播放完毕':current?.text ?? '这个场景没有讲解音频。';
      for (const [id,item] of speakers) item.setAttribute('aria-current',String(!complete&&id===current?.params.agentId));
      for (const element of slide.children) {
        for (const type of ['spotlight','laser'])
          element.classList.toggle(type,!complete&&Boolean(current?.effects.some(effect=>effect.type===type&&effect.elementId===element.dataset.element)));
      }
      const widget=active && slide.querySelector('iframe[data-classroom-widget]');
      if(widget && current && widget.dataset.clip!==current.id){
        const messages=current.effects.flatMap(({type,target,state,content})=>Object.hasOwn(widgetMessages,type)?
          [{type:widgetMessages[type],target,state,content}]:[]);
        const send=()=>{
          if(clip()?.id!==current.id || !active || !widget.isConnected || widget.dataset.clip===current.id)return;
          widget.dataset.clip=current.id;
          for(const message of messages)widget.contentWindow.postMessage(message,'*');
        };
        if(widget.dataset.ready)send();
        else if(!widget.dataset.pending){
          widget.dataset.pending='1';
          widget.addEventListener('classroom-widget-ready',()=>{delete widget.dataset.pending;showClip();},{once:true});
        }
      }
      showTime();
    }

    function halt() {
      token++;
      audio.pause();
      syncPosition();
      active = false;
      showClip();
      report();
    }

    function start() {
      const current = clip();
      if (!current) return;
      if (position===current.durationSeconds) {
        advance();
        return;
      }
      if (audio.error) loadClip();
      const request = ++token;
      active = true;
      post('classroom-started');
      showClip();
      setError('');
      audio.play().catch(()=>{
        if (token!==request) return;
        playbackError();
      });
    }

    const currentMedia = () => Boolean(clip() && audio.currentSrc===clip().src);
    function syncPosition() {
      if (mediaReady && currentMedia() && !audio.error && !audio.seeking && Number.isFinite(audio.currentTime)){
        const seconds=Math.min(clip().durationSeconds,Math.max(0,audio.currentTime));
        if(active && seconds!==position)touched=true;
        position=seconds;
      }
    }
    function loadClip() {
      mediaReady=restoring=false;
      if(clip())audio.src=clip().src;
      else audio.removeAttribute('src');
      audio.load();
    }
    function playbackError() {
      token++;
      audio.pause();
      active=false;
      if(audio.error)mediaReady=restoring=false;
      showClip();
      setError('这段音频暂时无法播放。');
      post('classroom-audio-error');
    }

    function jump(nextPage,nextTurn,play) {
      token++;
      audio.pause();
      post('classroom-started');
      const pageChanged = page!==nextPage;
      page = nextPage;
      turn = nextTurn;
      position = 0;
      active = complete = false;
      touched=true;
      setError('');
      if (pageChanged) showPage();
      loadClip();
      showClip();
      report();
      if (play) start();
    }

    function advance() {
      if (turn+1<playlist[page].length) jump(page,turn+1,true);
      else if (page+1<playlist.length) jump(page+1,0,true);
      else {
        active=false;
        complete=touched=true;
        position=clip().durationSeconds;
        post('classroom-ended');
        report();
        showClip();
      }
    }

    audio.preload='metadata';
    audio.addEventListener('loadedmetadata',()=>{
      if(!currentMedia())return;
      if(position>0){
        const seek=Math.min(position,audio.duration);
        restoring=audio.currentTime!==seek;
        if(restoring)audio.currentTime=seek;
      }
      mediaReady=!restoring;
      if(mediaReady)ready();
    });
    audio.addEventListener('seeked',()=>{
      if(!currentMedia() || audio.seeking || audio.error)return;
      if(restoring){
        restoring=false;
        mediaReady=true;
      }
      syncPosition();
      showTime();
      ready();
      if(userSeeking){userSeeking=false;report();}
    });
    audio.addEventListener('timeupdate',()=>{
      if(!mediaReady || !active || audio.seeking || !currentMedia())return;
      syncPosition();
      touched=true;
      showTime();
      if(Date.now()-lastReport>=1000)report();
    });
    audio.addEventListener('error',()=>{if(audio.error)playbackError();});
    audio.addEventListener('ended',()=>{
      if (!active || !mediaReady || !currentMedia() || !audio.ended) return;
      advance();
    });
    document.addEventListener('visibilitychange',()=>{
      if(document.hidden){syncPosition();report();}
    });
    progress.addEventListener('input',()=>{
      const target=Number(progress.value);
      const nextClip=allClips.find(item=>target<item.offset+item.durationSeconds) ?? allClips.at(-1);
      if(!nextClip)return;
      const nextPage=playlist.findIndex(clips=>clips.includes(nextClip));
      const continued=active;
      if(nextClip!==clip())jump(nextPage,playlist[nextPage].indexOf(nextClip),false);
      complete=false;
      touched=true;
      position=Math.min(nextClip.durationSeconds,Math.max(0,target-nextClip.offset));
      if(mediaReady && currentMedia() && audio.currentTime!==position){
        userSeeking=true;
        audio.currentTime=position;
      }
      if(continued && !active && position<nextClip.durationSeconds)start();
      if(continued && position===nextClip.durationSeconds)halt();
      showClip();
      report();
    });
    previous.onclick = () => jump(page-1,0,false);
    next.onclick = () => jump(page+1,0,false);
    replay.onclick = () => jump(page,0,true);
    playButton.onclick = () => {
      if (active) halt();
      else if (complete) jump(page,0,true);
      else start();
    };
    select('h1').textContent = classroom.title;
    progress.max = total || 1;
    (status.closest('.player-fallback') ?? status).hidden = true;
    main.hidden = false;
    showPage();
    showClip();
    if(clip())post('classroom-audio-loading');else ready();
    loadClip();
    new ResizeObserver(fit).observe(screen);
    return halt;
  }

  function element(tag,text) {
    const node=document.createElement(tag);
    if(text!==undefined)node.textContent=text;
    return node;
  }

  function renderScene(scene,screen,stage,localScenes) {
    screen.setAttribute('aria-label',scene.title);
    screen.dataset.sceneType=scene.type;
    const canvas=scene.type==='slide' && scene.content.canvas;
    screen.style.aspectRatio=canvas?'1 / '+canvas.viewportRatio:'';
    stage.removeAttribute('style');
    if(canvas) {
      stage.style.width=canvas.viewportSize+'px';
      stage.style.height=canvas.viewportSize*canvas.viewportRatio+'px';
      stage.style.backgroundColor=brandColor(canvas.background.color);
      stage.replaceChildren(...canvas.elements.map(renderElement));
    }else if(scene.type==='interactive') {
      stage.replaceChildren(renderWidget(scene.content.widget));
    }else{
      if(!localScenes.has(scene.id)) {
        const view=scene.type==='quiz'?renderQuiz(scene.content.questions):
          scene.type==='pbl'?(scene.content.projectV3?element('p','在 Mentory 中打开此项目的工作区。'):renderProject(scene.content.project)):element('p','这个场景暂时无法显示。');
        localScenes.set(scene.id,view);
      }
      stage.replaceChildren(localScenes.get(scene.id));
    }
  }

  function renderQuiz(questions) {
    const section=element('section'), count=element('output');
    const controls=element('nav'), previous=element('button','上一题'), next=element('button','下一题');
    controls.setAttribute('aria-label','测验题目');
    controls.append(previous,count,next);
    const forms=questions.map(question=>{
      const form=element('form'), fields=element('fieldset');
      fields.append(element('legend',question.prompt));
      if(question.type==='short-answer'){
        const label=element('label','写下你的答案'), answer=element('textarea'), reference=element('details');
        answer.rows=3;
        label.append(answer);
        reference.append(element('summary','参考要点'),
          element('p',question.reference || question.explanation || '请在 Mentory 课堂中提交简答。'));
        if(question.reference && question.explanation)reference.append(element('p',question.explanation));
        fields.append(label,reference);
        form.append(fields);
        return form;
      }
      const options=question.options.map(option=>{
        const label=element('label'), input=element('input');
        input.type=question.multiple?'checkbox':'radio';
        input.name='answer';
        label.append(input,element('span',option.text));
        fields.append(label);
        return {option,input};
      });
      const actions=element('div'), submit=element('button','提交答案'), reveal=element('button','揭晓答案');
      const feedback=element('p');
      actions.className='scene-actions';
      submit.type='button';
      reveal.type='button';
      feedback.setAttribute('role','status');
      actions.append(submit,reveal);
      reveal.onclick=()=>{
        const answers=options.filter(({option})=>question.answers.includes(option.id)).map(({option})=>option.text);
        feedback.textContent='正确答案：'+answers.join('、')+(question.explanation?'。'+question.explanation:'');
      };
      submit.onclick=()=>{
        const chosen=options.filter(({input})=>input.checked).map(({option})=>option.id);
        if(!chosen.length)feedback.textContent='请选择答案。';
        else feedback.textContent=chosen.length===question.answers.length && chosen.every(id=>question.answers.includes(id))
          ? '回答正确。'+(question.explanation ?? '') : '答案暂不正确。';
      };
      form.append(fields,actions,feedback);
      return form;
    });
    let index=0;
    function show() {
      for(const [position,form] of forms.entries())form.hidden=position!==index;
      count.textContent=(index+1)+' / '+forms.length;
      previous.disabled=index===0;
      next.disabled=index===forms.length-1;
    }
    previous.onclick=()=>{index--;show();};
    next.onclick=()=>{index++;show();};
    section.append(...forms);
    if(forms.length>1)section.append(controls);
    show();
    return section;
  }

  function renderWidget(widget) {
    const section=element('section');
    section.append(element('h2',widget.title));
    if(!nonce || !widget.html && !widget.js && !widget.document) {
      section.append(widget.data===undefined?element('p','这个教具没有可运行的内容。'):
        element('pre',JSON.stringify(widget.data,null,2)));
      return section;
    }
    const frame=element('iframe');
    frame.title=widget.title;
    frame.setAttribute('sandbox','allow-scripts');
    frame.setAttribute('allow',"camera 'none'; microphone 'none'; geolocation 'none'");
    frame.referrerPolicy='no-referrer';
    frame.style.height=(widget.height ?? 360)+'px';
    frame.dataset.classroomWidget='';
    const setup=()=>{
      frame.addEventListener('load',()=>{
        frame.dataset.ready='1';
        frame.dispatchEvent(new Event('classroom-widget-ready'));
      },{once:true});
      frame.srcdoc=widgetDocument(widget);
    };
    if(widget.document?.includes('data-mentory-widget-math="1"') && !window.mentoryWidgetMathAssets)
      loadWidgetMath().then(setup,setup);
    else setup();
    section.append(frame);
    return section;
  }

  function widgetDocument(widget) {
    if(widget.document)return wrapWidgetDocument(widget.document);
    const template=element('template');
    template.innerHTML=widget.html ?? '';
    for(const script of template.content.querySelectorAll('script'))script.setAttribute('nonce',nonce);
    // The inherited policy requires the nonce. This second policy allows
    // inline scripts only, so a copied nonce cannot authorize an external src.
    const policy="default-src 'none'; script-src 'unsafe-inline'; script-src-attr 'none'; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'";
    const data=JSON.stringify(widget.data ?? null).replaceAll('<','\\u003c');
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="${policy}">
      <meta http-equiv="x-dns-prefetch-control" content="off">
      <style>body{font:16px/1.55 system-ui,sans-serif;color:#20273a;margin:12px;overflow-wrap:anywhere} canvas{max-width:100%}</style>
      <script nonce="${nonce}">for(const name of ['RTCPeerConnection','webkitRTCPeerConnection','RTCIceGatherer','RTCIceTransport','RTCDtlsTransport'])Object.defineProperty(window,name,{value:undefined});
      window.classroomWidgetData=${data};</script></head><body><main id="widget-root">${template.innerHTML}</main>
      ${widget.js ? '<script nonce="'+nonce+'">'+widget.js+'</script>' : ''}</body></html>`;
  }

  function loadWidgetMath(){
    if(window.mentoryWidgetMathAssets)return Promise.resolve();
    return mathLoading ??= new Promise((resolve,reject)=>{
      const script=element('script');
      script.src='/classroom-player/widget-math.js';
      script.nonce=nonce;
      script.onload=resolve;
      script.onerror=reject;
      document.head.append(script);
    }).catch(error=>{mathLoading=undefined;throw error;});
  }

  function wrapWidgetDocument(html,recording=false){
    const doc=new DOMParser().parseFromString(html,'text/html');
    const policy=doc.createElement('meta');
    policy.httpEquiv='Content-Security-Policy';
    policy.content="default-src 'none'; script-src 'unsafe-inline'; script-src-attr 'none'; style-src 'unsafe-inline'; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'";
    const dns=doc.createElement('meta');
    dns.httpEquiv='x-dns-prefetch-control';
    dns.content='off';
    const guard=doc.createElement('script');
    guard.textContent="for(const name of ['RTCPeerConnection','webkitRTCPeerConnection','RTCIceGatherer','RTCIceTransport','RTCDtlsTransport'])Object.defineProperty(window,name,{value:undefined});";
    if(recording)guard.textContent+=`
      window.addEventListener('message',event=>{
        if(event.source!==parent || typeof event.data?.mentoryRecordingPaint!=='string')return;
        const ticket=event.data.mentoryRecordingPaint;
        requestAnimationFrame(()=>requestAnimationFrame(()=>parent.postMessage({mentoryRecordingPainted:ticket},event.origin)));
      });`;
    doc.head.prepend(policy,dns,guard);
    const assets=doc.documentElement.dataset.mentoryWidgetMath==='1' && window.mentoryWidgetMathAssets;
    if(assets){
      const style=doc.createElement('style');
      style.textContent=assets.css;
      const scripts=[assets.script,assets.autoRender,`
        (()=>{
          const safe={trust:false,maxExpand:300,maxSize:12,throwOnError:false};
          for(const name of ['render','renderToString']){
            const run=window.katex[name].bind(window.katex);
            window.katex[name]=name==='render'?(value,node,options)=>run(value,node,{...options,...safe}):
              (value,options)=>run(value,{...options,...safe});
          }
          document.addEventListener('DOMContentLoaded',()=>{
            let timer;
            const watch=new MutationObserver(()=>{clearTimeout(timer);timer=setTimeout(render,60);});
            function render(){
              watch.disconnect();
              try { window.renderMathInElement(document.body,{...safe,delimiters:[
                {left:'\\\\(',right:'\\\\)',display:false},{left:'\\\\[',right:'\\\\]',display:true},
                {left:'$$',right:'$$',display:true},{left:'$',right:'$',display:false},
              ]}); } finally { watch.observe(document.body,{childList:true,subtree:true,characterData:true}); }
            }
            render();
          });
        })();`].map(source=>{
          const script=doc.createElement('script');
          script.textContent=source.replace(/<\/script/gi,'<\\/script');
          return script;
        });
      guard.after(style,...scripts);
    }
    for(const script of doc.querySelectorAll('script:not([src])'))script.setAttribute('nonce',nonce);
    return '<!doctype html>'+doc.documentElement.outerHTML;
  }

  function renderProject(project) {
    const section=element('section');
    section.className='classroom-project';
    section.append(element('h2',project.title),element('p',project.drivingQuestion),element('p',project.brief));
    const roles=element('dl');
    for(const role of project.roles)roles.append(element('dt',role.name),element('dd',role.mission));
    section.append(element('h3','分工'),roles,element('h3','里程碑'));
    const milestones=element('ol');
    for(const milestone of project.milestones) {
      const item=element('li'), checks=element('ul');
      item.append(element('h4',milestone.title),element('p',milestone.deliverable));
      for(const [index,text] of milestone.checklist.entries()) {
        const row=element('li'), label=element('label'), input=element('input');
        input.type='checkbox';
        label.append(input,element('span',text));
        row.append(label);
        const task=milestone.tasks?.[index];
        if(task?.description)row.append(element('p',task.description));
        if(task?.hints?.length)row.append(element('p',task.hints.join(' · ')));
        checks.append(row);
      }
      item.append(checks);
      for(const doc of milestone.documents??[]){
        const details=element('details');
        details.append(element('summary',doc.title),element('pre',doc.content));
        item.append(details);
      }
      milestones.append(item);
    }
    section.append(milestones);
    if(project.resources.length) {
      const resources=element('ul');
      for(const resource of project.resources) {
        const item=element('li',resource.name);
        if(resource.url)item.append(' ',element('code',resource.url));
        resources.append(item);
      }
      section.append(element('h3','资源'),resources);
    }
    if(project.deliverable)section.append(element('h3','最终交付物'),element('p',project.deliverable));
    return section;
  }

  function renderTable(item) {
    const table=element('table'), head=element('thead'), header=element('tr'), body=element('tbody');
    if(item.caption)table.append(element('caption',item.caption));
    if(item.data){
      const columns=element('colgroup');
      for(const width of item.colWidths){
        const column=element('col');
        column.style.width=(width*100)+'%';
        columns.append(column);
      }
      table.append(columns,body);
      const stroke=border=>border?`${border.width}px ${border.style} ${border.color}`:'none';
      for(const [r,row] of item.data.entries()){
        const tr=element('tr');
        tr.style.height=(item.rowHeights?.[r]??item.cellMinHeight)+'px';
        for(const [c,cell] of row.entries()){
          const header=item.theme?.rowHeader && r===0;
          const td=element(header?'th':'td');
          td.colSpan=cell.colspan;
          td.rowSpan=cell.rowspan;
          const style=cell.style??{};
          if(Object.keys(cell.borders??{}).length){
            for(const side of ['top','right','bottom','left'])td.style.setProperty('border-'+side,stroke(cell.borders[side]));
          }else td.style.border=stroke(item.outline);
          const theme=item.theme;
          const highlighted=header || theme?.rowFooter && r===item.data.length-1 ||
            theme?.colHeader && c===0 || theme?.colFooter && c+cell.colspan===item.colWidths.length;
          Object.assign(td.style,{color:style.color||(highlighted?'#ffffff':''),
            backgroundColor:style.backcolor||(highlighted?theme.color:''),fontSize:style.fontsize||'',
            fontFamily:style.fontname||'',textAlign:style.align||'',verticalAlign:cell.vAlign||'',padding:cell.padding||'',
            fontWeight:style.bold?'bold':'',fontStyle:style.em?'italic':'',
            textDecoration:[style.underline?'underline':'',style.strikethrough?'line-through':''].filter(Boolean).join(' ')});
          // Native cell HTML has the same restricted markup as archived slide text.
          td.innerHTML=cell.text;
          tr.append(td);
        }
        body.append(tr);
      }
      return table;
    }
    for(const title of item.headers) {
      const cell=element('th',title);
      cell.scope='col';
      header.append(cell);
    }
    head.append(header);
    for(const row of item.rows) {
      const tr=element('tr');
      tr.append(...row.map(value=>element('td',value)));
      body.append(tr);
    }
    table.append(head,body);
    return table;
  }

  function svgElement(tag,attrs={}){
    const node=document.createElementNS('http://www.w3.org/2000/svg',tag);
    for(const [key,value] of Object.entries(attrs))node.setAttribute(key,value);
    return node;
  }
  function renderChart(item) {
    const svg=svgElement('svg',{viewBox:'0 0 480 240',role:'img','aria-label':item.caption ?? '课堂图表'});
    const description=svgElement('desc');
    description.textContent=item.series.map(series=>series.name+'：'+item.labels.map(
      (label,index)=>label+' '+series.values[index]).join('、')).join('。');
    svg.append(description);
    const colors=['#4f5bc9','#007983','#956429','#7a44a0','#4d7446','#ad4f5b','#5369ab','#626c84'];
    const magnitude=Math.max(Number.MIN_VALUE,...item.series.flatMap(series=>series.values.map(Math.abs)));
    const series=item.series.map(({name,values})=>({name,values:values.map(value=>value/magnitude)}));
    if(item.kind==='pie'){
      const size=Math.min(90,210/series.length), width=480/series.length;
      for(const [s,entry] of series.entries()) {
        const sum=entry.values.reduce((total,value)=>total+value,0);
        const center=width*(s+.5), circumference=2*Math.PI*size;
        let offset=0;
        for(const [index,value] of entry.values.entries()) {
          if(!value || !sum)continue;
          const length=value/sum*circumference;
          svg.append(svgElement('circle',{cx:center,cy:111,r:size,fill:'none',stroke:colors[index%colors.length],
            'stroke-width':size/2,'stroke-dasharray':length+' '+circumference,'stroke-dashoffset':-offset,
            transform:'rotate(-90 '+center+' 111)'}));
          offset+=length;
        }
      }
    }else{
      const values=series.flatMap(entry=>entry.values), min=Math.min(0,...values), max=Math.max(0,...values);
      const y=value=>210-(value-min)/(max-min || 1)*185;
      const zero=y(0), gap=424/item.labels.length;
      svg.append(svgElement('line',{x1:28,x2:452,y1:zero,y2:zero,stroke:'#5d6478'}));
      for(const [s,entry] of series.entries()) {
        const paint=colors[s];
        if(item.kind==='bar') {
          const bar=gap*.82/series.length;
          for(const [index,value] of entry.values.entries())svg.append(svgElement('rect',{
            x:28+index*gap+gap*.09+s*bar,y:Math.min(zero,y(value)),
            width:bar*.9,height:Math.abs(zero-y(value)),fill:paint,
          }));
        }else{
          const points=entry.values.map((value,index)=>[28+(index+.5)*gap,y(value)]);
          svg.append(svgElement('polyline',{points:points.map(point=>point.join(',')).join(' '),fill:'none',stroke:paint,'stroke-width':3}));
          for(const [cx,cy] of points)svg.append(svgElement('circle',{cx,cy,r:3,fill:paint}));
        }
      }
    }
    const figure=element('figure'), labels=element('figcaption');
    labels.textContent=[item.caption,series.map(entry=>entry.name).join(' · '),item.labels.join(' · ')].filter(Boolean).join(' — ');
    figure.append(svg,labels);
    return figure;
  }

  function renderElement(element) {
    const node = document.createElement('div');
    node.className = 'slide-element '+element.type;
    node.dataset.element = element.id;
    for (const property of ['left','top','width','height']) node.style[property] = element[property]+'px';
    node.style.transform = 'rotate('+element.rotate+'deg)';
    node.style.color = brandColor(element.color ?? '');
    if (element.type==='text') {
      // The server projects only allowed HTML tags and typed inline styles.
      node.innerHTML = brandHtml(element.content);
    } else if (element.type==='latex') {
      node.style.textAlign = element.align;
      if (window.katex) window.katex.render(element.latex,node,{trust:false,throwOnError:false,maxExpand:300,maxSize:12});
      else node.textContent = element.latex;
    } else if (element.type==='shape') {
      const svg=svgElement('svg',{viewBox:'0 0 '+element.viewBox.join(' '),preserveAspectRatio:'none'});
      const shape=svgElement('path',{d:element.path,fill:brandColor(element.fill || '#20273A')});
      if(element.stroke!==undefined)shape.setAttribute('stroke',brandColor(element.stroke));
      if(element.strokeWidth!==undefined)shape.setAttribute('stroke-width',element.strokeWidth);
      if(element.dash)shape.setAttribute('stroke-dasharray',element.dash.join(' '));
      svg.append(shape);
      if(element.lineMarkers?.trim())svg.append(svgElement('path',{d:element.lineMarkers,fill:brandColor(element.stroke)}));
      node.append(svg);
    } else if(element.type==='code') {
      const pre=document.createElement('pre'), code=document.createElement('code');
      pre.style.fontSize=(element.fontSize ?? 24)+'px';
      code.dataset.language=element.language;
      code.textContent=element.source;
      pre.append(code);
      node.append(pre);
    } else if(element.type==='table') {
      node.append(renderTable(element));
    } else if(element.type==='chart') {
      node.append(renderChart(element));
    } else if(element.type==='image') {
      const image=document.createElement('img');
      image.alt=element.alt;
      image.src=element.src;
      node.append(image);
    } else {
      node.classList.add('unsupported');
      node.textContent='这个画布元素暂时无法显示。';
    }
    return node;
  }
})();
