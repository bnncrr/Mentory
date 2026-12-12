import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {assertSlideLayout,classroomPlaybackPosition,classroomSceneRequest,classroomSceneRequestMatches,classroomSummary,
  prepareClassroomArtifact,prepareClassroomManifest,readClassroomArchive,readClassroomArtifact,
  rollbackClassroomEditArchive,saveClassroomArtifact,stageClassroomEditArchive,validateClassroomArtifact,verifyPreparedClassroomArtifact} from './classroom-artifact.mjs';
import {archiveNativeClassroomDraft} from './classroom-editor.mjs';
import {nativeRosterPolicy} from './classroom-provider.mjs';
import {archiveClassroomPlayback,classroomPlayback} from './classroom-model.mjs';
import {classroomFailure,markClassroomCallSending,
  reserveClassroomCall,settleClassroomCall} from './classroom-budget.mjs';
import {classroomCheckpoint,currentClassroomWork,openClassroomScratch,recordClassroomReply,reserveClassroomWork} from './classroom-work.mjs';
import {sourceReferences} from './reader.mjs';
import {materialEvidencePath,verifyEvidenceFile} from './submission-evidence.mjs';
import {classroomForDisplay} from '../public/classroom-player/slide-layout.js';

export async function checkedSources(store, course, refs) {
  if (!Array.isArray(refs)) throw classroomFailure('请提供有效的本课资料引用。','VIDEO_INVALID',422);
  for (const ref of refs) {
    const file = course.materials.find(file => file.id === ref?.materialId);
    if (!file) throw classroomFailure('请从当前课程的资料中选择出处。','VIDEO_INVALID',422);
    if (ref.page != null && (!Number.isSafeInteger(ref.page) || ref.page < 1 ||
      (file.pages ? ref.page > file.pages : file.mime!=='application/pdf' && ref.page !== 1))) throw classroomFailure('资料页码超出范围。','VIDEO_INVALID',422);
    if (ref.offset != null && (!Number.isSafeInteger(ref.offset) || ref.offset < 0)) throw classroomFailure('资料位置无效。','VIDEO_INVALID',422);
    const {problem} = await verifyEvidenceFile(store.dataDir, materialEvidencePath(store.dataDir,file),file.sha256);
    if (problem) throw conflict('课堂资料' + problem + '，请重新准备。');
  }
  const verified = await sourceReferences({dataDir:store.dataDir,getCourse:()=>course}, course.id, refs,{renderImages:false});
  return JSON.parse(JSON.stringify(verified.map(({materialId,name,url,sha256,page,offset,quote,context,region,quoteStart,scope}) =>
    ({materialId,name,url,sha256,page,offset,quote,summary:context.slice(0,1000),region,quoteStart,scope}))));
}

export async function verifyClassroomSources(store, course, input) {
  const sources = await checkedSources(store,course,input.refs).catch(() => null);
  // The approved request already signs the stored preview. Compare the source
  // coordinates and digest, since old requests carry the prior preview format.
  const identity=value=>value?.map(({summary,...source})=>source);
  if (!isDeepStrictEqual(identity(sources),identity(input.sources)))
    throw classroomFailure('课程资料已更新，请重新准备视频课堂。','CLASSROOM_SOURCE_CHANGED');
}

const classroomConsentRequired = () =>
  classroomFailure('请为这项视频课堂任务重新取得学生确认。','CLASSROOM_CONSENT_REQUIRED',403);

export function classroomStudentMessage(draft, teacherId, messageId) {
  const message = draft.messages[teacherId]?.find(item => item.id === messageId);
  if (message?.role !== 'user' || message.source || typeof message.text !== 'string')
    throw classroomConsentRequired();
  return message;
}

export function classroomRefs(requested) {
  if (!Array.isArray(requested) || requested.some(ref=>!ref || typeof ref!=='object'))
    throw classroomFailure('请提供有效的本课资料引用。','VIDEO_INVALID',422);
  return requested.map(({materialId,page,offset,quote,quoteStart,region,scope})=>
    ({materialId,page,offset,quote,quoteStart,region,scope}));
}

