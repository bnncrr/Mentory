import {materialUploadRequests} from './material-upload-wire.js';
import {courseAddress,courseVideosAddress,videoAddress,videoEndpoint,pauseArtifactPlayer,
 renderVideoCourseHome,renderVideoJob,renderVideoPoster,renderVideoStage,videoSkeleton} from './video-stage.js';
import {bindShowcaseCopyright,showcase, showcaseMedia, showcaseNotice} from './showcase-mode.js';
import { changingWorkspace, checkWorkspace, enterWorkspace, workspaceFetch, workspaceKey } from './workspace-context.js';
import { bindWorkspaceLayout } from './workspace-layout.js';
import { hitsStroke } from './ink.js';
import {annotateBoardSubmission, locateBoardMark, measureBoardTargets} from './board-anchors.js';
import {createBoardReading} from './board-reading.js';
import {bindComposerModel} from './composer-model.js';
import {bindComposerAccess} from './agent-access.js';
import {forgetDelivery, pendingDelivery, rememberDelivery, sameDeliveryDraft} from './composer-delivery.js';
import {availableReferences, bindComposerPicker, contextGlyph, contextLabel} from './composer-picker.js';
import { bindVoiceInput } from './voice-input.js';
import { advisorOverview, renderPlan, bindPlanner } from './planner.js';
import { openPreferences } from './learning-notebook.js';
import {parseAddress,addressOf,createJournal} from './workspace-route.js';
import {mountSettings,hasSettingsSection} from './settings.js';
import { connectionConsentHtml } from './model-connection.js';
import { createSource } from './vendor/ds-bot-source.js';
import {openBoardHistory} from './board-history.js';
import {boardReferenceFields,boardReferenceHash,boardReferenceKey,storedBoardReferences} from './board-reference.js';
import {appendBoardCopy, boardCopyPages, claimBoardDraft, classroomBoardDrafts, copyIdentity, mergeBoardDraft, newBoardDraftKey, openBoardDrafts, readBoardDraft, removeBoardDraft, writeBoardDraft} from './board-drafts.js';
import { BoardRenderer, activePage, emptyBoard, normalizeBoard, escapeHtml as esc, safeHtml, clone, uid } from './board.js';
import { renderMarkdown, installCodeCopy, typesetMathElement } from './markdown.js';
import { createTutorReader, citationLabel } from './tutor-reader.js';
import { createCourseSpaces, createCourseDirectory, groupForm } from './course-directory.js';
import {isAdvisor, teacherGlyph} from './teacher-avatar.js';
import { openGroupGoal, renderGroupWork } from './group-work.js';
import { createCourseLibrary, fileIcon, openAttachmentDirectory } from './course-library.js';
import { renderLearningRecords } from './learning-records.js';
import {boardPageTitle,learningRecordAddress} from './text-utils.js';
import {bindNativeQuestions, bindNativeViews, renderNativeQuestion, renderNativeView} from './native-cards.js';
import {bindNativeSecrets, renderSecretRequest} from './native-secrets.js';
import {recordToolReceipt, renderMessageActivity, renderToolList, toolActivityTitle} from './agent-activity.js';
const $ = (s, root=document) => root.querySelector(s);
const $$ = (s, root=document) => [...root.querySelectorAll(s)];
const state = createSource({teachers:[],groups:[],courses:[],preferences:{},plan:{},config:{}});
let voiceInput, tutorReader, layout, planner, picker, composerModel, composerAccess;
let agentAccessSaving=false, agentAccessRead=0;
let workspaceStateRead=0, appliedWorkspaceState=0;
let syncQuestionForms, syncViewCards, syncSecretForms;
let navigationRequest=0, boardSaveNavigation=0, chatActivation=0, interruptedReading;
const currentNavigation=(request,address)=>!changingWorkspace&&request===navigationRequest&&address===location.hash;
let referenceHistory;
const pendingUploads = new Map();
const uploadBatches = new Map(), uploadTasks = new Map();
const ui = {teacherId:'',view:'chat',detail:null,renderer:null,tool:'interact',color:'#d65c56',zoom:0,scale:1,attachments:[],sending:false,saveTimer:null,saveQueue:Promise.resolve(),dirty:false,saving:false,draw:null,undo:[],redo:[],pullId:0,appliedId:0,toastTimer:null,feedTimer:null,loadTimer:null,stream:'',streamRun:null,cancelRequested:null,viewPageId:null,captureLock:false,forceLatest:true};
const boardReading=createBoardReading($('#board-viewport'),{
 current:()=>ui.view==='chat'&&hasBoard()&&ui.renderer?.teacherId===ui.teacherId?ui:null,
 changed:toast,remember:()=>!boardAddress()
});
async function api(path,body,method=body===undefined?'GET':'POST',{signal,raw=false}={}) {
 const contentType=typeof raw==='string'?raw:raw?'application/octet-stream':'application/json';
 const res=await workspaceFetch(path,{method,signal,headers:body===undefined?{}:{'Content-Type':contentType},body:body===undefined||raw?body:JSON.stringify(body)});let data;try{data=await res.json()}catch{data={error:`服务暂时无法响应（${res.status}）`}}if(!res.ok){const err=new Error(data.error||'操作未完成');err.code=data.code;err.status=res.status;err.runId=data.runId;if(data.code==='BOARD_VERSION_CONFLICT')err.board=data.board;throw err;}return data;
}
const readPage=path=>api(path,undefined,'GET',{signal:reading?.signal});
function toast(text,error=false){clearTimeout(ui.toastTimer);const el=$('#toast');el.textContent=text;el.classList.toggle('error',error);el.hidden=false;ui.toastTimer=setTimeout(()=>el.hidden=true,4200);}
function handleError(err){console.error('Mentory:',err?.message||err);toast(err.message||'操作未完成，请再试一次',true);}
function list(value){return Array.isArray(value)?value:Object.values(value||{});}
function teachers(){return list(state.getSnapshot().teachers);}
function courses(){return list(state.getSnapshot().courses);}
function groups(){return list(state.getSnapshot().groups);}
function contacts(){return [...teachers(),...groups()];}
function currentTeacher(){return ui.detail?.teacher||contacts().find(t=>t.id===ui.teacherId)||{};}
function isGroup(t=currentTeacher()){return t.role==='group';}
function hasBoard(){return !isHead()&&!isGroup();}
function currentCourse(){
 const detail=ui.detail?.course;
 const course=courses().find(c=>detail?c.id===detail.id:c.teacherId===ui.teacherId||c.id===currentTeacher().courseId);
 // Archive permissions come from the workspace, not a possibly delayed chat read.
 return detail&&course ? {...detail,archived:course.archived} : detail||course;
}
function archivedChat(){return ui.view==='chat' && courses().some(course=>course.id===currentTeacher()?.courseId && course.archived);}
function isHead(t=currentTeacher()){return isAdvisor(t);}
function advisorFilesAvailable(){return Boolean(state.getSnapshot().advisorLibrary);}
function readerCourse(){
 if(!isHead()||!advisorFilesAvailable())return currentCourse();
 const snapshot=state.getSnapshot();
 return {...snapshot.advisorLibrary,id:'advisor',teacherId:'advisor',materials:list(snapshot.advisorFiles)};
}
function headTeacher(){return teachers().find(t=>isHead(t))||teachers()[0];}
function teacherName(t=currentTeacher()){
 const name=t.name||t.displayName;
 if(isHead(t))return !name||name==='伴知班主任'?'班主任':name;
 return name||'课程老师';
}
function courseName(c=currentCourse()){return c?.name||c?.title||'';}
function runOf(){const run=ui.detail?.run;if(run&&['capturing','pending','running','queued','generating','streaming','cancelling'].includes(run.status||run.state))return run;const all=state.getSnapshot().running;return list(all).find(r=>r.teacherId===ui.teacherId&&(!r.status||['capturing','pending','running','queued','generating','streaming'].includes(r.status)));}
function locked(){return !ui.detail||ui.sending||ui.recoveringBoard||!!boardSaveNavigation||!!runOf();}
const markdown=(value,options)=>renderMarkdown(value,options);
const settingsUnavailable=()=>showcase || state.getSnapshot().workspace?.showcase===true;
function renderNavigation(){
 for(const id of ['#settings-button','#composer-model-button','#voice-button'])$(id).hidden=settingsUnavailable();
 const snapshot=state.getSnapshot(), advisor=headTeacher();
 const activeId=contactPage(route?.kind)?route.ids[0]:'';
 const courseId=['course','video','records'].includes(route?.kind)?route.ids[0]:'';
 const settings=route?.kind==='settings';
 $('#settings-button').setAttribute('aria-current',settings?'page':'false');
 $('#settings-button').classList.toggle('active',settings);
 const pinned=$('#pinned-advisor'),active=advisor?.id===activeId;
 const name=advisor ? teacherName(advisor) : '';
 const advisorHtml=advisor?`<button type="button" class="teacher-button advisor-entry ${active?'active':''}" data-teacher="${esc(advisor.id)}" aria-label="${esc(name)}" aria-current="${active?'page':'false'}" title="打开${esc(name)}对话">
   ${teacherGlyph(advisor)}
   <span class="teacher-label"><strong>${esc(name)}</strong></span>
   <svg class="ui-glyph advisor-open" aria-hidden="true" viewBox="0 0 24 24"><path d="M5 12h13m-5-5 5 5-5 5"/></svg>
 </button>`:'';
 if(pinned._rendered!==advisorHtml){
   const focused=pinned.contains(document.activeElement);
   pinned.innerHTML=advisorHtml;pinned._rendered=advisorHtml;
   if(focused)pinned.querySelector('button')?.focus({preventScroll:true});
 }
 spaces.render(courses(),contacts(),activeId,courseId);
 const manage=$('#manage-courses');
 manage.hidden=showcase||!courses().length;
 manage.textContent=courses().length>6?'查找与管理':'管理';
 directory.sync();
 for(const button of $$('#sidebar [data-view]')){
   const selected=button.dataset.view===route?.kind;
   button.classList.toggle('active',selected);
   button.setAttribute('aria-current',selected?'page':'false');
 }
 renderConnectionStatus(snapshot.config);
}
function renderConnectionStatus(config) {
 const label=$('#connection-label'), dot=$('.status-dot');
 if(settingsUnavailable()){label.textContent='在线只读展厅';return;}
 const needsModel=config?.configured===false;
 dot.classList.toggle('needs-model',needsModel);
 let text='正在连接学习空间', hint='';
 if(dot.classList.contains('offline')) text='正在重新连接本机服务';
 else if(needsModel) text='待设置模型连接';
 else if(config?.configured){
   text='模型连接已配置';
   hint='默认模型：'+config.model;
 }
 if(label.textContent!==text)label.textContent=text;
 label.title=hint;
}
function describeSidePanel() {
 const board=$('#board-panel'),reading=board.classList.contains('reading');
 const videos=board.matches('.course-video-gallery,.video-classroom');
 board.setAttribute('aria-label',videos?'视频课堂':reading?(isHead()?'班主任文件':'课程资料'):'常驻学习黑板');
}
async function openCourseHome(cid,request,address=location.hash) {
 const course=courses().find(course=>course.id===cid);
 if(ui.view!=='course' || ui.courseHomeId!==course?.id){
   await enterView('course',undefined,undefined,request);
   if(!currentNavigation(request,address)||ui.view!=='course')return;
   ui.courseHomeId=course?.id;
   $('#content-view').textContent='';
   spaces.reveal(course?.id);
 }
 if(!currentNavigation(request,address)||ui.view!=='course')return;
 renderNavigation();renderHeader();
 if(!course&&courses().length){
   $('#content-view').innerHTML='<section class="course-home"><ul class="person-list">'+courses().map(item=>
     '<li><a class="person-row ui-row" href="'+esc(courseAddress(item.id))+'">'+esc(item.name)+(item.archived?' · 已归档':'')+'</a></li>').join('')+'</ul></section>';
   return;
 }
 const videos=renderVideoCourseHome($('#content-view'),{course,teachers:teachers(),dispatch:(action,value)=>{
   if(action==='add-course')$('#add-course').click();
   if(action==='records')void navigate({address:recordsAddress(cid)}).catch(handleError);
   if(action==='teacher')void selectTeacher(value).catch(handleError);
   if(action==='retry')void loadVideos();
 }});
 async function loadVideos(){
   videos(null);
   let items=[];
   try{items=list((await readPage('/api/video-classrooms?'+new URLSearchParams({courseId:cid}))).classrooms);}
   catch{items=undefined;}
   if(currentNavigation(request,address)&&ui.view==='course'&&ui.courseHomeId===cid)videos(items);
 }
 if(course)void loadVideos();
}

function videoCourse() {
 const courseId=ui.video?.courseId ?? ui.courseVideos?.courseId;
 return courses().find(course=>course.id===courseId);
}
function hasVideoChat(courseId) {
 return ui.view==='chat' && ui.detail?.teacher?.id===ui.teacherId && currentCourse()?.id===courseId && !isHead() && !isGroup();
}
function returnToCourseTeacher(course){
 if(course)return selectTeacher(hasVideoChat(course.id)?ui.teacherId:course.teacherId,{skipBoardReading:true,focusChat:true});
}
async function enterVideoSurface(course,request,address,update) {
 if(!currentNavigation(request,address))return false;
 releaseStaleWorkspaceLock();
 const keepChat=entry.companion===ui.teacherId && hasVideoChat(course.id);
 tutorReader.suspend();
 if(!keepChat){
   chatActivation=request;
   ui.renderer?.destroy();ui.renderer=null;
   ui.detail=null;ui.stream='';ui.streamRun=null;interruptedReading=null;
   ui.view='video';
 }
 update();
 $('#workspace').hidden=false;
 $('#content-view').hidden=true;
 spaces.reveal(course.id);
 closeNavigation();
 renderNavigation();
 renderHeader();
 renderStage();
 layout.show('side');
 return true;
}
async function openVideo(courseId,videoId,search,request,address) {
 releaseStaleWorkspaceLock();
 const course=courses().find(item=>item.id===courseId);
 const unavailable=()=>{
   if(!currentNavigation(request,address))return;
   const destination=course ? courseAddress(course.id) : '#course';
   toast('这个地址无法打开，已返回课程空间。');
   replacePosition(destination);
   return openCourseHome(course?.id,request,destination);
 };
 if(!course)return unavailable();
 const endpoint=videoEndpoint(courseId,videoId);
 const params=new URLSearchParams(search);
 const version=params.has('artifactId')||params.has('artifactVersion')?
   {artifactId:params.get('artifactId'),version:params.get('artifactVersion')}:null;
 let detail;
 try{detail=await readPage(endpoint);}catch{return unavailable();}
 if(!currentNavigation(request,address))return;
 if(detail.classroom && (detail.classroom.classroomId!==videoId || detail.room?.courseId!==courseId))return unavailable();
 if(version && ![detail.classroom,...list(detail.room?.versions)].some(item=>
   item && item.artifactId===version.artifactId && String(item.version)===version.version))return unavailable();
 return enterVideoSurface(course,request,address,()=>{
   ui.courseVideos=null;
   ui.video={courseId,videoId,detail,endpoint,version,request,address};
 });
}

async function refreshSavedVideo(video,saved,playerCurrent,signal){
 const current=()=>playerCurrent() && ui.video===video && currentNavigation(video.request,video.address);
 if(!current())return false;
 const detail=await api(video.endpoint,undefined,'GET',{signal}).catch(()=>null);
 if(!current() || !detail?.classroom || detail.classroom.classroomId!==video.videoId)return false;
 const {classroom,room}=detail;
 const displayed=video.detail.classroom;
 if(classroom.version<displayed.version ||
   classroom.version===displayed.version && classroom.artifactId!==displayed.artifactId ||
   ![classroom,...list(room?.versions)].some(item=>item.version===saved.version && item.artifactId===saved.artifactId))return false;
 video.detail=detail;
 renderStage();
 return true;
}

async function videoStageAction(action,payload) {
 const video=ui.video;
 if(!video)return;
 if(action==='export-classroom')return downloadClassroom(payload);
 if(action==='toggle-classroom-focus'){
   if(layout.focusState()==='focus-video')layout.unfocus();
   else layout.focus('video');
   return;
 }
 if(action==='exit-focus')return layout.unfocus();
 if(action==='select-version'){
   return navigate({address:payload,replace:true});
 }
 if(action==='return-gallery')return goToCourseVideos(videoCourse(),{key:video.videoId});
 if(action==='return-teacher')return returnToCourseTeacher(videoCourse());
}

async function videoJobAction(button) {
 if(showcase)return;
 const {videoJob:id,videoAction:action}=button.dataset;
 const job=list(ui.detail?.videoJobs).find(item=>item.id===id);
 const course=currentCourse();
 if(!job || !course || course.archived || button.disabled)return;
 if(action==='adjust-plan' || action==='prepare'){
   const title=job.title??job.goal;
   const outline=list(job.outline).join('、');
   return openVideoIntent('请帮我调整视频课堂计划。'+(title?' 目标或标题：'+title+'。':'')+(outline?' 原提纲：'+outline+'。':''));
 }
 if(action==='tts-settings')return preferencesForm({settings:true,tab:'classroom-tts'});
 if(!['confirm','cancel','retry'].includes(action))return;
 button.disabled=true;
 try{
   await api(videoEndpoint(course.id,job.classroomId)+'/jobs/'+encodeURIComponent(id),{action,operationId:uid('video-job')});
   if(course.id===currentCourse()?.id)await pullTeacher();
 }finally{button.disabled=false;}
}
function releaseStaleWorkspaceLock() {
  const workspace = $('#workspace');
  if (!ui.sending && !ui.captureLock && workspace.inert) {
    workspace.inert = false;
    workspace.removeAttribute('aria-busy');
  }
}
function renderModeTabs(courseVideos=false) {
 const surface=ui.video||courseVideos?'classroom':tutorReader?.visible()?'materials':'board';
 $('#course-modes').dataset.surface=surface;
 $('#open-course-video').setAttribute('aria-controls',ui.video?'video-classroom':'course-video-library');
}
function renderStage() {
 const panel=$('#board-panel'), visible=ui.view==='chat'||ui.view==='video';
 const video=visible?ui.video:null, course=visible?videoCourse():null;
 const videos=visible?ui.courseVideos:null;
 renderVideoIntent();
 panel.classList.toggle('video-classroom',Boolean(video));
 panel.classList.toggle('video-artifact',Boolean(video?.detail.classroom));
 $('#video-surface').hidden=!video;
 panel.classList.toggle('course-video-gallery',Boolean(videos));
 renderVideoStage($('#video-controls'),$('#video-classroom'),video&&{...video,archived:!course||course.archived,
   standalone:ui.view==='video'},{
   dispatch:(action,payload)=>videoStageAction(action,payload).catch(handleError),
   refreshSaved:(saved,current,signal)=>refreshSavedVideo(video,saved,current,signal),
   playbackFor:latestClassroomPlayback,savePlayback:saveClassroomPlayback,
 });
 renderCourseVideos(course,videos);
 renderModeTabs(Boolean(videos));
 layout?.setClassroom(video?.detail.classroom?video.videoId:null);
 layout?.setSurface(panel.matches('.video-classroom,.course-video-gallery')?'video':'board');
 layout?.sync(ui.view);
 describeSidePanel();
}
function renderCourseVideos(course,videos) {
 const root=$('#course-video-library'), name=videos?courseName(course):'';
 root.hidden=!videos;
 if(root._videos===videos && root._courseName===name)return;
 root._videos=videos;
 root._courseName=name;
 root.scrollTop=0;
 if(!videos){root.replaceChildren();return;}
 const {items,failed}=videos;
 const header='<header class="course-video-head"><p class="course-video-kicker">视频课堂</p><h2>'+esc(name)+'</h2>'+
   (items?'<p class="course-video-count">'+items.length+' 段视频课堂</p>':'')+'</header>';
 let content;
 if(failed){
   content='<article class="video-state-card course-video-state"><h3 role="alert">暂时无法读取课程视频</h3><p>课程视频列表未能返回。</p><div class="video-state-actions"><button type="button" class="ui-control ui-control--primary" data-course-video-retry>重新加载</button></div></article>';
 }else if(!items){
   content='<article class="video-state-card course-video-state" aria-busy="true">'+videoSkeleton()+'<p role="status">正在读取视频课堂…</p></article>';
 }else if(!items.length){
   content='<div class="video-state-card course-video-state" data-control-region="course-video-empty"><h3>这门课还没有视频课堂</h3><p>可以和课程老师拟定视频计划，确认后再生成。</p>'+
     '<button type="button" class="ui-control ui-control--primary" data-course-video-teacher>去和课程老师聊一聊</button></div>';
 }else{
   content='<div class="course-video-grid">'+items.map(item=>
     '<a class="course-video-card" data-gallery-key="'+esc(item.classroomId)+'" href="'+esc(videoAddress(item))+'">'+
     renderVideoPoster(item)+
     '<strong>'+esc(item.title||'视频课堂')+'</strong>'+'</a>'
   ).join('')+'</div>';
 }
 root.innerHTML=header+content;
}
async function openCourseVideos(course,request,address=location.hash) {
 const key=entry.galleryKey;
 const returnFocus=$('#video-controls').contains(document.activeElement)?document.activeElement:null;
 const gallery={courseId:course.id};
 if(!await enterVideoSurface(course,request,address,()=>{
   ui.video=null;
   ui.courseVideos=gallery;
   layout.unfocus({restore:false});
 }))return;
 let result;
 try{
   const data=await readPage('/api/video-classrooms?'+new URLSearchParams({courseId:course.id}));
   result={items:list(data.classrooms).filter(item=>item.courseId===course.id)};
 }catch{
   result={failed:true};
 }
 if(ui.courseVideos!==gallery || !currentNavigation(request,address))return;
 ui.courseVideos={...gallery,...result};
 renderStage();
 const card=$$('.course-video-card').find(link=>link.dataset.galleryKey===key);
 if(card && [returnFocus,document.body,$('#open-course-video')].includes(document.activeElement))
   card.focus();
}
function closeCourseVideos() {
 if(!ui.courseVideos)return;
 ui.courseVideos=null;
 renderHeader();renderNavigation();
 renderStage();
}
function goToCourseVideos(course,{key}={}) {
 if(!course)return;
 return navigate({address:courseVideosAddress(course.id),galleryKey:key});
}
function focusTutorChat() {
 layout.show('chat');
 $('#message-input').focus({preventScroll:true});
}
function videoIntentCourse() {
 return ui.view==='chat' && !ui.video && !ui.courseVideos && hasBoard() && currentCourse();
}
const privateVideoPlanRequest='请先帮我规划一个视频课堂。';
function renderVideoIntent() {
 const course=videoIntentCourse(), available=Boolean(course && !course.archived);
 const selected=Boolean(available && ui.videoIntent);
 const disabled=locked() || $('#workspace').inert;
 const button=$('#prepare-course-video'), chip=$('#video-intent');
 button.hidden=!course;
 button.disabled=disabled || !available;
 button.setAttribute('aria-pressed',String(selected));
 chip.hidden=!selected;
 chip.querySelector('button').disabled=disabled;
}
function setVideoIntent(intent) {
 ui.videoIntent=intent;
 saveExtras('video-intent',draftContact(),intent?[intent]:[]);
 renderVideoIntent();
 syncSendButton();
}
function openVideoIntent(adjustment) {
 if(locked()||$('#workspace').inert)return;
 picker?.close();
 const course=videoIntentCourse();
 if(!course || course.archived){
   toast('请在课程老师的私聊里准备视频课堂。');
   return;
 }
 if(adjustment || !ui.videoIntent)setVideoIntent(adjustment?{adjustment}:{});
 focusTutorChat();
}
async function downloadClassroom({url,format}) {
 if(format==='mp4')toast('正在生成 MP4，完成后会开始下载。');
 const response=await workspaceFetch(url);
 if(!response.ok){
   const error=await response.json().catch(()=>({}));
   throw Error(error.error || '课堂导出未完成。');
 }
 const filename=/filename\*=UTF-8''([^;]+)/i.exec(response.headers.get('Content-Disposition')??'')?.[1];
 const link=document.createElement('a');
 const objectUrl=URL.createObjectURL(await response.blob());
 link.href=objectUrl;
 link.download=filename?decodeURIComponent(filename):'classroom.'+format;
 document.body.append(link);
 link.click();
 link.remove();
 setTimeout(()=>URL.revokeObjectURL(objectUrl),1000);
 if(format==='mp4')toast('MP4 已开始下载。');
}

const classroomStops=new Map();
const playbackKey=({courseId,videoId,roomId,artifactId,version,completedReplay})=>
 JSON.stringify([courseId,videoId,roomId,artifactId,version,completedReplay]);
function latestClassroomPlayback(binding,stored) {
  const previous=classroomStops.get(playbackKey(binding));
  return previous && (!stored || previous.pending || previous.saving || previous.stop.updatedAt>=stored.updatedAt)
    ? previous.stop : stored;
}

async function saveClassroomPlayback(binding,data) {
  const key=playbackKey(binding);
  const entry=classroomStops.get(key) ?? {};
  classroomStops.set(key,entry);
 const {courseId,videoId,completedReplay,...identity}=binding;
  const {page,turn,time,sceneId,clipId,completed}=data;
  const position={page,turn,time,sceneId,clipId,completed};
  if ((entry.saving || entry.stop?.updatedAt) &&
      Object.entries(position).every(([field,value])=>entry.stop[field]===value))return;
  entry.stop={...identity,...position};
  entry.pending=true;
  if(entry.saving)return;
  entry.saving=true;
  let failures=0;
  try {
    const endpoint=videoEndpoint(courseId,videoId)+'/playback';
    while(entry.pending){
      entry.pending=false;
      try{
        const response=await workspaceFetch(endpoint,{method:'POST',keepalive:true,headers:{'Content-Type':'application/json'},
          body:JSON.stringify({...entry.stop,completedReplay})});
        if(response.status===409 || response.status===404){classroomStops.delete(key);return;}
        if(!response.ok)throw Error('停点未保存');
        const {playback}=await response.json();
        if(!playback)throw Error('无停点回执');
        if(!entry.pending)entry.stop=playback;
        failures=0;
      }catch{
        entry.pending=true;
        if(++failures>3){toast('视频停点暂未保存，继续播放时会再试。',true);return;}
        await new Promise(resolve=>setTimeout(resolve,500*2**(failures-1)));
      }
    }
  } finally {entry.saving=false;}
}

function renderAdvisorTabs(visible){
 $('#advisor-modes').hidden=ui.view!=='chat'||!isHead()||!advisorFilesAvailable();
 $('#advisor-overview-tab').setAttribute('aria-pressed',String(!visible));
 $('#advisor-files-tab').setAttribute('aria-pressed',String(visible));
}

