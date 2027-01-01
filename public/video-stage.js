import {escapeHtml as esc} from './text-utils.js';
import {showcase} from './showcase-mode.js';
import {workspaceFetch,workspaceKey} from './workspace-context.js';
import {startClassroomVoice} from './voice-input.js';
import {teacherGlyph} from './teacher-avatar.js';
import {supportsNativeClassroomEdits} from './classroom-player/archive-edit.js';

const projectSaves=new Map();
const projectProgressUrl=url=>url.replace('/classroom?','/stage/project-progress?');

addEventListener('message',event=>{
  const data=event.data;
  if(!data?.artifact)return;
  const player=document.querySelector('#video-classroom iframe');
  if(!player || event.origin!==player._messageOrigin || player.dataset.artifact!==data.artifact || event.source!==player.contentWindow ||
     player._instance!==data.instance)return;
  const stageBody=player.closest('#video-classroom');
  if(data.type==='classroom-bootstrap'){player._bootstrap?.();return;}
  if(data.type==='classroom-player-failed'){player._fail('picture');return;}
  if(data.type==='classroom-error'){player._fail('archive');return;}
  if(data.type==='classroom-audio-error'){player._fail('audio');return;}
  if(data.type==='classroom-audio-loading'){player._loadingAudio();return;}
  if(data.type==='classroom-ready'){player._finishLoading();return;}
  if(data.type==='classroom-page' && player._classroom?.scenes.some(scene=>scene.id===data.sceneId))
    player._sceneId=data.sceneId;
  if(data.type==='classroom-progress' && validProgress(player._classroom,data)){
    player._lastPlayback=data;
    player._savePlayback?.(data);
  }
  if(data.type==='classroom-paused')player._finishPause?.();
  if(data.type==='stage-cancel'){player._stageCancel?.(data.id);return;}
  if(data.type==='stage-request' && ['project-progress','quiz-runtime'].includes(data.operation)){
    void player._stageRequest?.(data);
    return;
  }
  if(player.hidden)return;
  if(data.type==='classroom-exit-focus')player._exitFocus?.();
  if(data.type==='classroom-toggle-focus')player._toggleFocus?.();
  if(data.type==='classroom-return-teacher')player._returnToTeacher?.();
  if(data.type==='classroom-return-gallery' && player.dataset.engine==='openmaic-stage')player._returnToGallery?.();
  if(data.type==='stage-voice-command')player._stageVoice?.(data);
  if(data.type==='stage-request')void player._stageRequest?.(data);
  if(data.type==='stage-export' && player.dataset.engine==='openmaic-stage' && ['html','zip','pptx','mp4'].includes(data.format))
    player._export?.(data.format);
  if(data.type==='stage-export-script' && player.dataset.engine==='openmaic-stage' &&
    ['md','docx'].includes(data.format) && data.blob instanceof Blob && data.blob.size<5*1024*1024){
    const mime=data.format==='md'?'text/markdown':'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const url=URL.createObjectURL(new Blob([data.blob],{type:mime}));
    const link=document.createElement('a');
    link.href=url;
    link.download='课堂讲稿.'+data.format;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  if(!['classroom-ended','classroom-started'].includes(data.type))return;
  const ended=stageBody.querySelector('#video-ended');
  if(ended)ended.hidden=data.type!=='classroom-ended';
});

const speeches = scene => scene?.actions?.filter(action=>action.type==='speech') ?? [];

function validProgress(classroom,{page,turn,sceneId,clipId,time,completed}) {
  if(!Number.isSafeInteger(page) || !Number.isSafeInteger(turn))return false;
  const scene=classroom?.scenes?.[page], turns=speeches(scene), clip=turns[turn];
  const duration=classroom?.audio?.[clip?.audioId]?.durationSeconds;
  return clip && scene.id===sceneId && clip.id===clipId && Number.isFinite(time) && time>=0 && time<=duration &&
    typeof completed==='boolean' && (!completed || page===classroom.scenes.length-1 && turn===turns.length-1 && time===duration);
}

const videoDate = new Intl.DateTimeFormat('zh-CN',{dateStyle:'medium'});
const segment = encodeURIComponent;
export const courseAddress = id => '#course/'+segment(id);
export const courseVideosAddress = id => courseAddress(id)+'/videos';
export const videoAddress = ({courseId,id,videoId=id,classroomId=videoId,artifactId,artifactVersion}) =>
  '#video/'+[courseId,classroomId].map(segment).join('/')+
  (artifactId && artifactVersion?'?'+new URLSearchParams({artifactId,artifactVersion}):'');
export const videoEndpoint = (courseId,videoId) => '/api/courses/'+segment(courseId)+'/videos/'+segment(videoId);
const courseButton = (action,label,variant='secondary') => '<button type="button" class="ui-control ui-control--'+variant+'" data-course-action="'+action+'">'+label+'</button>';
export function renderVideoPoster(artifact) {
  const title=artifact.coverTitle || artifact.title || '视频课堂';
  if(artifact.coverUrl)return '<div class="video-poster video-poster--cover">'+
    '<img src="'+esc(artifact.coverUrl)+'" alt="'+esc(title)+'" loading="lazy"></div>';
  const seconds=Math.floor(artifact.durationSeconds);
  const duration=seconds>0 ? Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0') : '';
  const foot=[artifact.slideCount ? artifact.slideCount+' 个场景' : '',
    duration].filter(Boolean).join(' / ');
  return '<div class="video-poster" data-video-poster role="img" aria-label="视频课堂：'+esc(title)+'">'+
    '<span class="video-poster-kicker">视频课堂</span><span class="video-poster-play" aria-hidden="true">▶</span>'+
    (artifact.coverTitle && artifact.coverTitle!==artifact.title ? '<strong class="video-poster-title">'+esc(title)+'</strong>' : '')+
    (foot?'<span class="video-poster-foot">'+esc(foot)+'</span>':'')+'</div>';
}

export function renderVideoCourseHome(root,{course,teachers,dispatch}) {
  const people=teachers.filter(person=>person.courseId===course?.id);
  const rail=people.map(person=>'<li><button type="button" class="person-row ui-row" data-course-teacher="'+esc(person.id)+'">'+
    '<span class="person-avatar" aria-hidden="true">'+teacherGlyph(person)+'</span><span class="person-copy"><strong>'+esc(person.name)+'</strong>'+
    '<small>'+esc(person.description||'课程老师')+'</small></span></button></li>').join('');
  const recent=people.filter(t=>Date.parse(t.lastStudentAt)>0).sort((a,b)=>Date.parse(b.lastStudentAt)-Date.parse(a.lastStudentAt));
  const last=recent[0] && recent[0].lastStudentAt!==recent[1]?.lastStudentAt && !course?.archived ? recent[0] : null;
  const resume=last?courseButton('resume','继续与'+esc(last.name)+'学习','primary'):'';
  root.innerHTML='<section class="course-home"><header class="course-hub-head"><div class="course-hub-id"><h1>'+esc(course?.name??'课程')+'</h1>'+
    (course?.archived?'<p class="course-hub-meta">课程已归档 · 可回看视频</p>':'')+'</div></header>'+
    (course?'<div class="course-home-actions" data-control-region="course-actions">'+resume+'<a class="ui-control ui-control--secondary" href="#files/'+segment(course.id)+'">打开资料库</a>'+courseButton('records','学习记录')+'</div>'+
      '<div class="course-hub-grid"><main class="course-hub-main"><section class="video-library"><div class="section-head"><h2>视频课堂</h2></div><div data-video-list></div></section></main>'+
      '<aside class="course-hub-rail"><section class="rail-block"><div class="section-head"><h2>老师</h2></div>'+
      (rail?'<ul class="person-list">'+rail+'</ul>':'<p class="course-empty">还没有老师。</p>')+'</section></aside></div>':
      '<section class="ui-state" data-control-region="course-empty"><h2>没有可打开的课程</h2>'+courseButton('add-course','添加课程','primary')+'</section>')+'</section>';
  root.querySelector('.course-home').onclick=event=>{
    const teacher=event.target.closest('[data-course-teacher]');
    if(teacher){dispatch('teacher',teacher.dataset.courseTeacher);return;}
    const action=event.target.closest('[data-course-action]')?.dataset.courseAction;
    if(action==='resume'&&last)dispatch('teacher',last.id);
    else if(action)dispatch(action);
  };
  const list=root.querySelector('[data-video-list]');
  return items=>{
    if(list?.isConnected)list.innerHTML=items===null?'<p role="status">正在加载视频课堂…</p>':courseVideos(course,people,items);
  };
}
function courseVideos(course,people,items){
  const rows=(items??[]).map(item=>{
    const teacher=people.find(person=>person.id===item.teacherId)?.name;
    const date=Date.parse(item.firstPublishedAt);
    const detail=[teacher,Number.isFinite(date)?videoDate.format(date):''].filter(Boolean).join(' · ');
    return '<a class="course-video-card" href="'+esc(videoAddress({courseId:course.id,videoId:item.classroomId}))+'">'+
      renderVideoPoster(item)+'<strong>'+esc(item.title||'视频课堂')+'</strong>'+(detail?'<span>'+esc(detail)+'</span>':'')+'</a>';
  }).join('');
  return !items?'<div class="ui-state"><h3>暂时无法读取视频课堂</h3>'+courseButton('retry','重新加载')+'</div>':
    rows?'<div class="course-video-grid">'+rows+'</div>':course.archived?'<p>暂无已发布视频。</p>':'<div class="ui-state"><h3>这门课还没有视频课堂</h3><p>可以在老师的私聊里请老师准备，确认视频计划后开始生成。</p></div>';
}

function renderClassroomPlan(input,action) {
  const {title,goal,outline,sources,durationSeconds}=input;
  const scenes=Array.isArray(outline)?outline:[];
  const references=Array.isArray(sources)?sources:[];
  const seconds=Number.isFinite(durationSeconds)&&durationSeconds>0?Math.max(1,Math.round(durationSeconds)):0;
  const duration=seconds>=60?Math.floor(seconds/60)+' 分'+(seconds%60?' '+seconds%60+' 秒':''):seconds+' 秒';
  return '<section class="video-proposal video-plan" data-control-region="video-job">'+
    '<h3>'+esc(title||goal||'视频课堂计划')+'</h3>'+
    '<div class="video-plan-details" tabindex="0" role="group" aria-label="计划详情">'+
    (title&&goal&&title!==goal?'<p>'+esc(goal)+'</p>':'')+
    (seconds?'<p class="video-plan-meta">预计长度 '+duration+'</p>':'')+
    '<p class="video-plan-meta">生成使用当前模型连接，费用由模型服务统计。</p>'+
    (scenes.length?'<h4>场景提纲</h4><ol>'+scenes.map(scene=>'<li>'+esc(scene)+'</li>').join('')+'</ol>':'')+
    '<h4>资料出处（'+references.length+' 处）</h4>'+
    (references.length?'<ul>'+references.map(source=>'<li>'+esc(source.name||'课程资料')+
      (source.page?esc(' · 第 '+source.page+' 页'):'')+'</li>').join('')+'</ul>':'')+'</div>'+
    '<div class="video-plan-actions">'+action('confirm','确认生成视频课堂','primary')+
    action('adjust-plan','调整计划')+action('cancel','取消')+'</div></section>';
}

function renderClassroomJob(job,action) {
  if(job.status==='pending')return renderClassroomPlan(job,action);
  if(job.status==='running'){
    const progress=job.progress;
    const phase={starting:'正在检查资料和语音',outline:'正在整理提纲',content:'正在制作场景',speech:'正在撰写讲稿',
      tts:'正在合成语音',publishing:'正在保存课堂'}[progress?.phase];
    const step=progress?.phase==='tts'?progress.completed:progress?.page;
    const counts=Number.isSafeInteger(step) && Number.isSafeInteger(progress?.total) && progress.total>0;
    const label=(phase||'正在生成视频课堂')+(counts?' '+step+'/'+progress.total:'');
    return '<div class="video-proposal ui-state ui-state--loading" data-control-region="video-job"><strong role="status">'+
      esc(label)+'</strong><p>这段时间仍可使用黑板和资料。</p>'+action('cancel','取消生成')+'</div>';
  }
  if(job.status==='published')return '<div class="video-proposal ui-state" data-control-region="video-job"><strong>视频课堂已生成</strong>'+
    (job.usageUnknown?'<p>模型服务未提供完整用量。</p>':'')+
    '<a class="ui-control ui-control--secondary" href="'+esc(videoAddress({courseId:job.courseId,classroomId:job.classroomId}))+'">播放视频课堂</a></div>';
  const failed=job.status==='failed'||job.status==='interrupted';
  const ttsFailure=failed && /^(CLASSROOM_TTS|TTS_)/.test(job.failureCode||'');
  const uncertain=job.failureCode==='CLASSROOM_BUDGET_UNKNOWN';
  const expired=failed && ['CLASSROOM_SOURCE_CHANGED','CLASSROOM_CONNECTION_CHANGED','CLASSROOM_TTS_CHANGED',
    'CLASSROOM_PROVIDER_UNAVAILABLE','CLASSROOM_CONSENT_REQUIRED'].includes(job.failureCode);
  const cannotResume=failed && job.failureCode==='CLASSROOM_CHECKPOINT_PROMPT_CHANGED';
  const replan=cannotResume||failed && job.failureCode==='CLASSROOM_SLIDE_REPLAN';
  const failureCopy=job.failureCode==='CLASSROOM_REQUEST_UNKNOWN'?'模型服务未返回完整结果，可以重试一次未完成的步骤。':
    uncertain?'先前请求没有返回完整结果。可以从未完成的步骤继续。':
    expired?'课程资料、模型连接或语音设置有变化，需要重新提出并确认。':
    cannotResume?'先前的生成结果无法继续使用，需要重新提出并确认。':
    ttsFailure?'本地语音未完成，可以查看语音设置再继续。':
    job.status==='interrupted'?'已保留完成的步骤，可以继续生成。':
    job.failureMessage?.trim() || '已保留这次问题及可以继续使用的步骤。';
  const recovery=expired||replan?action('prepare','重新提出视频建议','primary'):action('retry','重试未完成步骤','primary');
  return '<div class="video-proposal ui-state'+(failed?' ui-state--error':'')+'" data-control-region="video-job"><strong>'+
    (job.status==='interrupted'?'视频课堂生成已中断':failed?'视频课堂未生成完成':'视频课堂生成已取消')+
    '</strong><p>'+esc(failureCopy)+'</p>'+recovery+(ttsFailure?action('tts-settings','打开课堂语音设置','quiet'):'')+'</div>';
}

export function renderVideoJob(job,{busy=false}={}) {
  const action=(name,label,variant='secondary')=>'<button type="button" class="ui-control ui-control--'+variant+'" '+
    'data-video-job="'+esc(job.id)+'" data-video-action="'+name+'" '+(busy?'disabled':'')+'>'+label+'</button>';
  return renderClassroomJob(job,action);
}

export function videoSkeleton() {
  return '<div class="video-state-skeleton" aria-hidden="true">'+
    '<div class="video-skeleton-toolbar"><i></i><i></i><i></i></div>'+
    '<div class="video-skeleton-canvas"><i></i><i></i><i></i><i></i></div>'+
    '<div class="video-skeleton-caption"><i></i><i></i></div>'+
  '</div>';
}

export function renderVideoStage(root,body,video,{dispatch,refreshSaved,playbackFor,savePlayback}) {
  if(!video){
    root.hidden=body.hidden=true;
    updateArtifactPlayer(body,null,null,false,{});
    return;
  }
  const {courseId,videoId,detail,version,archived,standalone}=video;
  const {classroom:current,room}=detail;
  const endpoint=videoEndpoint(courseId,videoId);
  const versions=[current,...(room?.versions??[])].filter(Boolean);
  const historical=Boolean(version);
  const classroom=historical?versions.find(item=>item.artifactId===version.artifactId && String(item.version)===version.version):current;
  const binding=classroom && {courseId,videoId,roomId:videoId,artifactId:classroom.artifactId,version:classroom.version};
  const playback=classroom?.playback ?? (historical?null:room?.playback);
  const trackPlayback=binding && !historical && !showcase;
  const returnToGallery='<button type="button" class="classroom-gallery-return ui-control ui-control--quiet" data-video-stage-action="return-gallery">返回本课视频课堂</button>';
  const returnToChat='<button type="button" class="ui-control ui-control--quiet" data-video-stage-action="return-teacher">返回老师</button>';
  const expand=classroom&&!standalone?'<button type="button" class="classroom-host-expand ui-control ui-control--quiet" data-video-stage-action="toggle-classroom-focus">聚焦视频课堂</button>':'';
  const selection=versions.length>1?'<label class="ui-field video-version-picker">版本 <select class="ui-select" data-video-version>'+versions.map(item=>{
    const address=videoAddress(item===current?{courseId,videoId}:{courseId,videoId,artifactId:item.artifactId,artifactVersion:item.version});
    return '<option value="'+esc(address)+'"'+(item.artifactId===classroom?.artifactId && item.version===classroom?.version?' selected':'')+'>第 '+item.version+' 版</option>';
  }).join('')+'</select></label>':'';
  const links=!showcase && classroom?.artifactUrl?['html','zip','pptx'].map((format,index)=>'<a class="ui-menu-item" data-classroom-export="'+format+'" download href="'+
    esc(classroom.artifactUrl.replace('/classroom?','/classroom/export?')+'&format='+format)+'">'+
    ['导出离线页面','导出课堂包','导出 PPTX'][index]+'</a>').join(''):'';
  const menu=links?'<details class="video-menu video-export-menu ui-menu"><summary class="ui-control ui-control--quiet" aria-label="视频课堂选项">视频课堂选项</summary><div class="video-menu-panel ui-menu-panel">'+links+'</div></details>':'';
  root.hidden=body.hidden=false;
  body.querySelector('.video-stage-status').hidden=!!classroom;
  body.classList.toggle('video-empty-surface',!classroom);
  if(!classroom)redraw(body.querySelector('.video-stage-status'),'<article class="video-state-card">'+(historical?'<h3>找不到这个视频版本</h3>':'<h3>视频课堂尚未发布</h3><p>回到老师的对话查看生成情况。</p>')+'</article>');
  redraw(root,'<div class="video-stage-bar">'+returnToGallery+returnToChat+selection+menu+(showcase&&classroom?'<button type="button" class="ui-control ui-control--quiet" data-showcase-discussion>历史讨论</button>':'')+expand+'</div>',()=>{
    root.onclick=event=>{
      if(event.target.closest('[data-showcase-discussion]')){
        const player=body.querySelector('iframe.video-player');
        if(playerReady(player))postToPlayer(player,{type:'showcase-discussion'});
        return;
      }
      const action=event.target.closest('[data-video-stage-action]')?.dataset.videoStageAction;
      if(action)dispatch(action);
    };
    root.onchange=event=>{if(event.target.matches('[data-video-version]'))dispatch('select-version',event.target.value);};
  });
  body.querySelector('#video-ended').onclick=event=>{
    if(event.target.closest('[data-video-stage-action]'))dispatch('return-teacher');
  };
  updateArtifactPlayer(body,{courseId,id:videoId,title:classroom?.title??room?.title},classroom,!!classroom,{
    endpoint,playback:trackPlayback?playbackFor(binding,playback):playback,
    save:trackPlayback?data=>savePlayback(binding,data):null,
    exitFocus:()=>dispatch('exit-focus'),toggleFocus:()=>dispatch('toggle-classroom-focus'),
    returnToTeacher:()=>dispatch('return-teacher'),returnToGallery:()=>dispatch('return-gallery'),
    editable:Boolean(binding && !archived && !historical && !showcase),edited:refreshSaved,
    exportClassroom:(url,format)=>dispatch('export-classroom',{url,format}),
  });
}

const playerReady=player=>player?.dataset.ready==='true' && !player.inert;

export function pauseArtifactPlayer() {
  const player=document.querySelector('#video-classroom iframe:not([hidden])');
  if (!playerReady(player)) return;
  if (!player._pauseRequest) player._pauseRequest=new Promise(resolve=>{
    const timer=setTimeout(finish,250);
    function finish() {
      clearTimeout(timer);
      player._finishPause=null;
      player._pauseRequest=null;
      resolve();
    }
    player._finishPause=finish;
    postToPlayer(player,{type:'classroom-pause',acknowledge:true});
  });
  return player._pauseRequest;
}

function postToPlayer(player,message) {
  player.contentWindow?.postMessage({...message,artifact:player.dataset.artifact,instance:player._instance},player._messageOrigin==='null'?'*':player._messageOrigin);
}

const loadingCopy={
  frame:'正在打开播放器…', manifest:'正在读取课堂…',
  picture:'正在准备画面与讲稿…', audio:'正在加载语音…',
};
const loadErrors={
  identity:'无法识别这份课堂的版本。',
  archive:'无法读取课堂文件。', missing:'课堂文件不完整，或这个版本已不可用。',
  request:'课堂数据未及时返回。', frame:'播放器未能启动。',
  picture:'画面和讲稿未能就绪。', audio:'这段课堂语音未能就绪。',
};

function showPlayerState(root,title,phase,{retry}={}) {
  let panel=root.querySelector(':scope > .video-player-state');
  if(!phase){
    panel?.remove();
    root.removeAttribute('aria-busy');
    return;
  }
  if(!panel){
    panel=document.createElement('section');
    panel.className='video-player-state';
    root.append(panel);
  }
  const error=Boolean(retry);
  if(error)root.removeAttribute('aria-busy');
  else root.setAttribute('aria-busy','true');
  panel.dataset.playerState=error?'error':'loading';
  panel.dataset.phase=phase;
  const phases=['frame','manifest','picture','audio'];
  const active=Math.max(0,phases.indexOf(phase));
  const stepCopy={frame:'打开播放器',manifest:'读取课堂',picture:'准备画面与讲稿',audio:'加载语音'};
  const steps=phases.map((key,index)=>{
    const state=index<active?'done':index===active?'active':'waiting';
    return '<li data-step-state="'+state+'"><span aria-hidden="true">'+(index<active?'✓':String(index+1))+'</span>'+
      '<small>'+esc(stepCopy[key])+'</small></li>';
  }).join('');
  panel.innerHTML='<article class="video-state-card'+(error?' video-state-card--error':'')+'">'+
    '<header class="video-state-head"><span class="video-state-icon" aria-hidden="true">'+(error?'!':'▶')+'</span>'+
      '<div class="video-state-heading"><span class="video-state-kicker">'+(error?'视频课堂 · 未打开':'视频课堂 · 正在准备')+'</span>'+
      '<h2>'+esc(title)+'</h2></div></header>'+
    (error?'<div class="video-state-copy" role="alert"><h3>视频课堂暂时没有打开</h3><p>'+loadErrors[phase]+'</p>'+
      '</div><div class="video-state-actions"><button type="button" class="ui-control ui-control--secondary" data-video-reload>重新加载</button></div>'
      :'<p class="video-state-phase" role="status">'+loadingCopy[phase]+'</p>'+
        '<ol class="video-state-steps" aria-label="准备进度">'+steps+'</ol>'+videoSkeleton())+'</article>';
  if(error){
    panel.querySelector('[data-video-reload]').onclick=retry;
  }
}

function updateArtifactPlayer(root,video,artifact,visible,{
  endpoint,playback,save,completedReplay,exitFocus,toggleFocus,returnToTeacher,returnToGallery,editable,edited,exportClassroom,
}) {
  const previous=root.querySelector('iframe.video-player');
  const validId=value=>typeof value==='string' && /^[\w-]+$/.test(value);
  const scope=artifact && /^[\p{L}\p{N}_-]+$/u.test(video.courseId) && validId(video.id) &&
    artifact.classroomId===video.id && /^[a-f0-9]{64}$/.test(artifact.artifactId) &&
    Number.isSafeInteger(artifact.version) && artifact.version>0;
  const url=scope ? endpoint+'/classroom?'+new URLSearchParams({artifactId:artifact.artifactId,version:artifact.version}) : null;
  const title=video?.title || artifact?.title || '视频课堂';
  const ended=root.querySelector('#video-ended');
  const sameBinding=previous && previous.dataset.artifact===url &&
    Boolean(previous._savePlayback)===Boolean(save) && previous._completedReplay===completedReplay;
  const retryOptions={endpoint,playback,save,completedReplay,exitFocus,toggleFocus,returnToTeacher,returnToGallery,editable,edited,exportClassroom};
  // Only an interactive player has state worth retaining while another surface is open.
  if(sameBinding && (playerReady(previous) || visible && !previous.hidden)){
    previous._refreshSaved=edited;
    if(previous._editable!==editable){
      previous._editable=editable;
      if(previous.dataset.loaded==='true')postToPlayer(previous,{type:'classroom-access',editable});
    }
    if(!previous.hidden && !visible){
      previous._cancelStageVoice?.({notify:true});
      postToPlayer(previous,{type:'classroom-pause'});
    }
    previous.hidden=!visible;
    return;
  }
  previous?._dispose();
  previous?.remove();
  if(ended)ended.hidden=true;
  if(!visible){root.removeAttribute('data-native-classroom');showPlayerState(root,'',null);return;}
  if(!url){
    const state=root.querySelector('.video-player-state');
    if(state?.dataset.phase!=='identity')showPlayerState(root,title,'identity',{
      retry:()=>location.reload(),
    });
    return;
  }
  const player=document.createElement('iframe');
  player.title='视频课堂播放器';
  player.className='video-player';
  player.inert=true;
  player.dataset.artifact=url;
  player._messageOrigin=location.origin;
  player.dataset.engine='openmaic-stage';
  root.setAttribute('data-native-classroom','');
  const nonce=Array.from(crypto.getRandomValues(new Uint8Array(16)),byte=>byte.toString(16).padStart(2,'0')).join('');
  player._instance=nonce;
  player._savePlayback=save;
  player._editable=editable;
  player._refreshSaved=edited;
  player._completedReplay=completedReplay;
  player._exitFocus=exitFocus;
  player._toggleFocus=toggleFocus;
  player._returnToTeacher=returnToTeacher;
  player._returnToGallery=returnToGallery;
  bindStageRequests(player,url,artifact);
  let voice;
  player._cancelStageVoice=({notify=false}={})=>{
    if(notify && voice)postToPlayer(player,{type:'stage-voice-status',id:voice.id,phase:'cancelled'});
    voice?.capture.cancel();
    voice=undefined;
  };
  player._stageVoice=({command,id})=>{
    if(showcase)return;
    if(!/^[a-f0-9-]{12,64}$/.test(id) || player.dataset.ready!=='true')return;
    if(command==='start' && !voice){
      const capture=startClassroomVoice((phase,value)=>{
        if(voice?.id!==id || player.hidden || !player.isConnected)return;
        postToPlayer(player,{type:'stage-voice-status',id,phase,value});
        if(phase==='transcript'||phase==='error')player._cancelStageVoice();
      });
      voice={id,capture};
    }else if(voice?.id===id){
      if(command==='stop')voice.capture.finish();
      if(command==='cancel')player._cancelStageVoice();
    }
  };
  player._export=format=>exportClassroom?.(url.replace('/classroom?','/classroom/export?')+'&format='+format,format);
  const workspace=root.closest('#workspace');
  const pushFocus=()=>postToPlayer(player,{type:'classroom-focus-state',focused:workspace?.dataset.layout==='focus-video'});
  const focusObserver=new MutationObserver(pushFocus);
  if(workspace)focusObserver.observe(workspace,{attributes:true,attributeFilter:['data-layout']});
  player._pushFocus=pushFocus;
  player._disposeFocus=()=>focusObserver.disconnect();
  player.setAttribute('allow',"autoplay 'none'; camera 'none'; microphone 'none'; fullscreen 'none'");
  player.referrerPolicy='no-referrer';
  let timer, request, failed=false, loadingAudio=false;
  const current=()=>player.isConnected && !failed;
  player._isCurrent=current;
  const load=phase=>showPlayerState(root,title,phase);
  const arm=(onTimeout,delay)=>{
    clearTimeout(timer);
    timer=setTimeout(()=>{if(current())onTimeout();},delay);
  };
  const reload=()=>{
    if(!player.isConnected)return;
    const stop=player._lastPlayback ?? playback;
    player._dispose();
    player.remove();
    updateArtifactPlayer(root,video,artifact,true,{...retryOptions,editable:player._editable,edited:player._refreshSaved,playback:stop});
  };
  player._fail=phase=>{
    if(!current())return;
    failed=true;
    clearTimeout(timer);
    request?.abort();
    player._cancelStageRequests?.();
    player.inert=true;
    if(ended)ended.hidden=true;
    showPlayerState(root,title,phase,{retry:reload});
  };
  player._finishLoading=()=>{
    if(!current())return;
    clearTimeout(timer);
    player.inert=false;
    player.dataset.ready='true';
    player._pushFocus?.();
    player.classList.add('video-player-ready');
    showPlayerState(root,'',null);
    if(ended && (player._lastPlayback ?? playback)?.completed)ended.hidden=false;
  };
  player._loadingAudio=()=>{
    if(!current() || player.dataset.ready || loadingAudio)return;
    loadingAudio=true;
    load('audio');
  };
  player._dispose=()=>{
    failed=true;
    clearTimeout(timer);
    request?.abort();
    player._cancelStageRequests?.();
    player._disposeFocus?.();
  };
  const sendClassroom=async()=>{
    if(!current())return;
    clearTimeout(timer);
    load('manifest');
    const controller=new AbortController();
    request=controller;
    arm(()=>player._fail('request'),20000);
    let projectProgress;
    try {
      const response=await workspaceFetch(url,{redirect:'error',signal:controller.signal});
      if(!current())return;
      if(!response.ok){
        player._fail(response.status===404?'missing':'archive');
        return;
      }
      player._classroom=await response.json();
      if(!showcase && player._classroom.scenes.some(scene=>scene.type==='pbl' && !scene.content.projectV3)){
        const endpoint=projectProgressUrl(url);
        await projectSaves.get(workspaceKey(endpoint))?.catch(()=>{});
        if(!current())return;
        const response=await workspaceFetch(endpoint,{signal:controller.signal,redirect:'error'});
        if(!response.ok){player._fail('request');return;}
        projectProgress=(await response.json()).states;
        player._projectRevisions=new Map(Object.entries(projectProgress).map(([sceneId,state])=>[sceneId,state.revision]));
      }
    }catch{
      if(current())player._fail('archive');
      return;
    }
    if(!current())return;
    player.dataset.loaded='true';
    load('picture');
    arm(()=>player._fail(loadingAudio?'audio':'picture'),15000);
    postToPlayer(player,{type:'classroom-data',classroom:player._classroom,playback:player._lastPlayback ?? playback,
      editable:player._editable && supportsNativeClassroomEdits(player._classroom),projectProgress,
      showcase,quizJournal:showcase?undefined:workspaceKey('stage-quiz')});
  };
  // Wait until Stage has registered its authenticated postMessage listener.
  player._bootstrap=()=>{
    delete player._bootstrap;
    void sendClassroom();
  };
  const search=new URLSearchParams({artifact:url,instance:nonce});
  player.src='/classroom-player/stage.html?'+search;
  root.append(player);
  load('frame');
  arm(()=>player._fail('frame'),15000);
}

function bindStageRequests(player,url,artifact) {
  const active=new Map();
  let retired=false;
  const recentDiscussions=[];
  const room=url.split('/classroom?')[0];
  player._stageCancel=id=>active.get(id)?.abort();
  player._cancelStageRequests=()=>{
    retired=true;
    player._cancelStageVoice?.();
    for(const request of active.values())request.abort();
  };
  player._stageRequest=async ({id,operation,value})=>{
    if(retired || !/^[a-f0-9-]{12,64}$/.test(id) || active.has(id))return;
    if(showcase){
      postToPlayer(player,{type:'stage-response',id,response:{ok:false,status:405,error:'展厅课堂只可回看。'}});
      return;
    }
    if(operation==='project-progress'){
      const revisions=player._projectRevisions;
      if(revisions && player._classroom?.scenes.some(scene=>scene.id===value?.sceneId &&
        scene.type==='pbl' && !scene.content.projectV3))
        await saveProjectProgress(player,projectProgressUrl(url),id,value,revisions);
      return;
    }
    const quizRuntime=operation==='quiz-runtime';
    if(!quizRuntime && player.dataset.ready!=='true' ||
      !['save','discussion','speech','project','assets','project-discussion','grade','quiz-runtime'].includes(operation))return;
    const editable=player._editable && supportsNativeClassroomEdits(player._classroom);
    const saveRejected=operation==='save' && (!editable ||
      typeof value?.operationId!=='string' || !/^[a-f0-9-]{12,64}$/.test(value.operationId));
    const assetsRejected=operation==='assets' && !editable;
    if(saveRejected || assetsRejected || !quizRuntime && active.size>=4){
      postToPlayer(player,{type:'stage-response',id,response:{ok:false,status:saveRejected||assetsRejected?409:429,
        error:saveRejected?'当前版本无法保存，请打开最新版本。':assetsRejected?'当前课堂只可回看。':'课堂正在处理其他操作，请稍后再试。'}});
      return;
    }
    const controller=new AbortController();
    active.set(id,controller);
    const refreshSaved=player._refreshSaved;
    const body=operation==='save'?{expectedVersion:artifact.version,expectedArtifactId:artifact.artifactId,
      operationId:value.operationId,nativeDraft:value.nativeDraft}:['project','assets','quiz-runtime'].includes(operation)?{...value,artifactId:artifact.artifactId,version:artifact.version}:{artifactId:artifact.artifactId,version:artifact.version,
      sceneId:value?.sceneId,taskId:value?.taskId,messages:value?.messages,config:value?.config,
      ...(operation==='discussion' && {directorState:value?.directorState}),
      ...(operation==='project-discussion' && {projectAction:value?.projectAction,milestoneId:value?.milestoneId,
        kind:value?.kind,submissions:value?.submissions}),
      text:value?.text,agentId:value?.agentId,questionId:value?.questionId,userAnswer:value?.userAnswer};
    let response,streaming=false;
    const current=()=>!retired && !controller.signal.aborted && player._isCurrent();
    try{
      const headers={'Content-Type':'application/json'};
      let discussion,predecessors;
      if(operation==='discussion'){
        headers['X-Mentory-Stage-Discussion']=player._instance+'.'+id;
        if(typeof value?.replaces==='string' && /^[a-f0-9-]{12,64}$/.test(value.replaces))
          headers['X-Mentory-Stage-Replaces']=value.replaces;
        predecessors=recentDiscussions.slice();
        discussion={id,sceneId:value?.sceneId,replaces:headers['X-Mentory-Stage-Replaces'],signal:controller.signal};
        recentDiscussions.push(discussion);
        if(recentDiscussions.length>4)recentDiscussions.shift();
      }
      const endpoint=room+(operation==='save'?'/edit':'/stage/'+operation);
      const init={method:'POST',headers,body:JSON.stringify(body),signal:controller.signal};
      let result=await workspaceFetch(endpoint,init);
      let rejection;
      if(discussion){
        // A cancelled question can disconnect before admission. Walk the
        // recent local chain only after a definitive rejection by the room.
        let index=predecessors.length;
        while(result.status===429 && discussion.replaces && current()){
          rejection=await result.json();
          if(rejection.code!=='CLASSROOM_STAGE_MODEL_BUSY' || !current() || player.hidden ||
            recentDiscussions.at(-1)!==discussion || player._sceneId!==discussion.sceneId)break;
          index=predecessors.findLastIndex((question,i)=>i<index && question.id===discussion.replaces);
          const previous=predecessors[index];
          if(!previous?.replaces || !previous.signal.aborted || previous.received || previous.sceneId!==discussion.sceneId)break;
          headers['X-Mentory-Stage-Replaces']=discussion.replaces=previous.replaces;
          rejection=undefined;
          result=await workspaceFetch(endpoint,init);
        }
        discussion.received=true;
      }
      if(['discussion','project'].includes(operation) && result.ok && result.headers.get('Content-Type')?.startsWith('text/event-stream')){
        if(!current())return;
        streaming=true;
        postToPlayer(player,{type:'stage-stream-start',id});
        const reader=result.body.getReader();
        try{
          while(current()){
            const {done,value:chunk}=await reader.read();
            if(done || !current())break;
            postToPlayer(player,{type:'stage-stream-chunk',id,chunk});
          }
          if(current())postToPlayer(player,{type:'stage-stream-end',id});
        }finally{
          await reader.cancel().catch(()=>{});
        }
        return;
      }
      const payload=rejection ?? await result.json();
      response={...payload,ok:result.ok,status:result.status};
      if(operation==='save' && result.ok && current()){
        const saved=payload.classroom;
        if(saved?.classroomId!==artifact.classroomId || !/^[a-f0-9]{64}$/.test(saved.artifactId) ||
          !Number.isSafeInteger(saved.version) || saved.version<artifact.version ||
          saved.version===artifact.version && saved.artifactId!==artifact.artifactId){
          response={ok:false,status:503,error:'没有收到完整的保存结果，请重试。'};
        }else if(saved.version!==artifact.version && !await refreshSaved?.(saved,current,controller.signal)){
          // The exact same request can read back its receipt after a dropped refresh.
          response={ok:false,status:503,error:'新版本已保存，但未能重新打开。请点「保存新版本」重试。'};
        }
      }
      if(operation==='discussion' && !result.ok){
        const error=payload.error;
        response.error=typeof error==='string'?error:typeof error?.message==='string'?error.message:undefined;
        response.reason=payload.reason??error?.reason;
      }
    }catch{
      if(streaming){
        if(current())postToPlayer(player,{type:'stage-stream-end',id,error:'课堂讨论已中断，请重试。'});
        return;
      }
      response={ok:false,status:503,error:'课堂服务暂时不可用，请重试。'};
    }finally{
      active.delete(id);
    }
    if(current())postToPlayer(player,{type:'stage-response',id,response});
  };
}

async function saveProjectProgress(player,endpoint,id,{sceneId,project},revisions){
  const key=workspaceKey(endpoint);
  const save=(projectSaves.get(key)??Promise.resolve()).catch(()=>{}).then(async()=>{
    const body=JSON.stringify({sceneId,project,baseRevision:revisions.get(sceneId)??0,operationId:id});
    const send=()=>workspaceFetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body,
      keepalive:new Blob([body]).size<=60*1024,signal:AbortSignal.timeout(12000)});
    const result=await send().catch(send);
    const payload=await result.json();
    if(result.ok)revisions.set(sceneId,payload.revision);
    return {...payload,ok:result.ok,status:result.status};
  });
  projectSaves.set(key,save);
  let response;
  try{response=await save;}
  catch{response={ok:false,status:503,error:'项目进度暂时无法保存。'};}
  finally{if(projectSaves.get(key)===save)projectSaves.delete(key);}
  if(player.isConnected)postToPlayer(player,{type:'stage-response',id,response});
}

function redraw(root,html,bind) {
  if(root._videoHtml===html){bind?.();return;}
  root._videoHtml=html;
  const focus=root.contains(document.activeElement)?document.activeElement:null;
  root.innerHTML=html;
  if(focus?.dataset.videoStageAction)
    root.querySelector('[data-video-stage-action="'+CSS.escape(focus.dataset.videoStageAction)+'"]:enabled')?.focus({preventScroll:true});
  bind?.();
}