export function assertExecution(expected, actual) {
  if (expected?.connectionRevision!==actual?.connectionRevision || expected?.baseUrl!==actual?.baseUrl ||
      expected?.model!==actual?.model || !isDeepStrictEqual(expected?.rate,actual?.rate))
    throw classroomFailure('视频课堂使用的模型连接已变化，请重新确认。','CLASSROOM_CONNECTION_CHANGED');
  if (expected?.ttsModelId!==actual?.ttsModelId || expected?.ttsVersion!==actual?.ttsVersion)
    throw classroomFailure('视频课堂使用的本地语音已变化，请重新确认。','CLASSROOM_TTS_CHANGED');
}

export function sameArtifactBaseline(room,job) {
  return room && job.baseArtifactVersionId===(room.artifact?.version ?? null) &&
    (job.baseArtifactId===undefined || job.baseArtifactId===(room.artifact?.artifactId ?? null));
}

const now=()=>new Date().toISOString();
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const missing=()=>classroomFailure('找不到这个视频课堂。','VIDEO_NOT_FOUND',404);
const conflict=message=>classroomFailure(message,'VIDEO_CONFLICT');
const consent=()=>classroomFailure('请重新确认视频课堂建议。','CLASSROOM_CONSENT_REQUIRED',403);
const field=(value,limit)=>{
  if(typeof value!=='string' || !value.trim() || value.length>limit)
    throw classroomFailure('请检查视频课堂的标题、目标和场景长度。','VIDEO_INVALID',422);
  return value.trim();
};
const owned=(record,id)=>typeof id==='string' && Object.hasOwn(record??{},id) ? record[id] : undefined;
const context=(state,cid,vid,write=false)=>{
  const course=state.courses.find(item=>item.id===cid);
  const data=state.videoClassrooms;
  const room=owned(data?.rooms,vid);
  if(!course || room?.courseId!==cid)throw missing();
  if(write && course.archived)throw conflict('请先恢复课程，再准备视频。');
  return {data,course,room};
};
const jobIn=(data,room,jid)=>{
  const job=owned(data.jobs,jid);
  if(job?.classroomId!==room.id)throw missing();
  return job;
};
const publicJob=({id,proposalMessageId,classroomId,courseId,teacherId,input,status,
  createdAt,finishedAt,artifactId,artifactVersion,failureCode,failureMessage,retryOf,billing})=>({
    id,proposalMessageId,classroomId,courseId,teacherId,status,createdAt,finishedAt,
    artifactId,artifactVersion,failureCode,failureMessage,retryOf,title:input.title,goal:input.goal,outline:input.outline,
    ...(Object.values(billing?.calls??{}).some(call=>call.state==='unknown') && {usageUnknown:true}),
    sources:input.sources.map(({name,page})=>({name,page})),
  });

function receipt(draft,key,input) {
  if(typeof input.operationId!=='string' || !/^[\w-]{1,100}$/.test(input.operationId))
    throw classroomFailure('缺少有效的操作编号。','VIDEO_INVALID',422);
  const id='video:'+key+':'+input.operationId, hash=digest(input);
  const previous=draft.operations[id];
  if(previous && previous.hash!==hash)throw conflict('这条操作编号已经用过。');
  return {previous,save:value=>(draft.operations[id]={hash,value:structuredClone(value)},value)};
}

function originFor(draft,run,room) {
  const teacher=draft.teachers.find(item=>item.id===run?.teacherId);
  if(teacher?.role!=='tutor' || teacher.courseId!==room.courseId || teacher.id!==room.teacherId ||
      run.continuation || run.delegation)throw consent();
  const message=classroomStudentMessage(draft,run.teacherId,run.userMessageId);
  return {messageId:message.id,textDigest:digest(message.text)};
}

function assertProposal(draft,room,job) {
  const run=draft.runs[job.originRunId];
  if(run?.status!=='complete' || job.proposalMessageId!==run.assistantMessageId ||
      !isDeepStrictEqual(originFor(draft,run,room),job.origin) ||
      job.input?.courseId!==room.courseId || job.input.classroomId!==room.id || job.input.teacherId!==room.teacherId ||
      job.inputDigest!==digest(job.input))throw consent();
}