function renderHeader(){
 const t=currentTeacher(), head=isHead(t), chat=ui.view==='chat';
 const group=isGroup(t), video=ui.view==='video';
 const modes=$('#course-modes');
 const reading=tutorReader?.visible();
 modes.hidden=!chat || head || group && !reading;
 $('#open-course-video').hidden=head||group;
 $('#open-reader').hidden=(head||group) && !reading;
 composerModel?.sync(chat && !settingsUnavailable() ? ui.teacherId : null, state.getSnapshot().config);
 syncComposerAccess();
 tutorReader?.sync(chat&&(!head||advisorFilesAvailable()));
 $('#workspace').classList.toggle('group-chat',chat&&group);
 $('#board-panel').hidden=!video&&(head||group)&&!tutorReader?.visible();
 $('#advisor-panel').hidden=!chat||!head||!!tutorReader?.visible();
 if(chat && head)renderAdvisor();
 const kind=route?.kind;
 const scope=kind==='files'?route.ids[0]:null;
 const parent=courses().find(c=>c.id===route?.ids[0]);
 const conversation=contactPage(kind);
 const title=conversation?teacherName(t):kind==='records'?'学习记录':kind==='files'?'资料库':
   kind==='plan'?'学习安排':route&&videoPage(route)?'视频课堂':parent?.name||'我的课程';
 const libraryName=scope==='advisor'?'班主任空间':courses().find(c=>c.id===scope)?.name;
 const archived=conversation?archivedChat():Boolean(parent?.archived);
 const owner=conversation&&!head?currentCourse():kind==='records'||route&&videoPage(route)?parent:null;
 const courseLabel=owner?.name||(kind==='course'&&parent?'我的课程':'');
 const identity=conversation&&(head||courseLabel)?`<span class="classroom-mark" aria-hidden="true">${teacherGlyph(t)}</span>`:'';
 const header=$('#header-title');
 const heading=conversation && courseLabel
   ? `<button id="conversation-details" type="button" aria-haspopup="dialog" title="对话详情"><span>${esc(title)}</span><svg class="ui-glyph" aria-hidden="true" viewBox="0 0 24 24"><path d="m7 10 5 5 5-5"/></svg></button>`
   : esc(title);
 const titleHtml=`${identity}<div class="classroom-title">${courseLabel?'<span class="classroom-course"><a href="'+esc(owner?courseAddress(owner.id):'#course')+'">'+esc(courseLabel)+'</a> ›</span>':''}<h1>${heading}</h1></div>${archived?'<span class="archived-caption">已归档</span>':''}`;
 if(header._rendered!==titleHtml){
   const focused=header.contains(document.activeElement);
   header.innerHTML=titleHtml;
   header._rendered=titleHtml;
   if(focused)$('#conversation-details',header)?.focus({preventScroll:true});
 }
 document.title=[courseLabel||libraryName,title,'Mentory'].filter(Boolean).join(' · ');
 $('#group-files').hidden=!chat||!group||!!tutorReader?.visible();
 renderAdvisorTabs(tutorReader?.visible());
 $('#restore-current-course').hidden=showcase||!archived||!conversation;
 $('#message-input').placeholder=showcase?'浏览已保存的对话':archived?'恢复课程后可继续对话。':group?'写给大家，或 @ 群里的老师…':'写下问题，或用 @ 引用…';
 layout?.sync(ui.view);
}
function welcomeHtml(){
 if(isGroup()){
   const names=(currentTeacher().teacherIds||[]).map(id=>teachers().find(t=>t.id===id)?.name).filter(Boolean);
   return '<div class="welcome"><h2>开始讨论</h2><p>'+names.length+' 位老师已加入。输入 @ 可以点名老师。</p></div>';
 }
 const head=isHead();return `<div class="welcome"><h2>${head?'开始安排学习':'开始本课学习'}</h2><p>${head?'我是你的班主任。告诉我最近想学什么、有什么目标，我们一起安排适合你的学习节奏。':'把题目、课件或你自己的解答发给我。我们先找到卡点，再一起写出下一步。'}</p><div class="welcome-pills">${(head?['帮我安排本周的学习','我想先自己尝试，再听提示','添加一门正在学的课']:['先看一下我的课程资料','我想从上次没解决的问题继续','用一个可操作的例子讲给我']).map(p=>`<button class="prompt-pill" data-prompt="${esc(p)}">${p}</button>`).join('')}</div></div>`;}