function assertJob(draft,room,job) {
  assertProposal(draft,room,job);
  const value=job.consent;
  if(value?.messageId!==job.origin.messageId || value.inputDigest!==job.inputDigest ||
    value.executionDigest!==digest(job.execution??null))throw consent();
}

function activeJob(state,cid,vid,jid) {
  const {data,course,room}=context(state,cid,vid,true);
  const job=jobIn(data,room,jid);
  if(job.status!=='running' || !sameArtifactBaseline(room,job))throw conflict('视频课堂已变化，请重新确认。');
  assertJob(state,room,job);
  return {data,course,room,job,work:currentClassroomWork(data,job)};
}

function settle(data,job,status,failureCode,failureMessage) {
  Object.assign(job,{status,finishedAt:now(),failureCode,failureMessage:failureMessage?.slice(0,600)});
  const room=data.rooms[job.classroomId];
  if(room)room.status=room.artifact?'ready':status;
  return job;
}

function register(room,saved) {
  if(room.artifact?.artifactId!==saved.artifactId) {
    if(room.artifact){
      archiveClassroomPlayback(room);
      room.versions.push(room.artifact);
    }
    room.artifact=saved;
    room.updatedAt=now();
    room.title=saved.title;
  }else if(saved.coverSha256)room.artifact={...room.artifact,coverSha256:saved.coverSha256};
}

function publishedVoiceSource(data,room,metadata) {
  const qualifies=(job,source)=>job?.status==='published' && job.courseId===room.courseId &&
    job.classroomId===room.id && job.artifactId===source.artifactId && job.artifactVersion===source.version &&
    job.consent?.executionDigest===digest(job.execution??null) &&
    typeof job.execution?.ttsModelId==='string' && /^[a-f0-9]{64}$/.test(job.execution.ttsVersion);
  let source=metadata.voiceSource;
  if(source){
    if(![room.artifact,...room.versions].some(item=>item?.artifactId===source.artifactId && item.version===source.version) ||
      !qualifies(owned(data.jobs,source.jobId),source))return;
  }else{
    const jobs=Object.values(data.jobs).filter(job=>qualifies(job,metadata));
    if(!jobs.length || jobs.some(({execution})=>execution.ttsModelId!==jobs[0].execution.ttsModelId ||
      execution.ttsVersion!==jobs[0].execution.ttsVersion))return;
    source={jobId:jobs[0].id,artifactId:metadata.artifactId,version:metadata.version};
  }
  const {ttsModelId,ttsVersion}=data.jobs[source.jobId].execution;
  return {source,ttsModelId,ttsVersion};
}

function publicationTime(value) {
  const time=Date.parse(value);
  return Number.isFinite(time)?time:-Infinity;
}

function firstPublication(room,jobs={}) {
  if(!room.artifact)return null;
  if(publicationTime(room.firstPublishedAt)>-Infinity)return room.firstPublishedAt;
  // Archived versions are appended in publication order. Use the first
  // archive when a saved room predates the explicit publication timestamp.
  const first=room.versions[0]??room.artifact;
  const receipt=Object.values(jobs).filter(job=>job.status==='published' && job.classroomId===room.id &&
    job.artifactVersion===first.version && job.artifactId===first.artifactId && publicationTime(job.finishedAt)>-Infinity)
    .sort((a,b)=>publicationTime(a.finishedAt)-publicationTime(b.finishedAt))[0];
  return receipt?.finishedAt ?? (publicationTime(first.importedAt)>-Infinity?first.importedAt:null);
}

export function interruptVideoClassrooms(state) {
  const data=state.videoClassrooms;
  for(const job of Object.values(data?.jobs??{})){
    for(const call of Object.values(job.billing?.calls??{})){
      if(call.state==='reserved')call.state='unknown';
      else if(call.state==='held')Object.assign(call,{state:'unsent',amount:0});
    }
    if(job.status==='running')settle(data,job,'interrupted','CLASSROOM_INTERRUPTED');
  }
}

export function settleVideoProposal(draft,run,reply) {
  if(!run.videoProposal || !reply)return;
  const {draftRoom,...proposal}=run.videoProposal;
  delete run.videoProposal;
  const {classroomId,courseId}=proposal;
  const data=draft.videoClassrooms;
  const room=owned(data.rooms,classroomId)??draftRoom;
  if(!room || !draft.courses.some(course=>course.id===courseId&&!course.archived) ||
    !sameArtifactBaseline(room,proposal))return;
  if(Object.values(data.jobs).some(job=>job.classroomId===classroomId && job.origin?.messageId===proposal.origin.messageId &&
    job.inputDigest===proposal.inputDigest && ['pending','running','published'].includes(job.status)))return;
  const id=randomUUID(), createdAt=now();
  data.rooms[classroomId]??=room;
  data.jobs[id]={...proposal,id,originRunId:run.id,proposalMessageId:reply.id,status:'pending',createdAt};
}

function editBaseline(state,cid,vid,input){
  const {room,data,course}=context(state,cid,vid);
  const operation=input.operationId===undefined?null:receipt(state,vid+':edit',input);
  const previous=room.artifact;
  if(operation?.previous)return {room,data,previous,operation};
  if(course.archived)throw conflict('请先恢复课程，再准备视频。');
  if(!previous || previous.version!==input.expectedVersion || previous.artifactId!==input.expectedArtifactId ||
    Object.values(data.jobs).some(job=>job.classroomId===vid && job.status==='running'))
    throw conflict('视频课堂已有更新或正在生成，请刷新后再编辑。');
  return {room,data,previous,operation};
}

async function prepareRevision(store,cid,vid,input,{room,data,previous},{renderCover,voiceModel,recordSpeech},signal){
  const query=new URLSearchParams({artifactId:previous.artifactId,version:previous.version});
  const {manifest,files}=await readClassroomArchive(store.dataDir,room,query,vid);
  signal.throwIfAborted();
  const changes=[],audio=new Map(),paths=new Set(Object.values(manifest.audio).map(asset=>asset.path));
  const edited=archiveNativeClassroomDraft(classroomForDisplay(manifest),input.nativeDraft,(sceneId,saved,text)=>{
    let ordinal=0,audioId,file;
    do{
      audioId='rerecord-'+digest([previous.artifactId,sceneId,saved.id,text,ordinal++]);
      file=audioId+'.wav';
    }while(Object.hasOwn(manifest.audio,audioId) || paths.has('audio/'+file));
    paths.add('audio/'+file);
    audio.set(audioId,{path:'audio/'+file,mimeType:'audio/wav'});
    changes.push({file,text,agentId:saved.agentId??saved.params?.agentId});
    return {...saved,text,audioId};
  });
  Object.assign(edited.audio,Object.fromEntries(audio));
  const pin=publishedVoiceSource(data,room,previous);
  if(isDeepStrictEqual(edited,manifest))return {manifest,pin};
  const scope={courseId:cid,classroomId:vid,strict:true};
  const validate=error=>{if(error.status===400)error.status=422;throw error;};
  if(changes.length){
    if(input.operationId===undefined)throw classroomFailure('这次讲稿修改需要有效的保存编号。','CLASSROOM_EDIT_INVALID',422);
    try{for(const [index,scene] of validateClassroomArtifact(edited,scope).scenes.entries())
      if(scene.type==='slide')assertSlideLayout(scene.content.canvas,index+1);
    }catch(error){validate(error);}
    const model=await voiceModel(pin,manifest);
    for(const change of changes){
      signal.throwIfAborted();
      const agent=manifest.agents.find(agent=>agent.id===change.agentId);
      files.set(change.file,await recordSpeech(change.text,agent,model,signal));
    }
  }
  signal.throwIfAborted();
  const prepared=await prepareClassroomManifest(edited,scope,(_asset,name)=>files.get(name)).catch(validate);
  const cover=await renderCover?.(prepared,signal);
  signal.throwIfAborted();
  const scratch=await openClassroomScratch(store.dataDir);
  try{
    const publication=await stageClassroomEditArchive(store.dataDir,room,prepared,scratch.directory,cover);
    return {publication,manifest,pin,scratch,recorded:changes.length>0};
  }
  catch(error){await scratch.close();throw error;}
}