function messageText(m){if(typeof m.content==='string')return m.content;if(Array.isArray(m.content))return m.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');return m.text||m.message||'';}
function visibleMessageText(m) {
  let text=messageText(m);
  if(m.source?.kind==='group-goal-receipt'){
    const oldCopy={draft:['已登记群目标草案','群目标商定中'],pass:['群目标阶段已通过','已完成群目标的一步'],
      rework:['群目标阶段待返工','群目标的这一步还需调整']};
    const wording=Object.hasOwn(oldCopy,m.source.event)&&oldCopy[m.source.event];
    if(wording){
      const [oldName,newName]=wording;
      if(text===oldName||text.startsWith(oldName+' · '))text=newName+text.slice(oldName.length);
    }
  }
  if(['advisor-handoff','teacher-handoff'].includes(m.source?.kind)) {
    text=text.replace(/\n*(?:#{1,6}\s*)?(?:\*\*)?全局约定(?:\*\*)?\s*\n+#\s*全局学习约定[\s\S]*?(?=\n+(?:#{1,6}\s*)?(?:\*\*)?已有资料|\s*$)/,'\n\n')
      .replace(/\n*(?:#{1,6}\s*)?(?:\*\*)?授课时请留意(?:\*\*)?\s*(?=\n|$)/,'\n\n')
      .replace(/<!--\s*(?:MENTORY|MINDALONG):[^>]*-->/g,'');
  }
  return text.replace(/\n{3,}/g,'\n\n').trim();
}
function savedBoardCaption(submission, messageTime){
 const board=submission?.board;
 const page=board?.pages?.find(item=>item.id===(submission.pageId||board.currentPageId));
 const date=new Date(messageTime||submission?.createdAt);
 const time=Number.isFinite(date.getTime())?date.toLocaleString('zh-CN',{year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}):'';
 return [boardPageTitle(page,submission?.pageTitle),time].filter(Boolean).join(' · ');
}
function widgetAddress(teacherId,pageId,blockId) {
 return '#board/'+[teacherId,pageId,blockId].map(encodeURIComponent).join('/');
}
function boardAddress(){
 const {kind,ids:[teacherId,pageId,blockId],invalid}=parseAddress(location.hash);
 return !invalid&&kind==='board'?{teacherId,pageId,blockId}:null;
}
function chatHref(teacherId,messageId) {
 return '#chat/'+[teacherId,messageId].filter(Boolean).map(encodeURIComponent).join('/');
}
function referenceHref(teacherId,messageId,index) {
 return '#board-submission/'+[teacherId,messageId,...(index==null?[]:[index+1])].map(encodeURIComponent).join('/');
}
function referenceAddress(){
 const {kind,ids:[teacherId,messageId,index],invalid}=parseAddress(location.hash);
 return !invalid&&kind==='board-submission'?{teacherId,messageId,index:index?Number(index)-1:0}:null;
}
function chatAddress(){
 const {kind,ids:[teacherId,messageId],invalid}=parseAddress(location.hash);
 return !invalid&&kind==='chat'?{teacherId,messageId}:null;
}
let journal, entry, route, reading, pendingIntent;
const settingsAddress=id=>addressOf('settings',id?[id]:[]);
const recordsAddress=id=>addressOf('records',[id]);
const contactPage=kind=>['chat','board','board-submission'].includes(kind);
const videoPage=({kind,ids})=>kind==='video'||kind==='course'&&ids[1]==='videos';

function resumeNavigation(){
 if(pendingIntent && !ui.sending && !ui.captureLock)void navigate(pendingIntent).catch(handleError);
}
function replacePosition(address,extra={}){
 if(changingWorkspace||!entry||location.hash!==entry.address)return;
 entry=journal.remember({...entry,...extra,address});
 route=parseAddress(address);
 history.replaceState(entry,'',address);
}
function returnToSource(parent){
 if(entry && journal.read(history.state,location.hash)?.id===entry.id && journal.source(entry)){
   history.back();
   return;
 }
 void navigate({address:parent,replace:true}).catch(handleError);
}
function parentFor({kind,ids:[id,child]}){
 if(contactPage(kind) && contacts().some(t=>t.id===id))return chatHref(id);
 if(kind==='plan')return '#plan';
 if(kind==='files')return addressOf('files',[courses().some(c=>c.id===id)?id:'advisor']);
 if(kind==='settings')return settingsUnavailable()?chatHref(headTeacher().id):settingsAddress('connection');
 if(courses().some(c=>c.id===id))return kind==='records'&&child?recordsAddress(id):courseAddress(id);
 return '#course';
}
function validTarget(target){
 const {kind,ids:[id]}=target;
 if(target.invalid)return false;
 if(contactPage(kind))return contacts().some(t=>t.id===id && (kind==='chat'||t.role==='tutor'));
 if(kind==='settings')return !settingsUnavailable()&&(!id||hasSettingsSection(id));
 if(kind==='plan'||kind==='files'&&id==='advisor'||kind==='course'&&!id)return true;
 return courses().some(c=>c.id===id);
}

async function navigate(intent){
 if(changingWorkspace)return;
 if(ui.sending||ui.captureLock){pendingIntent=intent;return;}
 pendingIntent=null;
 const request=++navigationRequest;
 const space=state.getSnapshot().workspace.id;
 const current=()=>!changingWorkspace && space===state.getSnapshot().workspace.id && request===navigationRequest;
 const {traverse,initial,options={}}=intent;
 let {address,replace}=intent;
 const previous=entry;
 const incoming=traverse && journal.read(history.state,location.hash);
 function restore(){
   if(!current()||!previous||!traverse)return;
   if(incoming && incoming.index!==previous.index)history.go(previous.index-incoming.index);
   else history.replaceState(previous,'',previous.address);
 }
 if(settingsPage&&!settingsPage.canLeave()){restore();return;}
 // Switching the side panel does not retire the conversation or its save queue.
 const requested=parseAddress(address);
 const inRoom=!requested.invalid && (videoPage(requested)&&hasVideoChat(requested.ids[0]) ||
   contactPage(requested.kind)&&requested.ids[0]===ui.teacherId&&!interruptedReading);
 if(!initial && !settingsPage){
   if(!inRoom && ui.view==='chat' && ui.detail && !await prepareNavigation(request)){restore();return;}
   if(!current())return;
   if(ui.video)await pauseArtifactPlayer();
   if(!current())return;
 }
 reading?.abort();
 reading=new AbortController();
 if(!address)address=chatHref(headTeacher().id);
 let target=parseAddress(address);
 if(target.kind==='files'&&!target.ids.length&&!target.invalid){
   address=addressOf('files',[libraryScopeForEntry()],target.query);
   target=parseAddress(address);
 }
 if(!target.invalid && !validTarget(target) && !initial && target.kind!=='settings'){
   try{await pullState({signal:reading.signal});}
   catch(error){if(!current())return;restore();throw error;}
   if(!current())return;
 }
 if(!validTarget(target)){
   toast(target.kind==='lesson'?'这个地址无法打开，已返回课程空间。':'这个地址已失效，已返回可用的上一级页面。');
   address=parentFor(target);
   target=parseAddress(address);
   replace=true;
 }
 const same=previous?.address===address;
 const retained=traverse?incoming:(same||replace)&&previous;
 if(!traverse && previous && !retained){
   replacePosition(previous.address,{anchor:{focus:document.activeElement?.id,
     scroll:$(ui.view==='chat'?'#chat-scroll':'#content-view').scrollTop},galleryKey:intent.galleryKey});
 }
 const next=retained || journal.create(address,traverse?undefined:entry);
 const origin=target.kind==='files'?(next.origin || (ui.view==='files'?entry?.origin:ui.view==='chat'&&!initial?ui.teacherId:null)):null;
 const companion=videoPage(target)&&hasVideoChat(target.ids[0])&&(!traverse || !incoming || incoming.companion===ui.teacherId)?ui.teacherId:null;
 entry=journal.remember({...next,address,origin,companion,galleryKey:intent.galleryKey??next.galleryKey});
 route=target;
 history[traverse||replace||same?'replaceState':'pushState'](entry,'',address);
 const [id,child]=target.ids;
 const resume=settingsPage && settingsPage.parked===entry.id && previous.source===address;
 if(settingsPage && target.kind!=='settings')settingsPage.leave();
 if(resume){
   if(ui.video)Object.assign(ui.video,{request,address});
   if(ui.detail && ui.view==='chat' || ui.view==='plan' || ui.video){
     renderNavigation();renderHeader();return;
   }
 }
 if(referenceHistory?.address!==address)referenceHistory?.dialog.close();
 if($('#modal').open)closeModal();
 if(target.kind==='settings'){
   showSettings(id,options.returnToDraft,initial?null:previous?.id);
   renderNavigation();document.title='设置 · Mentory';return;
 }
 releaseStaleWorkspaceLock();
 try{
   if(target.kind==='video')return await openVideo(id,child,target.query,request,address);
   if(videoPage(target))return await openCourseVideos(courses().find(c=>c.id===id),request,address);
   if(target.kind==='course')return await openCourseHome(id,request,address);
   if(target.kind==='records')return await showRecords(id,child,request,address);
   if(target.kind==='files'){
     await enterView('files',id,options.path,request,options);
     if(!current()||library.currentScope()!==id)return;
     if(child)await library.openPlan();
     else if(target.query.has('doc')){
       const opened=await library.openDocument(target.query.get('doc'),Number(target.query.get('page')));
       if(current()&&opened===false)replacePosition(addressOf('files',[id]));
     }
     return;
   }
   if(target.kind==='plan')return await enterView('plan',null,null,request);
   if(target.kind==='board-submission')return await openBoardReference(referenceAddress(),address,request);
   if(target.kind==='board')return await openBoardAddress(request);
   await enterTeacher(id,request,{...options,messageId:child,preserveExpansion:initial&&Boolean(incoming)});
   if(!current()||ui.detail?.teacher?.id!==id)return;
   if(options.file)tutorReader.open(options.file.id,options.page?{page:options.page}:null,options.file);
   else if(target.query.has('doc')){
     const doc=target.query.get('doc'),file=list(readerCourse()?.materials).find(f=>f.id===doc);
     if(file)tutorReader.open(doc,{page:Number(target.query.get('page'))||1},file);
     else{replacePosition(chatHref(id));toast('这份资料已不可用，已返回对话。');}
   }
 }catch(error){
   if(current()&&error.name!=='AbortError')throw error;
 }finally{
   if(current()&&traverse&&incoming?.anchor&&!child){
     const {focus,scroll}=incoming.anchor;
     $(ui.view==='chat'?'#chat-scroll':'#content-view').scrollTop=scroll;
     if(focus)document.getElementById(focus)?.focus({preventScroll:true});
   }
 }
}
function clearBoardAddress() {
 if(boardAddress()){
   interruptedReading=null;
   replacePosition(chatHref(ui.teacherId));
   const reading=boardReading.measure();
   if(reading)boardReading.mount(ui.renderer,reading,{settle:false});
 }
}
async function openBoardReference({teacherId,messageId,index},address,request) {
 if(referenceHistory?.address===address&&referenceHistory.dialog.open)return;
 if(!teachers().some(t=>t.id===teacherId&&!isHead(t))){
   toast('这间课堂不在当前学习空间。');
   return;
 }
 if(ui.teacherId!==teacherId||ui.view!=='chat'||!ui.detail||ui.video||ui.courseVideos)
   await enterTeacher(teacherId,request,{messageId});
 if(ui.teacherId!==teacherId||ui.view!=='chat'||!currentNavigation(request,address))return;
 renderNavigation();renderHeader();
 if(referenceHistory?.address===address&&referenceHistory.dialog.open)return;
 const source=list(ui.detail?.messages).find(m=>m.id===messageId&&m.role==='user');
 const reference=storedBoardReferences(source)[index];
 if(!reference){replacePosition(chatHref(teacherId,source?.id));toast('找不到这次提问保存的板书引用。');return;}
 const submission=source.submission;
 let dismissing=false;
 const dialog=openBoardHistory({
   api:readPage,teacherId,messageId,submission,imageUrl:submission?.imageUrl,createdAt:source.createdAt,
   reference,
   onDismiss:()=>{
     if(dismissing)return;
     dismissing=true;
     if(location.hash!==address){dialog.close();return;}
     returnToSource(chatHref(teacherId,messageId));
   },
   onClose:()=>{if(referenceHistory?.dialog===dialog)referenceHistory=null;}
 });
 referenceHistory={address,dialog};
}
function referenceHint(ref){
 const label=contextLabel(ref),course=courses().find(c=>c.id===ref.courseId);
 if(ref.type==='course'||!course)return label;
 if(ref.type==='teacher'){
   const peers=teachers().filter(t=>t.courseId===ref.courseId&&t.name===ref.name);
   const index=peers.findIndex(t=>t.id===ref.id);
   if(peers.length>1&&index>=0)return course.name+' · '+label+'（同名老师中的第 '+(index+1)+' 位）';
 }
 return course.name+' · '+label;
}
const boardHistoryGlyph = '<svg class="ui-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4.5h18M4.5 5v12h9M8 21l2.5-4M9 9h7M9 12h3"/><circle cx="18" cy="16.5" r="4.4"/><path d="M18 14v2.5l1.5 1"/></svg>';
const planGlyph = '<svg class="ui-glyph" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15" rx="3"/><path d="M8 3v4m8-4v4M4 10h16m-13 5 2 2 4-4"/></svg>';

function fileControl(label, title, url, action='') {
  if(showcase && url?.startsWith('/showcase-source/'))
    return '<button type="button" class="message-reference message-file" data-showcase-protected title="' + esc(title) + '">' + label + '</button>';
  if (url) return '<a class="attachment-link message-file" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer" title="' + esc(title) + '"' + action + '>' + label + '</a>';
  if (action) return '<button type="button" class="message-reference message-file" title="' + esc(title) + '"' + action + '>' + label + '</button>';
  return '<span class="message-file resource-unavailable" title="' + esc(title) + '">' + label + '</span>';
}

function sameMaterial(ref, file) {
  return (ref.materialId && ref.materialId === file.id) || (ref.url && ref.url === (file.url || file.href));
}
function wholeReference(ref) {
  return ref.scope === 'file' || (ref.page == null && ref.offset == null && !ref.region && !ref.quote && !ref.comment);
}

function originalAttachmentUrl(message,index) {
  return (isGroup() || ['user','student'].includes(message.role??message.kind)) && message.id
    ? `/api/teachers/${encodeURIComponent(ui.teacherId)}/messages/${encodeURIComponent(message.id)}/attachments/${index}` : '';
}

function readAttachmentAction(message,index,original) {
  return ' data-read-attachment="' + esc(message.id) + '" data-file-index="' + index + '"'
    + (original ? ' data-original-attachment="' + esc(original) + '"' : '');
}

function materialCitations(message, refs, canRead) {
  const attachments = list(message.attachments);
  const labels = refs.map(ref => {
    const kind = ref.region ? '选区' : ref.quote ? '选文' : '';
    const sharedWithUpload = !wholeReference(ref) && attachments.some(file => sameMaterial(ref,file));
    if (!sharedWithUpload && !refs.some(other => other !== ref && other.name === ref.name)) return kind;
    const place = ref.page ? '第 ' + ref.page + ' 页' : ref.offset != null ? '字符 ' + (ref.offset + 1) + ' 起' : '';
    return [place, kind || (ref.comment ? '批注' : '')].filter(Boolean).join(' · ') || '整份';
  });
  return refs.map((ref, index) => {
    const name = ref.name || '课程资料', description = labels[index];
    const matching = labels.flatMap((label, i) => label === description && refs[i].name === ref.name ? [i] : []);
    const hint = matching.length > 1 ? description + ' ' + (matching.indexOf(index) + 1) : description;
    const label = fileIcon(name) + '<span class="resource-name">' + esc(name) + '</span>'
      + (hint ? '<small class="reference-kind">' + esc(hint) + '</small>' : '');
    const attachmentIndex=wholeReference(ref) ? attachments.findIndex(file=>sameMaterial(ref,file)) : -1;
    const original=attachmentIndex>=0 && originalAttachmentUrl(message,attachmentIndex);
    const url = ref.redacted ? ref.url : original || (ref.url && (ref.page ? ref.url.split('#')[0] + '#page=' + encodeURIComponent(ref.page) : ref.url));
    const title = citationLabel({...ref, name});
    if(ref.redacted)return fileControl(label,title,url);
    if(original && attachments[attachmentIndex].archiveDownload===true)
      return fileControl(label, '在资料中打开 ' + title, original, readAttachmentAction(message,attachmentIndex,original));
    if (message.id && (canRead(ref.materialId, ref.courseId, ref.courseId==='advisor'?ref.url:undefined) ||
        ref.courseId==='advisor' && ref.url?.startsWith('/files/courses/'))) {
      return fileControl(label, '在资料中打开 ' + title, url, ' data-read-reference="' + esc(message.id) + '" data-ref-index="' + index + '"'
        + (original ? ' data-original-attachment="' + esc(original) + '"' : ''));
    }
    // Archived sources and old URL-only citations still carry their saved notes.
    if (ref.quote || ref.comment || ref.region) {
      return '<details class="past-reference"><summary class="message-reference message-file" title="' + esc('查看保存的引用 ' + title) + '">' + label + '</summary><div><strong>' + esc(title) + '</strong>'
        + (ref.quote ? '<blockquote>' + esc(ref.quote) + '</blockquote>' : '') + (ref.comment ? '<p>' + esc(ref.comment) + '</p>' : '')
        + (url ? '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">打开原件</a>' : '') + '</div></details>';
    }
    return fileControl(label, title, url);
  }).join('');
}

function messageResources(m, canRead) {
  const refs = list(m.references), resources = [materialCitations(m, refs, canRead)];
  for (const [i,file] of list(m.attachments).entries()) {
    const name = file.name || file.originalName || '课程附件', source = file.url || file.href;
    const original=originalAttachmentUrl(m,i),url=showcaseMedia(file.redacted?source:original||source);
    // The original message remains addressable even after routing the ZIP to a course.
    const archiveOriginal=original && file.archiveDownload===true;
    const cited = refs.filter(ref => sameMaterial(ref,file));
    if (!cited.some(ref => wholeReference(ref) && (archiveOriginal || ref.url || canRead(ref.materialId, ref.courseId)))) {
      const label = fileIcon(name) + '<span class="resource-name">' + esc(name) + '</span>' + (cited.length ? '<small class="reference-kind">整份</small>' : '');
      const action = m.id && (archiveOriginal || file.directory || canRead(file.id, file.courseId, source) || showcase && original && file.mime==='application/pdf')
        ? readAttachmentAction(m,i,original) : '';
      resources.push(fileControl(label, action ? '在资料中打开 ' + name : name, url, action));
      if(isGroup() && original && !file.directory)
        resources.push('<a class="message-reference" href="' + esc(original+'?download=1') +
          '" download aria-label="' + esc('下载 '+name) + '">下载</a>');
    }
    if (isImageAttachment(file) && hasBoard() && (file.id || file.url)) {
      resources.push('<button type="button" class="message-reference" data-put-image="' + esc(file.id || file.url) + '" title="' + esc('把' + name + '放到黑板') + '"' + (locked() ? ' disabled' : '') + '>放到黑板</button>');
    }
  }
  const contexts = m.contextReferences?.length ? m.contextReferences : (m.courseReference ? [{...m.courseReference, type:'course'}] : []);
  for (const ref of contexts) {
    if (ref.type==='learning-record'||ref.type==='plan-basis') {
      resources.push('<a class="message-reference" href="'+esc(learningRecordAddress(ref.courseId,ref.id))+'">'+(ref.type==='plan-basis'?'查看学习安排依据':'查看所引用的原答')+'</a>');
      continue;
    }
    const target = ref.type === 'teacher' && teachers().find(t => t.id === ref.id);
    const mark = target ? teacherGlyph(target) : contextGlyph(ref.type);
    const hint = esc(ref.type==='course'?'打开'+ref.name+'的课程资料':referenceHint(ref));
    resources.push('<button type="button" class="message-reference course-citation" data-open-context="' + esc(ref.id) + '" data-context-type="' + esc(ref.type) + '" title="' + hint + '" aria-label="' + hint + '">' + mark + '<span>' + esc(contextLabel(ref)) + '</span></button>');
  }
  if (m.planReference) resources.push('<button type="button" class="message-reference" data-plan-reference="' + esc(m.planReference.id) + '">' + planGlyph + '<span>学习安排 · ' + esc(m.planReference.title) + '</span></button>');
  for (const link of list(m.courseLinks)) resources.push('<button type="button" class="message-reference" data-course-link="' + esc(link.teacherId) + '" data-course-message="' + esc(link.messageId || '') + '">' + contextGlyph('teacher') + '<span>' + esc(link.label) + '</span></button>');
  if(m.continuationOf)resources.push('<button type="button" class="message-reference" data-course-link="' + esc(ui.teacherId) + '" data-course-message="' + esc(m.continuationOf) + '">查看原问题</button>');
  for (const link of list(m.boardLinks)) resources.push('<a class="message-board-link" data-board-location href="' + esc(widgetAddress(ui.teacherId,link.pageId,link.blockId)) + '" title="在本课黑板打开"><span>看黑板</span><b data-board-title>' + esc(link.label) + '</b></a>');
  const referenceSource=m.boardReferenceMessageId
    ? list(ui.detail?.messages).find(message=>message.id===m.boardReferenceMessageId) : m;
  for(const [index,ref] of storedBoardReferences(referenceSource).entries()){
    const multiple=referenceSource.boardReferences?.length>1;
    const caption=[ref.pageTitle,ref.passage?.quote||ref.formula?.tex||ref.blockTitle].filter(Boolean).join(' · ');
    const label=multiple?(m.role==='user'?'查看第 ':'回到提问的第 ')+(index+1)+' 处'
      : m.role==='user'?'查看引用的原板书':'回到提问的这一步';
    resources.push('<a class="message-reference snapshot-link" data-board-reference-link href="' + esc(referenceHref(ui.teacherId,referenceSource.id,multiple?index:undefined)) + '" title="' + esc(caption||label) + '">' + boardHistoryGlyph + '<span>' + label + '</span></a>');
  }
  const board = m.submission;
  const picture = board?.imageUrl;
  if (board) resources.push('<button type="button" class="message-reference snapshot-link" data-snapshot="' + esc(picture) + '" data-message="' + esc(m.id) + '" title="' + esc(savedBoardCaption(board,m.createdAt) || '查看当时板书') + '">' + boardHistoryGlyph + '<span>查看当时板书</span></button>');
  const body = resources.join('');
  return body ? '<footer class="message-tools message-resources" role="group" aria-label="本条消息的资料与操作">' + body + '</footer>' : '';
}

function handoffReceipts(message) {
  return list(message.handoffs).map(receipt=>{
    const tutor=teachers().find(teacher=>teacher.id===receipt.teacherId);
    const name=tutor?handoffTeacherLabel(tutor,handoffPeers()):'接手老师';
    const pending=['queued','running'].includes(receipt.status);
    return `<section class="handoff-receipt" data-handoff-receipt="${esc(receipt.id)}">
      <p><strong>${esc(name)}</strong> · ${receipt.reply?'已回复':pending?'正在接手':'接手未完成'}</p>
      <p>${esc(receipt.stuckPoint)}</p>
      ${receipt.reply?`<div class="message-content">${markdown(receipt.reply.text)}</div>
        <a class="message-reference" data-handoff-reply href="${esc(chatHref(receipt.teacherId,receipt.reply.id))}">打开${esc(name)}的回复</a>`:''}
    </section>`;
  }).join('');
}

const currentSecret = card => list(ui.detail?.secretRequests).find(request=>request.id===card.id) ?? {...card,status:'closed'};

function recoveryHtml(run, withLabel=false) {
  const code=run.errorCode||run.code;
  const label=code==='CANCELLED_BY_USER'?'已停止':run.status==='interrupted'?'已中断':'辅导未完成';
  const text=run.studentError||run.error||'原问题和提交的板书已保留。';
  const pending=list(run.groupPendingTeacherIds);
  const remaining=pending.length
    ? '<p>还在等 '+pending.length+' 位老师。'+pending.map(id=>teachers().find(t=>t.id===id)?.name).filter(Boolean).slice(0,6).map(esc).join('、')+'</p>'
    : '';
  const retry=code==='GROUP_ROSTER_CHANGED'?'':`<button type="button" data-retry="${esc(run.id)}">${pending.length?'请剩余老师继续':'继续这次辅导'}</button>`;
  return `<div class="message-error">${withLabel?`<strong>${label}</strong> · `:''}${esc(text)}${remaining}${retry}</div>`;
}

function messageVideoJobs(messageId) {
 const jobs=list(ui.detail?.videoJobs).filter(job=>job.proposalMessageId===messageId);
 return jobs.filter(job=>!jobs.some(later=>later.retryOf===job.id));
}

function messageHtml(m, canRead, resolveUrl) {
  const role = m.role || m.kind, user = role === 'user' || role === 'student';
  const source = m.source?.kind, review = source === 'lesson-review' && role === 'system';
  const text = visibleMessageText(m);
  if (review) return '';
  if (role === 'system' && source !== 'advisor-post') {
    if(source==='course-handoff-incoming')return '<article class="message system delegation-notice" data-message-id="'+esc(m.id)+'"><strong>同课接手请求</strong><p>'+esc(text)+'</p>'+messageResources(m,canRead)+'</article>';
    if (source === 'delegation') {
      const from = teachers().find(t => t.id === m.source.fromTeacherId);
      return '<div class="message system delegation-notice"><strong>'+teacherGlyph(from||{role:'advisor'})+' 来自' + esc(from ? teacherName(from) : '班主任') + '</strong><p>' + esc(text.replace(/^班主任委派[：:]\s*/, '')) + '</p></div>';
    }
    return '<div class="message system">' + esc(text) + '</div>';
  }
  const date = new Date(m.createdAt || m.at || m.timestamp);
  const time = Number.isFinite(date.getTime()) ? date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}) : '';
  const author = isGroup() && m.authorTeacherId ? teachers().find(t => t.id === m.authorTeacherId) : null;
  const handoff = source === 'advisor-handoff' || source === 'teacher-handoff';
  const handoffTeacher = handoff && teachers().find(t => t.id === m.source.fromTeacherId);
  const authorName = m.authorName || author?.name || teacherName();
  const advisorAuthor=m.authorTeacherId==='advisor' || role==='assistant'&&!m.authorTeacherId&&isHead();
  const name = user ? '我' : handoff ? (handoffTeacher ? teacherName(handoffTeacher) : '课程交接') : advisorAuthor&&authorName==='伴知班主任' ? '班主任' : authorName;
  const speaker = handoff ? handoffTeacher ?? {id:m.source.fromTeacherId,role:source==='advisor-handoff'?'advisor':'tutor'}
    : source==='advisor-post' ? author ?? {role:'advisor'} : author ?? currentTeacher();
  const avatar = user ? '我' : teacherGlyph(speaker);
  const modelCaption = !user && m.modelSelection?.model && composerModel ? composerModel.caption(m.modelSelection) : '';
  const modelByline = modelCaption ? '<span class="message-model" title="' + esc('本轮模型与思考强度 · ' + modelCaption) + '">' + esc(modelCaption) + '</span>' : '';
  const content = text || (!user && m.recoveryAvailable!==false && !m.question && !m.views?.length && !m.secretRequests?.length && hasBoard() ? '老师已更新右侧黑板。' : '');
  const question = m.question ? renderNativeQuestion(m.question, m.question.id===ui.detail?.pendingQuestion?.id) : '';
  const views = (m.views??[]).map(renderNativeView).join('');
  const secrets = (m.secretRequests??[]).map(card=>renderSecretRequest(currentSecret(card))).join('');
  const videoJobs = role==='assistant'?messageVideoJobs(m.id).map(job=>renderVideoJob(job,{busy:currentCourse()?.archived})).join(''):'';
  const actions = m.id ? '<button type="button" class="message-actions-trigger" data-message-actions aria-label="消息操作" aria-expanded="false" aria-controls="message-actions" title="消息操作"><svg class="ui-glyph" aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" stroke="none"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg></button>' : '';
  return '<article class="message ' + (user ? 'user' : 'assistant') + '" data-message-id="' + esc(m.id) + '">'
    + '<div class="message-top"><span class="message-avatar" aria-hidden="true">' + avatar + '</span><span>' + esc(name) + '</span>'
    + (handoff ? '<span class="handoff-label">课程交接</span>' : '') + (m.continuationOf?'<span class="handoff-label">独立续答</span>':'')
    + (m.replyIncomplete?'<span class="message-model">辅导未完成</span>':'') + modelByline + '<time>' + time + '</time>' + actions + '</div>'
    + (role==='assistant'?renderMessageActivity(m):'')
    + (content ? '<div class="message-content">' + markdown(content,{resolveUrl}) + '</div>' : '') + question + views + secrets + videoJobs
    + messageResources(m, canRead) + handoffReceipts(m)
    + (m.recovery?recoveryHtml(m.recovery,true):m.error && m.recoveryAvailable!==false?recoveryHtml({id:m.runId||m.id,error:typeof m.error==='string'?m.error:m.error.message}):'') + '</article>';
}
let advisorDay, advisorMidnight;
const advisorVisible=()=>ui.view==='chat' && isHead() && !$('#advisor-panel').hidden && document.visibilityState==='visible';
function renderAdvisor(){
 const root=$('#advisor-panel'), active=document.activeElement;
 const day=root.contains(active)?active.dataset.day:null;
 const now=new Date(), date=now.toDateString(), id=state.getSnapshot().workspace?.id;
 const freshDay=advisorDay?.id!==id || advisorDay?.date!==date;
 const previousScroll=freshDay?undefined:$('.heat-scroll',root)?.scrollLeft;
 advisorDay={id,date};
 root.innerHTML=advisorOverview(state.getSnapshot(),now);
 const scroll=$('.heat-scroll',root);
 const restoreScroll=()=>{if(scroll?.isConnected)scroll.scrollLeft=previousScroll ?? scroll.scrollWidth;};
 restoreScroll();
 if(root.hidden)requestAnimationFrame(restoreScroll);
 if(day)root.querySelector('[data-day="'+CSS.escape(day)+'"]')?.focus({preventScroll:true});
 if(freshDay || !advisorMidnight){
   clearTimeout(advisorMidnight);
   const midnight=new Date(now.getFullYear(),now.getMonth(),now.getDate()+1,0,0,1);
   advisorMidnight=setTimeout(()=>{
     advisorMidnight=undefined;
     if(advisorVisible())renderAdvisor();
   },midnight-now);
 }

}
let transcript,questionReceipt,streamFrame=0;
function htmlNode(html) {
 const template=document.createElement('template');template.innerHTML=html;
 for(const title of template.content.querySelectorAll('[data-board-title]'))typesetMathElement(title,{inlineMarkdown:true});
 return template.content.firstElementChild;
}
function conversationSurface() {
 const host=$('#messages');
 if(transcript?.teacher===ui.teacherId && transcript.history.parentElement===host)return transcript;
 const history=document.createElement('div'),welcome=document.createElement('div'),setup=document.createElement('div'),stream=document.createElement('div'),card=document.createElement('div'),error=document.createElement('div');
 host.replaceChildren(welcome,history,setup,stream,card,error);
 transcript={teacher:ui.teacherId,history,welcome,setup,stream,card,error,rows:new Map(),streamText:'',streamId:null};
 return transcript;
}
function messageVersion(message, canRead, linksVersion) {
 const {submission,snapshot,attachments,references,calculations,...rest}=message;
 const board=submission||snapshot;
 // The transcript links to a saved board, whose full drawing can span several pages.
 const fileLinks=list(attachments).map(f=>[f.name,f.originalName,f.id,f.url,f.href,f.archiveDownload===true,isImageAttachment(f),canRead(f.id,f.courseId,f.url||f.href)]);
 const citations=list(references).map(r=>[r.materialId,r.courseId,r.name,r.url,r.scope,r.page,r.offset,r.quote,r.quoteStart,r.region,r.comment,canRead(r.materialId,r.courseId,r.courseId==='advisor'?r.url:undefined)]);
 return JSON.stringify([rest,fileLinks,citations,board&&[typeof board==='string'?board:board.url,board.imageUrl,board.screenshotUrl,savedBoardCaption(board,message.createdAt)],teacherName(),courseName(),
   message.question && message.question.id===ui.detail?.pendingQuestion?.id,message.secretRequests?.map(currentSecret),
   message.role==='assistant'?messageVideoJobs(message.id):null,currentCourse()?.archived,linksVersion]);
}
function updateHistory(surface,messages) {
 const stale=surface.rows,rows=new Map();
 const course=readerCourse(),files=new Map([...list(course?.materialHistory),...list(course?.materials)].map(file=>[file.id,file.url]));
 const materialLinks=new Map(showcase?Object.entries(course?.mediaLinks??{}):[]);
 const root=course?.workDir && course.workDir+'/';
 for(const file of list(course?.materials)){
   if(!file.url?.startsWith(showcase?'/showcase-data/media/':'/files/'))continue;
   if(file.relativePath)materialLinks.set(file.relativePath,file.url);
   if(root && file.sourcePath?.startsWith(root))materialLinks.set(file.sourcePath.slice(root.length),file.url);
 }
 surface.resolveUrl=value=>{
   if(!value || /^(?:[a-z][\w+.-]*:|\/|[?#])/i.test(value))return;
   const [,path,suffix]=value.match(/^([^?#]+)(.*)$/)??[];
   try{
     const target=materialLinks.get(decodeURIComponent(path).replace(/^\.\//,''));
     if(target)return target+suffix;
   }catch{}
 };
 const signature=JSON.stringify([...materialLinks]);
 if(surface.linksSignature!==signature){
   surface.linksSignature=signature;
   surface.linksVersion=(surface.linksVersion||0)+1;
 }
 const linksVersion=surface.linksVersion;
 const archives=new Set([...list(course?.collections),...list(course?.collectionHistory)].map(collection=>collection.id));
 const canRead=(id,courseId,url)=>{
   if(!id||!course||(courseId&&courseId!==course.id))return false;
   if(id.startsWith('entry:'))return archives.has(id.split(':',2)[1]);
   if(course.id==='advisor'&&url?.startsWith('/files/headteacher/originals/'))return true;
   return files.has(id)&&(!url||files.get(id)===url);
 };
 for(const [index,message] of messages.entries()){
   const key=message.id,version=messageVersion(message,canRead,message.text?.includes('](')?linksVersion:undefined);
   let row=stale.get(key);
   if(!row||row.version!==version){
     const node=htmlNode(messageHtml(message,canRead,surface.resolveUrl));
     if(!node)continue;
     if(row){
       const previousActivity=row.node.querySelector('.message-activity');
       const activity=node.querySelector('.message-activity');
       const restoreActivityFocus=previousActivity?.contains(document.activeElement);
       if(activity&&previousActivity?.open)activity.open=true;
       row.node.replaceWith(node);
       if(activity&&restoreActivityFocus)activity.querySelector('summary').focus({preventScroll:true});
     }
     row={node,version};
   }
   rows.set(key,row);
 }
 for(const [key,row] of stale)if(!rows.has(key))row.node.remove();
 let cursor=surface.history.firstElementChild;
 for(const {node} of rows.values()){
   if(node!==cursor)surface.history.insertBefore(node,cursor);
   cursor=node.nextElementSibling;
 }
 surface.rows=rows;
}
function followScroll(scroller) {
 const selection=window.getSelection();
 return !scroller.contains(document.activeElement) && !(selection&&!selection.isCollapsed&&scroller.contains(selection.anchorNode)) && scroller.scrollHeight-scroller.scrollTop-scroller.clientHeight<40;
}
function jumpToMessage(messageId) {
 const node=transcript?.teacher===ui.teacherId && transcript.rows.get(messageId)?.node;
 if(!node){if(chatAddress()?.messageId)replacePosition(chatHref(ui.teacherId));toast('找不到这条对话消息。');return;}
 node.tabIndex=-1;
 node.focus({preventScroll:true});
 node.scrollIntoView({block:'center',behavior:'auto'});
}
function receiptQuestion() {
 if(!questionReceipt || questionReceipt.activation!==chatActivation || ui.view!=='chat')return;
 const message=list(ui.detail?.messages).find(item=>item.role==='user' && item.runId===questionReceipt.runId);
 return transcript?.teacher===ui.teacherId ? transcript.rows.get(message?.id)?.node : undefined;
}
function renderQuestionReceipt() {
 const receipt=$('#question-receipt'), status=$('[role=status]',receipt);
 const question=receiptQuestion(), scroller=$('#chat-scroll');
 const alreadyReached=question && question.getBoundingClientRect().top < scroller.getBoundingClientRect().bottom-24;
 if(alreadyReached)questionReceipt=null;
 receipt.hidden=!question||alreadyReached;
 const label=receipt.hidden?'':questionReceipt.label;
 if(status.textContent!==label)status.textContent=label;
}
function bindConversationActions() {
 const messages=$('#messages'),scroller=$('#chat-scroll'),latest=$('#latest-message'),menu=$('#message-actions');
 let opener;
 const closeMenu=()=>{if(menu.matches(':popover-open'))menu.hidePopover();};
 messages.addEventListener('click',event=>{
   const trigger=event.target.closest('[data-message-actions]');
   if(!trigger)return;
   if(menu.matches(':popover-open')){
     closeMenu();
     if(opener===trigger)return;
   }
   const messageId=trigger.closest('[data-message-id]')?.dataset.messageId;
   const message=list(ui.detail?.messages).find(item=>item.id===messageId);
   if(!message)return;
   opener=trigger;
   $('[data-message-action="copy"]',menu).disabled=!messageText(message);
   $('[data-message-action="tools"]',menu).hidden=!message.toolReceipts?.some(receipt=>toolActivityTitle(receipt.name));
   $('[data-message-action="handoff"]',menu).hidden=!handoffCandidates(message).length;
   menu.showPopover({source:trigger});
   const box=trigger.getBoundingClientRect();
   const left=Math.max(8,Math.min(innerWidth-menu.offsetWidth-8,box.right-menu.offsetWidth));
   const top=box.bottom+menu.offsetHeight+8<=innerHeight?box.bottom+4:Math.max(8,box.top-menu.offsetHeight-4);
   menu.style.left=left+'px';
   menu.style.top=top+'px';
 });
 menu.addEventListener('beforetoggle',event=>opener?.setAttribute('aria-expanded',String(event.newState==='open')));
 menu.addEventListener('click',async event=>{
   const action=event.target.closest('[data-message-action]')?.dataset.messageAction;
   if(!action)return;
   const messageId=opener?.closest('[data-message-id]')?.dataset.messageId;
   const message=list(ui.detail?.messages).find(item=>item.id===messageId);
   closeMenu();
   opener?.focus({preventScroll:true});
   if(!message)return;
   if(action==='tools'){showModal('这一轮的过程','',renderToolList(message.toolReceipts));return;}
   if(action==='handoff'){showCourseHandoff(message);return;}
   const link=action==='link';
   const value=link?new URL(chatHref(ui.teacherId,message.id),location.href).href:messageText(message);
   try{
     await navigator.clipboard.writeText(value);
     toast(link?'已复制本地链接。':'已复制消息原文。');
   }catch{toast('无法写入剪贴板。请检查浏览器的剪贴板权限。',true);}
 });
 const updateLatest=()=>{
   latest.hidden=scroller.scrollHeight-scroller.scrollTop-scroller.clientHeight<160;
   renderQuestionReceipt();
 };
 scroller.addEventListener('scroll',()=>{closeMenu();updateLatest();},{passive:true});
 const observer=new ResizeObserver(updateLatest);
 observer.observe(scroller);
 observer.observe(messages);
 $('#question-receipt button').onclick=()=>{
   const id=receiptQuestion()?.dataset.messageId;
   if(!id)return;
   questionReceipt=null;
   renderQuestionReceipt();
   if(chatAddress()?.messageId)replacePosition(chatHref(ui.teacherId,id));
   jumpToMessage(id);
 };
 latest.onclick=()=>{
   questionReceipt=null;
   renderQuestionReceipt();
   const input=$('#message-input');
   if(input.disabled){
     scroller.tabIndex=-1;
     scroller.focus({preventScroll:true});
   }else input.focus({preventScroll:true});
   scroller.scrollTop=scroller.scrollHeight;
   if(chatAddress()?.messageId)replacePosition(chatHref(ui.teacherId));
   updateLatest();
 };
 window.addEventListener('resize',closeMenu);
}
function renderStream() {
 const surface=transcript;
 if(!surface||surface.teacher!==ui.teacherId||!surface.stream.isConnected)return;
 const phase=ui.toolPhase;
 const activeRun=runOf();
 const receiptRun=phase?.runId && (phase.runId===ui.streamRun||phase.runId===(activeRun?.id||activeRun?.runId));
 const runId=receiptRun?phase.runId:ui.streamRun;
 const final=runId && runId===surface.finalRun;
 const text=final||runId!==ui.streamRun?'':ui.stream;
 const steps=!final&&receiptRun?renderToolList([...phase.calls.values()]):'';
 if(!text&&!steps){if(surface.stream.firstChild)surface.stream.replaceChildren();surface.streamId=null;surface.streamText='';return;}
 if(!surface.stream.firstChild||surface.streamId!==runId){
   surface.stream.innerHTML=`<article class="message assistant" data-stream-message><div class="message-top"><span class="message-avatar" aria-hidden="true">${teacherGlyph(currentTeacher())}</span><span>${esc(teacherName())} · 正在写</span></div><details class="message-activity" hidden><summary>工作步骤</summary><div data-live-receipts></div></details><div class="message-content"></div></article>`;
   surface.streamText='';
 }
 const activity=surface.stream.querySelector('.message-activity');
 activity.hidden=!steps;
 const receipts=activity.querySelector('[data-live-receipts]');
 if(receipts.rendered!==steps){receipts.rendered=steps;receipts.innerHTML=steps;}
 if(surface.streamText!==text)surface.stream.querySelector('.message-content').innerHTML=markdown(text,{streaming:true,resolveUrl:surface.resolveUrl});
 surface.streamText=text;surface.streamId=runId;
}
function queueStream() {
 if(streamFrame)return;
 streamFrame=requestAnimationFrame(()=>{
   streamFrame=0;const scroller=$('#chat-scroll'),follow=followScroll(scroller);
   renderStream();if(follow)scroller.scrollTop=scroller.scrollHeight;
 });
}
function renderMessages(){
 const scroller=$('#chat-scroll'),oldTop=scroller.scrollTop,follow=followScroll(scroller);
 const surface=conversationSurface(),messages=list(ui.detail?.messages).filter(m=>!['tool','function'].includes(m.role)),last=messages.at(-1);
 updateHistory(surface,messages);
 if(messages.length){if(surface.welcome.firstChild)surface.welcome.replaceChildren();}
 else if(!surface.welcome.firstChild)surface.welcome.innerHTML=welcomeHtml();
 const config=state.getSnapshot().config;
 const needsSetup=!settingsUnavailable()&&isHead()&&config?.configured===false&&config.mode!=='mock';
 const fullAccess=needsSetup && config.agentAccess?.mode==='danger-full-access';
 const setup=needsSetup?'<button class="ui-control ui-control--primary" data-first-connection>连接我的模型</button>'+
   (fullAccess?'<p>当前为「本机用户权限」，老师可读写你的本机文件并运行程序。可在输入框旁的「权限」中调整。</p>':''):'';
 const prompts=surface.welcome.querySelector('.welcome-pills');
 if(prompts)prompts.hidden=needsSetup;
 if(surface.setup._rendered!==setup){surface.setup._rendered=setup;surface.setup.innerHTML=setup;}
 surface.finalRun=last?.role==='assistant'?last.runId:null;
 renderStream();
 const {pendingQuestion, pendingView}=ui.detail??{};
 const orphanQuestion=pendingQuestion&&!messages.some(message=>message.question?.id===pendingQuestion.id)?pendingQuestion:undefined;
 const orphanView=pendingView&&!messages.some(message=>message.views?.some(view=>view.id===pendingView.id))?pendingView:undefined;
 const orphanSecrets=list(ui.detail?.secretRequests).filter(request=>request.status==='pending'&&!messages.some(message=>message.secretRequests?.some(card=>card.id===request.id)));
 const cardKey=JSON.stringify([orphanQuestion?.id,orphanView?.id,orphanSecrets]);
 if(surface.cardKey!==cardKey){
   surface.card.innerHTML=(orphanQuestion?renderNativeQuestion(orphanQuestion,true):'')+(orphanView?renderNativeView(orphanView):'')+orphanSecrets.map(renderSecretRequest).join('');
   surface.cardKey=cardKey;
 }
 const run=ui.detail?.run,failed=run&&run.recoveryAvailable!==false&&['error','interrupted','cancelled'].includes(run.status)&&!messages.some(m=>m.recovery?.id===run.id);
 const errorKey=failed?JSON.stringify([run.id,run.errorCode,run.studentError,run.error,run.status,run.groupPendingTeacherIds]):'';
 if(surface.errorKey!==errorKey){
   surface.error.innerHTML=failed?recoveryHtml(run):'';
   surface.errorKey=errorKey;
 }
 const latest=ui.forceLatest;ui.forceLatest=false;
 if(messages.length===1&&['advisor-handoff','teacher-handoff'].includes(last.source?.kind))scroller.scrollTop=latest?0:oldTop;
 else if(latest||follow)scroller.scrollTop=scroller.scrollHeight;
 renderRun();
}
function renderRun(){
 const run=runOf(), runId=run?.id||run?.runId, busy=locked();
 const readOnly=showcase || busy || archivedChat();
 if(busy&&ui.draw)completeBoardGesture({interrupted:true,localOnly:Boolean(run||ui.recoveringBoard)});
 if(readOnly)picker?.close();
 composerModel?.setLocked(readOnly);
 composerAccess?.setLocked(readOnly);
 syncQuestionForms?.(readOnly);
 syncViewCards?.(list(ui.detail?.messages),ui.detail?.pendingView,readOnly);
 syncSecretForms?.(readOnly);
 const status=$('#run-status');
 status.hidden=!busy||!ui.detail;
 if(!status.hidden){
   const tool=ui.toolPhase && ui.toolPhase.runId===runId && [...ui.toolPhase.calls.values()].find(step=>step.status==='started');
   const stopping=ui.cancelRequested===runId;
   const label=boardSaveNavigation || ui.recoveringBoard ? '正在保存当前黑板…' : ui.confirmingConnection ? '等待确认发送范围…'
     : ui.secretWorking ? '正在更新本机凭据…' : ui.sending ? (hasBoard()?'正在保存这一刻的黑板…':'正在发送消息…')
     : stopping ? '正在停止，保留最近有效的内容…'
     : (tool && '正在'+toolActivityTitle(tool.name)+'…') || run?.label || run?.progress || '老师正在回复…';
   status.innerHTML=`<span class="working-dot"></span><span>${esc(label)}</span>${run?`<button id="cancel-run" ${stopping?'disabled':''}>停止本轮</button>`:''}`;
 }
 $('#message-input').disabled=readOnly||$('#workspace').inert;
 syncSendButton();
 $('#attach-button').disabled=readOnly;
 $$('[data-remove-board-reference]').forEach(button=>{button.disabled=ui.sending;});
 $('#voice-button').disabled=readOnly;
 $('#board-page-select').disabled=ui.sending||ui.captureLock;
 $('#zoom-label').disabled=ui.sending||ui.captureLock;
 $('#turn-label').textContent=showcase?'可浏览与操作教具':boardSaveNavigation?'正在切换':busy?'老师在回复':'可以书写';
 $('#turn-label').classList.toggle('teacher-turn',busy);
 $$('.board-tool,[data-color],#new-page,[data-put-image]').forEach(button=>{button.disabled=busy;});
 updateHistoryButtons();
 ui.renderer?.setReadOnly(busy);
 $$('.teacher-button,#add-course,#files-nav,#plan-nav').forEach(button=>{button.disabled=ui.sending||ui.captureLock;});
 updateComposerContext();
 renderQuestionReceipt();
 renderStage();
}
function shouldAttachBoard(references){
 return hasBoard() && !ui.video && (hasBoardEdit(ui.teacherId,ui.renderer?.board?.version) || Boolean(references));
}
function updateComposerContext(model) {
 if(showcase)return;
 const supportsImages=model?.supportsImages ?? composerModel?.selectedModel()?.supportsImages ?? state.getSnapshot().config?.supportsImages;
 const attach=shouldAttachBoard(ui.boardReferences?.length);
 const hint=$('#composer-context');
 hint.parentElement.toggleAttribute('data-board-attached',attach);
 hint.textContent=pendingUploads.has(draftContact())?'正在上传附件…':isGroup()?'@ 点名群内老师':isHead()?'目标、安排或新的课程资料':
   (attach?'随消息附上当前板书':'本条不附板书')+(supportsImages===false?' · 附板时文字模型将读取板书文字与教具参数':'');
}
function boardContent(value){const {version,updatedAt,...content}=value||{};return JSON.stringify(content);}
function renderBoard(force=false){
 if(!ui.detail||!hasBoard())return;
 const savedBoard=normalizeBoard(ui.detail.board), incoming=clone(savedBoard);
 const current=ui.renderer?.board,same=ui.renderer&&ui.renderer.teacherId===ui.teacherId;
 if(!force&&same&&(ui.sending||ui.captureLock||ui.draw||ui.detail?.run?.status==='capturing'||ui.dirty||ui.saving||ui.recoveringBoard||savedBoard.version<ui.renderer.savedBoard?.version)){renderRun();return;}
 const reading=same?boardReading.measure():null;
 const viewPage=ui.viewPageId||(reading?.y?reading.pageId:null);
 if(viewPage&&incoming.pages.some(page=>page.id===viewPage))incoming.currentPageId=viewPage;
 else ui.viewPageId=null;
 // A save acknowledgement changes metadata; it must not remount live widgets,
 // discard undo history or remove keyboard focus from an unchanged page.
 if(!force&&same&&(boardContent(current)===boardContent(incoming)||
    current.currentPageId===incoming.currentPageId&&boardContent(ui.renderer.savedBoard)===boardContent(savedBoard))){
   current.version=incoming.version;current.updatedAt=incoming.updatedAt;ui.renderer.savedBoard=savedBoard;renderRun();return;
 }
 const preserve=reading&&(viewPage||incoming.currentPageId===reading.pageId);
 boardReading.flush();
 ui.renderer?.destroy();
 const renderer=ui.renderer=new BoardRenderer($('#board-host'),{
   onChange:(_board,change)=>markBoardDirty({student:change?.studentAction!==false}),
   onResize:fitBoard,onQuote:quoteBoardBlock,onPassage:quoteBoardPassages,readOnly:locked()
 });
 renderer.teacherId=ui.teacherId;
 renderer.savedBoard=savedBoard;
 showBoardSheet(renderer,incoming,preserve?reading:null,{passive:Boolean(preserve&&!boardAddress())});
 renderRun();
 void refreshBoardReference();
}
function showBoardSheet(renderer,board,reading,options){
 renderer.render(board);renderer.setReadOnly(locked());renderPages();
 ui.undo=[];ui.redo=[];updateHistoryButtons();setTool(ui.tool);fitBoard();
 boardReading.mount(renderer,reading,options);
}
function resumeBoardReading(fallback,pageId){
 const renderer=ui.renderer;
 if(!hasBoard()||!renderer||activeBoardDraft?.renderer===renderer)return;
 if(pageId&&renderer.page?.id!==pageId)return;
 const reading=boardReading.load(ui.teacherId,pageId)||fallback;
 if(!reading)return;
 ui.zoom=reading.zoom;ui.fitWidth=Boolean(reading.fitWidth);
 const page=renderer.board.pages.find(sheet=>sheet.id===reading.pageId);
 if(page){
   ui.viewPageId=page.id;
   if(page.id!==renderer.page.id){
     showBoardSheet(renderer,{...renderer.board,currentPageId:page.id},reading,{passive:true,remember:true});
     return;
   }
 }
 fitBoard();
 boardReading.mount(renderer,reading,{passive:true,remember:true});
}
function zoomBoard(step){
 if(!ui.renderer||!hasBoard()||ui.sending||ui.captureLock)return;
 const reading=boardReading.measure();
 if(!reading)return;
 ui.zoom=step?Math.max(.2,Math.min(2,(ui.zoom||ui.scale)+step)):0;
 if(!step)ui.fitWidth=true;
 fitBoard();
 boardReading.mount(ui.renderer,reading,{save:true,settle:false});
}
function renderPages(){
 const board=ui.renderer?.board;
 if(!board)return;
 const page=ui.renderer.page;
 const pages=board.pages.map((p,i)=>`<option value="${esc(p.id)}" ${p.id===page.id?'selected':''}>${board.pages.length>1?(i+1)+' · ':''}${esc(boardPageTitle(p,'未命名黑板'))}</option>`).join('');
 const widgets=page.blocks.filter(block=>block.widget||block.type==='widget');
 const targets=widgets.map(block=>`<option value="${esc(block.id)}" data-jump-block>${esc(block.title||block.widget?.title||'互动教具')}</option>`).join('');
 $('#board-page-select').innerHTML=targets?`<optgroup label="板书页">${pages}</optgroup><optgroup label="定位本页教具">${targets}</optgroup>`:pages;
 $('#board-widget-open').hidden=!targets;
}
async function chooseBoardPage(pageId,persist) {
 if(ui.sending||ui.captureLock)return false;
 const request=navigationRequest,id=ui.teacherId;
 boardReading.flush();
 completeBoardGesture({interrupted:true,localOnly:Boolean(runOf()||ui.recoveringBoard)});
 if(!locked())await flushBoard();
 if(request!==navigationRequest||ui.teacherId!==id||ui.view!=='chat'||ui.sending||ui.captureLock)return false;
 const renderer=ui.renderer,board=renderer?.board;
 if(!board?.pages.some(p=>p.id===pageId))return false;
 if(renderer.page.id===pageId){
   if(!persist)boardReading.mount(renderer,boardReading.measure(),{settle:false});
   return true;
 }
 const reading=persist?boardReading.load(id,pageId):null;
 if(reading){ui.zoom=reading.zoom;ui.fitWidth=Boolean(reading.fitWidth);}
 ui.viewPageId=pageId;
 showBoardSheet(renderer,{...board,currentPageId:pageId},reading,{passive:Boolean(reading),save:persist});
 if(persist&&!locked())markBoardDirty({student:false});
 return true;
}
async function locateWidget(blockId,address) {
 const request=navigationRequest;
 const renderer=ui.renderer;
 if(!renderer)return;
 const surface=renderer.surface;
 await renderer.ready();
 if(request!==navigationRequest||renderer!==ui.renderer||surface!==renderer.surface||ui.view!=='chat'||ui.sending||ui.captureLock||(address&&address!==location.hash))return;
 const block=[...surface.querySelectorAll('[data-block-id]')].find(node=>node.dataset.blockId===blockId);
 if(!block)return;
 const area=$('#board-viewport');
 boardReading.scroll(0,area.scrollTop+block.getBoundingClientRect().top-area.getBoundingClientRect().top-12);
 if(!address)boardReading.write();
 block.tabIndex=-1;block.focus({preventScroll:true});
}
function expandBoardWidget() {
 const buttons=[...ui.renderer.surface.querySelectorAll('.expand-widget')];
 const viewport=$('#board-viewport').getBoundingClientRect();
 const visible=buttons.find(button=>{
   const {top,bottom}=button.closest('.widget-wrap').getBoundingClientRect();
   return bottom>viewport.top && top<viewport.bottom;
 });
 (visible||buttons[0])?.click();
}
async function openBoardAddress(request) {
 const address=location.hash,target=boardAddress();
 if(!target)return;
 if(ui.captureLock||ui.sending){toast('正在保存这次提问，稍后可以打开板书。');return;}
 if(!teachers().some(t=>t.id===target.teacherId&&!isHead(t))){toast('这门课不在当前学习空间。');return;}
 if(ui.teacherId!==target.teacherId||ui.view!=='chat'||!ui.detail||ui.video)await enterTeacher(target.teacherId,request,{skipBoardReading:true});
 if(ui.teacherId!==target.teacherId||ui.view!=='chat'||!currentNavigation(request,address))return;
 closeCourseVideos();
 const sheet=ui.renderer?.board.pages.find(p=>p.id===target.pageId);
 if(!sheet?.blocks.some(b=>b.id===target.blockId&&(b.widget||b.type==='widget'))){
   clearBoardAddress();
   resumeBoardReading();
   toast('这张教具已从本课黑板移除。');
   return;
 }
 interruptedReading||=boardReading.measure();
 tutorReader.close();layout.show('side');
 if(await chooseBoardPage(sheet.id,false)&&currentNavigation(request,address))await locateWidget(target.blockId,address);
}
function fitBoard(){
 const renderer=ui.renderer,panel=$('#board-panel');
 if(!renderer?.surface||ui.view!=='chat'||panel.hidden)return;
 const width=$('#board-viewport').clientWidth;
 if(!width)return;
 const compact=width<500;
 const fitScale=Math.min(2,width/(renderer.page.width||1000));
 // Keep text readable across the breakpoint. Cards can expand independently.
 const scale=ui.zoom||(ui.fitWidth?fitScale:Math.max(.62,fitScale));
 panel.toggleAttribute('data-compact-board',compact);
 ui.scale=scale;
 renderer.setScale(scale);
 const holder=$('#board-scale');
 holder.style.width=`${renderer.page.width*scale}px`;
 holder.style.height=`${renderer.surface.offsetHeight*scale}px`;
 $('#zoom-label').textContent=ui.zoom||scale>fitScale+.01?`${Math.round(scale*100)}%`:'适应';
 boardReading.layout();
}
const draftUpdates = new BroadcastChannel('mentory-board-drafts');
let activeBoardDraft, boardDraftRead=0;
const pendingGestureCopies = new Map();
// Autosaving a student edit does not consume its place in the next message.
const boardEditsToSend = new Set();
const boardEditKey=id=>workspaceKey('pending-board.'+id);
function hasBoardEdit(id,version){
 if(boardEditsToSend.has(id))return true;
 try{return version!=null && localStorage.getItem(boardEditKey(id))===String(version);}catch{return false;}
}
function saveBoardEdit(id,version){
 try{
   localStorage.setItem(boardEditKey(id),String(version));
   boardEditsToSend.delete(id);
 }catch{boardEditsToSend.add(id);}
}
function acknowledgeBoardEdit(id,submission){
 if(!submission)return;
 boardEditsToSend.delete(id);
 try{
   const key=boardEditKey(id);
   if(localStorage.getItem(key)===String(submission.board.version))localStorage.removeItem(key);
 }catch{}
}
function boardSaveStatus(label, warning=false) {
 const el=$('#board-saved');
 el.textContent=label;
 el.classList.toggle('save-warning',warning);
}
function publishBoardDrafts() {
 draftUpdates.postMessage(null);
 void renderBoardDrafts();
}
async function availableBoardDrafts(teacherId) {
 const stored=await classroomBoardDrafts(teacherId).catch(()=>[]);
 const copies=stored
   .filter(record=>record.key!==activeBoardDraft?.key)
   .sort((a,b)=>(b.at||0)-(a.at||0));
 const edit=activeBoardDraft;
 if(edit?.storageFailed && edit.renderer.teacherId===teacherId)copies.unshift({...edit.record,volatile:true});
 for(const {record,owner,storageFailed} of pendingGestureCopies.values()){
   if(storageFailed&&owner===teacherId)copies.unshift({...record,volatile:true});
 }
 return copies;
}
async function renderBoardDrafts() {
 const revision=++boardDraftRead,teacherId=ui.teacherId,button=$('#board-drafts');
 const copies=ui.detail&&hasBoard()?await availableBoardDrafts(teacherId):[];
 if(revision!==boardDraftRead||teacherId!==ui.teacherId)return;
 button.hidden=!copies.length;
 button.textContent=copies.length>1?`找回未保存的笔迹 (${copies.length})`:'找回未保存的笔迹';
}
function boardDraftRecord(renderer,key,source) {
 const base=renderer.savedBoard;
 return {key,revision:uid('revision'),board:clone(renderer.board),base,baseVersion:base.version,at:Date.now(),source};
}
function retainBoardGesture({renderer,page,stroke}) {
 const owner=renderer.teacherId,key=newBoardDraftKey(owner);
 const record=boardDraftRecord(renderer,key,'开始辅导时保留的板书');
 if(stroke&&activeBoardDraft?.renderer===renderer&&mergeBoardDraft(record.base,record.board,record.base)){
   // Earlier additions already have their own save and draft. Keep this mark separate.
   record.board=clone(record.base);
   record.board.currentPageId=page.id;
   activePage(record.board).teacherAppendOnly=true;
   activePage(record.board).ink.push(clone(stroke));
 }
 const pending={record,owner};
 pendingGestureCopies.set(key,pending);
 const showSaveStatus=()=>owner===ui.teacherId&&!ui.dirty&&!ui.saving;
 if(showSaveStatus())boardSaveStatus('保存中…');
 void writeBoardDraft(key,record).then(()=>{
   pendingGestureCopies.delete(key);
   if(showSaveStatus())boardSaveStatus('暂存本机',true);
 },()=>{
   pending.storageFailed=true;
   if(owner===ui.teacherId){
     boardSaveStatus('尚未保存',true);
     toast('暂时无法保存这笔改动。请保持当前标签页打开，或从「找回未保存的笔迹」导出。',true);
   }
 }).then(publishBoardDrafts);
}
function queueBoardDraft(renderer) {
 let edit=activeBoardDraft;
 if(edit?.renderer!==renderer){
   const key=newBoardDraftKey(renderer.teacherId);
   edit=activeBoardDraft={renderer,key,claim:claimBoardDraft(key),writes:Promise.resolve(false),durable:null};
 }
 const record=edit.record=boardDraftRecord(renderer,edit.key,'本机标签页保留的内容');
 edit.writes=edit.writes.then(async()=>{
   const release=await edit.claim;
   if(!release)throw Error('暂时无法在本机保存这次笔迹。');
   await writeBoardDraft(edit.key,record);
   edit.durable=record;
   draftUpdates.postMessage(null);
   return true;
 }).catch(()=>false);
 ui.dirty=true;
 boardSaveStatus('保存中…');
}
function scheduleBoardSave() {
 clearTimeout(ui.saveTimer);
 ui.saveTimer=setTimeout(()=>flushBoard().catch(error=>{
   if(!error.boardDraftRetained)handleError(error);
 }),450);
}
function markBoardDirty({student=true,acceptedGesture=false}={}) {
 if(showcase||(locked()&&!acceptedGesture)||!hasBoard()||ui.renderer?.teacherId!==ui.teacherId)return;
 if(student){
   boardEditsToSend.add(ui.teacherId);
   updateComposerContext();
   forgetDelivery(draftContact());
 }
 updateHistoryButtons();
 queueBoardDraft(ui.renderer);
 scheduleBoardSave();
 fitBoard();
}
function postBoard(teacherId,board,expectedVersion) {
 return api(`/api/boards/${encodeURIComponent(teacherId)}`,{board,expectedVersion}).then(result=>result.board);
}
function releaseBoardDraft(edit) {
 if(activeBoardDraft===edit)activeBoardDraft=null;
 void edit.claim.then(release=>release?.()).catch(()=>{});
}
async function keepFailedBoardDraft(edit,error) {
 const renderer=edit.renderer;
 if(ui.draw?.renderer===renderer&&sealBoardGesture(true)){
   forgetDelivery(draftContact(renderer.teacherId));
   queueBoardDraft(renderer);
 }
 await edit.writes;
 if(edit.durable!==edit.record){
   ui.dirty=true;
   edit.storageFailed=true;
   boardSaveStatus('尚未保存',true);
   void renderBoardDrafts();
   error.message='暂时无法保存黑板。请保持当前标签页打开，或先从「找回未保存的笔迹」导出。';
   return;
 }
 if(renderer===ui.renderer&&error.status>=500){
   ui.dirty=true;
   boardSaveStatus('暂存本机',true);
   return;
 }
 releaseBoardDraft(edit);
 error.boardDraftRetained=true;
 if(renderer!==ui.renderer)return;
 ui.dirty=false;
 if(ui.detail){
   const seen=ui.detail.board;
   const latest=error.board?.version>(seen?.version??-1)?error.board:seen;
   ui.detail.board=latest?.version>=renderer.savedBoard.version?latest:renderer.savedBoard;
 }
 renderBoard(true);
 boardSaveStatus('暂存本机',true);
 publishBoardDrafts();
 error.message=error.code==='BOARD_VERSION_CONFLICT'
   ? '黑板在另一处更新了。打开「找回未保存的笔迹」可查看这次改动。'
   : '暂时无法保存到课堂。打开「找回未保存的笔迹」可查看这次改动。';
 toast(error.message,true);
}
async function flushBoard() {
 clearTimeout(ui.saveTimer);
 if(ui.saving){await ui.saveQueue;return flushBoard();}
 if(!ui.dirty||!activeBoardDraft||ui.draw)return;
 const edit=activeBoardDraft, renderer=edit.renderer, record=edit.record;
 ui.dirty=false;
 ui.saving=true;
 ui.saveQueue=(async()=>{
   try {
     const saved=await postBoard(renderer.teacherId,record.board,record.baseVersion);
     if(hasBoardEdit(renderer.teacherId,record.baseVersion))saveBoardEdit(renderer.teacherId,saved.version);
     renderer.savedBoard=saved;
     renderer.board.version=saved.version;
     renderer.board.updatedAt=saved.updatedAt;
     if(ui.detail?.board?.version<=saved.version)ui.detail.board=saved;
     // Local writes may finish after the network reply, or a newer edit may
     // already own the slot. Match the exact revision in either case.
     await edit.writes;
     try{await removeBoardDraft(edit.key,record.revision);}catch{}
     if(edit.record===record){
       releaseBoardDraft(edit);
       boardSaveStatus('已保存');
     }else queueBoardDraft(renderer);
     publishBoardDrafts();
   } catch(error) {
     await keepFailedBoardDraft(edit,error);
     throw error;
   } finally {ui.saving=false;}
 })();
 await ui.saveQueue;
 if(ui.dirty)return flushBoard();
 renderBoard();
}
function mergeCourseArchive(course,other){
  if(!Number.isSafeInteger(other?.archiveRevision) || other.archiveRevision<0 ||
     typeof other.archived!=='boolean' || other.archiveRevision<=(course.archiveRevision??0))return course;
  return {...course,archived:other.archived,archiveRevision:other.archiveRevision};
}
function applyArchiveFacts(snapshot,facts){
  const updated=list(snapshot.courses).map(course=>mergeCourseArchive(course,facts.get(course.id)));
  if(!updated.some((course,index)=>course!==snapshot.courses[index]))return;
  state.set({...snapshot,courses:updated});
  renderNavigation();
  renderArchiveAccess();
}
async function pullState({signal}={}){
  const order=++workspaceStateRead;
  const accessRead=++agentAccessRead;
  const result=await api('/api/state?summary=1',undefined,'GET',{signal});
  if(changingWorkspace||signal?.aborted)return;
  checkWorkspace(result.workspace.id);
  if(order<appliedWorkspaceState){
    // Request order only governs the rest of the snapshot. A request sent
    // earlier can still sample a more recent archive mutation at the server.
    applyArchiveFacts(state.getSnapshot(),new Map(list(result.courses).map(course=>[course.id,course])));
    return;
  }
  appliedWorkspaceState=order;
  if(enterWorkspace(result.workspace)){
    boardEditsToSend.clear();
    try{ui.teacherId=localStorage.getItem(workspaceKey('teacher'))||'';}catch{}
    spaces.restore(list(result.courses),[...list(result.teachers),...list(result.groups)].find(t=>t.id===ui.teacherId));
    try{
      const saved=JSON.parse(localStorage.getItem(workspaceKey('discuss-plan'))||'null');
      if(typeof saved?.id==='string'&&typeof saved.title==='string')planDiscussion=saved;
      const oldKey=workspaceKey('discuss-course'),courseId=localStorage.getItem(oldKey);
      const course=list(result.courses).find(course=>course.id===courseId);
      if(course){
        const refs=loadExtras('context-refs','advisor');
        if(!refs.some(r=>r.type==='course'&&r.id===course.id))refs.push({type:'course',id:course.id,name:course.name});
        writeExtras('context-refs','advisor',refs);
        localStorage.removeItem(oldKey);
      }
    }catch{}
  }
  const previous=state.getSnapshot();
  const previousCourses=new Map(list(previous.courses).map(course=>[course.id,course]));
  result.courses=list(result.courses).map(course=>mergeCourseArchive(course,previousCourses.get(course.id)));
  const visibleCourse=(ui.video||ui.courseVideos ? videoCourse() : ui.view==='chat'&&currentCourse())?.id;
  const archiveChanged=visibleCourse && list(result.courses).find(course=>course.id===visibleCourse)?.archived!==
    list(previous.courses).find(course=>course.id===visibleCourse)?.archived;
  // An older state read can finish after a permission change has been confirmed.
  if(accessRead!==agentAccessRead && previous.config.agentAccess)result.config.agentAccess=previous.config.agentAccess;
  state.set({...previous,...result});
  if(!contacts().some(t=>t.id===ui.teacherId))ui.teacherId=headTeacher()?.id||teachers()[0]?.id||'';
  composerModel?.sync(ui.view === 'chat' && !settingsUnavailable() ? ui.teacherId : null, result.config);
  syncComposerAccess();
  renderNavigation();
  if(archiveChanged)renderArchiveAccess();
}
function renderArchiveAccess(){
  renderHeader();
  if(ui.view==='chat'&&ui.detail)renderMessages();
  else renderStage();
}
function syncComposerAccess(){
  const contact=teachers().find(teacher=>teacher.id===ui.teacherId);
  const visible=!settingsUnavailable() && ui.view==='chat' && ['advisor','head','headteacher','tutor'].includes(contact?.role);
  composerAccess?.sync(visible?contact.id:null,state.getSnapshot().config.agentAccess);
}
async function saveAgentAccess(mode,previousMode){
  if(agentAccessSaving)throw Error('权限正在应用，请稍候。');
  agentAccessSaving=true;
  syncSendButton();
  try{
    const agentAccess=await api('/api/settings/agent-access',{mode,previousMode});
    ++agentAccessRead;
    const snapshot=state.getSnapshot();
    state.set({...snapshot,config:{...snapshot.config,agentAccess}});
    syncComposerAccess();
    return agentAccess;
  }catch(error){
    await pullState().catch(()=>{});
    throw error;
  }finally{
    agentAccessSaving=false;
    syncSendButton();
  }
}
async function pullTeacher({forceBoard=false}={}){
 if(ui.view!=='chat'||!ui.teacherId)return;
 const id=ui.teacherId,activation=chatActivation,order=++ui.pullId;
 const request=navigationRequest;
 const detail=await readPage(`/api/teachers/${encodeURIComponent(id)}?summary=1&history=links`);
 if(request!==navigationRequest||changingWorkspace||detail.teacher?.id!==id||ui.view!=='chat'||id!==ui.teacherId||activation!==chatActivation||order<ui.appliedId)return;
 ui.appliedId=order;ui.detail=detail;
 if(!runOf()){ui.stream='';ui.streamRun=null;}
 renderHeader();renderMessages();renderBoard(forceBoard);renderStage();
}
function clearNavigationSave(request){
 if(boardSaveNavigation!==request)return;
 boardSaveNavigation=0;
 renderRun();
}
async function prepareNavigation(request){
 picker?.close();voiceInput?.cancel();saveDraft();boardReading.flush();
 boardSaveNavigation=request;
 renderRun();
 try{
   await flushBoard();
   return request===navigationRequest;
 }catch(error){
   if(error.boardDraftRetained)return request===navigationRequest;
   if(request===navigationRequest)handleError(error);
   return false;
 }finally{clearNavigationSave(request);}
}
function selectTeacher(id,options={}){
 return navigate({address:chatHref(id,options.messageId),options});
}
async function enterTeacher(id,request,{messageId,preserveExpansion,showReader,skipBoardReading=false,starterDraft,starterCourse,focusChat=false}={}){
 picker?.close();
 const destination=location.hash;
 const focusReturnedChat=()=>{
   if(focusChat && currentNavigation(request,destination) && ui.view==='chat' && ui.detail?.teacher?.id===id && !ui.video && !ui.courseVideos)
     focusTutorChat();
 };
 const openStarter=()=>{
   if(!starterDraft || navigationRequest!==request || ui.view!=='chat' || ui.detail?.teacher?.id!==id )return;
   const input=$('#message-input');
   if(!input.value.trim()){
     input.value=starterDraft;
     if(starterCourse)chooseReference({type:'course',id:starterCourse.id,name:starterCourse.name});
     saveDraft();
   }
   focusTutorChat();
 };
 if(id===ui.teacherId&&ui.view==='chat'&&ui.detail){
   if(ui.video){
     ui.video=null;
     renderStage();
   }
   if(interruptedReading&&!messageId&&!skipBoardReading){
     const reading=interruptedReading;
     interruptedReading=null;
     resumeBoardReading(reading);
   }
   if(boardSaveNavigation)clearNavigationSave(boardSaveNavigation);
   renderHeader();
   closeCourseVideos();
   closeNavigation();layout.show(showReader?'side':'chat');renderNavigation();
   if(messageId)jumpToMessage(messageId);
   openStarter();
   focusReturnedChat();
   return;
 }
 ui.courseVideos=null;
 ui.video=null;
 tutorReader?.suspend();
 // A widget can post a state update as its iframe settles. Retire the
 // preceding classroom before attributing any new saves to this contact.
 ui.renderer?.destroy();ui.renderer=null;
 interruptedReading=null;
 $('#board-drafts').hidden=true;
 boardSaveStatus('已保存');
 if(!preserveExpansion)spaces.reveal(contacts().find(t=>t.id===id)?.courseId);
 const workspace=$('#workspace');workspace.inert=true;workspace.setAttribute('aria-busy','true');
 chatActivation=request;ui.teacherId=id;layout.show('chat');ui.forceLatest=!messageId;ui.view='chat';ui.detail=null;ui.stream='';ui.streamRun=null;ui.attachments=[];ui.dirty=false;ui.zoom=0;ui.fitWidth=false;ui.viewPageId=null;localStorage.setItem(workspaceKey('teacher'),id);workspace.hidden=false;$('#content-view').hidden=true;closeNavigation();restoreDraft();renderAttachments();renderNavigation();renderHeader();
 renderRun();
 $('#messages').innerHTML='<p class="empty-line" role="status">正在打开对话…</p>';$('#board-host').style.visibility='hidden';
 try{
   await pullTeacher({forceBoard:true});
   if(chatActivation===request&&request===navigationRequest)await restoreBoardBackup();
   if(navigationRequest===request&&!messageId&&!skipBoardReading)resumeBoardReading();
 }
 catch(error){if(chatActivation!==request||request!==navigationRequest)return;$('#messages').innerHTML='<p class="empty-line">对话暂时无法打开，点击这位老师重试。</p>';ui.detail=null;throw error;}
 finally{
   if(chatActivation===request&&request===navigationRequest){
     workspace.inert=false;workspace.removeAttribute('aria-busy');
     $('#board-host').style.visibility=ui.detail?'':'hidden';
     renderRun();
     if(navigationRequest===request&&ui.detail&&messageId)jumpToMessage(messageId);
     openStarter();
     focusReturnedChat();
   }
 }
}
let lastDraftValue='';
const draftContact=(id=ui.teacherId)=>id;
function syncSendButton() {
  // A scope-only draft can still use Send to get the existing writing prompt.
  const hasContent=$('#message-input').value.trim() || (ui.videoIntent && canPlanVideo()) || ui.attachments.length ||
    tutorReader?.refs().length || ui.contextRefs?.length || ui.boardReferences?.length;
  const send=$('#send-button'),uploading=pendingUploads.has(draftContact());
  send.disabled=showcase || locked() || archivedChat() || agentAccessSaving || $('#workspace').inert || uploading || !hasContent;
  const caption=uploading?'上传中':'发送';
  if(send.firstElementChild.textContent!==caption){
    send.setAttribute('aria-busy',String(uploading));
    send.firstElementChild.textContent=caption;
  }
}
function saveDraft(){
  syncSendButton();
  const current=$('#message-input').value;
  if(ui.view!=='chat' || !ui.teacherId || current===lastDraftValue)return;
  try{localStorage.setItem(workspaceKey('draft.'+draftContact()),current);lastDraftValue=current;}catch{}
}
function loadExtras(type,id=draftContact()){
  try{const value=JSON.parse(localStorage.getItem(workspaceKey(type+'.'+id)));return Array.isArray(value)?value:[];}catch{return [];}
}
function writeExtras(type,id,rows){
  saveExtras(type,draftContact(id),rows);
}
function saveExtras(type,contact,rows){
  try{
    const key=workspaceKey(type+'.'+contact);
    if(rows.length)localStorage.setItem(key,JSON.stringify(rows));else localStorage.removeItem(key);
    return true;
  }catch{return false;}
}
function restoreDraft(){
  ui.contextRefs=loadExtras('context-refs');ui.attachments=loadExtras('attach-draft');
  ui.boardReferences=(hasBoard()?loadExtras('board-reference'):[]).filter(reference=>
    typeof reference?.pageId==='string' && typeof reference.blockId==='string' && /^[a-f0-9]{64}$/.test(reference.sourceHash)
  );
  ui.boardReferenceStatus='';
  try{lastDraftValue=localStorage.getItem(workspaceKey('draft.'+draftContact()))||'';}catch{lastDraftValue='';}
  const input=$('#message-input');
  input.value=lastDraftValue;
  [ui.videoIntent]=videoIntentCourse()?loadExtras('video-intent'):[];
  const {original,text}=ui.videoIntent??{};
  if(typeof original==='string' && typeof text==='string'){
    const previousText=input.value;
    if(previousText===text)input.value=original;
    // Keep the old wire text available for an outstanding delivery receipt.
    setVideoIntent({previousDraft:{value:input.value,text:previousText}});
    saveDraft();
  }
  renderVideoIntent();
  syncSendButton();
}
async function restoreBoardBackup() {
 if(showcase)return;
 await renderBoardDrafts();
}
async function applyBoardDraft(teacherId, record, mode) {
 if(teacherId!==ui.teacherId||locked())throw Error('请等当前课堂空闲后再找回未保存的笔迹。');
 const release=await claimBoardDraft(record.key);
 if(!release)throw Error('另一标签页还在编辑这份笔迹。可以先查看或下载副本，关闭原标签页后再找回。');
 try{
   await flushBoard();
   if(teacherId!==ui.teacherId||locked())throw Error('请回到原课堂找回这份笔迹。');
   ui.recoveringBoard=true;
   renderRun();
   const matches=(await readBoardDraft(record.key))?.revision===record.revision;
   if(!matches)throw Error('这份笔迹有新的改动。请重新打开列表。');
   const detail=await api(`/api/teachers/${encodeURIComponent(teacherId)}?summary=1&history=links`);
   const latest=normalizeBoard(detail.board);
   if(teacherId!==ui.teacherId)throw Error('请回到原课堂找回这份笔迹。');
   if(ui.detail.board.version<latest.version){
     ui.detail.board=latest;
     renderBoard(true);
   }
   let board=latest, copiedPage;
   if(mode==='merge'){
     board=mergeBoardDraft(record.base,record.board,latest);
     if(!board)throw Error('原页有新的改动。可以把这份笔迹复制到新黑板页，或下载副本。');
   } else {
     const pages=boardCopyPages(record,await copyIdentity(record));
     board=appendBoardCopy(latest,pages);
     copiedPage=pages[0].id;
   }
   const saved=await postBoard(teacherId,board,latest.version);
   try{
     await removeBoardDraft(record.key,record.revision);
   }catch{}
   if(teacherId!==ui.teacherId)return;
   saveBoardEdit(teacherId,saved.version);
   forgetDelivery(draftContact(teacherId));
   if(copiedPage)ui.viewPageId=copiedPage;
   if(ui.detail.board.version<=saved.version)ui.detail.board=saved;
   renderBoard(true);
   boardSaveStatus('已保存');
   toast(copiedPage?'笔迹已复制到新黑板页。':'笔迹已合并到原页。');
 }catch(error){
   if(error.code==='BOARD_VERSION_CONFLICT'&&teacherId===ui.teacherId&&error.board){
     if(error.board.version>=ui.detail.board.version)ui.detail.board=error.board;
     renderBoard(true);
     error.message='黑板在保存时又更新了。这份笔迹仍保存在本机，可以重新打开看看。';
   }
   throw error;
 }finally{
   release();
   ui.recoveringBoard=false;
   renderRun();
   publishBoardDrafts();
 }
}
async function showBoardDrafts() {
 const teacherId=ui.teacherId,records=await availableBoardDrafts(teacherId);
 if(teacherId!==ui.teacherId||!records.length)return;
 openBoardDrafts({records,current:()=>ui.renderer?.savedBoard,canEdit:()=>teacherId===ui.teacherId&&!locked(),
   restore:(record,mode)=>applyBoardDraft(teacherId,record,mode)});
}
function attachmentHtml(a){
 const name=a.name||a.originalName||'附件', key=esc(a.id||a.url);
 return '<span class="attachment-chip">'+fileIcon(name)+'<span class="resource-name" title="'+esc(name)+'">'+esc(name)+'</span>'
   +(isImageAttachment(a)&&hasBoard()?'<button type="button" data-put-image="'+key+'" title="把图片放到当前黑板">放到黑板</button>':'')
   +'<button type="button" data-remove-attachment="'+key+'" aria-label="移除附件 '+esc(name)+'">×</button></span>';
}
// A plan citation follows only the advisor's draft. Keep its ID separate from the
// student's words so duplicate titles can be discussed without exposing IDs.
let planDiscussion;
function setPlanDiscussion(item) {
  planDiscussion=item ? {id:item.id,title:item.title} : null;
  try {
    const key=workspaceKey('discuss-plan');
    if(item)localStorage.setItem(key,JSON.stringify(planDiscussion));else localStorage.removeItem(key);
  } catch {}
  renderAttachments();
}
function chooseReference(selection){
  const refs=[...(ui.contextRefs||[])];
  for(const {type,id,name,courseId,revision} of Array.isArray(selection)?selection:[selection]){
    if(!refs.some(item=>item.type===type&&item.id===id))refs.push({type,id,name,...(courseId?{courseId}:{}),...(revision?{revision}:{})});
  }
  const citations=ui.detail?.teacher?.role==='group'?refs.filter(ref=>!['teacher','everyone'].includes(ref.type)):refs;
  if(refs.length!==(ui.contextRefs||[]).length){
    ui.contextRefs=refs;
    writeExtras('context-refs',ui.teacherId,ui.contextRefs);
  }
  renderAttachments();
}
function dropReference(index){
  ui.contextRefs.splice(index,1);writeExtras('context-refs',ui.teacherId,ui.contextRefs);renderAttachments();
}
function setBoardReferences(references) {
  ui.boardReferences=references;
  ui.boardReferenceStatus='';
  writeExtras('board-reference',ui.teacherId,references);
  renderAttachments();
  void refreshBoardReference();
}
async function quoteBoardSources(renderer,page,sources) {
  if(locked()||renderer!==ui.renderer||renderer.page!==page)return;
  try{
    const additions=await Promise.all(sources.map(async({block,formula,passage,excerpt})=>{
      const sourceHash=await boardReferenceHash(block);
      const preview=excerpt.length>72?excerpt.slice(0,71)+'…':excerpt;
      return {pageId:page.id,blockId:block.id,sourceHash,pageTitle:page.title,blockTitle:block.title,
        ...(formula?{formula}:{}),...(passage?{passage}:{}),preview};
    }));
    if(additions.some(ref=>!ref.sourceHash)||locked()||renderer!==ui.renderer||renderer.page!==page)return;
    const references=[...new Map([...(ui.boardReferences||[]),...additions].map(ref=>[boardReferenceKey(ref),ref])).values()];
    setBoardReferences(references);
    layout.unfocus({restore:false});
    layout.show('chat');
    $('#message-input').focus({preventScroll:true});
  }catch(error){handleError(error);}
}
function quoteBoardBlock(renderer,page,block,element,formula) {
  const content=element.querySelector('.board-prose');
  const excerpt=formula?.tex||content?.innerText.replace(/\s+/g,' ').trim()||'';
  return quoteBoardSources(renderer,page,[{block,formula,excerpt}]);
}
function quoteBoardPassages(renderer,page,passages) {
  return quoteBoardSources(renderer,page,passages.map(ref=>({...ref,excerpt:ref.passage.quote.replace(/\s+/g,' ').trim()})));
}
async function refreshBoardReference() {
  const references=ui.boardReferences,board=ui.renderer?.board;
  if(!references?.length||!board)return;
  const reasons=await Promise.all(references.map(async reference=>{
    const page=board.pages.find(p=>p.id===reference.pageId);
    const block=page?.blocks.find(b=>b.id===reference.blockId);
    if(!page)return '原板书页已移除';
    if(!block)return '引用的步骤已移除';
    return await boardReferenceHash(block)===reference.sourceHash?'':'引用的步骤已更新';
  }));
  const changed=reasons.findIndex(Boolean);
  const status=changed<0?'':(references.length>1?'第 '+(changed+1)+' 处，':'')+reasons[changed]+'。请移除引用或重新选择。';
  if(references!==ui.boardReferences||board!==ui.renderer?.board||status===ui.boardReferenceStatus)return;
  ui.boardReferenceStatus=status;
  renderAttachments();
}
const discussPlan=item=>discussWithAdvisor(()=>setPlanDiscussion(item));
async function discussWithAdvisor(setReference) {
  const advisor=headTeacher();
  if(!advisor)return;
  if($('#modal').open)closeModal();
  // The same advisor can already be selected behind the plan. Return to the
  // original composer so its draft and any unsent attachments stay intact.
  if(ui.teacherId===advisor.id && ui.detail?.teacher?.id===advisor.id) {
    await switchView('chat');
    if(ui.view==='chat'){layout.show('chat');await pullTeacher();}
  } else await selectTeacher(advisor.id);
  if(ui.view!=='chat'||ui.teacherId!==advisor.id||!ui.detail)return;
  setReference();
  $('#message-input').focus({preventScroll:true});
}
function renderAttachments(){
  updateComposerContext();
  const inAdvisor=ui.teacherId===headTeacher()?.id;
  const scope=(ui.contextRefs||[]).map((ref,i)=>{
    const live=ref.type==='course'?courses().find(c=>c.id===ref.id):contacts().find(t=>t.id===ref.id);
    const current={...ref,name:ref.type==='everyone'?ref.name:live?.name||ref.name,courseId:live?.courseId||ref.courseId},label=contextLabel(current),hint=referenceHint(current);
    const mark=ref.type==='teacher'&&live?teacherGlyph(live):contextGlyph(ref.type);
    return `<span class="attachment-chip context-chip" title="${esc(hint)}"><span class="context-mark" aria-hidden="true">${mark}</span><span>${esc(label)}</span><button type="button" data-drop-context="${i}" ${ref.type==='course'?'data-remove-course-reference':''} aria-label="移除${esc(label)}" title="${esc(hint)}">×</button></span>`;
  }).join('');
  const ref=inAdvisor&&planDiscussion;
  const citation=ref ? `<span class="attachment-chip plan-reference-chip"><span>学习安排 · ${esc(ref.title)}</span><button type="button" data-remove-plan-reference aria-label="移除安排引用">×</button></span>` : '';
  const boardCitation=(ui.boardReferences||[]).map((ref,index,refs)=>{
    const label=(ref.formula||ref.passage?ref.preview:ref.blockTitle||ref.preview)||'引用的步骤';
    const type=ref.passage?'板书选文':ref.formula?'板书公式':'板书';
    const remove=refs.length===1?'移除板书引用':'移除第 '+(index+1)+' 处板书引用';
    return `<span class="attachment-chip board-reference-chip" data-board-reference-chip title="${esc([ref.pageTitle,ref.passage?.quote||ref.formula?.tex||label].filter(Boolean).join(' · '))}">${boardHistoryGlyph}<span class="resource-name">${type} · ${esc(label)}</span><button type="button" data-remove-board-reference="${index}" aria-label="${remove}" ${ui.sending?'disabled':''}>×</button></span>`;
  }).join('');
  const warning=ui.boardReferenceStatus?`<span class="board-reference-status" role="status" data-board-reference-status>${esc(ui.boardReferenceStatus)}</span>`:'';
  $('#attachment-tray').innerHTML=scope+citation+boardCitation+ui.attachments.map(attachmentHtml).join('')+(tutorReader?.chips()||'')+warning;
  syncSendButton();
}
function isImageAttachment(a){return !a.directory && (/^image\//.test(a.mime||'')||/\.(?:png|jpe?g|webp|gif)$/i.test(a.name||a.originalName||''));}
function putAttachmentOnBoard(id){
 if(locked()||!hasBoard())return;
 completeBoardGesture({interrupted:true});
 const candidates=[...ui.attachments,...list(ui.detail?.messages).flatMap(m=>list(m.attachments)),...list(currentCourse()?.materials)];
 const attachment=candidates.find(a=>(a.id||a.url)===id);if(!attachment||!isImageAttachment(attachment)||!ui.renderer)return;
 const blockId=`image-${attachment.id||uid('attachment')}`;if(ui.renderer.page.blocks.some(b=>b.id===blockId)){toast('这张图片已经在当前黑板上。');return;}
 ui.renderer.page.blocks.push({id:blockId,type:'image',materialId:attachment.id,url:attachment.url,title:attachment.name||'我的原图',alt:attachment.name||'学生上传的原图'});
 const renderer=ui.renderer,reading=boardReading.measure();
 renderer.render(renderer.board);renderer.setReadOnly(locked());setTool(ui.tool);markBoardDirty();fitBoard();
 boardReading.mount(renderer,reading,{settle:false});
 const surface=renderer.surface;
 void renderer.ready().then(()=>{
   if(renderer!==ui.renderer||surface!==renderer.surface||ui.view!=='chat')return;
   const block=[...surface.querySelectorAll('[data-block-id]')].find(el=>el.dataset.blockId===blockId);
   if(block){boardReading.scroll(0,Math.max(0,block.offsetTop*ui.scale-20));boardReading.write();}
 });
 toast('原图已放到黑板。可以圈画，写好问题后再发送。');
}
async function captureSubmission(){if(!hasBoard())return undefined;await flushBoard();ui.captureLock=true;try{const renderer=ui.renderer;await renderer.ready();const board=annotateBoardSubmission(await renderer.captureState(),renderer.surface);const rect=renderer.surface.getBoundingClientRect();const viewport=$('#board-viewport'),viewRect=viewport.getBoundingClientRect();return {board,pageId:board.currentPageId,version:board.version,viewport:{width:viewport.clientWidth,height:viewport.clientHeight,outerWidth:viewRect.width,outerHeight:viewRect.height,scrollX:viewport.scrollLeft,scrollY:viewport.scrollTop},captureScale:ui.scale,captureOffset:{x:((viewRect.x%1)+1)%1,y:((viewRect.y%1)+1)%1},renderWidth:rect.width,renderHeight:rect.height,widgetStates:Object.fromEntries(activePage(board).blocks.filter(b=>b.widget||b.type==='widget').map(b=>[b.id,(b.widget||b).state||{}]))};}finally{ui.captureLock=false;renderRun();resumeNavigation();}}
function acknowledgeDraft(teacherId) {
 forgetDelivery(draftContact(teacherId));
 if(isHead() && planDiscussion)setPlanDiscussion(null);
 ui.contextRefs=[];ui.attachments=[];
 ui.boardReferences=[];ui.boardReferenceStatus='';writeExtras('board-reference',teacherId,[]);
 writeExtras('context-refs',teacherId,[]);writeExtras('attach-draft',teacherId,[]);
 if(ui.videoIntent)setVideoIntent(null);
 $('#message-input').value='';saveDraft();tutorReader.clear();renderAttachments();
}
function askConnectionConsent(consent, model) {
 return new Promise(resolve=>{
   const dialog=$('#modal');
   let accepted=false;
   showModal('确认发送到新模型服务','确认这次辅导的数据去向后继续。',connectionConsentHtml(consent,model)+
     '<div class="modal-actions"><button type="button" class="ui-control ui-control--secondary" data-close-modal autofocus>先不发送</button><button type="button" class="ui-control ui-control--primary" id="confirm-connection-send">确认并发送</button></div>');
   ui.confirmingConnection=true;
   renderRun();
   dialog.addEventListener('close',()=>{
     ui.confirmingConnection=false;
     renderRun();
     resolve(accepted);
   },{once:true});
   $('#confirm-connection-send').onclick=()=>{accepted=true;closeModal();};
 });
}
async function sendMessage(event, cardAnswer){
 event?.preventDefault();if(showcase||locked())return;
 if(archivedChat()){toast('恢复课程后可继续对话。');return;}
 if(agentAccessSaving){toast('权限正在应用，请稍后发送。');return;}
 if(!cardAnswer && picker?.submitAction())return;
 if(!cardAnswer&&pendingUploads.has(draftContact())){toast('附件正在上传，上传完成后就可以发送。');return;}
 const input=$('#message-input');
 const intent=!cardAnswer && videoIntentCourse() && !currentCourse()?.archived ? ui.videoIntent : null;
 const text=cardAnswer?'':[input.value.trim(),intent && (intent.adjustment||privateVideoPlanRequest)].filter(Boolean).join('\n\n');
 if(!cardAnswer&&!text&&!ui.attachments.length&&!tutorReader.refs().length){
   if(ui.contextRefs?.length){toast('引用已选好，再写一句想讨论的事。');input.focus();}
   else if(ui.boardReferences?.length){toast('已引用板书，再写一句你想问的问题。');input.focus();}
   return;
 }
 const config=state.getSnapshot().config;
 if(config?.configured===false && !config.mock && config.mode!=='mock'){
   voiceInput?.cancel();saveDraft();
   preferencesForm({settings:true,tab:'connection',returnToDraft:true});
   return;
 }
 picker?.close();voiceInput?.cancel();
 const teacherId=ui.teacherId,contextReferences=cardAnswer?[]:(ui.contextRefs||[]).filter(ref=>ref.type!=='everyone').map(({type,id,courseId,revision})=>
   (type==='learning-record'||type==='plan-basis')?{type,id,courseId,revision}:{type,id});
 const namedGroup=ui.detail?.teacher?.role==='group' && contextReferences.filter(ref=>ref.type==='teacher').map(ref=>ref.id);
 const groupTarget=!cardAnswer && ui.detail?.teacher?.role==='group' && (ui.contextRefs?.some(ref=>ref.type==='everyone'&&ref.id===teacherId)
   ?{mode:'all'}:namedGroup.length?{mode:'named',ids:namedGroup}:undefined);
 const oldCourse=isHead()&&contextReferences.length===1&&contextReferences[0].type==='course'?contextReferences[0].id:null;
 const activation=chatActivation, readingEarlier=!followScroll($('#chat-scroll'));
 const retainReceipt=(runId,label)=>{
   if(cardAnswer)return;
   questionReceipt=readingEarlier?{activation,runId,label}:null;
 };
 const waitingForReceipt='尚未收到发送回执。再次发送会核对同一条'+(cardAnswer?'回答。':'提问。');
 let awaitingReceipt=false,body;
 try{
   ui.sending=true;renderRun();
   const {connectionId,modelRevision,modelSelection,pendingConnectionConsent}=await composerModel.forSend(teacherId);
   if(pendingConnectionConsent && !await askConnectionConsent(pendingConnectionConsent,modelSelection.model))return;
   const draft={teacherId,text,connectionId,modelRevision,modelSelection,
     contextReferences,
     ...(groupTarget&&{groupTarget}),
     attachments:cardAnswer?[]:clone(ui.attachments),references:cardAnswer?[]:clone(tutorReader.refs())};
   if(!cardAnswer)Object.assign(draft,boardReferenceFields((ui.boardReferences||[]).map(
     ({pageId,blockId,sourceHash,formula,passage})=>({pageId,blockId,sourceHash,...(formula?{formula}:{}),...(passage?{passage}:{})}))));
   if(!cardAnswer&&isHead()&&planDiscussion)draft.planItemId=planDiscussion.id;
   if(oldCourse)draft.courseContextId=oldCourse;
   const capture=()=>shouldAttachBoard(draft.boardReferences?.length||draft.boardReference)
     ? captureSubmission() : undefined;
   body=cardAnswer?{...draft,...cardAnswer,submission:await capture()}:await pendingDelivery(draftContact(teacherId));
   const previous=intent?.previousDraft;
   const retryPrevious=previous && input.value===previous.value && sameDeliveryDraft(body,{...draft,text:previous.text.trim()});
   if(!cardAnswer&&!sameDeliveryDraft(body,draft)&&!retryPrevious){
     forgetDelivery(draftContact(teacherId));
     body={...draft,submission:await capture(),requestId:uid('request')};
     await rememberDelivery(body,draftContact(teacherId));
   }
   awaitingReceipt=true;
   const response=await api('/api/messages',pendingConnectionConsent
     ? {...body,connectionConsent:pendingConnectionConsent.id} : body);
   if(!response.runId)throw new Error('尚未收到发送回执。可以再次发送这条提问。');
   awaitingReceipt=false;
   const notification=$('#toast');
   if(notification.textContent===waitingForReceipt)notification.hidden=true;
   retainReceipt(response.runId,'已发送');
   acknowledgeBoardEdit(teacherId,body.submission);
   if(!cardAnswer)acknowledgeDraft(teacherId);
   if(response.runId)ui.detail.run={id:response.runId,status:'running',teacherId};
   ui.streamRun=response.runId;await pullTeacher();
 }catch(err){
   if(err.runId){
     retainReceipt(err.runId,'已保存');
     acknowledgeBoardEdit(teacherId,body?.submission);
     if(!cardAnswer)acknowledgeDraft(teacherId);
     const message=cardAnswer?'回答':'提问';
     toast(err.code==='CAPTURE_FAILED'?message+'已保存。点击「继续这次辅导」重新获取板书。':message+'已保存，可以在对话里继续这次辅导。',true);
     await pullTeacher().catch(handleError);
     return;
   }
   if(!cardAnswer && err.status>=400 && err.status<500 && err.status!==408)forgetDelivery(draftContact(teacherId));
   if(['BOARD_REFERENCE_CHANGED','BOARD_REFERENCE_GONE','BOARD_REFERENCE_INVALID'].includes(err.code)){
     if(!ui.boardReferenceStatus){ui.boardReferenceStatus=err.message;renderAttachments();}
     await pullTeacher().catch(()=>{});
     return;
   }
   if(awaitingReceipt && (!err.status || err.status===408 || err.status>=500)){
     toast(waitingForReceipt,true);
   }else handleError(err);
   if(err.code==='QUESTION_CLOSED')await pullTeacher().catch(handleError);
   if(['MODEL_CONNECTION_CHANGED','MODEL_SETTINGS_CHANGED','MODEL_CONNECTION_CONSENT_REQUIRED'].includes(err.code)){
     await pullState().catch(handleError);
     await composerModel.refresh();
   }
 }finally{ui.sending=false;renderRun();renderBoard();resumeNavigation();}
}
async function submitSecret(id, input) {
 if(locked())return;
 const teacherId=ui.teacherId;
 ui.sending=ui.secretWorking=true;
 renderRun();
 try{
   const {connectionId,modelRevision,modelSelection,pendingConnectionConsent}=await composerModel.forSend(teacherId);
   if(pendingConnectionConsent && !await askConnectionConsent(pendingConnectionConsent,modelSelection.model))return;
   const route='/api/teachers/'+encodeURIComponent(teacherId)+'/secret-requests/'+encodeURIComponent(id);
   const response=await api(route,{...input,connectionId,modelRevision,modelSelection,connectionConsent:pendingConnectionConsent?.id});
   if(response.runId){
     ui.detail.run={id:response.runId,status:'running',teacherId};
     ui.streamRun=response.runId;
   }
   await pullTeacher();
 }catch(error){
   handleError(error);
   if(['MODEL_CONNECTION_CHANGED','MODEL_SETTINGS_CHANGED','MODEL_CONNECTION_CONSENT_REQUIRED'].includes(error.code)){
     await pullState().catch(handleError);
     await composerModel.refresh();
   }
   if(error.status===409)await pullTeacher().catch(handleError);
 }finally{
   ui.sending=ui.secretWorking=false;
   renderRun();
   resumeNavigation();
 }
}
async function cancelRun(){const run=runOf();if(!run)return;try{ui.cancelRequested=run.id||run.runId;renderRun();await api(`/api/runs/${encodeURIComponent(run.id||run.runId)}/cancel`,{});toast('已停止本轮，最近有效的板书和你的消息都已保留。');await pullTeacher();}catch(err){handleError(err);}}
async function retryRun(runId) {
 const teacherId=ui.teacherId,path=`/api/runs/${encodeURIComponent(runId)}/retry`;
 const queue=async input=>{
   const data=await api(path,input);
   if(ui.teacherId===teacherId && ui.view==='chat'){
     if(data.runId&&!data.duplicate)ui.detail.run={id:data.runId,status:'running',teacherId};
     await pullTeacher();
   }
 };
 try{
   const preview=await api(path);
   if(ui.teacherId!==teacherId || ui.view!=='chat')return;
   if(preview.mode==='retry'){
     if(preview.blocked){toast(preview.blocked);return;}
     const consent=preview.connectionConsent;
     if(consent && !await askConnectionConsent(consent,preview.model))return;
     if(ui.teacherId===teacherId && ui.view==='chat')await queue(consent?{connectionConsent:consent.id}:{});
     return;
   }
   const {connectionId,modelRevision,modelSelection,scope,blocked}=preview;
   const parts=['学生的原问题',scope.attachments&&('随原问题保存的附件信息'+(preview.attachmentImages?'和原附件图片':'')),
     scope.references&&('随原问题保存的原资料引用'+(preview.referenceImages?'和引用图片':'')),
     scope.board&&'提交时冻结的板书内容',scope.screenshot&&'提交时的板书截图',scope.identity&&'这位老师的身份文件',scope.rules&&'这位老师的教学规则'].filter(Boolean);
   const target=[preview.label,modelSelection.effort].filter(Boolean).join(' · ');
   showModal('独立续答原问题',preview.historical?'课堂已有后续。本次回复会单独标明原问题。':'续答会保留这条学生原问题，并标明回复出处。',
     `<form id="continuation-form"><p><strong>${esc(target)}</strong><br><code>${esc(preview.baseUrl)}</code></p>${preview.credentialChanged?'<p>本次使用的 API 凭据与原问题不同。</p>':''}${blocked?'':`<p>发给该连接的内容包括${esc(parts.join('、'))}。</p>${preview.classroomPaused?'<p>其他课堂发送与后台定时任务仍等待课堂范围确认。</p>':''}`}
     <p class="form-status" role="status">${esc(blocked||preview.note||'')}</p><div class="modal-actions"><button type="button" data-close-modal class="ui-control ui-control--secondary">${blocked?'关闭':'取消'}</button>
     ${blocked?'':'<button type="submit" class="ui-control ui-control--primary">确认并独立续答</button>'}</div></form>`);
   $('#continuation-form').onsubmit=async event=>{
     event.preventDefault();
     const form=event.currentTarget,button=$('button[type="submit"]',form);
     if(!button||button.disabled)return;
     button.disabled=true;
     try{await queue({continuation:{connectionId,modelRevision,modelSelection}});if(form.isConnected)closeModal();}
     catch(error){
       $('.form-status',form).textContent=error.message;
       if(error.code==='CONTINUATION_EVIDENCE_UNAVAILABLE'){
         button.remove();$('[data-close-modal]',form).textContent='关闭';
       }else button.disabled=false;
     }
   };
 }catch(err){handleError(err);}
}
const uploadLabels={waiting:'等待',processing:'处理中',stored:'已保存',duplicate:'文件已存在',skipped:'跳过',failed:'失败'};
const extractionLabels={searchable:'已提取正文','scanned-pdf':'扫描 PDF','no-text':'无可检索正文'};
const batchAddress=id=>'/api/upload/batches/'+encodeURIComponent(id);
const retryableUpload=item=>['waiting','failed'].includes(item.status);
const sameUploadSpace=id=>!changingWorkspace && state.getSnapshot().workspace?.id===id;
const stopsUpload=error=>[401,403].includes(error.status) ||
 ['WORKSPACE_CHANGED','WORKSPACE_RELOAD','WORKSPACE_SWITCHING','WORKSPACE_ACTIVATING','UPLOAD_TARGET_UNAVAILABLE'].includes(error.code);

function uploadTarget({teacherId=ui.teacherId,courseId=currentTeacher().courseId??null,attach=true,folder}={}){
 return {workspaceId:state.getSnapshot().workspace?.id,teacherId,courseId,attach,folder,
   ...(attach && {contact:draftContact(teacherId)})};
}
function pickUpload({directory=false,...options}={}) {
 ui.uploadTarget=uploadTarget(options);
 $(directory?'#directory-input':'#file-input').click();
}
function uploadStatus(batch) {
 const count=status=>batch.items.filter(item=>item.status===status).length;
 return [`新增 ${count('stored')}`,`重复 ${count('duplicate')}`,
   `跳过 ${count('skipped')}`,`待处理 ${count('waiting')+count('processing')}`,
   `失败 ${count('failed')}`].join(' · ');
}
function renderUploadHistory() {
 const button=$('#upload-history');
 button.hidden=!uploadBatches.size;
 if (!uploadBatches.size) return;
 const body=$('[data-upload-history]');
 if (!body || !$('#modal').open) return;
 const focused=document.activeElement?.dataset.uploadStop || document.activeElement?.dataset.uploadRetry;
 body.innerHTML=[...uploadBatches.values()].reverse().map(batch=>{
   const title=courses().find(course=>course.id===batch.target.courseId)?.name ||
     (batch.target.courseId?'课程资料':'班主任空间');
   const active=uploadTasks.has(batch.id);
   const canRetry=batch.items.some(retryableUpload);
   return `<section class="upload-batch" data-upload-batch="${esc(batch.id)}">
     <h3>${esc(title+(batch.target.folder?' / '+batch.target.folder:''))}</h3>
     <p class="lib-meta" role="status">${esc(uploadStatus(batch))}</p>
     <ul>${batch.items.map(item=>`<li data-upload-item="${esc(item.id)}" data-status="${esc(item.status)}">
       <span>${esc(item.name)}</span><strong>${esc(uploadLabels[item.status])}</strong>
       ${item.reason || item.receipt ? `<small>${esc(item.reason || extractionLabels[item.receipt.extraction] || '')}</small>` : ''}</li>`).join('')}</ul>
     ${active ? `<button type="button" class="ui-control ui-control--secondary" data-upload-stop="${esc(batch.id)}">停止上传</button>`
       : canRetry ? `<button type="button" class="ui-control ui-control--secondary" data-upload-retry="${esc(batch.id)}">重新选择未完成的文件</button>` : ''}
   </section>`;
 }).join('');
 if (focused) [...body.querySelectorAll('[data-upload-stop],[data-upload-retry]')].find(control=>
   (control.dataset.uploadStop || control.dataset.uploadRetry)===focused)?.focus({preventScroll:true});
}
function showUploadHistory() {
 showModal('资料导入','可以重新选择失败或还没上传的文件，继续原来的导入位置。',
   '<p class="form-status" id="upload-selection-status" role="status"></p><div class="upload-history" data-upload-history></div>');
 renderUploadHistory();
}
function addBatchAttachment(batch,item) {
 if (!batch.target.attach || !item.receipt || item.sent || !sameUploadSpace(batch.workspaceId)) return;
 const delivered=loadExtras('upload-attached',batch.id);
 if (delivered.includes(item.id)) return;
 const contact=batch.target.contact, active=ui.view==='chat' && draftContact()===contact;
 const rows=active ? ui.attachments : loadExtras('attach-draft',contact);
 const {id,name,url,mime}=item.receipt;
 if (!rows.some(file=>file.id===id)) rows.push({id,name,url,mime,...(item.directory && {directory:true})});
 if (saveExtras('attach-draft',contact,rows)) saveExtras('upload-attached',batch.id,[...delivered,item.id]);
 if (active) renderAttachments();
}
function rememberUpload(batch) {
 const previous=uploadBatches.get(batch.id);
 if (previous) {
   const local=new Map(previous.items.map(item=>[item.id,item]));
   batch.items=batch.items.map(item=>{
     const prior=local.get(item.id);
     if(item.receipt) return item;
     if(prior?.status==='failed' || prior?.status==='waiting') return prior;
     return item;
   });
 }
 uploadBatches.set(batch.id,batch);
 for (const item of batch.items) addBatchAttachment(batch,item);
 renderUploadHistory();
 return batch;
}
async function recoverUploads() {
 const saved=await api('/api/upload/batches');
 for (const batch of (saved.batches??[]).reverse()) {
   if (!uploadTasks.has(batch.id)) rememberUpload(batch);
 }
}
async function fileDigest(file) {
 if (!file.size || file.size>50*1024*1024) return null;
 const digest=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
 return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
}
async function runUploadBatch(batch,files) {
 if (uploadTasks.has(batch.id) || !sameUploadSpace(batch.workspaceId)) return false;
 const controller=new AbortController(), {signal}=controller;
 uploadTasks.set(batch.id,controller);
 renderUploadHistory();
 try {
   const ids=batch.items.filter(item=>retryableUpload(item)&&files.has(item.id)).map(item=>item.id);
   for (const id of ids) {
     if (signal.aborted || !sameUploadSpace(batch.workspaceId)) break;
     let item=batch.items.find(item=>item.id===id);
     if (!retryableUpload(item)) continue;
     item.status='processing';delete item.reason;renderUploadHistory();
     const file=files.get(id);
     try {
       signal.throwIfAborted();
       const query=new URLSearchParams({batchId:batch.id,itemId:id,name:file.name});
       const receipt=await api('/api/upload?'+query,file.directory?file.body:file,'POST',
         {signal,raw:file.directory?'application/vnd.mentory.directory':true});
       if (!receipt.id) throw new Error('未收到导入结果，正在查找已保存的资料。');
       item.receipt=receipt;
       item.status=receipt.duplicate?'duplicate':'stored';
       addBatchAttachment(batch,item);
     } catch(error) {
       const stopped=signal.aborted || !sameUploadSpace(batch.workspaceId) || stopsUpload(error);
       if (sameUploadSpace(batch.workspaceId)) {
         const saved=await api(batchAddress(batch.id)).catch(()=>null);
         if (saved?.id) { batch=rememberUpload(saved);item=batch.items.find(item=>item.id===id); }
       }
       if (!item.receipt) {
         item.status=stopped?'waiting':'failed';
         item.reason=signal.aborted?'已停止，可以继续':error.message;
       }
       if (stopped) return false;
     }
     renderUploadHistory();
   }
   return !signal.aborted && sameUploadSpace(batch.workspaceId);
 } finally {
   uploadTasks.delete(batch.id);
   renderUploadHistory();
   if (sameUploadSpace(batch.workspaceId)) {
     if(ui.view==='files')await showFiles();else await pullState();
     toast(uploadStatus(batch));
   }
 }
}
function directoryUpload(name,entries) {
 const chunks=[];
 let size=0;
 for(const [relative,file] of entries){
   chunks.push(JSON.stringify([relative,file?.size??null])+'\n');
   if(file){chunks.push(file);size+=file.size;}
 }
 chunks.push('null\n');
 return {name,size,body:new Blob(chunks),directory:true};
}
function uploadDraftFiles(event){
 if(showcase)return;
 const input=event.target, files=[...input.files];
 const target=ui.uploadTarget || uploadTarget();
 input.value='';ui.uploadTarget=null;
 if(input.id!=='directory-input')return uploadSelection(files,target);
 if(!files.length)return;
 const name=files[0].webkitRelativePath.split('/')[0];
 return uploadSelection([directoryUpload(name,files.map(file=>[file.webkitRelativePath.slice(name.length+1),file]))],target);
}
async function droppedFiles(event){
 if(!event.dataTransfer.types.includes('Files'))return;
 event.preventDefault();
 if(showcase || ui.view!=='chat' || locked())return;
 const target=uploadTarget();
 const items=[...event.dataTransfer.items].filter(item=>item.kind==='file')
   .map(item=>({entry:item.webkitGetAsEntry?.(),file:item.getAsFile()}));
 try{
   for(const item of items){
     if(!sameUploadSpace(target.workspaceId))return;
     if(!item.entry?.isDirectory){
       if(item.file)await uploadSelection([item.file],target);
       continue;
     }
     const entries=[];
     async function visit(directory,prefix){
       const reader=directory.createReader();
       while(true){
         const children=await new Promise((resolve,reject)=>reader.readEntries(resolve,reject));
         if(!children.length)return;
         for(const child of children){
           const relative=prefix+child.name;
           if(child.isDirectory){entries.push([relative,null]);await visit(child,relative+'/');}
           else if(child.isFile)entries.push([relative,await new Promise((resolve,reject)=>child.file(resolve,reject))]);
           else throw new Error('文件夹中有浏览器无法复制的条目，请移出后重试。');
         }
       }
     }
     await visit(item.entry,'');
     await uploadSelection([directoryUpload(item.entry.name,entries)],target);
   }
 }catch(error){if(sameUploadSpace(target.workspaceId))handleError(error);}
}
async function uploadSelection(files,target) {
 if (!files.length || !sameUploadSpace(target.workspaceId)) return;
 const {contact,attach,retryId}=target;
 if (attach) pendingUploads.set(contact,(pendingUploads.get(contact)||0)+1);
 syncSendButton();updateComposerContext();
 try {
   const selected=[];
   for (const file of files) {
     if (!sameUploadSpace(target.workspaceId)) return;
     selected.push({file,sha256:file.directory?null:await fileDigest(file).catch(()=>null)});
   }
   if (retryId) {
     const batch=rememberUpload(await api(batchAddress(retryId)));
     const matches=new Map();
     for (const item of batch.items.filter(retryableUpload)) {
       const checked=selected.find(({file,sha256})=>item.name===file.name && item.size===file.size &&
         Boolean(item.directory)===Boolean(file.directory) && item.sha256===sha256);
       if (checked) matches.set(item.id,checked.file);
     }
     const status=$('#upload-selection-status');
     if (!matches.size) {
       const message='没有选中与清单一致的未完成文件。请重新选择原文件。';
       if (status && $('#modal').open) status.textContent=message;else toast(message,true);
       return;
     }
     if(status)status.textContent='';
     await runUploadBatch(batch,matches);
   } else {
     const items=selected.map(({file,sha256})=>({id:crypto.randomUUID(),name:file.name,size:file.size,sha256,
       ...(file.directory && {directory:true})}));
     const sources=new Map(items.map((item,index)=>[item.id,files[index]]));
     for(const request of materialUploadRequests(target,items,()=>crypto.randomUUID())){
       if(!sameUploadSpace(target.workspaceId))break;
       let batch;
       try { batch=await api('/api/upload/batches',request); if (!batch.id) throw new Error('未收到导入清单。'); }
       catch(error) { batch=await api(batchAddress(request.id)).catch(()=>null); if (!batch?.id) throw error; }
       if(!await runUploadBatch(rememberUpload(batch),sources))break;
     }
   }
 }catch(error){if(sameUploadSpace(target.workspaceId))handleError(error);}
 finally{
   if (attach) {
     const remaining=pendingUploads.get(contact)-1;
     if(remaining)pendingUploads.set(contact,remaining);else pendingUploads.delete(contact);
   }
   syncSendButton();updateComposerContext();
 }
}
function boardPoint(event,renderer=ui.renderer){const rect=renderer.surface.getBoundingClientRect();return [(event.clientX-rect.left)/ui.scale,(event.clientY-rect.top)/ui.scale];}
function annotationSnapshot(){const {id,ink,notes}=ui.renderer.page;return {pageId:id,ink:clone(ink),notes:clone(notes)};}
function rememberUndo(previous=annotationSnapshot()){ui.redo=[];ui.undo.push(previous);if(ui.undo.length>60)ui.undo.shift();}
function setTool(tool){if(showcase&&tool!=='interact')return;ui.tool=tool;if(tool!=='interact')ui.renderer?.selection?.clear();$$('[data-tool]').forEach(b=>{b.classList.toggle('active',b.dataset.tool===tool);b.setAttribute('aria-pressed',String(b.dataset.tool===tool));});$('#board-viewport').style.touchAction=tool==='interact'?'pan-x pan-y':'none';$('#board-viewport').style.cursor=['pen','arrow'].includes(tool)?'crosshair':tool==='text'?'text':tool==='eraser'?'cell':'default';ui.renderer?.surface?.classList.toggle('board-drawing',tool!=='interact');}
function pointerDown(e){
 const renderer=ui.renderer;
 if(!renderer||locked()||ui.draw||!e.isPrimary||ui.tool==='interact'||e.button!==0)return;
 if(!e.target.closest('#board-surface')||e.target.closest('.expand-widget, .widget-wrap[popover], .board-quote-button'))return;
 e.preventDefault();
 const point=boardPoint(e,renderer);
 if(ui.tool==='text')return;
 $('#board-viewport').setPointerCapture(e.pointerId);
 const draw=ui.draw={renderer,page:renderer.page,previous:annotationSnapshot(),pointerId:e.pointerId};
 if(ui.tool==='eraser'){eraseAt(point);return;}
 const stroke=draw.stroke={id:uid('stroke'),author:'student',color:ui.color,width:3.8,...(ui.tool==='arrow'?{kind:'arrow'}:{}),points:[point]};
 draw.page.ink.push(stroke);
 renderer.renderInk();
}
function pointerMove(e){
 const draw=ui.draw;
 if(draw?.pointerId!==e.pointerId||locked())return;
 e.preventDefault();
 const {stroke,renderer}=draw;
 if(!stroke){eraseAt(boardPoint(e,renderer));return;}
 if(stroke.kind==='arrow')stroke.points[1]=boardPoint(e,renderer);
 else {
   const events=e.getCoalescedEvents?.() || [];
   for(const sample of events.length?events:[e]){
     const next=boardPoint(sample,renderer),last=stroke.points.at(-1);
     if(Math.hypot(next[0]-last[0],next[1]-last[1])>1)stroke.points.push(next);
   }
 }
 renderer.updateStroke(stroke);
}
function pointerUp(e){
 if(ui.draw?.pointerId!==e.pointerId)return;
 const busy=locked();
 if(!busy&&e.type==='pointerup'&&ui.draw.stroke)pointerMove(e);
 completeBoardGesture({interrupted:busy||e.type!=='pointerup',localOnly:Boolean(runOf()||ui.recoveringBoard)});
 if(busy)renderBoard();
}
function restoreGesturePage({renderer,page,previous}) {
 page.ink=previous.ink;
 page.notes=previous.notes;
 renderer.renderInk();
}
function sealBoardGesture(interrupted) {
 const draw=ui.draw;
 if(!draw)return null;
 ui.draw=null;
 const viewport=$('#board-viewport');
 try{if(viewport.hasPointerCapture(draw.pointerId))viewport.releasePointerCapture(draw.pointerId);}catch{}
 const {stroke,renderer,page,previous}=draw;
 if(stroke){
   const [x,y]=stroke.points[0];
   if((interrupted||stroke.kind==='arrow')&&!stroke.points.slice(1).some(([a,b])=>Math.hypot(a-x,b-y)>1)){
     restoreGesturePage(draw);
     return null;
   }
   stroke.anchor=locateBoardMark(stroke,measureBoardTargets(renderer.surface),'drawing');
 }else if(page.ink.length===previous.ink.length&&page.notes.length===previous.notes.length)return null;
 return draw;
}
function completeBoardGesture({interrupted=false,localOnly=false}={}) {
 if(!ui.draw)return;
 const draw=sealBoardGesture(interrupted);
 if(draw&&!localOnly){
   if(draw.stroke)draw.page.teacherAppendOnly=true;
   rememberUndo(draw.previous);
   markBoardDirty({acceptedGesture:true});
   return;
 }
 if(draw){
   // Move the accepted gesture off the live board before the teacher's update arrives.
   retainBoardGesture(draw);
   restoreGesturePage(draw);
 }
 if(ui.dirty&&!ui.saving)scheduleBoardSave();
}
function eraseAt(p){
 const {page,surface}=ui.renderer;
 page.ink=page.ink.filter(s=>!hitsStroke(s,p,14));
 const notes=surface.querySelectorAll('.student-note');
 page.notes=page.notes.filter((n,i)=>!(p[0]>=n.x&&p[0]<=n.x+(notes[i]?.offsetWidth||220)&&p[1]>=n.y&&p[1]<=n.y+(notes[i]?.offsetHeight||50)));
 ui.renderer.renderInk();
}
function editBoardAt(left,top,point){
 const renderer=ui.renderer,page=renderer?.page;
 if(locked()||!page||showcase)return;
 const form=document.createElement('form');
 form.id=point?'note-form':'new-page-form';
 form.className='board-editor';
 form.popover='auto';
 form.innerHTML=(point
   ? '<textarea aria-label="黑板文字" rows="2" required autofocus placeholder="写下你的想法…"></textarea>'
   : '<input aria-label="这一页的主题" name="title" required autofocus placeholder="这一页的主题">')+
   '<footer><button type="button" class="ui-control ui-control--secondary">取消</button><button class="ui-control ui-control--primary">'+(point?'放到黑板上':'新建黑板页')+'</button></footer>';
 $('#board-panel').append(form);
 form.ontoggle=()=>{if(!form.matches(':popover-open'))form.remove();};
 form.querySelector('button').onclick=()=>form.hidePopover();
 const field=form.elements[0];
 field.name=point?'text':'title';
 field.onkeydown=e=>{
   if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();form.requestSubmit();}
 };
 form.onsubmit=e=>{
   e.preventDefault();
   const text=field.value.trim();
   if(!text)return;
   form.hidePopover();
   if(locked()||renderer!==ui.renderer||page!==renderer.page)return;
   if(!point){addBoardPage(text);return;}
   rememberUndo();
   const [x,y]=point;
   const note={id:uid('note'),author:'student',text,x:Math.max(10,Math.min(page.width-200,x)),y:Math.max(10,y),color:ui.color,anchorPoint:point};
   note.anchor=locateBoardMark(note,measureBoardTargets(renderer.surface),'drawing');
   page.teacherAppendOnly=true;
   page.notes.push(note);
   renderer.renderInk();
   markBoardDirty();
 };
 form.showPopover();
 const bounds=$('#board-panel').getBoundingClientRect();
 form.style.left=Math.max(bounds.left,Math.min(left,bounds.right-form.offsetWidth))+'px';
 form.style.top=Math.max(bounds.top,Math.min(top,bounds.bottom-form.offsetHeight))+'px';
 field.focus();
}
function updateHistoryButtons(){
 const page=ui.renderer?.page;
 $('#undo-ink').disabled=locked()||!(ui.undo.length||page?.ink.length||page?.notes.length);
 $('#clear-ink').disabled=locked()||!(page?.ink.length||page?.notes.length);
 $('#redo-ink').disabled=locked()||!ui.redo.length;
}
function undoInk(redo=false){
 if(locked()||!hasBoard()||!ui.renderer)return;
 completeBoardGesture({interrupted:true});
 const {page}=ui.renderer,from=redo?ui.redo:ui.undo,to=redo?ui.undo:ui.redo;
 if(!from.length&&(redo||!(page.ink.length||page.notes.length)))return;
 const prior=from.pop();
 to.push(annotationSnapshot());
 if(prior){page.ink=prior.ink;page.notes=prior.notes;}
 else if(page.notes.length)page.notes.pop();else page.ink.pop();
 ui.renderer.renderInk();markBoardDirty();
}
function addBoardPage(title) {
 if(locked()||!ui.renderer)throw Error('请等老师完成这一轮后再加入板书。');
 boardReading.flush();
 clearBoardAddress();
 completeBoardGesture({interrupted:true});
 const board=ui.renderer.board,id=uid('page');
 board.pages.push({id,title,width:1000,height:720,blocks:[],ink:[],notes:[]});
 ui.viewPageId=id;
 showBoardSheet(ui.renderer,{...board,currentPageId:id},null,{save:true});
 markBoardDirty({student:false});
}
function newPage(){
 const anchor=$('#new-page').getBoundingClientRect();
 editBoardAt(anchor.left,anchor.bottom+4);
}
function showModal(title, description, body) {
 const dialog = $('#modal');
 const content = $('#modal-content');
 content.innerHTML = `<div class="modal-body">
   <div class="modal-header"><h2 id="modal-title">${esc(title)}</h2>
     <button type="button" class="modal-close ui-icon" data-close-modal aria-label="关闭窗口"><svg class="ui-glyph" aria-hidden="true" viewBox="0 0 24 24"><path d="m7 7 10 10M17 7 7 17"/></svg></button>
   </div>
   ${description ? `<p class="modal-description" id="modal-description">${esc(description)}</p>` : ''}
   ${body}
 </div>`;
 for(const actions of content.querySelectorAll('.modal-actions'))actions.dataset.controlRegion='dialog-actions';
 dialog.setAttribute('aria-labelledby', 'modal-title');
 if (description) dialog.setAttribute('aria-describedby', 'modal-description');
 else dialog.removeAttribute('aria-describedby');
 if (!dialog.open) dialog.showModal();
 dialog.scrollTop = 0;
 const autofocus = content.querySelector('[autofocus]');
 if (autofocus) requestAnimationFrame(() => {
   if (dialog.open && autofocus.isConnected) autofocus.focus();
 });
 else if (!content.contains(document.activeElement)) {
   content.querySelector('.modal-close').focus({preventScroll:true});
 }
}
function closeModal(){$('#modal').close();}
function openAdvisorStarter(starterDraft,starterCourse) {
 const advisor=headTeacher();
 if(!advisor){toast('班主任暂时无法打开，请稍候再试。',true);return;}
 if($('#modal').open)closeModal();
 return selectTeacher(advisor.id,{skipBoardReading:true,starterDraft,starterCourse});
}
function addCourse() {
 if(showcase)return;
 if(ui.sending||ui.captureLock){toast('正在保存这次提问，稍候即可添加课程。');return;}
 showModal('添加课程','',`<div class="course-entry-options" data-control-region="add-course-choice">
   <button type="button" class="ui-control ui-control--primary course-entry-option" id="add-course-with-advisor" aria-labelledby="advisor-course-label" aria-describedby="advisor-course-recommended advisor-course-note" autofocus>
     <span><strong id="advisor-course-label">和班主任一起创建</strong> <small id="advisor-course-recommended">推荐</small></span>
     <span id="advisor-course-note">说说目标、资料和节奏，班主任会建课、归档材料并安排第一位老师。</span>
   </button>
   <button type="button" class="ui-control ui-control--secondary course-entry-option" id="add-course-manual" aria-labelledby="manual-course-label" aria-describedby="manual-course-note">
     <strong id="manual-course-label">手动创建课程</strong>
     <span id="manual-course-note">填写课程名称和当前目标，直接建课和第一位课程老师。</span>
   </button>
 </div>`);
 $('#add-course-with-advisor').onclick=()=>openAdvisorStarter('我想创建一门新课程：')?.catch(handleError);
 $('#add-course-manual').onclick=showManualCourseForm;
}
function showManualCourseForm() {
 showModal('手动创建课程','',`<form id="course-form">
   <label class="field">课程名称<input name="name" required autofocus maxlength="100"></label>
   <label class="field">现在想学什么 <small>选填，也可以之后和老师慢慢聊。</small><textarea name="description" placeholder="这门课的目标、正在学的章节、最近的期限…"></textarea></label>
   <div class="form-status" id="course-status" role="status"></div>
   <div class="modal-actions"><button type="button" data-back-course-entry class="ui-control ui-control--quiet">返回创建方式</button>
     <button type="button" data-close-modal class="ui-control ui-control--secondary">取消</button>
     <button type="submit" class="ui-control ui-control--primary">创建课程与私教</button></div>
 </form>`);
 const form=$('#course-form'),status=$('#course-status');
 $('[data-back-course-entry]',form).onclick=addCourse;
 form.onsubmit=async event=>{
   event.preventDefault();
   const button=event.submitter||$('button[type=submit]',form);
   const back=$('[data-back-course-entry]',form);
   button.disabled=back.disabled=true;
   try{
     const values=Object.fromEntries(new FormData(form));
     const result=await api('/api/courses',values);
     await pullState();
     const course=result.course||result;
     const teacherId=result.teacher?.id||course.teacherId||teachers().find(t=>t.courseId===course.id)?.id;
     if(form.isConnected && $('#modal').open){
       closeModal();
       if(teacherId)await selectTeacher(teacherId);
     }
     toast(course.archived?`已打开「${values.name}」原来的课堂，可点「恢复课程」继续。`:`「${values.name}」的学习空间准备好了。`);
   }catch(error){
     status.textContent=error.message;
     button.disabled=back.disabled=false;
     if(!status.isConnected)handleError(error);
   }
 };
}
function openGroupForm(course,draft){
  groupForm({course,draft,members:teachers().filter(t=>t.courseId===course.id),showModal,closeModal,
    addTeacher:pending=>editCourseTeacher(course,null,person=>openGroupForm(course,{...pending,ids:[...pending.ids,person.id]})),
    create:async body=>{
      const {group}=await api('/api/courses/'+encodeURIComponent(course.id)+'/groups',body);
      await pullState();return group;
    },openChat:selectTeacher});
}
function courseManagementRoute(course,collection,id){
 return '/api/courses/'+encodeURIComponent(course.id)+(collection?'/'+collection+'/'+encodeURIComponent(id):'');
}
function confirmDanger({title,consequence,name,label,onConfirm}){
 showModal(title,consequence,`<form id="confirm-danger">
   <label class="field">输入 ${esc(name)} 以确认<input name="name" required autofocus autocomplete="off"></label>
   <p class="form-status" role="status"></p><div class="modal-actions">
   <button type="button" class="ui-control ui-control--secondary" data-close-modal>取消</button>
   <button type="submit" class="ui-control ui-control--primary management-danger" disabled>${esc(label)}</button></div></form>`);
 const form=$('#confirm-danger'), input=form.elements.name, button=form.querySelector('[type=submit]');
 input.oninput=()=>{button.disabled=input.value!==name;};
 form.onsubmit=async event=>{
   event.preventDefault();
   if(button.disabled||input.value!==name)return;
   button.disabled=input.disabled=true;
   try{
     await onConfirm();
     if(form.isConnected)closeModal();
   }catch(error){
     form.querySelector('[role=status]').textContent=error.message;
     input.disabled=false; button.disabled=input.value!==name;
     if(!form.isConnected)handleError(error);
   }
 };
}
function renameCourse(course){
 showModal('重命名课程','',`<form id="rename-course"><label class="field">课程名称<input name="name" maxlength="100" required autofocus value="${esc(course.name)}"></label>
   <p class="form-status" role="status"></p><div class="modal-actions"><button type="button" class="ui-control ui-control--secondary" data-close-modal>取消</button>
   <button type="submit" class="ui-control ui-control--primary">保存名称</button></div></form>`);
 const form=$('#rename-course'),button=form.querySelector('[type=submit]');
 form.onsubmit=async event=>{
   event.preventDefault();if(button.disabled)return;button.disabled=true;
   try{
     const {course:renamed}=await api(courseManagementRoute(course),{name:form.elements.name.value},'PATCH');
     if(form.isConnected)closeModal();
     await refreshLearningNotes();
     toast('已将课程更名为「'+renamed.name+'」。');
   }catch(error){
     form.querySelector('[role=status]').textContent=error.message;button.disabled=false;
     if(!form.isConnected)handleError(error);
   }
 };
}
function deleteCourse(course){
 const teacherCount=teachers().filter(item=>item.courseId===course.id).length;
 const groupCount=groups().filter(item=>item.courseId===course.id).length;
 confirmDanger({title:'永久删除课程「'+course.name+'」？',name:course.name,label:'确认永久删除',
   consequence:'此操作不可恢复。将永久删除本课资料、'+teacherCount+' 位老师、'+groupCount+' 个课程群、全部对话、黑板与视频课堂。暂时不学可以选择「归档」。',
   onConfirm:async()=>{
     await api(courseManagementRoute(course),{confirmName:course.name},'DELETE');
     await pullState();await selectTeacher(headTeacher().id);
     toast('已永久删除课程「'+course.name+'」。');
   }});
}
function removeCourseTeacher(course,teacher){
 const groupNames=groups().filter(group=>group.courseId===course.id&&group.teacherIds.includes(teacher.id)).map(group=>group.name);
 confirmDanger({title:'移除老师「'+teacher.name+'」？',name:teacher.name,label:'确认移除',
   consequence:'此操作不可恢复。将永久删除这位老师的对话、专属黑板与个人记忆。课程资料、学习安排和其他老师的私聊保留。'+
     (groupNames.length?'同时将从这些课程群移出：'+groupNames.join('、')+'。':''),
   onConfirm:async()=>{
     const {teacherId}=await api(courseManagementRoute(course,'teachers',teacher.id),{confirmName:teacher.name},'DELETE');
     await pullState();await selectTeacher(teacherId);toast('已移除老师「'+teacher.name+'」。');
   }});
}
function editCourseGroup(course,group){
 groupForm({course,members:teachers().filter(t=>t.courseId===course.id),showModal,closeModal,editing:true,
   draft:{name:group.name,ids:group.teacherIds},create:async body=>{
     const result=await api(courseManagementRoute(course,'groups',group.id),body,'PATCH');
     await pullState();return result.group;
   },openChat:selectTeacher});
}
function disbandCourseGroup(course,group){
 confirmDanger({title:'解散课程群「'+group.name+'」？',name:group.name,label:'确认解散',
   consequence:'此操作不可恢复。将永久删除本群对话和群目标。每位老师的私聊、黑板和课程资料保留。',
   onConfirm:async()=>{
     const {teacherId}=await api(courseManagementRoute(course,'groups',group.id),{confirmName:group.name},'DELETE');
     await pullState();await selectTeacher(teacherId);toast('已解散课程群「'+group.name+'」。');
   }});
}
function showGroupMembers(){
  const group=currentTeacher(),course=currentCourse(),members=(group.teacherIds||[]).map(id=>teachers().find(t=>t.id===id)).filter(Boolean);
  const work=renderGroupWork(ui.detail?.groupWork);
  showModal(work?'群聊详情':'群成员',group.name,(work?'<h3 class="group-members-heading">群成员</h3>':'')+
    '<div class="group-members-list">'+members.map(t=>`<button type="button" data-private-member="${esc(t.id)}"><span class="member-avatar" aria-hidden="true">${teacherGlyph(t)}</span><span class="member-label"><strong>${esc(t.name)}</strong>${t.description?'<small>'+esc(t.description)+'</small>':''}</span><span>私聊 ›</span></button>`).join('')+'</div>'+work+
    (course?'<div class="modal-actions"><button type="button" class="ui-control ui-control--secondary" data-edit-course-group>编辑群名称与成员</button><button type="button" class="ui-control ui-control--quiet management-danger" data-disband-course-group>解散课程群</button></div>':''));
  if(course){
    $('[data-edit-course-group]').onclick=()=>editCourseGroup(course,group);
    $('[data-disband-course-group]').onclick=()=>disbandCourseGroup(course,group);
  }
  $('.group-members-list').onclick=event=>{const row=event.target.closest('[data-private-member]');if(row){closeModal();selectTeacher(row.dataset.privateMember).catch(handleError);}};
}
async function showGroupGoal(){
  const group=currentTeacher();
  const sameGroup=()=>ui.view==='chat'&&ui.teacherId===group.id&&currentTeacher().role==='group';
  if(!sameGroup()||locked())return;
  showModal('群目标',group.name,'<p role="status" data-goal-loading>正在读取群目标…</p>');
  const loading=$('[data-goal-loading]');
  try{
    const detail=await api('/api/teachers/'+encodeURIComponent(group.id)+'?summary=1&history=links');
    if(!sameGroup()||!$('#modal').open||!loading.isConnected)return;
    if(detail.teacher.runtimeRoomId&&!detail.groupWork)throw Error('请关闭后重试。');
    openGroupGoal({group,goal:detail.groupWork?.goal,showModal,compose(){
      if(!sameGroup())return;
      closeModal();
      $('#message-input').focus({preventScroll:true});
    }});
  }catch(error){
    if(sameGroup()&&$('#modal').open&&loading.isConnected)loading.textContent='群目标暂时无法读取。'+error.message;
  }
}
function editCourseTeacher(course,teacher=null,afterCreate){
  if(showcase)return;
  if(!course||ui.sending||ui.captureLock)return;
  const rename=Boolean(teacher);
  const canRemove=rename&&teachers().filter(item=>item.courseId===course.id).length>1;
  const requestId=uid('member');
  showModal(rename?'修改老师称呼':'添加老师',course.name,
    `<form id="member-form"><label class="field">老师称呼<input name="name" value="${esc(teacher?.name||'')}" placeholder="课程老师" maxlength="60" autofocus ${rename?'required':''}></label>`+
    (rename?'':'<p class="member-form-hint">留空使用「课程老师」，之后可以改。</p><label class="field">平时想请这位老师帮什么 <small>选填</small><textarea name="description" maxlength="400" placeholder="例如，和我一起订正作业。"></textarea></label>')+
    `<div class="modal-actions">${canRemove?'<button type="button" class="ui-control ui-control--quiet management-danger" data-remove-course-teacher>移除这位老师</button>':''}<button type="button" class="ui-control ui-control--secondary" data-close-modal>取消</button><button type="submit" class="ui-control ui-control--primary">${rename?'保存称呼':'添加老师'}</button></div><p class="form-status" role="status"></p></form>`);
  const form=$('#member-form'),button=form.querySelector('[type="submit"]');
  if(canRemove)$('[data-remove-course-teacher]',form).onclick=()=>removeCourseTeacher(course,teacher);
  form.onsubmit=async event=>{
    event.preventDefault();
    if(button.disabled)return;
    const name=form.elements.name.value.trim();
    if(rename&&!name){form.querySelector('.form-status').textContent='请填写老师称呼。';return;}
    button.disabled=true;
    try{
      const result=rename
        ?await api('/api/teachers/'+encodeURIComponent(teacher.id),{name},'PATCH')
        :await api('/api/courses/'+encodeURIComponent(course.id)+'/teachers',{name,description:form.elements.description.value.trim(),clientRequestId:requestId});
      await pullState();
      // A dismissed dialog must not take the student away from a newer conversation.
      if(!$('#modal').open||!form.isConnected)return;
      closeModal();
      if(rename){
        if(ui.teacherId===teacher.id&&ui.view==='chat')await pullTeacher();
        $('#conversation-details')?.focus({preventScroll:true});
      }else if(afterCreate)afterCreate(result.teacher);else await selectTeacher(result.teacher.id);
      toast(rename?'已保存老师称呼。':'已添加老师。');
    }catch(error){
      if(form.isConnected){form.querySelector('.form-status').textContent=error.message;button.disabled=false;}
    }
  };
}
async function refreshLearningNotes(){ await pullState(); if(ui.view==='chat')await pullTeacher(); else if(ui.view==='files')await renderFileView(); }
let settingsPage;
function showSettings(tab,returnToDraft,parked){
  if(settingsPage)return settingsPage.show(tab);
  const host=$('#content-view'), workspace=$('#workspace'), scroll=$('#chat-scroll');
  const focus=document.activeElement, top=scroll.scrollTop, contentTop=host.scrollTop;
  const hidden=host.hidden;
  const layers=[$('.topbar'),workspace];
  const previous=layers.map(node=>node.inert);
  picker?.close();voiceInput?.cancel();composerModel?.close();closeNavigation();
  saveDraft();
  if($('#modal').open)closeModal();
  for(const node of layers)node.inert=true;
  host.hidden=false;
  host.classList.add('settings-open');
  function back(){
    if(settingsPage)returnToSource(chatHref(headTeacher().id));
  }
  const view=mountSettings(host,{
    origin:$('#header-title').innerText.split('\n')[0]||currentTeacher()?.name||'学习空间',
    getSnapshot:()=>state.getSnapshot(),initialTeacherId:ui.teacherId,api,saveAgentAccess,toast,
    getAgentAccess:()=>state.getSnapshot().config.agentAccess,
    pullState:async()=>{await pullState();await composerModel?.refresh();},
    onSaved:returnToDraft?()=>{back();toast('模型设置已保存，可以发送刚才的提问。');}:undefined,
    back,navigate:id=>{if(location.hash!==settingsAddress(id))void navigate({address:settingsAddress(id),replace:true}).catch(handleError);},
  });
  settingsPage={...view,parked,back,
    canLeave:()=>!host.querySelector('[data-unsaved]')||confirm('放弃还没有保存的修改？'),
    leave(){
      view.dispose();
      settingsPage=null;
      host.classList.remove('settings-open');
      host.hidden=hidden;
      host.scrollTop=contentTop;
      layers.forEach((node,i)=>node.inert=previous[i]);
      if(ui.view==='chat')renderRun();
      scroll.scrollTop=top;
      (returnToDraft?$('#message-input'):focus)?.focus({preventScroll:true});
    }
  };
  view.show(tab);
}

function preferencesForm({settings=false,tab,courseId='',returnToDraft=false}={}) {
  if(showcase)return;
  if(settings)return navigate({address:settingsAddress(tab??(matchMedia('(max-width:760px)').matches?'':'connection')),options:{returnToDraft}}).catch(handleError);
  openPreferences({getSnapshot:()=>state.getSnapshot(),initialCourseId:courseId,
    showModal,closeModal,api,refresh:refreshLearningNotes,toast});
}
function libraryScopeForEntry(){
  if(ui.view==='chat')return currentCourse()?.id || 'advisor';
  if(ui.view==='course'&&ui.courseHomeId)return ui.courseHomeId;
  if(ui.view==='video'&&videoCourse())return videoCourse().id;
  const last=localStorage.getItem(workspaceKey('library-scope'));
  if(last==='advisor'||courses().some(c=>c.id===last))return last;
  return 'advisor';
}
function switchView(view,scope,path){
  const address=view==='files'?addressOf('files',[scope||libraryScopeForEntry()]):view==='plan'?'#plan':chatHref(ui.teacherId);
  return navigate({address,options:{path}});
}
async function enterView(view,scope,path,request,options={}){
  if(request!==navigationRequest)return;
  ui.courseVideos=null;
  ui.video=null;
  renderStage();

  ui.view=view;$('#workspace').hidden=view!=='chat';$('#content-view').hidden=view==='chat';
  closeNavigation();

  renderNavigation();renderHeader();
  if(view==='files')await library.selectScope(scope,path,options.directory,options.fromTab);
  else if(view==='plan')showPlan();
}
async function changeArchive(id,archived){
  if(showcase)return;
  const result=await api('/api/courses/'+encodeURIComponent(id)+'/archive',{archived});
  if(changingWorkspace)return;
  if(result.courseId!==id || result.archived!==archived || !Number.isSafeInteger(result.archiveRevision) || result.archiveRevision<0)
    throw Error('未收到完整的课程状态回执，请刷新后核对。');
  applyArchiveFacts(state.getSnapshot(),new Map([[result.courseId,result]]));
  // A failed follow-up read does not undo a confirmed mutation.
  await pullState().catch(()=>{});
  if(changingWorkspace)return;
  renderHeader();
  if(ui.view==='chat')renderRun();
  if(ui.view==='files')await renderFileView().catch(()=>{});
  const course=courses().find(course=>course.id===id);
  if(!course || course.archived!==archived){toast('课程状态已在另一处更新。');return;}
  toast(archived?`「${course.name}」已归档，课堂和资料已保留。`:`「${course.name}」已恢复到在学课程。`);
}
const spaces=createCourseSpaces({element:$('#active-tutors'),filter:$('#course-status-filter'),
  openCourseHome:id=>navigate({address:courseAddress(id)}),
  openActions:(id,anchor)=>{
    if(showcase)return;
    const course=courses().find(c=>c.id===id);
    if(!course||ui.sending||ui.captureLock)return;
    const menu=document.createElement('div');
    menu.popover='auto';
    menu.className='space-actions';
    menu.setAttribute('role','dialog');
    menu.setAttribute('aria-label',course.name+'的课程操作');
    menu.innerHTML=`<button type="button" data-space-action="add">添加老师</button><button type="button" data-space-action="group">创建群聊</button><button type="button" data-space-action="discuss">和班主任商量</button><button type="button" data-space-action="files">打开课程资料</button><button type="button" data-space-action="archive">${course.archived?'恢复课程':'归档课程'}</button><button type="button" data-space-action="rename">重命名课程</button><button type="button" class="management-danger" data-space-action="delete">永久删除课程</button>`;
    anchor.after(menu);
    anchor.setAttribute('aria-expanded','true');
    menu.ontoggle=()=>{
      if(menu.matches(':popover-open'))return;
      anchor.setAttribute('aria-expanded','false');
      menu.remove();
    };
    menu.showPopover({source:anchor});
    const rect=anchor.getBoundingClientRect();
    menu.style.left=Math.max(8,Math.min(rect.right+4,innerWidth-menu.offsetWidth-8))+'px';
    menu.style.top=Math.max(8,Math.min(rect.top,innerHeight-menu.offsetHeight-8))+'px';
    menu.querySelector('button').focus({preventScroll:true});
    menu.onclick=async event=>{
      const action=event.target.closest('button')?.dataset.spaceAction;
      if(!action)return;
      menu.hidePopover();
      if(action==='add'){editCourseTeacher(course);return;}
      if(action==='group'){openGroupForm(course);return;}
      if(action==='rename'){renameCourse(course);return;}
      if(action==='delete'){deleteCourse(course);return;}
      try{
        if(action==='discuss')await discussWithAdvisor(()=>chooseReference({type:'course',id:course.id,name:course.name}));
        else if(action==='files')await switchView('files',course.id);
        else if(action==='archive')await changeArchive(course.id,!course.archived);
      }catch(error){handleError(error);}
    };
  },
  selectTeacher:id=>selectTeacher(id).catch(handleError)});
const directory=createCourseDirectory({courses,teachers:contacts,showModal,closeModal,selectTeacher,changeArchive,renameCourse,deleteCourse,report:handleError});

const libraryReturn=course=>contacts().find(t=>t.id===entry?.origin&&t.courseId===course.id)
  ?? teachers().find(t=>t.id===course.teacherId);
const libraryTutor=course=>teachers().find(t=>t.id===entry?.origin&&t.courseId===course.id&&t.role==='tutor')
  ?? teachers().find(t=>t.courseId===course.id&&t.id===course.teacherId&&t.role==='tutor');
const libraryUpload=course=>libraryReturn(course)?.id??course.teacherId;
const library = createCourseLibrary({ api, readPage, libraryReturn, showModal, closeModal, toast, handleError, refresh: showFiles, getSnapshot:()=>state.getSnapshot(),
 openGlobalAgreement:()=>preferencesForm(),openCourseAgreement:courseId=>preferencesForm({courseId}),
 onPosition:(file,page)=>{
   if(route?.kind!=='files'||route.ids.length!==1||library.currentScope()!==route.ids[0])return;
   const pdf=file?.id&&/\.pdf$/i.test(file.name);
   if(pdf||route.query.has('doc'))replacePosition(addressOf('files',route.ids,pdf?{doc:file.id,page}:undefined));
 },
 openConversation:address=>navigate({address}).catch(handleError),
 changeScope:(scope,fromTab)=>navigate({address:addressOf('files',[scope]),options:{directory:true,fromTab}}),
 editPlanDocument:returnToDocument=>planner.editDocument(async()=>{
   if(ui.view==='files' && library.currentScope()==='advisor'){
     await renderFileView();
     await returnToDocument();
   }
 }),
 onScopeChange:scope=>{
   if(ui.view!=='files')return;
   localStorage.setItem(workspaceKey('library-scope'),scope);

   renderNavigation();renderHeader();
 }, openReader:async(c,file,page)=>{
   if(!file)return;
   closeModal();
   const id=c?libraryTutor(c)?.id:'advisor';
   if(!id){toast('没有可共读的本课私教。',true);return;}
   const address=page&&/\.pdf$/i.test(file.name)?addressOf('chat',[id],{doc:file.id,page}):chatHref(id);
   await navigate({address,options:{file,page}});
 }, isVisible: () => route?.kind==='files' && ui.view === 'files' });
async function showFiles() {
  const request=navigationRequest;
  await pullState();
  if(request===navigationRequest)await renderFileView();
}
async function renderFileView() {
  if (ui.view !== 'files'||route?.kind!=='files') return;
  const advisorFiles = list(state.getSnapshot().advisorFiles);
  await library.render(courses(), advisorFiles, currentCourse()?.id,reading.signal);
}
async function scanCourse(courseId,button){button.disabled=true;try{const result=await api('/api/scan',{courseId});await showFiles();toast(`已更新目录索引：新增 ${result.imported||0} 份资料。${result.skipped?.length?`另有 ${result.skipped.length} 份未导入。`:''}`);}catch(err){handleError(err);}finally{button.disabled=false;}}
async function showRecords(courseId,recordId,request,address){
 await enterView('records',null,null,request);
 if(!currentNavigation(request,address))return;
 const host=$('#content-view');
 host.innerHTML='<section class="records-page"><button type="button" class="ui-control ui-control--secondary" data-record-return>← 返回</button><div class="learning-records" role="region" aria-label="学习记录">正在读取学习记录…</div></section>';
 const panel=$('.learning-records',host);
 $('[data-record-return]',host).onclick=()=>returnToSource(courseAddress(courseId));
 try{
   const {records=[],...course}=await readPage('/api/courses/'+encodeURIComponent(courseId));
   if(!currentNavigation(request,address)||!panel.isConnected||course.id!==courseId)return;
   panel.innerHTML=renderLearningRecords(records,{courseId});
   ui.recordTeacherId=course.teacherId;
   ui.recordList=records;
   if(recordId){
     const row=panel.querySelector('[data-record-id="'+CSS.escape(recordId)+'"]');
     if(!row){replacePosition(recordsAddress(courseId));toast('这条学习记录暂时无法打开。');return;}
     row.tabIndex=-1;row.focus();
   }
 }catch(error){
   if(!currentNavigation(request,address))return;
   panel.innerHTML='学习记录暂时无法打开。 <button type="button">重试</button>';
   panel.querySelector('button').onclick=()=>navigate({address}).catch(handleError);
 }
}
function shareLearningRecord(courseId,recordId) {
 const record=ui.recordList?.find(item=>item.id===recordId);
 const candidates=teachers().filter(teacher=>teacher.courseId===courseId && teacher.role==='tutor' && teacher.id!==record?.teacherId);
 if (!record?.exercise || !record.revision || !candidates.length) {
   toast('请选择同一门课的另一位老师。');return;
 }
 showModal('把原答交给另一位老师','这条原答会放入所选老师的输入框。写下希望老师做什么，再发送。',
   `<form id="share-learning-record"><label class="field">同课老师<select name="teacherId" required autofocus>${candidates.map((teacher,index)=>
     '<option value="'+esc(teacher.id)+'">'+esc(teacher.name+(candidates.filter(item=>item.name===teacher.name).length>1?' · '+(index+1)+' 号':''))+'</option>').join('')}</select></label>
     <div class="modal-actions"><button type="button" data-close-modal class="ui-control ui-control--secondary">取消</button>
     <button class="ui-control ui-control--primary">放入输入框</button></div></form>`);
 $('#share-learning-record').onsubmit=async event=>{
   event.preventDefault();
   const teacherId=event.currentTarget.elements.teacherId.value;
   closeModal();
   await selectTeacher(teacherId,{skipBoardReading:true});
   if(ui.view==='chat'&&ui.teacherId===teacherId) {
     chooseReference({type:'learning-record',id:record.id,courseId,revision:record.revision,name:'我的原答'});
     $('#message-input').focus();
   }
 };
}
async function planFromRecord(courseId,recordId){
 const record=ui.recordList?.find(item=>item.id===recordId);
 if(!record?.revision)return;
 closeModal();
 await selectTeacher('advisor');
 if(ui.view==='chat'&&isHead()){
   chooseReference({type:'plan-basis',id:record.id,courseId,revision:record.revision,name:'安排依据'});
   $('#message-input').focus();
 }
}
function handoffPeers() {
 const teacher=currentTeacher();
 if(teacher?.role!=='tutor')return [];
 return teachers().filter(item=>item.role==='tutor'&&item.courseId===teacher.courseId&&item.id!==teacher.id);
}
function handoffCandidates(message) {
 if(showcase||currentCourse()?.archived||message.role!=='user'||message.source||message.continuationOf||!message.text?.trim())return [];
 return handoffPeers();
}
function handoffTeacherLabel(teacher,peers) {
 const name=teacherName(teacher);
 const sameName=peers.filter(item=>teacherName(item)===name);
 return sameName.length>1?name+' · '+(sameName.findIndex(item=>item.id===teacher.id)+1)+' 号':name;
}
function showCourseHandoff(message) {
 const fromTeacherId=ui.teacherId,candidates=handoffCandidates(message);
 if(!candidates.length)return;
 const options=candidates.map(teacher=>'<option value="'+esc(teacher.id)+'">'+esc(handoffTeacherLabel(teacher,candidates))+'</option>').join('');
 showModal('请另一位老师接手','确认后，这条原答、卡点以及原答当时的板书页会发给所选老师。回复会回到这条原答下方。',
   `<form id="course-handoff-form"><label class="field">接手老师<select name="teacherId" required autofocus><option value="">选择本课老师</option>${options}</select></label>
    <label class="field">卡在哪里<textarea name="stuckPoint" required maxlength="2000"></textarea></label>
    <div class="modal-actions"><button type="button" data-close-modal class="ui-control ui-control--secondary">取消</button>
    <button type="submit" class="ui-control ui-control--primary">确认分享并请老师接手</button></div></form>`);
 const form=$('#course-handoff-form'),submit=form.querySelector('button[type="submit"]');
 form.onsubmit=async event=>{
   event.preventDefault();
   const {teacherId,stuckPoint}=Object.fromEntries(new FormData(form));
   submit.disabled=true;
   try{
     const model=await api('/api/teachers/'+encodeURIComponent(teacherId)+'/model');
     const consent=model.pendingConnectionConsent;
     if(!form.isConnected || ui.teacherId!==fromTeacherId || !$('#modal').open)return;
     if(consent && !await askConnectionConsent(consent,model.selection.model))return;
     await api('/api/teachers/'+encodeURIComponent(fromTeacherId)+'/messages/'+encodeURIComponent(message.id)+'/handoff',
       {teacherId,stuckPoint,authorized:true,connectionId:model.connectionId,modelRevision:model.modelRevision,
         ...(consent&&{connectionConsent:consent.id})});
     if(form.isConnected)closeModal();
     if(ui.view==='chat'&&ui.teacherId===fromTeacherId)await pullTeacher();
   }catch(error){handleError(error);}
   finally{submit.disabled=false;}
 };
}
function showPlan(){renderPlan($('#content-view'),state.getSnapshot());}
function showSnapshot(imageUrl, messageId, teacherId=ui.teacherId) {
  const message = (teacherId === ui.teacherId && list(ui.detail?.messages).find(m => messageId ? m.id === messageId : imageUrl && m.submission?.imageUrl === imageUrl));
  const submission = message?.submission;
  openBoardHistory({api, teacherId, messageId:messageId || message?.id, submission,
    imageUrl:imageUrl || submission?.imageUrl, createdAt:message?.createdAt});
}
function scheduleRefresh(){clearTimeout(ui.loadTimer);ui.loadTimer=setTimeout(async()=>{
 try{
   await pullState();
   if(settingsPage)return;
   if(ui.view==='chat')await pullTeacher();
   else if(ui.view==='video'){renderHeader();renderStage();}
   else if(ui.view==='plan')showPlan();
   else if(ui.view==='files')await renderFileView();
   else if(ui.view==='course' && ui.courseHomeId && location.hash===courseAddress(ui.courseHomeId) &&
     !$('#content-view form:focus-within'))await openCourseHome(ui.courseHomeId,navigationRequest);
 }catch{}
},180);}
function openFeed(){const feed=new EventSource('/api/events');ui.feed=feed;feed.addEventListener('workspace',event=>{try{checkWorkspace(JSON.parse(event.data).id);}catch{feed.close();}});feed.onopen=()=>{const status=$('.status-dot');const reconnect=status.classList.contains('offline');status.classList.remove('offline');renderNavigation();if(reconnect)scheduleRefresh();};feed.onerror=()=>{$('.status-dot').classList.add('offline');renderConnectionStatus(state.getSnapshot().config);};const onEvent=e=>{let data;try{data=JSON.parse(e.data)}catch{return;}if(data.teacherId&&data.teacherId!==ui.teacherId){if(data.type==='state'||data.type==='done')scheduleRefresh();return;}if(data.type==='classroom' && data.status==='progress'){
   const privateJob=list(ui.detail?.videoJobs).find(item=>item.id===data.jobId);
   if(privateJob){privateJob.progress=data.progress;renderMessages();}
   return;
 }if(data.type==='status')return;
 if(data.type==='tool' && data.callId && data.status){
   if(ui.toolPhase?.runId!==data.runId)ui.toolPhase={runId:data.runId,calls:new Map()};
   recordToolReceipt(ui.toolPhase.calls,data);
   renderRun();
   queueStream();
   return;
 }if(['delta','text-delta','token'].includes(data.type)){if(data.replace || data.runId&&data.runId!==ui.streamRun)ui.stream='';ui.streamRun=data.runId||ui.streamRun;ui.stream+=data.text||data.delta||'';queueStream();}else scheduleRefresh();};feed.onmessage=onEvent;for(const name of ['state','run','board','done','error','delta','text-delta','token','turn','tool','status','classroom'])feed.addEventListener(name,onEvent);ui.feedTimer=setInterval(()=>{if(document.visibilityState==='visible'&&(runOf()||list(ui.detail?.videoJobs).some(job=>['queued','running'].includes(job.status))))scheduleRefresh();},5000);}
function closeNavigation(){layout?.closeDrawer();}
function sidebarAction(action){
 return () => workspaceReady.then(ready=>ready && action()).catch(handleError);
}
function bindEvents() {
 $('#group-files').onclick=()=>tutorReader.open();
 $('#advisor-files-tab').onclick=()=>{if(tutorReader.visible())layout.show('side');else tutorReader.open();};
 $('#advisor-overview-tab').onclick=()=>{tutorReader.close();layout.show('side');};
 if(!showcase)composerModel=bindComposerModel({
   api, button:$('#composer-model-button'), panel:$('#composer-model-panel'), onOpen:()=>{picker?.close();composerAccess?.close();}, onModel:updateComposerContext,
   onSettings:()=>preferencesForm({settings:true,tab:'connection'})
 });
 if(!showcase)composerAccess=bindComposerAccess({button:$('#composer-access-button'),panel:$('#composer-access-panel'),
   saveAgentAccess,onOpen:()=>{picker?.close();composerModel.close();},toast});
 picker=bindComposerPicker({input:$('#message-input'),button:$('#attach-button'),panel:$('#composer-picker'),
   items:()=>availableReferences(state.getSnapshot(),currentTeacher()),selected:()=>ui.contextRefs||[],
   onSelect:chooseReference,onSchedule:()=>preferencesForm({settings:true,tab:'scheduled-tasks'}),
   onGoal:showGroupGoal,canGoal:()=>ui.view==='chat'&&isGroup(),onVideo:openVideoIntent,
   canVideo:()=>{const course=videoIntentCourse();return Boolean(course&&!course.archived);},
   onUnavailableVideo:()=>toast('「/视频课堂」只用于课程老师的私聊。'),
   onUpload:()=>pickUpload(),onUploadFolder:()=>pickUpload({directory:true})});
 const cancelVideoIntent=()=>{setVideoIntent(null);focusTutorChat();};
 $('#prepare-course-video').onclick=()=>ui.videoIntent?cancelVideoIntent():openVideoIntent();
 $('#video-intent button').onclick=cancelVideoIntent;
 $('#header-title').addEventListener('click',event=>{
   if(!event.target.closest('#conversation-details'))return;
   if(isGroup())showGroupMembers();
   else editCourseTeacher(currentCourse(),currentTeacher());
 });
 bindConversationActions();
 syncQuestionForms=bindNativeQuestions($('#messages'), answer=>sendMessage(undefined,{questionAnswer:answer}));
 syncViewCards=bindNativeViews($('#messages'), answer=>sendMessage(undefined,{viewAnswer:answer}));
 syncSecretForms=bindNativeSecrets($('#messages'),submitSecret);
 $('#manage-courses').onclick=()=>directory.open();
 $('#restore-current-course').onclick=async event=>{
   const course=courses().find(c=>c.id===currentTeacher().courseId&&c.archived);
   if(!course)return;
   const button=event.currentTarget;button.disabled=true;
   try{spaces.reveal(course.id);await changeArchive(course.id,false);}catch(error){handleError(error);}finally{button.disabled=false;}
 };
 let traversal;
 function traverse(){
   const hash=location.hash,id=history.state?.id;
   if(entry?.address===hash && entry.id===id || traversal?.hash===hash && traversal.id===id && traversal.request===navigationRequest)return;
   const active=traversal={hash,id,request:navigationRequest};
   workspaceReady.then(ready=>{
     if(!ready||active!==traversal||hash!==location.hash)return;
     const opening=navigate({address:hash,traverse:true});
     active.request=navigationRequest;
     return opening;
   }).catch(handleError).finally(()=>{if(active===traversal)traversal=null;});
 }
 window.addEventListener('popstate',traverse);
 window.addEventListener('hashchange',traverse);
 document.addEventListener('click',event=>{
   if(event.defaultPrevented||event.button||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
   const link=event.target.closest('a[href^="#"]:not([target]):not([download])');
   if(!link||!/^#(chat|course|files|plan|video|records|board|board-submission|settings|lesson)([/?]|$)/.test(link.hash))return;
   event.preventDefault();
   void navigate({address:link.hash}).catch(handleError);
 });
 $('#messages').addEventListener('click',event=>{
   const videoAction=event.target.closest('[data-video-action]');
   if(videoAction){void videoJobAction(videoAction).catch(handleError);return;}
   const mentioned=event.target.closest('[data-open-context]');
   if(mentioned){
     const id=mentioned.dataset.openContext;
     if(mentioned.dataset.contextType==='course'){
       if(courses().some(c=>c.id===id))switchView('files',id).catch(handleError);
       else toast('这门课已经不可用，对话中保留了当时的课程名。');
     }
     else if(contacts().some(t=>t.id===id))selectTeacher(id).catch(handleError);
     else toast('这个联系人已移除，消息里保留了当时的称呼。');
     return;
   }
   const reference=event.target.closest('[data-plan-reference]');
   if(reference) {
     const id=reference.dataset.planReference,request=navigationRequest;
     void (async()=>{
       await pullState();
       if(request!==navigationRequest)return;
       if(!state.getSnapshot().plan.items.some(item=>item.id===id)){toast('这条安排已移除，对话中保留了当时的标题。');return;}
       await switchView('plan');
       if(request+1===navigationRequest&&ui.view==='plan')planner.revealItem(id);
     })().catch(handleError);
     return;
   }
 });
 layout=bindWorkspaceLayout({isAdvisor:()=>isHead(),isGroup,fitBoard,keepSide:()=>Boolean(boardAddress()||ui.courseVideos)});
 tutorReader=createTutorReader({api,onPosition:(doc,page)=>{
   if(route?.kind==='chat'&&route.query.has('doc')&&ui.teacherId===route.ids[0]){
     replacePosition(addressOf('chat',route.ids,doc&&page?{doc,page}:undefined));
   }
 },isGroup,isAdvisor:isHead,onSurface:visible=>{
   if(visible && (ui.video||ui.courseVideos)){
     void selectTeacher(ui.teacherId,{skipBoardReading:true,showReader:true}).catch(handleError);
   }
   if(isGroup()){
     $('#course-modes').hidden=!visible;
     $('#open-reader').hidden=!visible;
   }
   renderModeTabs(Boolean(ui.courseVideos));
   $('#workspace').classList.toggle('group-reading',isGroup()&&visible);
   if(isGroup()||isHead()){
     $('#board-panel').hidden=!visible;
     $('#group-files').hidden=visible||ui.view!=='chat'||!isGroup();
   }
   if(isHead()){
     $('#advisor-panel').hidden=visible;
     renderAdvisorTabs(visible);
   }
   describeSidePanel();layout.sync(ui.view);
 },onOpen:()=>layout.show('side'),course:readerCourse,teacherId:()=>ui.teacherId,locked,toast,refresh:async()=>{if(isHead())await pullState();await pullTeacher();},onDraft:renderAttachments,
   onQuote:ask=>{
     layout.show('chat');
     const input=$('#message-input');
     if(ask&&!input.value){input.value='老师，请讲讲这里。';saveDraft();}
     input.focus({preventScroll:true});
   },
   uploadAdvisorFile:folder=>pickUpload({courseId:null,teacherId:'advisor',attach:false,folder}),
   openAdvisorDocument:async document=>{
     await switchView('files','advisor');
     if(ui.view==='files'&&library.currentScope()==='advisor')
       await ({agreement:library.openAgreement,plan:library.openPlan,memory:library.openMemory})[document]();
   },
   openFileLibrary:path=>switchView('files',readerCourse()?.id,path).catch(handleError)});
 $('#open-course-video').onclick=()=>{
   if(ui.video){layout.show('side');return;}
   if(ui.view==='chat' && hasBoard() && currentCourse())goToCourseVideos(currentCourse()).catch(handleError);
 };
 $('#course-video-library').onclick=event=>{
   const course=videoCourse();
   if(!course || ui.courseVideos?.courseId!==course.id)return;
   const card=event.target.closest('.course-video-card');
   if(card && !event.button && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey){
     event.preventDefault();
     navigate({address:card.hash,galleryKey:card.dataset.galleryKey}).catch(handleError);
     return;
   }
   if(event.target.closest('[data-course-video-retry]'))navigate({address:location.hash}).catch(handleError);
   if(event.target.closest('[data-course-video-teacher]'))returnToCourseTeacher(course)?.catch(handleError);
 };
 $('#course-modes [data-reader-close]').addEventListener('click',()=>{
   if(ui.courseVideos)return void selectTeacher(ui.teacherId,{showReader:true}).catch(handleError);
   if(tutorReader?.visible())tutorReader.close();
   else if(ui.video)void videoStageAction('return-teacher').catch(handleError);
   layout.show('side');
 });
 $('#messages').addEventListener('click',e=>{
   const b=e.target.closest('[data-read-reference],[data-read-attachment]');
   if(!b||e.button!==0||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return;
   const message=list(ui.detail?.messages).find(m=>m.id===(b.dataset.readReference||b.dataset.readAttachment));
   const ref=list(message?.references)[Number(b.dataset.refIndex)];
   const file=list(message?.attachments)[Number(b.dataset.fileIndex)];
   if(file?.directory){e.preventDefault();void openAttachmentDirectory(b.dataset.originalAttachment||file.url,file.name,{api,showModal});return;}
   if(ref||file){e.preventDefault();tutorReader.openHistory(ref?.materialId||file.id,ref,b.dataset.originalAttachment,file);}
 });
 planner=bindPlanner({snapshot:()=>state.getSnapshot(),discuss:item=>discussPlan(item).catch(handleError),showModal,closeModal,api,refresh:pullState,render:()=>{if(ui.view==='plan')showPlan();else if(ui.view==='chat'&&isHead())renderAdvisor();},report:handleError});
 if(!showcase)voiceInput=bindVoiceInput({input:$('#message-input'),button:$('#voice-button'),panel:$('#voice-panel'),context:()=>ui.view+'-'+ui.teacherId,openSettings:()=>preferencesForm({settings:true,tab:'speech'}),locked,toast});
 for (const area of [$('#content-view'), $('#modal')]) area.addEventListener('click', e => library.click(e));
installCodeCopy();
 $('#advisor-panel').onclick=e=>{if(e.target.closest('[data-start-course]'))addCourse();if(e.target.closest('#advisor-edit-plan'))switchView('plan').catch(handleError);if(e.target.closest('[data-browse-courses]'))directory.open();const course=e.target.closest('[data-advisor-course]');if(course){
   const selected=courses().find(c=>c.id===course.dataset.advisorCourse);
   if(!selected)return;
   navigate({address:courseAddress(selected.id)}).catch(handleError);
 }};$('#pinned-advisor').onclick=e=>{const t=e.target.closest('[data-teacher]');if(t)selectTeacher(t.dataset.teacher).catch(handleError);};$('#add-course').onclick=sidebarAction(addCourse);
 $('#plan-nav').onclick=sidebarAction(()=>switchView('plan'));
 $('#files-nav').onclick=sidebarAction(()=>switchView('files'));
 $('#settings-button').onclick=sidebarAction(()=>{closeNavigation();preferencesForm({settings:true});});
 $('#composer').onsubmit=sendMessage;$('#message-input').oninput=saveDraft;$('#message-input').onkeydown=e=>{if(picker.keys(e))return;if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();sendMessage();}};
 $('#file-input').onchange=uploadDraftFiles;
 $('#file-input').oncancel=()=>{ui.uploadTarget=null;};
 $('#directory-input').onchange=uploadDraftFiles;
 $('#directory-input').oncancel=()=>{ui.uploadTarget=null;};
 $('#composer').ondragover=event=>{if(event.dataTransfer.types.includes('Files'))event.preventDefault();};
 $('#composer').ondrop=droppedFiles;
 $('#upload-history').onclick=()=>{closeNavigation();showUploadHistory();void recoverUploads().catch(handleError);};
 for(const host of [$('#content-view'),$('#modal')])host.addEventListener('click',event=>{
   const planBased=event.target.closest('[data-plan-from-record]');
   if(planBased){void planFromRecord(planBased.dataset.planFromCourse,planBased.dataset.planFromRecord).catch(handleError);return;}
   const share=event.target.closest('[data-share-record]');
   if(share) {shareLearningRecord(share.dataset.shareCourse,share.dataset.shareRecord);return;}
   const stop=event.target.closest('[data-upload-stop]')?.dataset.uploadStop;
   if (stop) uploadTasks.get(stop)?.abort();
   const retry=event.target.closest('[data-upload-retry]')?.dataset.uploadRetry;
   const batch=uploadBatches.get(retry);
   if (!batch || !sameUploadSpace(batch.workspaceId)) return;
   ui.uploadTarget={...batch.target,workspaceId:batch.workspaceId,retryId:batch.id};
   $(batch.items.some(item=>item.directory&&retryableUpload(item))?'#directory-input':'#file-input').click();
 });
 $('#attachment-tray').onclick=e=>{
 const removeBoard=e.target.closest('[data-remove-board-reference]');if(removeBoard){if(!ui.sending){setBoardReferences(ui.boardReferences.filter((_,index)=>index!==Number(removeBoard.dataset.removeBoardReference)));$('#message-input').focus({preventScroll:true});}return;}const drop=e.target.closest('[data-drop-context]');if(drop){dropReference(Number(drop.dataset.dropContext));return;}if(e.target.closest('[data-remove-plan-reference]')){setPlanDiscussion(null);return;}const preview=e.target.closest('[data-draft-ref]');if(preview){const r=tutorReader.refs()[Number(preview.dataset.draftRef)];if(r)tutorReader.open(r.materialId,r);return;}const ref=e.target.closest('[data-remove-ref]');if(ref)tutorReader.remove(Number(ref.dataset.removeRef));const image=e.target.closest('[data-put-image]');if(image)putAttachmentOnBoard(image.dataset.putImage);const b=e.target.closest('[data-remove-attachment]');if(b){ui.attachments=ui.attachments.filter(a=>(a.id||a.url)!==b.dataset.removeAttachment);writeExtras('attach-draft',ui.teacherId,ui.attachments);renderAttachments();}};
 $('#messages').onclick=e=>{const courseLink=e.target.closest('[data-course-link]');if(courseLink){selectTeacher(courseLink.dataset.courseLink,{messageId:courseLink.dataset.courseMessage}).catch(handleError);return;}if(e.target.closest('[data-first-connection]')){preferencesForm({settings:true,tab:'connection'});return;}const image=e.target.closest('[data-put-image]');if(image)putAttachmentOnBoard(image.dataset.putImage);const prompt=e.target.closest('[data-prompt]');if(prompt){if(prompt.dataset.prompt==='添加一门正在学的课'){addCourse();return;}const input=$('#message-input');if(!input.value){input.value=prompt.dataset.prompt;saveDraft();}input.focus();}const snap=e.target.closest('[data-snapshot]');if(snap)showSnapshot(snap.dataset.snapshot,snap.dataset.message,ui.teacherId);const retry=e.target.closest('[data-retry]');if(retry)retryRun(retry.dataset.retry);};$('#run-status').onclick=e=>{if(e.target.closest('#cancel-run'))cancelRun();};$$('[data-tool]').forEach(b=>b.onclick=()=>setTool(b.dataset.tool));$$('[data-color]').forEach(b=>b.onclick=()=>{ui.color=b.dataset.color;$$('[data-color]').forEach(c=>c.classList.toggle('selected',c===b));setTool('pen');});$('#undo-ink').onclick=()=>undoInk();$('#redo-ink').onclick=()=>undoInk(true);$('#clear-ink').onclick=()=>{if(locked())return;completeBoardGesture({interrupted:true});rememberUndo();ui.renderer.page.ink=[];ui.renderer.page.notes=[];ui.renderer.renderInk();markBoardDirty();};$('#new-page').onclick=newPage;$('#board-page-select').onchange=async e=>{
   const option=e.target.selectedOptions[0], pageId=option.value;
   clearBoardAddress();
   if(option.hasAttribute('data-jump-block')){renderPages();await locateWidget(pageId);}
   else await chooseBoardPage(pageId,true);};$('#board-expand').onclick=()=>{if(!layout.unfocus())layout.focus();};$('#zoom-label').onclick=()=>zoomBoard(0);$('#zoom-in').onclick=()=>zoomBoard(.1);$('#zoom-out').onclick=()=>zoomBoard(-.1);const viewport=$('#board-viewport');viewport.tabIndex=0;viewport.setAttribute('aria-label','黑板阅读区');viewport.addEventListener('click',event=>{
   if(ui.tool==='text'&&ui.renderer&&event.target.closest('#board-surface')&&!event.target.closest('.expand-widget,.widget-wrap[popover],.board-quote-button')){
     editBoardAt(event.clientX,event.clientY,boardPoint(event,ui.renderer));
   }
 });viewport.addEventListener('pointerdown',pointerDown);viewport.addEventListener('pointermove',pointerMove);viewport.addEventListener('pointerup',pointerUp);viewport.addEventListener('pointercancel',pointerUp);viewport.addEventListener('lostpointercapture',pointerUp);viewport.addEventListener('touchmove',e=>{if(ui.tool!=='interact')e.preventDefault()},{passive:false});new ResizeObserver(fitBoard).observe(viewport);
 $('#modal').addEventListener('click',e=>{if(e.target===$('#modal')||e.target.closest('[data-close-modal]'))closeModal();const snap=e.target.closest('[data-record-snapshot]');if(snap)showSnapshot(snap.dataset.recordSnapshot,snap.dataset.historyMessage,snap.dataset.historyTeacher||ui.recordTeacherId||ui.teacherId);const original=e.target.closest('[data-record-message]');if(original){closeModal();selectTeacher(original.dataset.recordTeacher||ui.recordTeacherId||ui.teacherId,{messageId:original.dataset.recordMessage}).catch(handleError);}});
 $('#content-view').onclick=e=>{
   const snap=e.target.closest('[data-record-snapshot]');
   if(snap)showSnapshot(snap.dataset.recordSnapshot,snap.dataset.historyMessage,snap.dataset.historyTeacher||ui.recordTeacherId);
   const original=e.target.closest('[data-record-message]');
   if(original)selectTeacher(original.dataset.recordTeacher||ui.recordTeacherId,{messageId:original.dataset.recordMessage}).catch(handleError);

   const chat=e.target.closest('[data-course-chat]');if(chat?.dataset.courseChat)selectTeacher(chat.dataset.courseChat).catch(handleError);
   const upload=e.target.closest('[data-course-upload]');
   if(upload){
     const scope=upload.dataset.courseUpload,course=courses().find(item=>item.id===scope);
     if(scope!=='advisor'&&!course)return;
     pickUpload({courseId:course?.id??null,teacherId:course?libraryUpload(course):'advisor',attach:false,folder:upload.dataset.folder||''});
   }
   const record=e.target.closest('[data-course-record]');if(record)navigate({address:recordsAddress(record.dataset.courseRecord)}).catch(handleError);
   const scan=e.target.closest('[data-course-scan]');if(scan)scanCourse(scan.dataset.courseScan,scan);
 };
 $('#board-widget-open').addEventListener('click',expandBoardWidget);
 $('#board-drafts').addEventListener('click',()=>showBoardDrafts().catch(handleError));
 draftUpdates.onmessage=()=>void renderBoardDrafts();
 document.addEventListener('keydown',e=>{
 if(settingsPage){
   if(e.key==='Escape'&&!e.isComposing&&!e.defaultPrevented&&!document.querySelector('dialog[open]')){
     e.preventDefault();settingsPage.back();
   }
   return;
 }
 if(document.querySelector('.widget-wrap[popover], #message-actions:popover-open, .board-editor:popover-open, .space-actions:popover-open') || e.key==='Escape'&&document.querySelector('dialog[open]'))return;
 if(ui.view==='chat'&&hasBoard()&&!tutorReader.visible()&&!document.querySelector('dialog[open]')&&!e.target.closest('input,textarea,select,[contenteditable=true]')){
   if((e.ctrlKey||e.metaKey)&&['z','y'].includes(e.key.toLowerCase())){e.preventDefault();undoInk(e.shiftKey||e.key.toLowerCase()==='y');}
   else if(!e.ctrlKey&&!e.metaKey&&!e.altKey&&!locked()){
     const tool={v:'interact',p:'pen',a:'arrow',t:'text',e:'eraser'}[e.key.toLowerCase()];
     if(tool){e.preventDefault();setTool(tool);}
   }
 }if(e.key==='Escape'){
   if(!e.defaultPrevented && layout.unfocus()){
     e.preventDefault();return;
   }
   closeNavigation();fitBoard();
 }});
 window.addEventListener('beforeunload',event=>{
   for (const task of uploadTasks.values()) task.abort();
   saveDraft();
   boardReading.flush();
   if(!changingWorkspace&&($('#settings-page [data-unsaved]')||ui.draw||pendingGestureCopies.size||activeBoardDraft?.durable!==activeBoardDraft?.record)){
     event.preventDefault();
     event.returnValue='';
   }
 });
 document.addEventListener('visibilitychange',()=>{
   if(showcase)return;
   if(document.visibilityState==='visible'){
     if(advisorVisible() && advisorDay?.date!==new Date().toDateString())renderAdvisor();
     scheduleRefresh();void renderBoardDrafts();
   }
   else {boardReading.flush();flushBoard().catch(()=>{});}
 });
}
window.MindAlongBoard={captureSubmission, get board(){return clone(ui.renderer?.board);}};
async function openInitialSurface(){
 journal=createJournal(state.getSnapshot().workspace.id,sessionStorage);
 if(!ui.teacherId&&!location.hash){
   $('#messages').innerHTML=welcomeHtml();
   ui.renderer=new BoardRenderer($('#board-host'));
   ui.renderer.render(emptyBoard());
   fitBoard();
   return;
 }
 return navigate({address:location.hash||chatHref(ui.teacherId),initial:true,traverse:true});
}
async function boot(){
 if(showcase){
   document.documentElement.dataset.showcase='';
   $('#composer-context').textContent=showcaseNotice;
   bindShowcaseCopyright();
 }
 bindEvents();
 try{
   await pullState();
   // The workspace is ready even while its initial surface is loading.
   void openInitialSurface().catch(handleError);
   if(!showcase){
     openFeed();
     void recoverUploads().catch(error=>console.warn(error.message));
   }
   return true;
 }catch(err){
   $('#messages').innerHTML=`<div class="welcome"><h2>无法连接本机服务</h2><p>${esc(err.message)}<br>请确认本机服务已启动，再刷新页面。</p><div class="welcome-pills"><button class="prompt-pill" onclick="location.reload()">重新连接</button></div></div>`;
   $('#connection-label').textContent='暂时无法连接本机服务';
   $('.status-dot').classList.add('offline');
   return false;
 }
}
const workspaceReady=boot();