export function videoClassroomMethods(store,read) {
  const apply=(cid,vid,jid,operation)=>store.mutate(draft=>operation(activeJob(draft,cid,vid,jid)));
  const edits=new Map();
  const stopping=()=>conflict('服务正在关闭，课堂保存可以重试。');
  let editsStopped=false;
  async function awaitEdit(entry,signal){
    signal?.throwIfAborted();
    entry.waiters++;
    if(!signal)try{return await entry.promise;}finally{entry.waiters--;}
    let detached=false;
    const stopped=Promise.withResolvers();
    const detach=()=>{
      detached=true;
      if(--entry.waiters===0)entry.controller.abort(conflict('课堂保存已中断，可以重试。'));
      stopped.reject(signal.reason);
    };
    signal.addEventListener('abort',detach,{once:true});
    try{return await Promise.race([entry.promise,stopped.promise]);}
    finally{
      signal.removeEventListener('abort',detach);
      if(!detached)entry.waiters--;
    }
  }
  return {
    get editsStopped(){return editsStopped;},
    stopEdits(){
      editsStopped=true;
      const pending=[...edits.values()];
      for(const entry of pending)entry.controller.abort(stopping());
      return Promise.allSettled(pending.map(entry=>entry.promise));
    },
    getOwner(cid,vid){return context(read(),cid,vid).room;},
    voicePin(cid,vid,artifactId,version){
      const {data,room}=context(read(),cid,vid,true);
      const metadata=[room.artifact,...room.versions].find(item=>item?.artifactId===artifactId && String(item.version)===String(version));
      if(!metadata)throw missing();
      return publishedVoiceSource(data,room,metadata);
    },
    getJob(cid,vid,jid){
      const {data,room}=context(read(),cid,vid);
      return jobIn(data,room,jid);
    },
    detail(cid,vid){
      const {data,room}=context(read(),cid,vid);
      return {teacherId:room.teacherId,classroom:classroomSummary(room),
        room:{id:room.id,classroomId:room.id,title:room.title,courseId:room.courseId,teacherId:room.teacherId,
          createdAt:room.createdAt,firstPublishedAt:firstPublication(room,data.jobs),status:room.status,playback:classroomPlayback(room),
          versions:room.versions.map(artifact=>({...classroomSummary(room,artifact),playback:classroomPlayback(room,artifact)}))},
        jobs:Object.values(data.jobs).filter(job=>job.classroomId===vid).map(publicJob)};
    },
    list(courseId,teacherId){
      const state=read();
      const courses=new Map(state.courses.filter(course=>courseId?course.id===courseId:!course.archived).map(course=>[course.id,course]));
      return Object.values(state.videoClassrooms?.rooms??{}).filter(room=>room.artifact && courses.has(room.courseId) &&
        (!teacherId || room.teacherId===teacherId)).map(room=>({...classroomSummary(room),classroomId:room.id,
        courseId:room.courseId,courseName:courses.get(room.courseId).name,teacherId:room.teacherId,
        title:room.title,createdAt:room.createdAt,firstPublishedAt:firstPublication(room,state.videoClassrooms.jobs),playback:classroomPlayback(room)}))
        .sort((a,b)=>publicationTime(b.firstPublishedAt)-publicationTime(a.firstPublishedAt)||a.classroomId.localeCompare(b.classroomId));
    },
    teacherJobs(teacherId){
      const data=read().videoClassrooms;
      const jobs=Object.values(data?.jobs??{}).filter(job=>job.teacherId===teacherId);
      const newest=new Map();
      for(const job of jobs)newest.set(job.proposalMessageId,publicJob(job));
      return [...newest.values()];
    },
    propose(run,args,signal,execution){
      return store.mutate(async draft=>{
        const current=draft.runs[run.id];
        if(current?.status!=='running' || !draft.videoClassrooms)throw consent();
        const teacher=draft.teachers.find(item=>item.id===current.teacherId);
        const course=draft.courses.find(item=>item.id===teacher?.courseId);
        if(!course || course.archived)throw consent();
        const goal=field(args.goal,2000);
        const title=field(args.title??goal,160);
        if(!Array.isArray(args.outline) || !args.outline.length)
          throw classroomFailure('请提供本节视频的大纲。','VIDEO_INVALID',422);
        const outline=args.outline.map(item=>field(item,160));
        const data=draft.videoClassrooms;
        const existing=args.classroomId===undefined ? null : owned(data.rooms,args.classroomId);
        if(args.classroomId!==undefined && (existing?.courseId!==course.id || existing.teacherId!==teacher.id || !existing.artifact))
          throw missing();
        const pending=current.videoProposal?.draftRoom;
        const room=existing??pending??{id:randomUUID(),kind:'video',courseId:course.id,courseDirectoryName:course.directoryName,teacherId:teacher.id,
          title,goal,createdAt:now(),status:'pending',artifact:null,versions:[],playback:null};
        const origin=originFor(draft,current,room);
        const refs=classroomRefs(args.sources??[]);
        const sources=await checkedSources(store,course,refs);
        signal?.throwIfAborted();
        const input={courseId:course.id,classroomId:room.id,teacherId:teacher.id,rosterPolicy:nativeRosterPolicy,title,goal,outline,refs,sources,
          ...((args.sceneKinds!==undefined || args.sceneMix!==undefined) && classroomSceneRequest(args))};
        current.videoProposal={courseId:course.id,classroomId:room.id,teacherId:teacher.id,input,inputDigest:digest(input),
          origin,execution,...(!existing && {draftRoom:room}),baseArtifactVersionId:room.artifact?.version??null,
          baseArtifactId:room.artifact?.artifactId??null};
        return {ok:true,waitingForStudent:true,classroomId:room.id};
      });
    },
    confirm(cid,vid,jid,input,execution){
      return store.mutate(async draft=>{
        const {data,course,room}=context(draft,cid,vid,true);
        const previous=jobIn(data,room,jid);
        const op=receipt(draft,vid+':'+jid,input);
        if(op.previous){
          const saved=owned(data.jobs,op.previous.value.id);
          return {job:saved??op.previous.value,launch:false};
        }
        if(input.action==='cancel'){
          if(['pending','running'].includes(previous.status))settle(data,previous,'cancelled');
          return {job:op.save(previous),launch:false};
        }
        if(input.action==='confirm' && ['running','published'].includes(previous.status))
          return {job:op.save(previous),launch:false};
        if(input.action==='retry'){
          const successor=Object.values(data.jobs).find(job=>job.retryOf===jid && ['running','published'].includes(job.status));
          if(successor)return {job:op.save(successor),launch:false};
        }
        if(!(input.action==='confirm' && previous.status==='pending' ||
             input.action==='retry' && ['failed','cancelled','interrupted'].includes(previous.status)))
          throw conflict('这个视频课堂任务不能继续，请重新提出建议。');
        if(Object.values(data.jobs).some(job=>job.classroomId===vid && job.status==='running') || !sameArtifactBaseline(room,previous))
          throw conflict('视频课堂已有任务或新版本，请刷新。');
        assertProposal(draft,room,previous);
        assertExecution(previous.execution,execution);
        await verifyClassroomSources(store,course,previous.input);
        const job=input.action==='retry'?{...previous,id:randomUUID(),retryOf:jid,createdAt:now()}:previous;
        if(previous.consent)assertJob(draft,room,previous);
        else{
          job.consent={messageId:job.origin.messageId,inputDigest:job.inputDigest,executionDigest:digest(job.execution??null),
            operationId:input.operationId,at:now()};
        }
        reserveClassroomWork(data,job,job.workId??jid);
        Object.assign(job,{status:'running',startedAt:now(),deadline:undefined,
          finishedAt:undefined,failureCode:undefined,failureMessage:undefined});
        data.jobs[job.id]=job;
        if(!room.artifact)room.status='generating';
        return {job:op.save(job),launch:true};
      });
    },
    markClassroomJobStarted(cid,vid,jid,execution){
      return apply(cid,vid,jid,async({job,course})=>{
        assertExecution(job.execution,execution);
        await verifyClassroomSources(store,course,job.input);
        job.startedAt=now();
        return job;
      });
    },
    classroomGenerationWork(cid,vid,jid){return activeJob(read(),cid,vid,jid).work;},
    saveClassroomCheckpoint(cid,vid,jid,phase,value){
      return apply(cid,vid,jid,({work})=>classroomCheckpoint(work,phase,value));
    },
    discardClassroomReply(cid,vid,jid,phase,{repair=false}={}){
      return apply(cid,vid,jid,({work})=>{
        delete work.replies[phase];
        if(repair)delete work.replies[phase+'-repair'];
      });
    },
    reserveClassroomModelRequest(cid,vid,jid,phase){
      return apply(cid,vid,jid,({job})=>reserveClassroomCall(job,phase));
    },
    verifyClassroomModelRetry(cid,vid,jid,phase,promptDigest){
      const {data,job}=activeJob(read(),cid,vid,jid);
      // A matching saved reply was already handled before reaching this guard.
      const unavailable=Object.values(data.jobs).some(previous=>{
        const call=previous.billing?.calls?.[phase];
        return previous.id!==jid && previous.workId===job.workId && (call?.state==='settled' ||
          call?.state==='unknown' && call.promptDigest!==promptDigest);
      });
      if(unavailable)throw classroomFailure('先前请求没有可继续使用的完整结果。需要重新提出并确认视频建议。',
        'CLASSROOM_CHECKPOINT_PROMPT_CHANGED');
    },
    markClassroomModelRequestSending(cid,vid,jid,phase,promptDigest){
      return apply(cid,vid,jid,({job})=>markClassroomCallSending(job,phase,promptDigest));
    },
    async verifyClassroomModelRequest(cid,vid,jid){
      const {course,job}=activeJob(read(),cid,vid,jid);
      await verifyClassroomSources(store,course,job.input);
    },
    assertClassroomModelRequest(cid,vid,jid){activeJob(read(),cid,vid,jid);},
    settleClassroomModelRequest(jid,phase,result){
      return store.mutate(draft=>{
        const data=draft.videoClassrooms;
        const job=owned(data?.jobs,jid);
        const settled=settleClassroomCall(job,phase,result);
        const work=owned(data?.work,job?.workId);
        if((settled==='settled' || settled==='unknown') && job.status==='running' && work?.owner===jid)
          recordClassroomReply(work,phase,result.reply);
        return settled;
      });
    },
    prepareClassroomJob(cid,vid,jid,result,{signal,scratch,execution,renderCover}={}){
      return apply(cid,vid,jid,async({data,course,room,job,work})=>{
        signal?.throwIfAborted();
        if(!result?.artifactFile)throw classroomFailure('生成器没有返回可播放的视频课堂。','CLASSROOM_GENERATION_SCENE');
        const prepared=await prepareClassroomArtifact(result.artifactFile,{courseId:cid,classroomId:vid,strict:true});
        const request=classroomSceneRequest(job.input);
        if(job.input.sceneKinds!==undefined && !classroomSceneRequestMatches(request,prepared.manifest.scenes))
          throw classroomFailure('生成的场景与已确认的请求不符。','CLASSROOM_GENERATION_SCENE');
        await verifyClassroomSources(store,course,job.input);
        if(execution)assertExecution(job.execution,await execution());
        signal?.throwIfAborted();
        const cover=await renderCover?.(prepared,signal);
        signal?.throwIfAborted();
        const saved=await saveClassroomArtifact(store.dataDir,room,prepared,vid,{scratch,cover});
        await verifyPreparedClassroomArtifact(store.dataDir,room,saved);
        signal?.throwIfAborted();
        const first=!room.artifact;
        if(saved.artifactId!==room.artifact?.artifactId && job.execution?.ttsVersion)
          saved.voiceSource={jobId:job.id,artifactId:saved.artifactId,version:saved.version};
        register(room,saved);
        Object.assign(job,{artifactId:saved.artifactId,artifactVersion:saved.version});
        delete data.work[job.workId];
        const published=settle(data,job,'published');
        if(first)room.firstPublishedAt=published.finishedAt;
        return published;
      });
    },
    finishClassroomJob(jid,status,failureCode,failureMessage){
      return store.mutate(draft=>{
        const data=draft.videoClassrooms, job=owned(data?.jobs,jid);
        return job?.status==='running' ? settle(data,job,status,failureCode,failureMessage) : null;
      });
    },
    savePlayback(cid,vid,input){
      return store.mutate(async draft=>{
        const {room}=context(draft,cid,vid);
        const artifact=room.artifact;
        if(!artifact || input.artifactId!==artifact.artifactId || input.version!==artifact.version ||
            input.roomId!==undefined && input.roomId!==vid)throw conflict('视频课堂已有更新，请重新打开。');
        const query=new URLSearchParams({artifactId:artifact.artifactId,version:artifact.version});
        const manifest=await readClassroomArtifact(store.dataDir,room,query,undefined,vid);
        const playback={roomId:vid,artifactId:artifact.artifactId,version:artifact.version,
          ...classroomPlaybackPosition(manifest,input),updatedAt:now()};
        room.playback=playback;
        return {playback};
      });
    },
    async edit(cid,vid,input,options={}){
      if(editsStopped)throw stopping();
      if(!input || typeof input!=='object' || Array.isArray(input))
        throw classroomFailure('请提供视频课堂编辑内容。','CLASSROOM_EDIT_INVALID',422);
      options.signal?.throwIfAborted();
      const base=editBaseline(read(),cid,vid,input);
      if(base.operation?.previous)return structuredClone(base.operation.previous.value);
      const hash=digest(input),pending=edits.get(vid);
      if(pending){
        if(input.operationId!==undefined && pending.id===input.operationId && pending.hash===hash){
          if(pending.controller.signal.aborted){
            await pending.promise.catch(()=>{});
            return this.edit(cid,vid,input,options);
          }
          return awaitEdit(pending,options.signal);
        }
        throw conflict(pending.id!==undefined && pending.id===input.operationId?'这条操作编号已经用过。':'这个视频正在保存另一个版本，请稍后再试。');
      }
      const entry={id:input.operationId,hash,controller:new AbortController(),waiters:0};
      edits.set(vid,entry);
      const signal=entry.controller.signal;
      entry.promise=(async()=>{
        let revision,lease,keepScratch=false;
        try{
          revision=await prepareRevision(store,cid,vid,input,base,{
            ...options,voiceModel:(pin,manifest)=>{
              signal.throwIfAborted();
              editBaseline(read(),cid,vid,input);
              return options.voiceModel(pin,manifest);
            },
          },signal);
          const {publication,pin,manifest,scratch,recorded}=revision;
          if(recorded)lease=options.leaseVoiceModel?await options.leaseVoiceModel(pin,manifest):
            {model:await options.voiceModel(pin,manifest),release:async()=>{}};
          let usedVoice;
          return await store.mutate(async draft=>{
            signal.throwIfAborted();
            const {room,data,previous,operation}=editBaseline(draft,cid,vid,input);
            if(operation?.previous)return operation.previous.value;
            if(edits.get(vid)!==entry)throw conflict('这次课堂保存已结束，请重新打开视频。');
            const currentPin=publishedVoiceSource(data,room,previous);
            if(recorded){
              if(!isDeepStrictEqual(currentPin,pin))
                throw classroomFailure('这段课堂原来的本地语音已变化。','CLASSROOM_TTS_CHANGED');
              usedVoice=lease.model;
            }
            signal.throwIfAborted();
            if(publication){
              const saved=await publication.publish(room,signal);
              signal.throwIfAborted();
              register(room,currentPin && saved.artifactId!==previous.artifactId?{...saved,voiceSource:currentPin.source}:saved);
            }
            const result={classroom:classroomSummary(room)};
            return operation ? operation.save(result) : result;
          },scratch && (async()=>{
            try{await rollbackClassroomEditArchive(store.dataDir,read().videoClassrooms.rooms,scratch.directory);}
            catch{keepScratch=true;}
          }),{signal,beforeCommit:async()=>{if(usedVoice)await options.assertVoiceModel?.(usedVoice);}});
        }finally{
          await lease?.release().catch(()=>{});
          if(!keepScratch)await revision?.scratch?.close().catch(()=>{});
          if(edits.get(vid)===entry)edits.delete(vid);
        }
      })();
      return awaitEdit(entry,options.signal);
    },
  };
}
