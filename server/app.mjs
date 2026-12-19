import {courseProjectFilePlan,managementError,purgeCourseFiles,removalSelection,rosterChange} from './course-management.mjs';
import {assertExecution} from './video-classrooms.mjs';
import {assertVideoWorkspace} from './video-workspace.mjs';
import {classroomPlayerCsp,renderClassroomCover} from './classroom-cover.mjs';
import {runClassroomProjectTutor,runClassroomStageModel} from './classroom-stage-model.mjs';
import {streamClassroomDiscussion} from './classroom-director.mjs';
import {createClassroomProjects} from './classroom-project.mjs';
import {createClassroomProjectProgress} from './classroom-project-progress.mjs';
import {createClassroomQuizRuntime} from './classroom-quiz-runtime.mjs';
import {classroomMediaCapabilities,generateClassroomMedia} from './classroom-media.mjs';
import {importClassroomPptx} from './classroom-pptx.mjs';
import {createClassroomModelRequest,generateVideoClassroom} from './classroom-provider.mjs';
import {classroomFailure,classroomRate} from './classroom-budget.mjs';
import {clearClassroomScratch,openClassroomWorkFiles} from './classroom-work.mjs';
import {assertClassroomTtsVersion,classroomSpeaker,preflightClassroomTts,recordClassroomSpeech,synthesizeDiscussionSpeech,versionClassroomTts} from './classroom-tts.mjs';
import {createClassroomTtsModels} from './classroom-tts-models.mjs';
import {classroomRenderView,classroomSummary,currentClassroomArchiveMetadata,readClassroomArtifact,readClassroomCover} from './classroom-artifact.mjs';
import {exportClassroomHtml,exportClassroomMp4,exportClassroomPptx,exportClassroomZip} from './classroom-export.mjs';
import {widgetMathPath,widgetMathScript} from './classroom-widget.mjs';
import {recoverableLesson} from './learning.mjs';
import {jsonRequestBytes} from '../public/material-upload-wire.js';
import {providerModelContext} from './model-selection.mjs';
import { isPlanResource, planAddress, planResource } from './planning.mjs';
import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {packageDirectory} from './package-paths.mjs';
import { randomUUID,createHash } from 'node:crypto';
import { courseHandoffEvidence, courseHandoffSource, resolveContextReferences, resolveGroupTargets, teacherRecipient } from './conversation-context.mjs';
import { createStore } from './store.mjs';
import {appIdentity, configuration, safeError, localSetting} from './config.mjs';
import {classifyError, studentError, studentRunView} from './error-copy.mjs';
import {modelUsage} from './model-usage.mjs';
import {providers} from './model-providers.mjs';
import { restoreConnections, readExternalConnectionKey, readConnectionKey, saveConnection, discoverModels, connectionView,
  connectionIdentity, connectionModelRevision, inferenceRevision, observeExternalConnectionKey,
  pendingConnectionNotice, initializeClassroomConnection, activeConnectionKey, runCredentialIdentity,
  classroomModelRevision } from './connections.mjs';
import { modelCatalog, resolveModelSelection } from './model-selection.mjs';
import { createSpeechService } from './speech.mjs';
import {compactBoardHistory, historyFromCapture, historyFromMessage, resolveBoardReferences} from './board-history.mjs';
import {boardReferenceFields,storedBoardReferences} from '../public/board-reference.js';
import { SnapshotService } from './snapshots.mjs';
import { fileImageMime, frozenImages, materialEvidencePath, maxOriginalBytes, readPreviewEvidence, readEvidenceBytes, openEvidenceFile, verifyEvidenceFile } from './submission-evidence.mjs';
import { teachingTools } from './teaching-tools.mjs';
import { collectionCatalog, verifyCollection } from './source-collections.mjs';
import { directoryEntry, directoryUploadType, uploadDirectory, verifyUploadedDirectory } from './directory-attachments.mjs';
import { readPage, pdfPageImage, readSavedAttachmentPage, savedAttachmentPageImage, sourceReferences, saveAnnotation } from './reader.mjs';
import {browseDirectory,directoryAction,directoryTrash} from './library-directory.mjs';
import { librarySummary, materialExcerpt, libraryFileInfo, courseLibrary, manageMaterial } from './course-library.mjs';
import { materialMimeTypes } from './material-types.mjs';
import { acquireDataLock } from './data-lock.mjs';
import {agentAccessSettings, validateAgentAccess} from './agent-access.mjs';
import { listMemoryFiles, readAdvisorMemory, readMemoryFile, readMemorySource, readNativeRoster } from './advisor-memory.mjs';
import { teacherBinding } from './runtime/native-ownership.mjs';
import { teacherModelPreference } from './runtime/teacher-models.mjs';
import { createScheduledTurns, scheduledOrigin, scheduledPending } from './scheduled-turns.mjs';
import { secretOrigin } from './runtime/native-secrets.mjs';

const ACTIVE = new Set(['queued','capturing','running','generating']);
const archiveDownloadOnly = file => file.directUpload===true && !file.directory &&
  Number.isSafeInteger(file.size) && file.size>maxOriginalBytes &&
  path.extname(file.name||file.originalName||'').toLowerCase()==='.zip';
const MIME = {...materialMimeTypes,'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.svg':'image/svg+xml','.pdf':'application/pdf','.md':'text/plain; charset=utf-8','.txt':'text/plain; charset=utf-8','.wav':'audio/wav','.woff2':'font/woff2','.woff':'font/woff','.ttf':'font/ttf'};
const classroomExports=new Map([
  ['html',{write:exportClassroomHtml,mime:'text/html; charset=utf-8'}],
  ['mp4',{write:exportClassroomMp4,mime:'video/mp4'}],
  ['zip',{write:exportClassroomZip,mime:'application/zip'}],
  ['pptx',{write:exportClassroomPptx,mime:'application/vnd.openxmlformats-officedocument.presentationml.presentation'}],
]);
const require = createRequire(import.meta.url);
const assetPackage = name => packageDirectory(name, require);
const openMaicAssets = {
  '/vendor/openmaic/client.js': ['.runtime/openmaic/lib','client.js'],
  '/vendor/openmaic/react.js': [path.join(assetPackage('react'),'umd'),'react.production.min.js'],
  '/vendor/openmaic/react-dom.js': [path.join(assetPackage('react-dom'),'umd'),'react-dom.production.min.js'],
};
const fail = (message,status=400,code) => Object.assign(new Error(message),{status,code});
async function hasMaintenanceProof(dataDir,token) {
  return typeof token === 'string' && /^[0-9a-f-]{36}$/.test(token) &&
    await fs.lstat(path.join(dataDir,'.switch-'+token)).then(stat=>stat.isFile(),()=>false);
}
const json = (res,value,status=200) => {res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
async function body(req,limit=jsonRequestBytes,limitMessage='请求超过70MB，请减少附件或分批发送。') {
  let size=0,chunks=[];
  for await (const c of req) {size+=c.length;if(size>limit)throw fail(limitMessage,413);chunks.push(c);}
  try{return JSON.parse(Buffer.concat(chunks).toString()||'{}');}catch{throw fail('请求内容不是有效 JSON。');}
}
async function serveFile(res,filename,root,{cors=false,library=false,displayName,download,range,verifiedBytes,verifiedFile}={}) {
  let resolved,size;
  if(verifiedBytes)size=verifiedBytes.length;
  else if(verifiedFile)size=verifiedFile.size;
  else {
    const allowed=await fs.realpath(root);
    resolved=await fs.realpath(filename).catch(()=>null);
    if(!resolved||!resolved.startsWith(allowed+path.sep))throw fail('文件不存在。',404);
    if(library && path.relative(allowed,resolved)!==path.relative(root,filename))throw fail('文件不存在。',404);
    const stat=await fs.stat(resolved);
    if(!stat.isFile())throw fail('文件不存在。',404);
    size=stat.size;

  }
  const ext=path.extname(resolved??filename).toLowerCase();
  if (!library && ext==='.html') {
    if (resolved===path.join(root,'classroom-player','stage.html')) {
      const nonce=randomUUID();
      const html=await fs.readFile(resolved,'utf8');
      verifiedBytes=Buffer.from(html.replaceAll('MENTORY_CLASSROOM_NONCE',nonce));
      size=verifiedBytes.length;
      res.setHeader('Content-Security-Policy',classroomPlayerCsp(nonce,path.basename(resolved)==='stage.html'));
      res.setHeader('X-DNS-Prefetch-Control','off');
    } else res.setHeader('Content-Security-Policy',"frame-src 'self'; object-src 'none'");
  }
  if (displayName) {
    const disposition = download || /\.(?:docx?|pptx?|xlsx?|zip)$/.test(ext) ? 'attachment' : 'inline';
    const filename = encodeURIComponent(displayName).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16));
    res.setHeader('Content-Disposition', disposition + "; filename*=UTF-8''" + filename);
  }
  let start=0,end=size-1,status=200;
  if(library && size) {
    res.setHeader('Accept-Ranges','bytes');
    const requested=range?.match(/^bytes=(\d*)-(\d*)$/);
    if(requested && (requested[1] || requested[2])) {
      start=requested[1] ? Number(requested[1]) : Math.max(0,size-Number(requested[2]));
      end=requested[1] && requested[2] ? Math.min(end,Number(requested[2])) : end;
      if(start>end || start>=size){res.writeHead(416,{'Content-Range':'bytes */'+size});res.end();return;}
      res.setHeader('Content-Range',`bytes ${start}-${end}/${size}`);status=206;
    }
  }
  res.writeHead(status,{'Content-Type':download?'application/octet-stream':MIME[ext]||'application/octet-stream','Content-Length':end-start+1,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store',...(cors||root.includes('katex')?{'Access-Control-Allow-Origin':'*'}:{}),...(library?{'Content-Security-Policy':ext === '.pdf' ? "default-src 'none'; object-src 'self'" : "default-src 'none'; sandbox"}:{})});
  if(verifiedBytes){res.end(verifiedBytes.subarray(start,end+1));return;}
  if(!size){res.end();return;}
  const stream=verifiedFile?verifiedFile.handle.createReadStream({start,end,autoClose:false}):createReadStream(resolved,{start,end});
  await pipeline(stream,res).catch(error=>{if(!res.destroyed)throw error;});
}

export async function createApp(overrides={}) {
  const {httpServer,...settings}=overrides;
  const config=configuration(settings);
  if(overrides.store?.dataDir&&!overrides.dataDir)config.dataDir=overrides.store.dataDir;
  await assertVideoWorkspace(config.dataDir);
  let workspaceLease;
  if(config.activationToken) {
    if(!await hasMaintenanceProof(config.dataDir,config.activationToken))throw Error('正式服务缺少启动验证凭证。');
    workspaceLease={token:config.activationToken,until:Infinity,activation:true};
  }
  const dataLock=await acquireDataLock(config.dataDir);
  try {
  const store=overrides.store || createStore({dataDir:config.dataDir});await store.init();
  const video=store.openVideoClassrooms();
  const snapshot=store.getSnapshot();
  await clearClassroomScratch(store.dataDir,snapshot.videoClassrooms?.work,snapshot.videoClassrooms?.rooms);
  const initial=store.getState(), workspaceId=initial.workspace.id;
  // Only an explicitly launched showcase rehearsal may label simulated student turns.
  const trial=overrides.showcaseTrial===true && !config.mock && initial.workspace.showcase===true;
  const requireModelWorkspace=()=>{
    if(store.hasShowcasePlan?.() || (!config.mock && !trial && store.getWorkspace().showcase))
      throw fail('这是用于浏览的展厅空间。请切换到学习空间再和老师对话。',409,'SHOWCASE_VIEW_ONLY');
  };
  const trialReply=run=>run.origin==='showcase-trial'?{source:{kind:'model-trial',model:run.modelSelection.model}}:{};
  const saved=initial.config;
  restoreConnections(config, saved);
  const activeKey = await readConnectionKey(config).catch(()=>undefined);
  config.configured = activeKey !== undefined;
  await initializeClassroomConnection(config,store,saved,activeKey);
  const externalCredential = config.externalCredential ? activeKey
    : config.profiles.some(profile=>profile.externalCredential) ? await readExternalConnectionKey(config.keyFile) : undefined;
  observeExternalConnectionKey(config, externalCredential);
  if (config.environmentKey) observeExternalConnectionKey(config,activeKey,false);
  let runtimePromise, switching = false;
  const requiresClassroomConsent=()=>Boolean(config.pendingConnectionConsent);
  async function runtime() {
    requireModelWorkspace();
    if(runtimePromise)return runtimePromise;
    if(!config.mock && !config.configured)return Promise.reject(fail('请先配置模型连接。',409));
    const pinnedKey=activeConnectionKey(config);
    const runtimeConfig={...config,requiresClassroomConsent,enqueueScheduled:scheduledTurns.enqueue};
    const loading=config.mock ? import('./mock-runtime.mjs').then(m=>m.createMockRuntime())
      : import('./runtime/index.mjs').then(m=>m.createRuntime({store,config:runtimeConfig,pinnedKey}));
    const ready=loading.catch(error=>{if(runtimePromise===ready)runtimePromise=null;throw error;});
    runtimePromise=ready;
    return ready;
  }
  async function stopRuntime() {
    const previous = runtimePromise;
    runtimePromise = null;
    if (previous) await (await previous).close?.();
  }
  const clients=new Set(),controllers=new Map(),reservations=new Set(),pendingRequests=new Map(),activeJobs=new Set(),preparations=new Set();let closing=false;
  const activeWrites=new Set();
  let changingRoster=false;
  const launchTurn=(run,verifiedImages)=>{const job=doTurn(run,verifiedImages);activeJobs.add(job);job.finally(()=>activeJobs.delete(job)).catch(()=>{});return job;};
  const emit = event => {for(const res of clients)res.write(`data: ${JSON.stringify(event)}\n\n`);};
  const speech = createSpeechService(config);
  const classroomTts = overrides.classroomTtsModels ?? createClassroomTtsModels(config,{onChange:event=>{if(!event?.progress)emit({type:'state'});}});
  const classroomProgress=new Map();
  const classroomControllers=new Map();
  const classroomDiscussions=new Map();
  const shutdown=new AbortController();
  const activeClassroomExports=new Map();
  const classroomProjects=createClassroomProjects(config.dataDir);
  const classroomProjectProgress=createClassroomProjectProgress(config.dataDir,workspaceId);
  const classroomQuizRuntime=createClassroomQuizRuntime(config.dataDir,workspaceId);
  async function finishRosterRemoval(plan) {
    if(plan.native?.ids?.length || plan.native?.rooms?.length || plan.native?.bots?.length){
      await (await runtime()).courseRoster.detach(plan.native);
      await stopRuntime();
    }
    await purgeCourseFiles(config.dataDir,plan);
    await store.finishCourseRemoval(plan.key);
  }
  async function rosterMutation(req,operation){
    if(changingRoster||switching||activeWrites.size>(activeWrites.has(req)?1:0)||reservations.size||activeJobs.size||preparations.size||
        store.getState().running.length||activeClassroomExports.size||classroomDiscussions.size||classroomVoices.size)
      throw managementError('请等正在进行的回复、视频生成或保存结束后再管理课程。',409);
    changingRoster=true;
    try{return await operation();}
    finally{changingRoster=false;}
  }
  const classroomQueue=[];
  const queuedClassroomJobs=new Set();
  let activeClassrooms=0;
  const classroomVoices=new Set();
  let classroomVoiceTail=Promise.resolve();
  let classroomVoiceChanging=false;
  const classroomProvider=overrides.classroomProvider ?? config.classroomProvider;
  const localClassroomProvider=typeof classroomProvider==='function' ? classroomProvider :
    config.mock || classroomProvider==='unavailable' ? async ()=>{
      throw classroomFailure('视频课堂生成服务尚未配置。','CLASSROOM_PROVIDER_UNAVAILABLE',409);
    } : null;
  const classroomCover=overrides.classroomCover ??
    (localClassroomProvider || overrides.classroomTtsEngine ? undefined : renderClassroomCover);
  const publishedVoiceUnavailable=()=>classroomFailure('这段课堂原来的本地语音不可用。已录音频仍可播放。','CLASSROOM_TTS_CHANGED');
  function verifyVoiceSource(pin,classroom){
    if(!pin || classroom.tts?.model!==undefined && classroom.tts.model!==pin.ttsModelId)throw publishedVoiceUnavailable();
  }
  async function publishedVoiceModel(pin,classroom){
    verifyVoiceSource(pin,classroom);
    const model=await (classroomTts.pinModel ? classroomTts.pinModel(pin.ttsModelId,pin.ttsVersion) : classroomTts.pin());
    if(!model || model.spec.id!==pin.ttsModelId)throw publishedVoiceUnavailable();
    const pinned=await versionClassroomTts(model).catch(()=>{throw publishedVoiceUnavailable();});
    if(pinned.version!==pin.ttsVersion)throw publishedVoiceUnavailable();
    return pinned;
  }
  async function leasePublishedVoice(pin,classroom){
    verifyVoiceSource(pin,classroom);
    if(!classroomTts.leaseModel)return {model:await publishedVoiceModel(pin,classroom),release:async()=>{}};
    const lease=await classroomTts.leaseModel(pin.ttsModelId,pin.ttsVersion);
    if(!lease)throw publishedVoiceUnavailable();
    return lease;
  }
  function currentClassroomConnection() {
    if (switching || config.pendingConnectionConsent)
      throw classroomFailure('请先完成模型连接确认，再准备视频课堂。','CLASSROOM_CONNECTION_CHANGED');
    const key=activeConnectionKey(config);
    if (key===undefined || !config.configured)
      throw classroomFailure('请先在「设置 → 模型连接」配置可用的模型连接，再使用视频课堂。','CLASSROOM_PROVIDER_UNAVAILABLE');
    const baseUrl=config.baseUrl.replace(/\/+$/,'');
    return {key,baseUrl,model:config.model,protocol:config.protocol,revision:classroomModelRevision(config),
      rate:classroomRate(config.model,baseUrl),contextWindow:providerModelContext(config),streamIdleTimeoutMs:config.streamIdleTimeoutMs};
  }
  async function classroomExecution(verifyInput) {
    if (localClassroomProvider) return {target:null};
    const connection=currentClassroomConnection();
    if (classroomVoiceChanging)
      throw classroomFailure('本地课堂语音正在切换，请重新确认。','CLASSROOM_TTS_CHANGED');
    const ttsModel=await versionClassroomTts(await classroomTts.pin());
    await verifyInput?.();
    const diskKey=await readConnectionKey({...config}).catch(()=>null);
    if (diskKey!==connection.key)
      throw classroomFailure('模型密钥已变化，请重新确认模型连接。','CLASSROOM_CONNECTION_CHANGED');
    if (classroomVoiceChanging)
      throw classroomFailure('本地课堂语音正在切换，请重新确认。','CLASSROOM_TTS_CHANGED');
    if (currentClassroomConnection().revision!==connection.revision)
      throw classroomFailure('模型连接已变化，请重新确认。','CLASSROOM_CONNECTION_CHANGED');
    const target={connectionRevision:connection.revision,baseUrl:connection.baseUrl,model:connection.model,rate:connection.rate,
      ttsModelId:ttsModel.spec.id,ttsVersion:ttsModel.version};
    return {target,connection,ttsModel};
  }
  const classroomTarget=async ()=> (await classroomExecution()).target;
  function drainClassrooms() {
    if(closing)return;
    while(classroomQueue.length){
      const {cid,vid,job}=classroomQueue.shift();
      queuedClassroomJobs.delete(job.id);
      if(classroomControllers.has(job.id) || video.getJob(cid,vid,job.id).status!=='running')continue;
      activeClassrooms++;
      runClassroom(cid,vid,job).finally(()=>{
        activeClassrooms--;
        drainClassrooms();
      }).catch(error=>console.warn(safeError(error)));
    }
  }
  function launchClassroom(cid,vid,job) {
    if(!job?.id||queuedClassroomJobs.has(job.id)||classroomControllers.has(job.id))return;
    queuedClassroomJobs.add(job.id);
    classroomQueue.push({cid,vid,job});
    drainClassrooms();
  }
  function runClassroom(cid,vid,job) {
    const controller=new AbortController();
    classroomControllers.set(job.id,controller);
    if(closing)controller.abort();
    const aborted=new Promise((_,reject)=>{
      if(controller.signal.aborted)reject(controller.signal.reason);
      else controller.signal.addEventListener('abort',()=>reject(controller.signal.reason),{once:true});
    });
    aborted.catch(()=>{});
    const work=(async()=>{
      let result,cleanup,workFiles,generating;
      try {
        controller.signal.throwIfAborted();
        const {target,connection,ttsModel}=await classroomExecution();
        const started=await video.markClassroomJobStarted(cid,vid,job.id,target);
        if(!started||started.status!=='running')return;
        if(controller.signal.aborted)throw controller.signal.reason;
        const verifyTarget=async (verifyInput)=>{
          assertExecution(started.execution,(await classroomExecution(verifyInput)).target);
          controller.signal.throwIfAborted();
        };
        const onProgress=progress=>{
          if(controller.signal.aborted)return;
          classroomProgress.set(job.id,progress);
          emit({type:'classroom',status:'progress',jobId:job.id,classroomId:job.classroomId,progress});
        };
        onProgress({phase:'starting'});
        workFiles=await openClassroomWorkFiles(store.dataDir,started.workId);
        const generate=async ()=>{
          if (localClassroomProvider)
            return localClassroomProvider(started.input,{signal:controller.signal,onProgress});
          await (overrides.classroomTtsPreflight ?? preflightClassroomTts)(ttsModel);
          controller.signal.throwIfAborted();
          const work=video.classroomGenerationWork(cid,vid,job.id);
          const requestModel=createClassroomModelRequest({connection,signal:controller.signal,replies:work.replies,
            beforeSend:async ()=>{
              await verifyTarget(()=>video.verifyClassroomModelRequest(cid,vid,job.id));
              video.assertClassroomModelRequest(cid,vid,job.id);
            },fetchImpl:overrides.classroomFetch,
            verifyRetry:(phase,digest)=>video.verifyClassroomModelRetry(cid,vid,job.id,phase,digest),
            reserve:phase=>video.reserveClassroomModelRequest(cid,vid,job.id,phase),
            markSending:(phase,digest)=>video.markClassroomModelRequestSending(cid,vid,job.id,phase,digest),
            settle:(phase,receipt)=>video.settleClassroomModelRequest(job.id,phase,receipt)});
          const checkpoints={stages:work.stages,
            save:(phase,value)=>video.saveClassroomCheckpoint(cid,vid,job.id,phase,value),
            discard:(phase,options)=>video.discardClassroomReply(cid,vid,job.id,phase,options)};
          return generateVideoClassroom(started.input,{requestModel,model:connection.model,ttsModel,workFiles,
            checkpoints,archiveCreatedAt:work.archiveCreatedAt,
            loadEngine:overrides.classroomTtsEngine,signal:controller.signal,verifyTarget,onProgress});
        };
        // Keep the provider in the shutdown drain until any late request
        // accounting and cleanup have finished.
        generating=generate().then(async value=>{
          if (controller.signal.aborted) {
            await value?.cleanup?.().catch(()=>{});
            controller.signal.throwIfAborted();
          }
          return value;
        });
        activeJobs.add(generating);
        generating.finally(()=>activeJobs.delete(generating)).catch(()=>{});
        result=await Promise.race([generating,aborted]);
        cleanup=result?.cleanup;
        controller.signal.throwIfAborted();
        onProgress({phase:'publishing'});
        await video.prepareClassroomJob(cid,vid,job.id,result,{signal:controller.signal,scratch:workFiles.scratch,publish:true,execution:classroomTarget,
          renderCover:classroomCover});
      } catch(error) {
        await video.finishClassroomJob(job.id,closing?'interrupted':'failed',
          closing?'CLASSROOM_INTERRUPTED':error?.code||'CLASSROOM_FAILED',closing?undefined:safeError(error));
      } finally {
        await cleanup?.().catch(()=>{});
        if (workFiles) {
          const cleanWork=(generating ?? Promise.resolve()).catch(()=>{}).then(()=>workFiles.close()).catch(()=>{});
          if (!controller.signal.aborted) await cleanWork;
          else {
            activeJobs.add(cleanWork);
            cleanWork.finally(()=>activeJobs.delete(cleanWork));
          }
        }
        classroomControllers.delete(job.id);
        classroomProgress.delete(job.id);
        emit({type:'state'});
      }
    })();
    activeJobs.add(work);
    work.finally(()=>activeJobs.delete(work)).catch(error=>console.warn(safeError(error)));
    return work;
  }
  let snapshots=overrides.snapshotService;
  const view = id => { const value=store.getTeacherView(id); if(value.course){value.videoJobs=video.teacherJobs(id);value.course.files=value.course.materials||value.course.files||[];value.records=store.getLearningRecords(value.course.id);}return value; };
  const state = () => {
    const value = store.getState();
    for (const course of value.courses) course.files = course.materials || course.files || [];
    value.config = {...connectionView(config, store), agentAccess:agentAccessSettings(store)};
    value.running=value.running.map(({videoProposal,exerciseReply,...run})=>run);
    return value;
  };
  const runningFor = id => store.getState().running.find(r=>r.teacherId===id&&ACTIVE.has(r.status));
  // Bind a saved choice to the destination, including when a profile's URL is edited in place.
  const connectionId = (profile=config) => connectionIdentity(profile);
  const turnTarget = modelSelection => ({modelSelection,modelRevision:connectionModelRevision(config),credentialIdentity:runCredentialIdentity(config)});
  async function roomModels(teacher) {
    const id=connectionId(), revision=classroomModelRevision(config);
    const roster=teacher.role==='group'||config.mock ? null : await readNativeRoster(store.dataDir);
    const current=store.getTeacher(teacher.id);
    const bot=roster && teacherBinding(roster,current).bot;
    checkModelSettings(id,revision);
    return {connectionId:id,modelRevision:revision,models:modelCatalog(config),
      selection:resolveModelSelection(config,teacherModelPreference(config,current,bot),{fallback:true}),
      pendingConnectionConsent:pendingConnectionNotice(config)};
  }
  function requireConnectionConsent(input) {
    const token=config.pendingConnectionConsent;
    if(token && input.connectionConsent!==token)
      throw fail('请核对将发送给新模型服务的课堂内容，在发送时确认。',409,'MODEL_CONNECTION_CONSENT_REQUIRED');
    return token;
  }
  async function confirmConnectionConsent(token) {
    if(!token || config.pendingConnectionConsent!==token) return;
    await store.updateConfig({pendingConnectionConsent:null,pendingConnectionReason:null});
    config.pendingConnectionConsent=null;
    config.pendingConnectionReason=null;
    emit({type:'state'});
    if(runtimePromise)void runtimePromise.then(engine=>engine.resumeClassroomRecovery?.()).catch(scheduleError);
    void wakeSchedules().catch(scheduleError);
  }
  function checkModelSettings(expectedConnection,expectedRevision) {
    if(expectedConnection!=null && connectionId()!==expectedConnection)
      throw fail('模型连接已经切换。请核对当前模型再发送，或切回原连接后重试。',409,'MODEL_CONNECTION_CHANGED');
    if(expectedRevision!=null && expectedRevision!==classroomModelRevision(config))
      throw fail('这个连接的设置刚刚更新了。请重新读取模型，核对后再发送。',409,'MODEL_SETTINGS_CHANGED');
  }
  function courseIsActive(courseId) {
    return !courseId || !store.getCourse(courseId).archived;
  }
  function requireActiveCourse(courseId) {
    if(!courseIsActive(courseId))throw fail('课程已归档。恢复课程后可以继续。',409,'COURSE_ARCHIVED');
  }
  async function selectForTurn(teacher, requested, expectedConnection, expectedRevision) {
    requireActiveCourse(teacher.courseId);
    checkModelSettings(expectedConnection,expectedRevision);
    if(requested===undefined){
      const room=await roomModels(teacher);
      checkModelSettings(room.connectionId,room.modelRevision);
      return {...room.selection,connectionId:room.connectionId};
    }
    return {...resolveModelSelection(config,requested),connectionId:connectionId()};
  }
  function resumeSelection(teacher, saved) {
    // An old null receipt records no known effort. New adapter metadata can now supply the default.
    const requested=saved?.effort===null ? {model:saved.model} : saved;
    return selectForTurn(teacher,requested,saved?.connectionId);
  }
  function originalCredential(run) {
    const current=runCredentialIdentity(config);
    return config.mock || Boolean(current && run.credentialIdentity===current);
  }
  function studentRetry(run,teacher) {
    if (teacher.role==='group' || run.delegation || [scheduledOrigin,secretOrigin].includes(run.origin)) return;
    const messages=store.getMessages(teacher.id);
    const message=messages.find(item=>item.id===run.userMessageId);
    if (message?.role!=='user') return;
    const latest=messages.findLast(item=>item.role==='user'||[scheduledOrigin,secretOrigin].includes(item.source?.kind));
    return {message,historical:latest?.id!==message.id};
  }
  async function continuationPreview(run,teacher,student,{retain=false}={}) {
    const room=await roomModels(teacher), {selection}=room;
    const targetImages=modelCatalog(config).find(model=>model.id===selection.model)?.supportsImages===true;
    const origin=store.getRun(store.turnOrigin(run.id))??run;
    const originalProfile=config.profiles.find(profile=>connectionId(profile)===origin.modelSelection?.connectionId);
    const originalImages=origin.supportsImages ?? (originalProfile && modelCatalog(originalProfile).find(model=>model.id===origin.modelSelection?.model)?.supportsImages);
    const {message,historical}=student;
    const recorded=(!run.continuation && run.submission) || message.submission || origin.submission;
    const recordedBoard=recorded?.board;
    const recordedImageUrl=recorded?.imageUrl;
    const saved=recordedBoard ? undefined : await historyFromMessage(store,config.dataDir,teacher.id,message.id,{studentOnly:true}).catch(error=>{
      if(!(error instanceof SyntaxError))throw error;
      return null;
    });
    const draft=run.submissionDraft;
    const boardData=recordedBoard??saved?.board??draft?.board;
    const submission=boardData||recordedImageUrl||recorded?.imagePath||saved?.imageUrl ? {
      ...recorded,...saved,board:boardData,
      imageUrl:recordedImageUrl??saved?.imageUrl,imageSha256:recorded?.imageSha256??saved?.imageSha256,
      pageId:recorded?.pageId??saved?.pageId??draft?.pageId??boardData?.currentPageId,
      viewport:recorded?.viewport??saved?.viewport??draft?.viewport,captureScale:recorded?.captureScale??saved?.captureScale??draft?.captureScale,
    } : undefined;
    const board=Boolean(submission?.board);
    const screenshot=Boolean(submission?.imagePath || submission?.imageUrl);
    const attachmentImages=(message.attachments||[]).some(fileImageMime);
    const referenceImages=(message.references||[]).some(ref=>ref.kind==='image' || ref.imagePath);
    const requiredImages=attachmentImages || (message.references||[]).some(ref=>ref.kind==='image' ||
      ref.imagePath && originalImages!==false);
    const blocked=!(config.configured||config.mock) ? '当前未配置可用的模型连接，请先在设置中连接。'
      : !targetImages && (requiredImages || screenshot && (originalImages!==false || !board))
        ? '原提交包含需要视觉模型读取的图片。请在输入框选择支持图片的模型。'
      : teacher.role==='tutor' && (run.failurePhase==='capture'||storedBoardReferences(message).length) && !board && !screenshot
        ? '这条消息没有可恢复的板书提交。' : null;
    const evidence=blocked ? {} : targetImages ? await frozenImages(config.dataDir,message,submission,{retain})
      : screenshot ? await frozenImages(config.dataDir,{},submission) : {};
    const preview={historical,connectionId:room.connectionId,modelRevision:room.modelRevision,modelSelection:selection,
      label:room.models.find(model=>model.id===selection.model)?.label??selection.model,baseUrl:config.baseUrl,
      credentialChanged:origin.credentialIdentity!=null && !originalCredential(origin),
      classroomPaused:Boolean(room.pendingConnectionConsent),
      scope:{attachments:Boolean(message.attachments?.length),references:Boolean(message.references?.length),board,screenshot:screenshot&&targetImages,identity:Boolean(teacher.instructionDir),rules:true},
      attachmentImages:targetImages&&attachmentImages,referenceImages:targetImages&&referenceImages,
      note:teacher.role==='tutor'&&board&&!screenshot ? '原问题未保存板书截图，可使用已保存的板书内容。' : undefined,
      blocked:blocked??evidence.blocked??null};
    return {preview,submission,images:evidence.images??[],evidenceUnavailable:Boolean(evidence.blocked)};
  }
  async function retryPreview(run) {
    if(!courseIsActive(store.getTeacher(run.teacherId).courseId))
      return {blocked:'课程已归档。恢复课程后可以继续。'};
    if(run.delegation?.kind==='course-handoff')return {blocked:'这次接手请求已经留在原对话。'};
    const ordinary=()=>({mode:'retry',model:run.modelSelection?.model??config.model,connectionConsent:pendingConnectionNotice(config)});
    if (!recoverableLesson(run)) return ordinary();
    const teacher=store.getTeacher(run.teacherId), student=studentRetry(run,teacher);
    if (!student) return originalCredential(run) ? ordinary() : {...ordinary(),
      blocked:'这轮的原连接凭据无法核对。请切回原连接，或在当前对话另发一轮。'};
    if(!run.continuation && !student.historical && originalCredential(run)){
      try{await resumeSelection(teacher,run.modelSelection);return ordinary();}
      catch(error){if(error.status!==400 && error.status!==409 && error.status!==422)throw error;}
    }
    const preview=(await continuationPreview(run,teacher,student)).preview;
    return {mode:'continuation',...preview};
  }
  const scheduleError = error => console.warn('Mentory 定时任务：' + safeError(error));
  const scheduledTurns = createScheduledTurns({store,launch:launchTurn,turnTarget:async id=>turnTarget(await selectForTurn(store.getTeacher(id))),
    enabled:()=>!config.pendingConnectionConsent,
    eligible:teacherId=>courseIsActive(store.getTeacher(teacherId).courseId),
    claim(id){
      if(closing || switching || changingRoster || !config.configured || config.pendingConnectionConsent || workspaceLease?.until>Date.now() || reservations.has(id) || runningFor(id))return;
      reservations.add(id);
      return ()=>reservations.delete(id);
    },onQueued:run=>emit({type:'message',teacherId:run.teacherId,runId:run.id}),onError:scheduleError,
  });
  async function wakeSchedules() {
    if(closing || workspaceLease?.activation || config.mock || !config.configured)return;
    const root=path.join(config.dataDir,'harness','storages');
    const nativeState=await Promise.all(['schedule.json','schedule'].map(name=>fs.stat(path.join(root,name)).catch(error=>{
      if(error.code!=='ENOENT')throw error;
    })));
    if(closing || !nativeState.some(Boolean) && !store.getScheduledRuns().length)return;
    await runtime();
    scheduledTurns.wake();
  }
  function attachmentList(items, teacher) {
    const materials=teacher.courseId ? store.getCourse(teacher.courseId).materials : store.getAdvisorFiles();
    return (items||[]).map(item=>{
      const file=materials.find(f=>f.id===(typeof item==='string'?item:item.id));
      if(!file)throw fail('附件未在课程资料库中找到，请重新上传。');
      if(file.directUpload){
        const {id,name,size,path,url,mime,sha256,pages,courseId,extractionStatus,extractionKind,textPath}=file;
        return {id,name,size,path,url,mime,sha256,pages,courseId,extractionStatus,extractionKind,textPath,
          ...(file.directory && {directory:true,count:file.count,relativePath:file.relativePath}),directUpload:true};
      }
      return file;
    });
  }
  async function doTurn(run,verifiedImages) {
    const controller=controllers.get(run.id)||new AbortController();controllers.set(run.id,controller);
    if(closing)controller.abort(new Error('服务正在关闭，本轮可重试。'));
    let partial='', testedRevision, groupInference, replyReference, dismissCards;const evidence=[];
    const handoff=run.delegation?.kind==='course-handoff' && run.delegation;
    try {
      controller.signal.throwIfAborted();
      requireModelWorkspace();
      requireActiveCourse(store.getTeacher(run.teacherId).courseId);
      const start={status:'running',startedAt:new Date().toISOString()};
      if(run.status===scheduledPending){
        const claimed=await store.mutate(draft=>{
          const saved=draft.runs[run.id];
          if(saved?.status!==scheduledPending)return false;
          Object.assign(saved,start,{updatedAt:start.startedAt});
          return true;
        });
        if(!claimed)return;
      }else await store.updateRun(run.id,start);
      emit({type:'run',teacherId:run.teacherId,runId:run.id,status:'running'});
      const current=view(run.teacherId);
      const modelSelection=run.modelSelection;
      const supportsImages=modelCatalog(config).find(entry=>entry.id===modelSelection.model)?.supportsImages;
      if(current.teacher.role==='group'){
        const message=store.getMessage(run.teacherId,run.userMessageId);
        const revision=!config.mock && message?.role==='user' ? inferenceRevision(config,modelSelection.model) : undefined;
        const onInference=revision ? outcome=>{groupInference={...outcome,revision};} : undefined;
        const tools=teachingTools({store,...current,run,signal:controller.signal}).filter(tool=>tool.name==='read_course_material');
        const engine=await runtime();
        requireActiveCourse(current.teacher.courseId);
        await engine.runGroup({group:current.teacher,course:current.course,message,run,modelSelection,verifiedImages,tools,signal:controller.signal,onInference,onReply:async reply=>{
          await store.addMessage(run.teacherId,{...reply,...(reply.role==='assistant'?{...trialReply(run),modelSelection}:{}),status:'complete',runId:run.id});
          emit({type:'message',teacherId:run.teacherId,runId:run.id});
        }});
        controller.signal.throwIfAborted();
        await store.updateRun(run.id,{status:'complete',groupPendingTeacherIds:[],finishedAt:new Date().toISOString(),
          ...(groupInference?.status==='ready'?{inference:groupInference}:{})});
        return;
      }
      const submittedBoard=run.submission?.board;
      let tools=teachingTools({store,...current,run,classroomTarget,signal:controller.signal,emit:event=>{
        emit(event);
        if(event.type==='state')scheduledTurns.wake();
      },
      verifyWidget:snapshots?.verifyWidget?.bind(snapshots),
      renderSubmittedRegion:!verifiedImages && supportsImages && snapshots?.renderSubmittedRegion ?
        (page,bounds,boardImages)=>snapshots.renderSubmittedRegion(page,bounds,controller.signal,boardImages) : undefined,
      consultTeacher:args=>consultTeacher(args,run,controller.signal),
      forwardRequest:args=>forwardRequest(args,run,controller.signal),postGroup:args=>postGroup(args,run,controller.signal)});
      const userIndex=current.messages.findIndex(m=>m.id===run.userMessageId);
      if(storedBoardReferences(current.messages[userIndex]).length)replyReference={boardReferenceMessageId:run.userMessageId};
      if(run.continuation)tools=tools.filter(tool=>submittedBoard && tool.name==='board_read').map(tool=>{
        const {source,messageId,beforeMessageId,...properties}=tool.parameters.properties;
        return {...tool,description:'读取学生原问题发送时冻结的黑板。可按页读取目录、标记和块原文。',
          parameters:{...tool.parameters,properties},execute:(args,execution)=>tool.execute({...args,source:'submission',messageId:undefined,beforeMessageId:undefined},execution)};
      });
      let authorizedHandoff;
      if(handoff){
        tools=tools.filter(tool=>tool.name==='read_course_material');
        const {message,courseId}=courseHandoffSource(store,handoff.fromTeacherId,run.teacherId,handoff.sourceMessageId);
        const {pointer,answer,page}=await courseHandoffEvidence(store,handoff.fromTeacherId,message);
        if(courseId!==handoff.courseId || JSON.stringify(pointer)!==JSON.stringify(handoff.page) ||
            createHash('sha256').update(answer).digest('hex')!==handoff.answerHash)
          throw fail('原答或板书已变化，请从原对话重新核对授权。',409);
        authorizedHandoff={messageId:message.id,answer,stuckPoint:handoff.stuckPoint,...(page && {page})};
      }
      const runtimeMessages=run.continuation?[current.messages[userIndex]]
        :(userIndex>=0?current.messages.slice(0,userIndex+1):current.messages).filter(message=>
          !message.continuationOf);
      const engine=await runtime();
      requireActiveCourse(current.teacher.courseId);
      const studentTurn=!config.mock && !run.delegation && runtimeMessages.some(message=>message?.id===run.userMessageId && message.role==='user');
      const result=await engine.runTurn({teacher:current.teacher,course:current.course,messages:runtimeMessages,board:current.board,submission:run.submission,runId:run.id,modelSelection,delegation:run.delegation,authorizedHandoff,continuation:run.continuation,verifiedImages,signal:controller.signal,tools,onEvent:event=>{
        if(controller.signal.aborted)return;
        if(studentTurn && event.type==='status' && event.status==='request')testedRevision??=inferenceRevision(config,modelSelection.model);
        if(event.type==='delta')partial=(event.replace?'':partial)+(event.text||event.delta||'');
        if(event.type==='status'||event.type==='tool')evidence.push(event);
        emit({...event,teacherId:run.teacherId,runId:run.id});
      }});
      dismissCards=result?.dismissCards;
      controller.signal.throwIfAborted();
      const staged=store.getRun(run.id);
      const text=result?.text;
      if(!text?.trim() && !result?.question && !result?.views?.length && !result?.secretRequests?.length)
        throw Error('模型未返回答复，可以重试本轮。');
      const deliveries = staged?.deliveries;
      const reply={id:run.assistantMessageId,role:'assistant',text,modelSelection,...trialReply(run),...replyReference,
        ...(handoff && {courseLinks:[{teacherId:handoff.fromTeacherId,messageId:handoff.sourceMessageId,label:'查看学生原答'}]}),
        ...(run.continuation?{continuationOf:run.userMessageId}:{}),
        ...(result?.question?{question:result.question}:{}),...(result?.views?.length?{views:result.views}:{}),
        ...(result?.secretRequests?.length?{secretRequests:result.secretRequests}:{}),
        ...(deliveries?.length?{attachments:deliveries}:{}),
        status:'complete',runId:run.id,usage:result?.usage};
      const finishedAt=new Date().toISOString();
      const outcome={status:'complete',usage:result?.usage,evidence,finishedAt,
        ...(testedRevision ? {inference:{revision:testedRevision,status:'ready',observedAt:finishedAt}} : {})};
      if(run.continuation)await store.completeContinuation(run,reply,outcome);
      else if(handoff)await store.settlePrivateTurn(run,reply,outcome,controller.signal);
      else{
        const hasVideoProposal=Boolean(staged?.videoProposal);
        if(!hasVideoProposal)await store.addMessage(run.teacherId,reply);
        if(result?.botId)await store.updateTeacher(run.teacherId,{runtimeBotId:result.botId});
        if(result?.sessionId)await store.setSession(run.teacherId,{sessionId:result.sessionId});
        if(hasVideoProposal)await store.settlePrivateTurn(run,reply,outcome,controller.signal);
        else await store.updateRun(run.id,outcome);
        if(hasVideoProposal)emit({type:'state'});
      }
      return {text,usage:result?.usage,botId:result?.botId,sessionId:result?.sessionId};
    } catch(error) {
      await dismissCards?.();
      const cancelled=controller.signal.aborted;
      const reason=safeError(cancelled?controller.signal.reason:error);
      const status=cancelled?(closing?'interrupted':'cancelled'):'error';
      const observedAt=new Date().toISOString();
      if(partial && !handoff)await store.addMessage(run.teacherId,{id:run.assistantMessageId,role:'assistant',text:partial,modelSelection:run.modelSelection,...trialReply(run),...replyReference,
        ...(run.continuation?{continuationOf:run.userMessageId}:{}),status:'interrupted',runId:run.id});
      const code=classifyError(cancelled?controller.signal.reason:error,{cancelled,closing});
      const student=studentError(code);
      const inferenceStatus=/^(?:HTTP\s+)?401\b/i.test(reason) || error?.status===401 ? 'unauthorized' : 'failed';
      const inference=groupInference?.status==='unauthorized' && !cancelled ? groupInference
        : testedRevision ? {revision:testedRevision,status:inferenceStatus,observedAt} : undefined;
      await store.updateRun(run.id,{status,error:reason,errorCode:code,studentError:student,evidence,
        finishedAt:new Date().toISOString(),
        ...(code==='GROUP_ROSTER_CHANGED' ? {groupPendingTeacherIds:[]} : {}),
        ...(inference && status==='error' ? {inference} : {})});
    } finally {
      controllers.delete(run.id);emit({type:'run',teacherId:run.teacherId,runId:run.id,status:store.getRun(run.id)?.status});
      if(handoff)emit({type:'state',teacherId:handoff.fromTeacherId});
    }
  }
  async function consultTeacher({courseId,teacherId,question},parentRun,parentSignal) {
    if(parentRun.teacherId!=='advisor')throw fail('只有班主任可以跨课委派。',403);
    const course=store.getCourse(courseId),teacher=store.getTeacher(teacherId??course.teacherId);
    if(teacher.role==='group'||teacher.courseId!==course.id)throw fail('这位老师没有加入指定的课程。',400);
    const text=String(question||'').trim();if(!text)throw fail('请填写委派问题。');
    // Preserve receipts for requests sent to the original teacher before courses had members.
    const target=teacher.id===course.teacherId ? {courseId,text} : {courseId,teacherId:teacher.id,text};
    const requestId=`${parentRun.requestId}:consult:${createHash('sha256').update(JSON.stringify(target)).digest('hex').slice(0,20)}`;
    return deliverRequest(teacher,parentRun,parentSignal,{requestId,text:'班主任委派：'+text});
  }

  async function forwardRequest({kind,recipient,courseName,quote,sourceMessageId},run,signal) {
    signal.throwIfAborted();
    const from=store.getTeacher(run.teacherId);
    const instruction=store.getMessage(from.id,run.userMessageId);
    if(run.delegation || instruction?.role!=='user')throw fail('转达需要当前学生的请求。');
    const original=sourceMessageId ? store.getMessage(from.id,sourceMessageId) : instruction;
    const excerpt=typeof quote==='string' ? quote.trim() : '';
    if(!original || !['user','assistant'].includes(original.role) || !excerpt || !original.text?.includes(excerpt))
      throw fail('请从学生指定的原消息中摘取需要转达的原文。');
    if(kind!=='message' && (original.role!=='user' || !['global_agreement','course_agreement','plan'].includes(kind) || !from.courseId || from.role!=='tutor'))
      throw fail('学习约定和计划变更需要学生原话。');
    const teacher=kind==='message'?teacherRecipient(store,recipient,courseName):store.getTeacher('advisor');
    if(teacher.id===from.id)throw fail('收件人就是当前老师。');
    if(kind==='message' && from.role==='tutor' && teacher.role==='tutor' && original.id!==instruction.id)
      throw fail('请在原消息上选择接手老师，核对后授权分享。',403);
    const key=createHash('sha256').update(JSON.stringify([from.id,instruction.id,kind,teacher.id,original.id,excerpt])).digest('hex');
    const source={fromTeacherId:from.id,sourceMessageId:original.id,instructionId:instruction.id,parentRunId:run.id};
    if(kind==='message'){
      const message=await store.addMessage(teacher.id,{id:'note-'+key,role:'system',authorName:from.name,text:excerpt,status:'complete',source:{...source,kind:'teacher-note'}});
      emit({type:'message',teacherId:teacher.id,messageId:message.id});
      return {delivered:true,teacherId:teacher.id,teacher:teacher.name,messageId:message.id};
    }
    return deliverRequest(teacher,run,signal,{requestId:'advisor-request:'+key,text:excerpt,
      delegation:{kind:'advisor-request',purpose:kind,...(kind==='course_agreement' && {courseId:from.courseId})},source,courseReference:from.courseId?{id:from.courseId,name:store.getCourse(from.courseId).name}:undefined});
  }

  async function deliverRequest(teacher,parentRun,parentSignal,{requestId,text,delegation,source,courseReference}) {
    const receipt=saved=>{
      if(delegation?.kind==='advisor-request'){
        const forPlan=delegation.purpose==='plan';
        const updated=forPlan?isPlanResource(saved.advisorDocument):saved.advisorDocument==='AGENTS.md';
        const resource=forPlan?{resource:planResource,url:planAddress}:{document:'AGENTS.md'};
        const response=store.getMessage(teacher.id,saved.assistantMessageId)?.text;
        return {teacherId:teacher.id,runId:saved.id,messageId:saved.assistantMessageId,updated:!!updated,
          ...(updated?resource:{detail:response || '班主任已收到原话，本次没有写入。'})};
      }
      return {teacherId:teacher.id,courseId:teacher.courseId,runId:saved.id,botId:store.getTeacher(teacher.id).runtimeBotId,
        text:store.getMessage(teacher.id,saved.assistantMessageId)?.text};
    };
    const previous=Object.values(store.getSnapshot().runs).filter(r=>r.requestId===requestId);
    const complete=previous.find(r=>r.status==='complete' || delegation && r.advisorDocument);
    if(complete){
      if(complete.parentRunId!==parentRun.id)await store.mutate(draft=>{
        const reused=draft.runs[parentRun.id].reusedConsultations??=[];
        if(!reused.includes(complete.id))reused.push(complete.id);
      });
      return {...receipt(complete),reused:true};
    }
    if(runningFor(teacher.id)||reservations.has(teacher.id))throw fail(`${teacher.name}正在辅导，请稍后再委派。`,409,'TEACHER_BUSY');
    parentSignal.throwIfAborted();
    const priorRun=previous.at(-1);
    if(priorRun && !originalCredential(priorRun))throw fail('这次委派的原连接凭据无法核对。请从当前对话另发一轮。',409,'MODEL_CONNECTION_CHANGED');
    const priorSelection=priorRun?.modelSelection;
    reservations.add(teacher.id);
    let child, cancel;
    try {
      const modelSelection=await resumeSelection(teacher,priorSelection);
      parentSignal.throwIfAborted();
      child={id:randomUUID(),teacherId:teacher.id,...turnTarget(modelSelection),requestId,status:'queued',parentRunId:parentRun.id,userMessageId:priorRun?.userMessageId??randomUUID(),assistantMessageId:randomUUID(),createdAt:new Date().toISOString()};
      child.delegation={...delegation,fromTeacherId:parentRun.teacherId,requestId:child.id};
      const controller=new AbortController();
      cancel=()=>controller.abort(parentSignal.reason);
      controllers.set(child.id,controller);
      parentSignal.addEventListener('abort',cancel,{once:true});
      await store.saveTurnWithMessage(child,{id:child.userMessageId,role:'system',text,runId:child.id,...(courseReference?{courseReference}:{}),source:{kind:'delegation',fromTeacherId:parentRun.teacherId,parentRunId:parentRun.id,...source}});
      reservations.delete(teacher.id);if(parentSignal.aborted)cancel();
      await launchTurn(child);
      const saved=store.getRun(child.id);
      if(delegation && saved.advisorDocument)return receipt(saved);
      if(saved.status!=='complete')throw Error(saved.error||'私教委派未完成。');
      return receipt(saved);
    } finally {
      reservations.delete(teacher.id);
      if(child){controllers.delete(child.id);parentSignal.removeEventListener('abort',cancel);}
    }
  }
  async function postGroup({groupId,courseId,text='',teacherIds=[],attachmentIds=[]},parentRun,signal) {
    const group=store.getTeacher(groupId);
    if(parentRun.teacherId!=='advisor'||group.role!=='group')throw fail('请从班主任对话选择课程群。',400);
    requireActiveCourse(group.courseId);
    if(courseId!==undefined && courseId!==group.courseId)throw fail('该群不属于指定课程。',403);
    if(typeof text!=='string'||!Array.isArray(teacherIds)||!Array.isArray(attachmentIds)||
        attachmentIds.some(id=>typeof id!=='string'||!id) || !text.trim()&&!attachmentIds.length)
      throw fail('请填写要发的消息或提供附件，并核对收件人。');
    const student=store.getMessage('advisor',parentRun.userMessageId);
    if(parentRun.delegation || student?.role!=='user')throw fail('请由学生在当前私聊明确要求发送。',403);
    const selectedRooms=(student.contextReferences??[]).filter(ref=>ref.type==='group');
    if(selectedRooms.length && !selectedRooms.some(ref=>ref.id===groupId))
      throw fail('所选群聊与学生引用的群聊不一致。',403);
    const attachments=await Promise.all([...new Set(attachmentIds)].map(async id=>{
      const upload=student.attachments?.find(file=>file.id===id);
      const ref=student.references?.find(ref=>ref.materialId===id && ref.scope==='file' && ref.courseId==='advisor');
      const referenced=ref && store.getAdvisorMaterial(id);
      const file=upload??(referenced?.sha256===ref?.sha256 ? referenced : undefined);
      const owner=file?.courseId??file?.locationCourseId;
      if(!file || owner && owner!==group.courseId)
        throw fail('只能发送学生在本轮提供的附件或明确引用的班主任文件。',403);
      if(file.directory)await verifyUploadedDirectory(config.dataDir,file,signal);
      else {
        const verified=await openEvidenceFile(config.dataDir,materialEvidencePath(config.dataDir,file),file.sha256);
        if(verified.problem)throw fail('无法核对要发送的原件：'+verified.problem+'。',verified.status);
        await verified.handle.close();
      }
      return file;
    }));
    // An advisor post without explicit recipients addresses the whole group.
    // This is also the barrier: every selected member must reply or pass.
    const recipients=resolveGroupTargets(store,group,teacherIds.length?{mode:'named',ids:teacherIds}:{mode:'all'});
    if(!recipients.length)throw fail('这个群还没有可发言的老师。',400);
    const requestId=parentRun.requestId+':group:'+createHash('sha256').update(JSON.stringify([groupId,text.trim(),[...recipients].sort(),[...new Set(attachmentIds)].sort()])).digest('hex');
    const previous=Object.values(store.getSnapshot().runs).find(r=>r.requestId===requestId);
    if(previous)return {groupId,runId:previous.id,status:previous.status,messageId:previous.userMessageId,recipients};
    if(runningFor(groupId)||reservations.has(groupId))throw fail('群里正在讨论上一条消息，请稍后再发。',409,'GROUP_BUSY');
    reservations.add(groupId);
    try{
      signal.throwIfAborted();
      const selection=await selectForTurn(group);
      signal.throwIfAborted();
      const messageId=randomUUID(),child={id:randomUUID(),teacherId:groupId,...turnTarget(selection),requestId,parentRunId:parentRun.id,userMessageId:messageId,assistantMessageId:randomUUID(),status:'queued',groupPendingTeacherIds:recipients,createdAt:new Date().toISOString()};
      await store.saveTurnWithMessage(child,{id:messageId,role:'system',authorName:'班主任',authorTeacherId:'advisor',source:{kind:'advisor-post',fromTeacherId:'advisor',parentRunId:parentRun.id},text:text.trim(),...(attachments.length?{attachments}:{}),groupTeacherIds:recipients,runId:child.id,status:'complete'});
      emit({type:'state'});void launchTurn(child);
      return {groupId,runId:child.id,messageId,status:'queued',recipients};
    }finally{reservations.delete(groupId);}
  }
  async function settleSecretRequest(teacherId,id,input,res) {
    if(switching || closing)throw fail('Mentory 正在切换运行设置，请稍后再提交。',409);
    const teacher=store.getTeacher(teacherId);
    if(teacher.role==='group'||!/^[\da-f-]{36}$/i.test(id))
      throw fail('凭据请求不属于当前对话。',404,'SECRET_REQUEST_MISSING');
    const requestId='secret-answer:'+id;
    const previous=Object.values(store.getSnapshot().runs).find(run=>run.requestId===requestId);
    if(previous){
      if(previous.teacherId!==teacher.id)throw fail('凭据请求不属于当前对话。',404,'SECRET_REQUEST_MISSING');
      if(previous.secretAction!==input.action)throw fail('这个凭据请求已经结束。',409,'SECRET_REQUEST_CLOSED');
      return json(res,{runId:previous.id,duplicate:true});
    }
    if(runningFor(teacher.id)||reservations.has(teacher.id))throw fail('请等老师处理完当前回复。',409,'TURN_BUSY');
    const connectionConsent=requireConnectionConsent(input);
    reservations.add(teacher.id);
    const job=(async()=>{
      const modelSelection=await selectForTurn(teacher,input.modelSelection,input.connectionId,input.modelRevision);
      const engine=await runtime();
      if(!engine.settleSecret)throw fail('当前工作区没有这个凭据请求。',404,'SECRET_REQUEST_MISSING');
      const {request,note}=await engine.settleSecret(teacher,id,input);
      const createdAt=new Date().toISOString();
      const run={id:randomUUID(),teacherId,...turnTarget(modelSelection),requestId,secretAction:input.action,secretNote:note,origin:secretOrigin,
        status:'queued',userMessageId:randomUUID(),assistantMessageId:randomUUID(),createdAt};
      const label=request.status==='canceled'?'已拒绝凭据请求':'已向这位老师授权凭据';
      await store.saveTurnWithMessage(run,{id:run.userMessageId,role:'system',text:label+' '+request.name,source:{kind:secretOrigin,requestId:id},
        status:'complete',modelSelection,createdAt,runId:run.id});
      await confirmConnectionConsent(connectionConsent);
      emit({type:'message',teacherId,runId:run.id});
      void launchTurn(run);
      return json(res,{runId:run.id,request});
    })();
    preparations.add(job);
    try{return await job;}
    finally{preparations.delete(job);reservations.delete(teacher.id);}
  }
  async function sendMessage(input,res) {
    requireModelWorkspace();
    const teacher=store.getTeacher(input.teacherId);
    const answer=input.questionAnswer??input.viewAnswer;
    if(answer!=null&&(typeof answer.id!=='string'||!/^[\da-f-]{36}$/i.test(answer.id)||teacher.role==='group'||input.questionAnswer!=null&&input.viewAnswer!=null))
      throw fail('请在原对话中回答这条提问。',422,'QUESTION_INVALID');
    const requestId=answer!=null?'answer-'+answer.id:String(input.requestId||randomUUID());
    const existing=Object.values(store.getSnapshot().runs).find(r=>r.requestId===requestId);
    const key='message:'+requestId;
    const pending=pendingRequests.get(key);
    if((existing&&existing.teacherId!==teacher.id)||(pending&&pending.teacherId!==teacher.id))
      throw fail('这条消息编号已用于另一段对话，请重新发送。',409,'REQUEST_CONTACT_CONFLICT');
    if(pending){
      await pending.prepared;
      return json(res,{runId:pending.runId,duplicate:true});
    }
    if(existing)return json(res,{runId:existing.id,run:studentRunView(existing),duplicate:true});
    const active=teacher.role==='group' ? runningFor(teacher.id) : undefined;
    if(runningFor(teacher.id)||reservations.has(teacher.id)){
      const error=fail('老师正在处理上一条消息，请稍候或取消。',409,'TURN_BUSY');
      if(active){
        error.activeRunId=active.id;
        error.startedAt=active.startedAt??active.createdAt;
        error.retryAfterMs=5000;
      }
      throw error;
    }
    const runId=randomUUID();
    reservations.add(teacher.id);
    const job=prepareMessage(input,res,teacher,requestId,runId);
    pendingRequests.set(key,{teacherId:teacher.id,runId,prepared:job});
    preparations.add(job);
    try {return await job;}finally{reservations.delete(teacher.id);pendingRequests.delete(key);preparations.delete(job);}
  }
  async function sendCourseHandoff(fromTeacherId,messageId,input,res) {
    const {teacherId,authorized}=input??{};
    const stuckPoint=typeof input?.stuckPoint==='string'?input.stuckPoint.trim():'';
    if(authorized!==true)throw fail('请先确认向所选老师分享这条原答。',403);
    if(typeof teacherId!=='string' || !stuckPoint || stuckPoint.length>2000)
      throw fail('请选择接手老师，并用 2000 字以内说明卡点。');
    const {courseId,message,to}=courseHandoffSource(store,fromTeacherId,teacherId,messageId);
    const hash=createHash('sha256').update(JSON.stringify([courseId,fromTeacherId,messageId,to.id,stuckPoint])).digest('hex');
    const runId='handoff-'+hash, key='course-handoff:'+hash;
    const previous=store.getRun(runId);
    if(previous && !['error','interrupted','cancelled'].includes(previous.status))return json(res,{runId,duplicate:true});
    const pending=pendingRequests.get(key);
    if(pending){await pending.prepared;return json(res,{runId,duplicate:true});}
    if(runningFor(to.id)||reservations.has(to.id))throw fail('接手老师正在处理上一条消息，请稍后再确认。',409,'TURN_BUSY');
    const connectionConsent=requireConnectionConsent(input);
    reservations.add(to.id);
    const prepare=async()=>{
      const modelSelection=await selectForTurn(to,undefined,input.connectionId,input.modelRevision);
      const {pointer}=await courseHandoffEvidence(store,fromTeacherId,message);
      await confirmConnectionConsent(connectionConsent);
      const run={id:runId,teacherId:to.id,...turnTarget(modelSelection),requestId:runId,status:'queued',
        userMessageId:previous?.userMessageId??randomUUID(),assistantMessageId:randomUUID(),createdAt:new Date().toISOString(),
        delegation:{kind:'course-handoff',...(previous && {retry:true}),requestId:runId,fromTeacherId,courseId,sourceMessageId:message.id,
          stuckPoint,page:pointer,answerHash:createHash('sha256').update(message.text).digest('hex')}};
      await store.saveTurnWithMessage(run,{id:run.userMessageId,role:'system',text:stuckPoint,runId,status:'complete',
        source:{kind:'course-handoff-incoming'}});
      emit({type:'state'});
      void launchTurn(run);
    };
    const prepared=prepare();
    pendingRequests.set(key,{prepared});preparations.add(prepared);
    try{await prepared;return json(res,{runId},201);}
    finally{preparations.delete(prepared);pendingRequests.delete(key);reservations.delete(to.id);}
  }
  async function prepareMessage(input,res,teacher,requestId,runId) {
    const modelSelection=await selectForTurn(teacher,input.modelSelection,input.connectionId??input.modelSelection?.connectionId,input.modelRevision);
    const connectionConsent=requireConnectionConsent(input);
    let answer;
    if(input.questionAnswer!=null||input.viewAnswer!=null){
      const engine=await runtime();
      const prepare=input.viewAnswer!=null?engine.prepareViewAnswer:engine.prepareQuestionAnswer;
      if(!prepare)throw fail('这张卡片已结束，请在当前对话继续。',409,'QUESTION_CLOSED');
      answer=await prepare(teacher,input.viewAnswer??input.questionAnswer);
    }
    const text=answer?.text??String(input.text||'').trim();
    let courseReference;
    if(input.courseContextId!=null) {
      if(teacher.id!=='advisor')throw fail('课程引用用于和班主任商量安排。');
      const selected=store.getCourse(input.courseContextId);
      courseReference={id:selected.id,name:selected.name};
    }
    const contextReferences=resolveContextReferences(store,teacher,input.contextReferences);
    const groupTeacherIds=resolveGroupTargets(store,teacher,input.groupTarget);
    if(courseReference && !contextReferences.some(ref=>ref.type==='course'&&ref.id===courseReference.id)){
      contextReferences.unshift({type:'course',...courseReference,courseId:courseReference.id});
    }
    if(!courseReference&&teacher.id==='advisor'&&contextReferences.length===1&&contextReferences[0].type==='course'){
      const {id,name}=contextReferences[0];courseReference={id,name};
    }
    let planReference;
    if(input.planItemId!=null) {
      if(teacher.id!=='advisor')throw fail('请到班主任对话商量全科学习安排。');
      const item=store.getModelPlan().items.find(task=>task.id===input.planItemId);
      if(!item)throw fail('这条安排已移除。可以移除引用，保留原话继续商量。',409,'PLAN_ITEM_GONE');
      planReference={id:item.id,title:item.title};
    }
    const attachments=attachmentList(input.attachments,teacher);
    if(attachments.some(file=>file.mime?.startsWith('image/'))&&!modelCatalog(config).find(entry=>entry.id===modelSelection.model)?.supportsImages)
      throw fail('这条消息包含图片。请在输入框选择支持图片的模型后发送。',422,'MODEL_IMAGE_UNSUPPORTED');
    const references=await sourceReferences(store,teacher.id==='advisor'?'advisor':teacher.courseId,input.references);
    if(!text&&!attachments.length&&!references.length)throw fail('请写下问题或添加附件。');
    const submitted=teacher.role==='tutor' ? input.submission?.board : undefined;
    const currentBoard=teacher.role==='tutor' && (submitted || input.boardReference!=null || input.boardReferences!==undefined) ? store.getBoard(teacher.id) : undefined;
    const boardReferences=resolveBoardReferences(teacher,currentBoard,input);
    const hasBoardReferences=boardReferences.length>0;
    const referenceFields=boardReferenceFields(boardReferences);
    if(hasBoardReferences && submitted)resolveBoardReferences(teacher,submitted,referenceFields);
    if(submitted && submitted.version!==currentBoard.version)
      throw fail('黑板在另一处更新了，请重新打开后发送。',409,'BOARD_VERSION_CONFLICT');
    const captureDraft=board=>{
      const draft={...input.submission,board,pageId:board.currentPageId};
      delete draft.boardImages;
      return draft;
    };
    const supportsImages=modelCatalog(config).find(entry=>entry.id===modelSelection.model)?.supportsImages===true;
    let run={id:runId,...turnTarget(modelSelection),supportsImages,...(trial?{origin:'showcase-trial',model:modelSelection.model}:{}),teacherId:teacher.id,requestId,status:'capturing',userMessageId:randomUUID(),assistantMessageId:randomUUID(),createdAt:new Date().toISOString(),
      ...(groupTeacherIds && {groupPendingTeacherIds:groupTeacherIds}),
      ...(answer?{cardAnswer:answer.reply}:{}),
      ...(submitted||hasBoardReferences?{failurePhase:'capture',submissionDraft:captureDraft(submitted??currentBoard)}:{})};
    let message={id:run.userMessageId,role:'user',modelSelection,...(trial?{source:{kind:'showcase-student',trial:true}}:{}),text,attachments,references,...(contextReferences.length?{contextReferences}:{}),...(planReference?{planReference}:{}),...(courseReference?{courseReference}:{}),runId:run.id,status:'complete',
      ...(groupTeacherIds && {groupTeacherIds}),
      ...referenceFields,
      ...(answer?.viewAnswer?{viewAnswer:answer.viewAnswer}:answer?{questionId:answer.id}:{})};
    await store.saveTurnWithMessage(run,message,{expectedBoardVersion:currentBoard?.version,submittedBoard:submitted});
    message=store.getMessage(teacher.id,run.userMessageId);
    const controller=new AbortController();controllers.set(run.id,controller);
    emit({type:'run',teacherId:teacher.id,runId:run.id,status:'capturing'});
    try {
      let submission;
      if(submitted||hasBoardReferences) {
        const current=store.getBoard(teacher.id);
        if(submitted&&submitted.version!==current.version)throw fail(hasBoardReferences
          ? '发送期间板书已更新。原问题和引用已保存，可以继续这次辅导。'
          : '黑板在另一处更新了，请重新打开后发送。',409,'BOARD_VERSION_CONFLICT');
        // Persist exact student-visible ink/control state before handing the board to the teacher.
        const board=submitted ? await store.saveBoard(teacher.id,submitted,{expectedVersion:current.version,
          operationId:`submission-${requestId}`}):run.submissionDraft?.board??current;
        if(!submitted)for(const page of board.pages)for(const block of page.blocks||[]){
          const observation=(block.widget||block).state?.observation;
          // A text-only client has not polled this card for the current message.
          if(observation?.status==='captured')delete observation.status;
        }
        run={...run,submissionDraft:captureDraft(board),failurePhase:'capture'};
        await store.saveRun(run);
        const prepared=await snapshots.prepareCapture?.(run.submissionDraft,{freeze:true,signal:controller.signal});
        try {
          if(prepared){
            run={...run,submissionDraft:{...run.submissionDraft,boardImages:prepared.boardImages}};
            await store.saveRun(run);
          }
          submission=await snapshots.capture(run.submissionDraft,{id:run.id,prepared});
        } finally {await prepared?.close();}
      }
      controller.signal.throwIfAborted();
      if(submission)message=await store.updateMessage(teacher.id,run.userMessageId,{submission});
      run={...run,status:'queued',submission,submissionId:submission?.id,failurePhase:null};await store.saveRun(run);
      await confirmConnectionConsent(connectionConsent);
      json(res,{runId:run.id,message,submission});emit({type:'message',teacherId:teacher.id,runId:run.id});
      void launchTurn(run);
    } catch(error) {
      const status=controller.signal.aborted?'cancelled':'error';
      const classified=classifyError(error,{cancelled:controller.signal.aborted,closing});
      const code=classified==='UNKNOWN'?'CAPTURE_FAILED':classified;
      controllers.delete(run.id);
      await store.updateRun(run.id,{status,error:safeError(error),errorCode:code,studentError:studentError(code,safeError(error)),finishedAt:new Date().toISOString()});
      emit({type:'run',teacherId:teacher.id,runId:run.id,status});
      error.runId=run.id;
      error.code??=code;
      throw error;
    }
  }
  async function handle(req,res) {
    if(closing)throw fail('服务正在重启，请稍后再试。',503);
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    const url=new URL(req.url,'http://127.0.0.1');
    const route=decodeURIComponent(url.pathname);
    if(/^\/classroom-player\/(?:index|openmaic)\.html$/.test(route))throw fail('没有找到这个入口。',404);
    const videoRoute=route.match(/^\/api\/courses\/([\p{L}\p{N}_-]+)\/videos\/([\w-]+)(?:\/(.+))?$/u);
    const videoMatch=operation=>videoRoute?.[3]===operation ? videoRoute : null;
    const artifactRoute=route.match(/^\/api\/courses\/([\p{L}\p{N}_-]+)\/videos\/([\w-]+)\/classroom(?:\/audio\/([^/]+))?$/u);
    // Reject foreign origins; this local application has no public mutation endpoints.
    const origin=req.headers.origin;
    if(origin&&origin!==`http://${req.headers.host}`&&!(req.method==='GET'&&route.startsWith('/vendor/')))throw fail('拒绝跨来源请求。',403);
    if(!/^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(req.headers.host||''))throw fail('仅允许本机访问。',403);
    res.setHeader('X-Mentory-Workspace',workspaceId);
    const clientSpace=req.headers['x-mentory-workspace'];
    if (clientSpace && clientSpace!==workspaceId) throw Object.assign(fail('已切换学习空间，请重新打开当前页面。',409),{code:'WORKSPACE_CHANGED'});
    // Older tabs have no workspace ID. Keep CLI clients compatible and ask old browsers to reload before their first write.
    if (req.method!=='GET' && req.method!=='HEAD' && req.headers['sec-fetch-site'] && route!=='/api/local/workspace-switch' && !clientSpace) {
      throw Object.assign(fail('学习空间已更新，请刷新本页再保存。已有输入草稿仍在本机。',409),{code:'WORKSPACE_RELOAD'});
    }
    if(req.method==='POST'&&route==='/api/local/workspace-switch'){
      // Only the local operator with write access to this workspace can pause it.
      const token=req.headers['x-mentory-switch'];
      if(!await hasMaintenanceProof(config.dataDir,token))throw fail('缺少本次本机切换凭证。',403);
      if(workspaceLease?.activation && workspaceLease.token!==token)throw fail('仅启动验证凭证可以解除验证状态。',403);
      if((req.headers['x-mentory-action'])==='release'){
        if(workspaceLease?.token===token){
          const {activation}=workspaceLease;
          workspaceLease=null;
          if(activation)void wakeSchedules().catch(scheduleError);
        }
      }else if(!workspaceLease?.activation){
        if(activeWrites.size||reservations.size||activeJobs.size||preparations.size||store.getState().running.length)throw fail('还有回复或保存操作正在进行，请结束后再切换。',409);
        if(workspaceLease?.until>Date.now()&&workspaceLease.token!==token)throw fail('另一次工作区切换正在进行。',409);
        workspaceLease={token,until:Date.now()+120000};
      }
      return json(res,{ok:true,pid:process.pid});
    }
    if(workspaceLease?.activation && route.startsWith('/api/') &&
      (req.method!=='GET' || !['/api/health','/api/state'].includes(route))){
      throw fail('正在验证学习空间，完成后可以继续上课。',503,'WORKSPACE_ACTIVATING');
    }
    if(changingRoster && route.startsWith('/api/') && !['/api/health','/api/state','/api/events'].includes(route))
      throw managementError('正在保存课程管理操作，请稍后再试。',409);
    if(['POST','PATCH','DELETE'].includes(req.method)){
      if(workspaceLease?.until>Date.now())throw fail('正在切换学习空间，请刷新后再提交。',503,'WORKSPACE_SWITCHING');
      activeWrites.add(req);
    }
    const exportRoute=videoMatch('classroom/export')
    if(exportRoute) {
      if(req.method!=='GET')throw fail('没有找到这个入口。',404);
      const [,cid,roomId]=exportRoute;
      const identity=new URLSearchParams(url.searchParams);
      const format=identity.get('format'), exporter=classroomExports.get(format);
      if(!exporter || identity.getAll('format').length!==1)throw fail('请选择有效的课堂导出格式。');
      identity.delete('format');
      const room=video.getOwner(cid,roomId);
      const metadata=currentClassroomArchiveMetadata(room,identity,roomId);
      const exportController=new AbortController();
      const cancelExport=()=>exportController.abort();
      res.once?.('close',cancelExport);
      let bytes;
      try {
        const task=exporter.write(config.dataDir,room,metadata,undefined,{signal:exportController.signal,getKokoro:()=>classroomTts.pinKokoro()});
        activeClassroomExports.set(exportController,task);
        bytes=await task;
      }
      catch(error){if(res.destroyed)return;throw error;}
      finally {
        activeClassroomExports.delete(exportController);
        res.off?.('close',cancelExport);
      }
      if(res.destroyed)return;
      const title=metadata.title.toWellFormed().replace(/[\\/:*?"<>|\u0000-\u001f]/g,'_');
      const name=encodeURIComponent(title+'-v'+metadata.version+'.'+format).replace(/['()*]/g,ch=>
        '%'+ch.charCodeAt(0).toString(16));
      res.writeHead(200,{
        'Content-Type':exporter.mime,'Content-Length':bytes.length,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store',
        'Content-Disposition':`attachment; filename="classroom-v${metadata.version}.${format}"; filename*=UTF-8''${name}`,
      });
      return res.end(bytes);
    }
    const coverRoute=videoMatch('classroom/cover')
    if(coverRoute && req.method==='GET'){
      const [,cid,roomId]=coverRoute;
      const query=new URLSearchParams(url.searchParams);
      const digest=query.get('sha256');
      if(query.getAll('sha256').length!==1)throw fail('找不到课堂封面。',404);
      query.delete('sha256');
      const room=video.getOwner(cid,roomId);
      const cover=await readClassroomCover(config.dataDir,room,query,roomId);
      if(digest!==cover.digest)throw fail('找不到课堂封面。',404);
      const etag='"'+digest+'"';
      const headers={'Cache-Control':'private, max-age=31536000, immutable',ETag:etag};
      if(req.headers['if-none-match']===etag){res.writeHead(304,headers);return res.end();}
      res.writeHead(200,{...headers,'Content-Type':'image/png','Content-Length':cover.bytes.length,'X-Content-Type-Options':'nosniff'});
      return res.end(cover.bytes);
    }
    if(artifactRoute) {
      if (req.method!=='GET') throw fail('没有找到这个入口。',404);
      const [,cid,clid,name]=artifactRoute;
      const room=video.getOwner(cid,clid);
      if(name===undefined && !url.search)return json(res,{classroom:classroomSummary(room)});
      const content=await readClassroomArtifact(config.dataDir,room,url.searchParams,name);
      if(name===undefined)return json(res,content);
      return serveFile(res,name,config.dataDir,{library:true,range:req.headers.range,verifiedBytes:content});
    }
    const assetsRoute=videoMatch('stage/assets')
    if(assetsRoute){
      if(req.method!=='POST')throw fail('没有找到这个入口。',404);
      const [,cid,roomId]=assetsRoute;
      const input=await body(req);
      const room=video.getOwner(cid,roomId);
      currentClassroomArchiveMetadata(room,new URLSearchParams({artifactId:input.artifactId,version:input.version}),roomId);
      requireActiveCourse(cid);
      if(input.action==='capabilities')return json(res,{media:classroomMediaCapabilities()});
      const controller=new AbortController();
      const cancel=()=>controller.abort();
      res.once('close',cancel);
      const signal=controller.signal;
      try{
        if(input.action==='pptx')return json(res,await importClassroomPptx(input.base64,signal));
        if(input.action==='media')return json(res,await generateClassroomMedia({...input,roomId,signal}));
        throw fail('这个课堂编辑操作不受支持。',422);
      }finally{res.off('close',cancel);}
    }
    const progressRoute=videoMatch('stage/project-progress')
    if(progressRoute){
      if(!['GET','POST'].includes(req.method))throw fail('没有找到这个入口。',404);
      const [,cid,roomId]=progressRoute;
      const room=video.getOwner(cid,roomId);
      const identity=url.searchParams;
      if(!/^[a-f0-9]{64}$/.test(identity.get('artifactId')) || !/^[1-9]\d*$/.test(identity.get('version')))
        throw fail('需要指定项目所属的课堂版本。',400);
      const classroom=await readClassroomArtifact(config.dataDir,room,identity,undefined,roomId);
      const input=req.method==='POST'?await body(req,32*1024*1024,'项目学习进度超过 32 MB。'):undefined;
      return json(res,await classroomProjectProgress(classroom,identity.get('artifactId'),Number(identity.get('version')),input));
    }
    const quizRoute=videoMatch('stage/quiz-runtime')
    if(quizRoute){
      if(req.method!=='POST')throw fail('没有找到这个入口。',404);
      const [,cid,roomId]=quizRoute;
      const input=await body(req,1024*1024,'测验进度超过 1 MB。');
      if(!/^[a-f0-9]{64}$/.test(input?.artifactId) || !Number.isSafeInteger(input?.version) || input.version<1)
        throw fail('需要指定测验所属的课堂版本。',400);
      const room=video.getOwner(cid,roomId);
      const identity=new URLSearchParams({artifactId:input.artifactId,version:input.version});
      const classroom=await readClassroomArtifact(config.dataDir,room,identity,undefined,roomId);
      const stageId=classroom.stage?.id??roomId;
      return json(res,{runtime:await classroomQuizRuntime(classroom,input,stageId)});
    }
    const projectRoute=videoMatch('stage/project')
    if(projectRoute){
      if(req.method!=='POST')throw fail('没有找到这个入口。',404);
      const [,cid,roomId]=projectRoute;
      const input=await body(req);
      if(!input || typeof input!=='object' || Array.isArray(input))throw fail('项目请求内容无效。',400);
      const room=video.getOwner(cid,roomId);
      const identity=new URLSearchParams({artifactId:input.artifactId,version:input.version});
      const classroom=await readClassroomArtifact(config.dataDir,room,identity,undefined,roomId);
      const controller=new AbortController();
      const disconnect=()=>controller.abort();
      res.once('close',disconnect);
      const signal=AbortSignal.any([controller.signal,shutdown.signal]);
      try{
        const result=await classroomProjects({classroom,input,signal,response:res,tutor:async request=>{
          requireActiveCourse(cid);
          const connection=currentClassroomConnection();
          classroomDiscussions.set(req,controller);
          return runClassroomProjectTutor({...request,connection,signal,fetchImpl:overrides.classroomFetch});
        }});
        if(!res.headersSent)return json(res,result);
      }catch(error){
        if(!res.headersSent)return json(res,{error:{message:safeError(error),code:error.code,reason:error.code}},error.status||500);
        res.end();
      }finally{classroomDiscussions.delete(req);res.off('close',disconnect);}
      return;
    }
    const videoOperation=videoRoute?.[3]?.match(/^stage\/(discussion|speech|project-discussion|grade)$/)?.[1];
    const classroomModelRoute=videoOperation
    if(classroomModelRoute){
      if(req.method!=='POST')throw fail('没有找到这个入口。',404);
      const [,cid,roomId]=videoRoute;
      const operation=videoOperation;
      const controller=new AbortController();
      const {signal}=controller;
      const disconnect=()=>{if(!res.writableFinished)controller.abort();};
      const active=classroomDiscussions;
      let turn;
      res.once('close',disconnect);
      if(res.destroyed)disconnect();
      try{
        if(signal.aborted)return;
        const input=await body(req);
        if(signal.aborted)return;
        if(!input || typeof input!=='object' || Array.isArray(input))throw fail('课堂内容格式不正确。',422);
        const room=video.getOwner(cid,roomId);
        const identity=new URLSearchParams({artifactId:input.artifactId,version:input.version});
        const classroom=await readClassroomArtifact(config.dataDir,room,identity,undefined,roomId);
        if(signal.aborted)return;
        requireActiveCourse(cid);
        if(operation==='speech'){
          classroomSpeaker(input.text,input.agentId,classroom.agents);
          const previousVoice=classroomVoiceTail;
          const finished=Promise.withResolvers();
          classroomVoiceTail=finished.promise;
          classroomVoices.add(req);
          try{
            await previousVoice;
            signal.throwIfAborted();
            requireActiveCourse(cid);
            const lease=await leasePublishedVoice(video.voicePin(cid,roomId,input.artifactId,input.version),classroom);
            try{
              const audio=await synthesizeDiscussionSpeech(input.text,input.agentId,classroom.agents,lease.model,signal,
                {loadEngine:overrides.classroomTtsEngine});
              requireActiveCourse(cid);
              signal.throwIfAborted();
              return json(res,audio);
            }finally{await lease.release();}
          }finally{
            classroomVoices.delete(req);
            finished.resolve();
          }
        }
        const connection=currentClassroomConnection();
        const bridge=operation==='discussion'
          ? /^([a-f0-9]{32})\.([a-f0-9-]{12,64})$/.exec(req.headers['x-mentory-stage-discussion'])
          : null;
        const published=room.artifact;
        const scope=bridge && JSON.stringify([cid,roomId,classroom.stage?.id,input.sceneId,identity.get('artifactId'),
          identity.get('version'),published?.artifactId,published?.version,connection.revision]);
        const previous=active.get(roomId);
        const assertConnection=()=>{
          requireActiveCourse(cid);
          if(currentClassroomConnection().revision!==connection.revision)
            throw fail('模型连接已更改，请重新开始讨论。',409,'CLASSROOM_CONNECTION_CHANGED');
          if(previous){
            const latest=video.getOwner(cid,roomId).artifact;
            if(latest?.artifactId!==published?.artifactId || latest?.version!==published?.version)
              throw fail('视频课堂已有更新，请打开最新版本。',409);
          }
        };
        if(previous){
          const predecessor=previous.next ?? previous;
          const replaces=req.headers['x-mentory-stage-replaces'];
          if(!bridge || !predecessor.bridge || bridge[1]!==predecessor.bridge[1] ||
              replaces!==predecessor.bridge[2] || bridge[2]===previous.bridge[2] ||
              bridge[2]===replaces || scope!==previous.scope)
            throw fail('课堂正在回答，请等本轮结束。',429,'CLASSROOM_STAGE_MODEL_BUSY');
        }
        turn={bridge,scope,signal};
        if(previous){
          // Only the current waiter may take over when the room owner finishes
          // local cleanup. Keep its ID even if its client has disconnected.
          const waiting=Promise.withResolvers();
          turn.wake=waiting.resolve;
          previous.next?.wake();
          previous.next=turn;
          signal.addEventListener('abort',waiting.resolve,{once:true});
          try{
            await waiting.promise;
          }finally{
            signal.removeEventListener('abort',waiting.resolve);
          }
          if(signal.aborted)return;
          if(active.get(roomId)!==turn){res.end();return;}
          assertConnection();
        }else active.set(roomId,turn);
        if(operation==='discussion')return await streamClassroomDiscussion({input,classroom,connection,signal,response:res,
          fetchImpl:overrides.classroomFetch,assertConnection});
        const value=await runClassroomStageModel({operation,input,
          classroom:operation==='grade'?classroomRenderView(classroom):classroom,connection,signal,fetchImpl:overrides.classroomFetch});
        if(!signal.aborted && !res.destroyed)return json(res,value);
      }catch(error){
        if(!signal.aborted && !res.destroyed)throw error;
      }finally{
        if(turn && active.get(roomId)===turn){
          if(turn.next && !turn.next.signal.aborted)active.set(roomId,turn.next);
          else active.delete(roomId);
          turn.next?.wake();
        }
        res.off('close',disconnect);
      }
    }
    const classroomEditRoute=videoMatch('edit');
    if(classroomEditRoute){
      if(req.method!=='POST')throw fail('没有找到这个入口。',404);
      const [,cid,roomId]=classroomEditRoute;
      const controller=new AbortController();
      const disconnect=()=>controller.abort(classroomFailure('课堂保存已中断，可以重试。','VIDEO_CONFLICT'));
      res.once('close',disconnect);
      try{
        const input=await body(req);
        if(closing || res.destroyed)disconnect();
        // On shutdown stopEdits() aborts and drains the shared save. This
        // request's signal is only for the lifetime of its own waiter.
        const result=await video.edit(cid,roomId,input,{signal:controller.signal,renderCover:classroomCover,
          voiceModel:publishedVoiceModel,leaseVoiceModel:leasePublishedVoice,assertVoiceModel:assertClassroomTtsVersion,
          recordSpeech:(text,agent,model,signal)=>
            recordClassroomSpeech(text,agent,model,signal,{loadEngine:overrides.classroomTtsEngine})});
        emit({type:'state'});
        return json(res,result);
      }finally{
        res.off('close',disconnect);
      }
    }
    const classroomPlaybackRoute=videoMatch('playback')
    if(classroomPlaybackRoute){
      if(req.method!=='POST')throw fail('没有找到这个入口。',404);
      const [,cid,clid]=classroomPlaybackRoute;
      const input=await body(req);
      return json(res,await video.savePlayback(cid,clid,input));
    }
    if(videoRoute){
      const [,cid,vid,resource]=videoRoute;
      if(req.method==='GET' && !resource){
        const detail=video.detail(cid,vid);
        return json(res,{...detail,jobs:detail.jobs.map(job=>({...job,progress:classroomProgress.get(job.id)}))});
      }
      const jobId=resource?.match(/^jobs\/([\w-]+)$/)?.[1];
      if(req.method==='POST' && jobId){
        const input=await body(req);
        const target=['confirm','retry'].includes(input.action) ? await classroomTarget() : undefined;
        const {job,launch}=await video.confirm(cid,vid,jobId,input,target);
        if(launch)launchClassroom(cid,vid,job);
        if(job.status==='cancelled')classroomControllers.get(job.id)?.abort();
        emit({type:'state'});
        return json(res,video.detail(cid,vid).jobs.find(item=>item.id===job.id));
      }
      throw fail('没有找到这个入口。',404);
    }
    if(route==='/api/video-classrooms' && req.method==='GET') {
      const courseId=url.searchParams.get('courseId');
      return json(res,{classrooms:video.list(courseId)});
    }
    if(req.method==='GET'&&route==='/api/events') {
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});res.write(`event: workspace\ndata: ${JSON.stringify({id:workspaceId})}\n\n`);clients.add(res);const keep=setInterval(()=>res.write(': ping\n\n'),20000);req.on('close',()=>{clearInterval(keep);clients.delete(res);});return;
    }
    if(req.method==='GET'&&route==='/api/speech/settings')return json(res,await speech.settings());
    if(req.method==='GET'&&route==='/api/settings/providers'){
      requireModelWorkspace();
      return json(res,{providers,...connectionView(config,store,true)});
    }
    if(req.method==='GET'&&route==='/api/settings/model-usage'){
      const timeZone=url.searchParams.get('timeZone')||undefined;
      if(timeZone)try{new Intl.DateTimeFormat('en',{timeZone});}
      catch{return json(res,{error:'时区无法识别。'},400);}
      return json(res,await modelUsage(store,{timeZone}));
    }
    if(req.method==='GET'&&route==='/api/settings/agent-access')return json(res,agentAccessSettings(store));
    if(req.method==='GET'&&route==='/api/settings/capabilities') {
      if(config.mock || !config.configured)return json(res,{available:false,items:[],teachers:[]});
      if(switching)throw fail('正在应用设置，请稍后重试。',409);
      return json(res,(await runtime()).capabilities.list());
    }
    if(req.method==='GET'&&route==='/api/scheduled-tasks') {
      if(config.mock || !config.configured)return json(res,{available:false,tasks:[]});
      if(switching)throw fail('正在应用设置，请稍后重试。',409);
      const teacherId=url.searchParams.get('teacherId') || undefined;
      if(teacherId)store.getTeacher(teacherId);
      return json(res,await (await runtime()).schedules.list(teacherId));
    }
    if(req.method==='GET'&&route==='/api/settings/classroom-tts')return json(res,await classroomTts.snapshot());
    if(req.method==='POST'&&route==='/api/settings/classroom-tts'){
      const input=await body(req);
      if (classroomVoiceChanging || classroomQueue.length || activeClassrooms)
        throw classroomFailure('请先结束正在准备的视频课堂，再切换语音。','CLASSROOM_TTS_BUSY');
      classroomVoiceChanging=true;
      try { return json(res,await classroomTts.select(input.modelId,input)); }
      finally { classroomVoiceChanging=false; }
    }
    if(req.method==='POST'&&route==='/api/settings/classroom-tts/prepare'){const input=await body(req);return json(res,await classroomTts.prepare(input.modelId,input),202);}
    if(req.method==='POST'&&route==='/api/settings/classroom-tts/cancel'){const input=await body(req);return json(res,await classroomTts.cancel(input.modelId,input));}
    if(req.method==='POST'&&route==='/api/settings/classroom-tts/delete'){const input=await body(req);return json(res,await classroomTts.remove(input.modelId,{...input,isBusy:()=>classroomQueue.length>0||activeClassrooms>0||classroomVoices.size>0}));}
    if(req.method==='POST'&&route==='/api/speech/settings')return json(res,await speech.configure(await body(req)));
    if(req.method==='GET'&&route==='/api/speech/status')return json(res,await speech.status());
    if(req.method==='POST'&&route==='/api/speech/prepare')return json(res,await speech.prepare(await body(req)));
    if(req.method==='POST'&&route==='/api/speech/cancel')return json(res,await speech.cancelPreparation(await body(req)));
    if(req.method==='POST'&&route==='/api/speech/transcribe')return json(res,await speech.transcribe(req,res));
    if(req.method==='GET'&&route==='/api/health')return json(res,{ok:true,appId:appIdentity.id,name:appIdentity.name,version:appIdentity.version,mock:config.mock});
    const summary = url.searchParams.get('summary') === '1';
    if(req.method==='GET'&&route==='/api/state')return json(res,summary ? librarySummary(state()) : state());
    if(req.method==='GET'&&route==='/api/plan'){
      const plan=store.getPlan();
      if(url.searchParams.get('download')==='1'){
        res.setHeader('Content-Disposition','attachment; filename="study-plan.json"');
      }
      return json(res,plan);
    }
    if(req.method==='GET'&&route==='/api/advisor/memory')return json(res,await readAdvisorMemory(store));
    let match;
    if(req.method==='GET'&&(match=route.match(/^\/api\/(?:advisor|courses\/([^/]+))\/memory\/(files?|source)$/))){
      const [,courseId,operation]=match;
      if(operation==='files')return json(res,await listMemoryFiles(store,courseId));
      const expected=url.searchParams.get('workspace');
      if(expected!==null && expected!==workspaceId)throw fail('已切换学习空间，请重新打开资料库。',409,'WORKSPACE_CHANGED');
      const name=url.searchParams.get('name');
      const scope=url.searchParams.get('scope');
      if(operation==='source')return json(res,await readMemorySource(store,courseId,scope,name,url.searchParams.get('source')));
      const bytes=await readMemoryFile(store,courseId,scope,name);
      res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store',
        'Content-Disposition':"inline; filename*=UTF-8''"+encodeURIComponent(name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16)),
        'Content-Length':bytes.length,'Content-Security-Policy':"default-src 'none'; sandbox"});
      return res.end(bytes);
    }
    if((req.method==='GET'||req.method==='PATCH') && (match=route.match(/^\/api\/teachers\/([^/]+)\/model$/))){
      const teacher=store.getTeacher(match[1]);
      if(req.method==='GET')return json(res,await roomModels(teacher));
      const input=await body(req);
      if(switching)throw fail('正在切换模型连接，请稍后重试。',409);
      if(reservations.has(teacher.id))throw fail('这段对话正在保存，请稍后再选择。',409,'TURN_BUSY');
      reservations.add(teacher.id);
      try {
        const {connectionId:id,...selection}=await selectForTurn(teacher,input,input.connectionId,input.modelRevision);
        if(teacher.role==='group'||config.mock)await store.setTeacherModel(teacher.id,id,selection);
        else if(config.configured)await (await runtime()).setTeacherModel(teacher,selection);
        else {
          const roster=await readNativeRoster(store.dataDir);
          if(roster && teacherBinding(roster,teacher).bot)throw fail('请先配置模型连接。',409);
          await store.setTeacherModel(teacher.id,id,selection);
        }
        return json(res,await roomModels(teacher));
      } finally {reservations.delete(teacher.id);}
    }
    if(req.method==='GET'&&(match=route.match(/^\/api\/teachers\/([^/]+)$/))) {
      const detail = view(match[1]);
      for (const message of detail.messages) {
        for (const file of message.attachments??[]) {
          if(archiveDownloadOnly(file))file.archiveDownload=true;
        }
      }
      if(!switching && detail.teacher.role==='group' && (detail.teacher.runtimeRoomId || runtimePromise)){
        detail.groupWork=await runtime().then(engine=>engine.groupWork?.(detail.teacher)).catch(()=>undefined);
      }
      if(!switching && detail.teacher.role!=='group' && (detail.teacher.runtimeBotId || runtimePromise)){
        const cards=await runtime().then(engine=>engine.pendingCards?.(detail.teacher)).catch(()=>undefined);
        Object.assign(detail,cards);
      }
      if (summary && url.searchParams.get('history') === 'links') detail.messages = detail.messages.map(compactBoardHistory);
      return json(res,summary ? librarySummary(detail) : detail);
    }
    if(req.method==='GET'&&(match=route.match(/^\/api\/teachers\/([^/]+)\/messages\/([^/]+)\/board$/))) {
      const saved = await historyFromMessage(store, config.dataDir, match[1], match[2]);
      if (!saved) throw fail('找不到这条消息当时保存的板书。',404);
      return json(res,saved);
    }
    const serveAttachmentOriginal=async(filename,sha256,name,download=false)=>{
      const verifiedFile=await openEvidenceFile(config.dataDir,filename,sha256);
      if(verifiedFile.problem)
        throw fail(name?name+'：'+verifiedFile.problem+'。':verifiedFile.problem,verifiedFile.status,'ORIGINAL_ATTACHMENT_UNAVAILABLE');
      try {
        if(res.destroyed)return;
        await serveFile(res,filename,config.dataDir,{library:true,displayName:name,download,range:req.headers.range,verifiedFile});
      } finally {await verifiedFile.handle.close();}
    };
    const serveDirectory=async file=>{
      const relative=url.searchParams.get('path')||'';
      const value=await directoryEntry(file,relative);
      if(!value.filename)return json(res,value);
      res.setHeader('Content-Disposition','attachment; filename*=UTF-8\'\''+encodeURIComponent(path.basename(value.filename)).replace(/['()*]/g,letter=>'%'+letter.charCodeAt(0).toString(16)));
      return serveAttachmentOriginal(value.filename,value.sha256);
    };
    if(req.method==='GET'&&route==='/api/materials/directory'){
      const {searchParams:params}=url, id=params.get('id'), courseId=params.get('courseId');
      const file=courseId?store.getCourse(courseId).materials.find(item=>item.id===id)??store.getCourseUploadedOriginal(courseId,id):store.getAdvisorMaterial(id);
      return serveDirectory(file);
    }
    if(req.method==='GET'&&(match=route.match(/^\/api\/teachers\/([^/]+)\/messages\/([^/]+)\/attachments\/(\d+)(?:\/(page|page-image))?$/))) {
      const [,teacherId,messageId,index,action]=match;
      const message=store.getMessage(teacherId,messageId);
      const group=store.getTeacher(teacherId).role==='group';
      const file=(group || ['user','student'].includes(message?.role??message?.kind)) && message?.attachments?.[Number(index)];
      if(!file)throw fail('找不到这条原消息的附件。',404);
      const name=file.name||file.originalName||'原附件';
      const filename=materialEvidencePath(config.dataDir,file);
      if(!action && file.directory)return serveDirectory({...file,path:filename});
      if(!action && (group || file.directUpload || file.mime==='application/pdf'))return serveAttachmentOriginal(filename,file.sha256,name,url.searchParams.get('download')==='1');
      // A large ZIP needs only a download link, not a buffered preview. Verify
      // the saved message's exact original on disk before offering that link.
      if(action==='page' && archiveDownloadOnly(file)){
        const {problem,status}=await verifyEvidenceFile(config.dataDir,filename,file.sha256);
        if(problem)throw fail(name+'：'+problem+'。',status,'ORIGINAL_ATTACHMENT_UNAVAILABLE');
        return json(res,{kind:'binary',text:'',sha256:file.sha256,archiveDownload:true});
      }
      const stored={...file,name,path:filename,mime:file.mime??MIME[path.extname(name).toLowerCase()]};
      const {bytes,stat,problem,status}=await readPreviewEvidence(config.dataDir,stored);
      if(problem)throw fail(name+'：'+problem+'。',status,'ORIGINAL_ATTACHMENT_UNAVAILABLE');
      if(stat)stored.verifiedStat=stat;
      const page=Number(url.searchParams.get('page')||1);
      if(action==='page'){
        const originalUrl=`/api/teachers/${encodeURIComponent(teacherId)}/messages/${encodeURIComponent(messageId)}/attachments/${index}`;
        return json(res,await readSavedAttachmentPage(stored,bytes,{url:originalUrl,page,offset:Number(url.searchParams.get('offset')||0)}));
      }
      if(action==='page-image'){
        const png=await savedAttachmentPageImage(stored,bytes,page);
        return serveFile(res,'page.png',config.dataDir,{library:true,verifiedBytes:png});
      }
      return serveFile(res,filename||name,config.dataDir,{library:true,displayName:name,range:req.headers.range,verifiedBytes:bytes});
    }
    if(req.method==='GET'&&(match=route.match(/^\/api\/submissions\/([a-z0-9-]+)\/board$/i))) {
      const saved = await historyFromCapture(config.dataDir, match[1]);
      if (!saved) throw fail('这次提交没有保存完整板书。',404);
      return json(res,saved);
    }
    if(req.method==='PATCH'&&(match=route.match(/^\/api\/teachers\/([^/]+)$/))){
      const teacher=store.getTeacher(match[1]);
      if(!teacher.courseId)throw fail('这个入口用于修改课程老师的称呼。');
      const {name}=await body(req);
      const renamed=await store.renameCourseTeacher(teacher.courseId,teacher.id,{name});
      emit({type:'state'});return json(res,{teacher:renamed});
    }
    if((match=route.match(/^\/api\/courses\/([^/]+)(?:\/(teachers|groups)\/([^/]+))?$/))){
      const [,courseId,collection,id]=match;
      const kind=collection==='teachers'?'teacher':collection==='groups'?'group':'course';
      if(req.method==='PATCH' && kind!=='teacher'){
        const input=await body(req);
        const result=await rosterMutation(req,async()=>{
          if(kind==='course')return {course:await store.renameCourse(courseId,input.name)};
          const scope=rosterChange(store.getSnapshot(),courseId,id,input);
          const departed=scope.group.runtimeRoomId || runtimePromise && !config.mock
            ? await (await runtime()).courseRoster.update(scope) : [];
          return {group:await store.updateCourseGroup(courseId,id,input,departed)};
        });
        emit({type:'state'});
        return json(res,result);
      }
      if(req.method==='DELETE'){
        const {confirmName}=await body(req);
        const result=await rosterMutation(req,async()=>{
          const snapshot=store.getSnapshot();
          const scope=removalSelection(snapshot,kind,courseId,id,confirmName);
          const bound=scope.teachers.some(entry=>entry.runtimeBotId)||scope.groups.some(entry=>entry.runtimeRoomId);
          if(bound&&(!config.configured||config.mock))throw managementError('请先恢复模型连接，以便清理原生会话。',409);
          const native=(bound||runtimePromise&&!config.mock)?
            await (await runtime()).courseRoster.removal(scope,config.dataDir):null;
          const files=kind==='course'?await courseProjectFilePlan(config.dataDir,snapshot,courseId,workspaceId):[];
          const saved=await store.registerCourseRemoval(kind,courseId,id,confirmName,native,files);
          try{
            await finishRosterRemoval(store.getSnapshot().pendingCourseRemovals[saved.key]);
          }finally{emit({type:'state'});}
          return {ok:true,courseId,teacherId:saved.teacherId};
        });
        return json(res,result);
      }
    }
    if(req.method==='GET'&&(match=route.match(/^\/api\/courses\/([^/]+)$/))) {const c=store.getCourse(match[1]);return json(res,{...c,files:c.materials||[],records:store.getLearningRecords(c.id)});}
    if(req.method==='GET'&&(match=route.match(/^\/api\/courses\/([^/]+)\/library-directory$/)))return json(res,await browseDirectory(store,match[1],Object.fromEntries(url.searchParams)));
    if(req.method==='GET'&&route==='/api/advisor/library-directory'){
      const tree=await browseDirectory(store,'advisor',Object.fromEntries(url.searchParams));
      const trash=directoryTrash(store.getAdvisorDirectory(),store.getMaterialTrash());
      return json(res,{...tree,trash});
    }
    if(req.method==='GET'&&(match=route.match(/^\/api\/courses\/([^/]+)\/library$/)))return json(res,await courseLibrary(store,match[1]));
    if(req.method==='GET'&&route==='/api/materials/collection')return json(res,await collectionCatalog(store,url.searchParams.get('courseId'),url.searchParams.get('id')));
    if(req.method==='GET'&&(route==='/api/materials/page'||route==='/api/materials/page-image')){
      const loc={courseId:url.searchParams.get('courseId'),id:url.searchParams.get('id'),page:Number(url.searchParams.get('page')||1),offset:Number(url.searchParams.get('offset')||0)};
      if(route.endsWith('page-image'))return serveFile(res,await pdfPageImage(store,loc),config.dataDir,{library:true});
      return json(res,await readPage(store,loc));
    }
    if(req.method==='GET'&&route==='/api/materials/excerpt')return json(res,await materialExcerpt(store,url.searchParams.get('courseId'),url.searchParams.get('id')));
    if(req.method==='GET'&&route==='/api/upload/batches')return json(res,{batches:store.listMaterialUploadBatches()});
    if(req.method==='GET'&&(match=route.match(/^\/api\/upload\/batches\/([a-f0-9-]+)$/)))
      return json(res,store.getMaterialUploadBatch(match[1]));
    if(req.method==='GET'&&(match=route.match(/^\/api\/runs\/([^/]+)\/retry$/))) {
      const run=store.getRun(match[1]);if(!run)throw fail('运行不存在。',404);
      return json(res,await retryPreview(run));
    }
    if(req.method==='GET'&&(match=route.match(/^\/api\/runs\/([^/]+)$/)))return json(res,studentRunView(store.getRun(match[1])));
    if(req.method==='POST') {
      const uploadType=req.headers['content-type']?.split(';',1)[0].trim().toLowerCase();
      if(route==='/api/upload' && ['application/octet-stream',directoryUploadType].includes(uploadType)){
        const keys=['batchId','itemId','name'];
        if(keys.some(key=>url.searchParams.getAll(key).length!==1 || !url.searchParams.get(key)))throw fail('缺少附件名称或导入清单。');
        const options=Object.fromEntries(keys.map(key=>[key,url.searchParams.get(key)]));
        const controller=new AbortController();
        const abort=()=>controller.abort();
        res.once('close',abort);
        try {
          const value=uploadType===directoryUploadType
            ? await uploadDirectory(store,{...options,streaming:true,directory:true},req,controller.signal)
            : await store.uploadMaterialStream({...options,streaming:true,
              size:req.headers['content-length']===undefined?undefined:Number(req.headers['content-length'])},req,controller.signal);
          emit({type:'state'});
          return json(res,value);
        } finally {res.off('close',abort);}
      }
      if(route==='/api/import'||route==='/api/materials/import-directory')
        throw fail('本机路径导入已停用。请上传文件，或在聊天中请老师按当前权限复制指定路径。',410,'PATH_IMPORT_RETIRED');
      const input=await body(req);
      if((match=route.match(/^\/api\/teachers\/([^/]+)\/secret-requests\/([^/]+)$/)))
        return settleSecretRequest(match[1],match[2],input,res);
      if(switching && (route==='/api/messages'||route.startsWith('/api/settings')||route.endsWith('/handoff')||route.endsWith('/retry')||route.endsWith('/rollover')))throw fail('正在应用设置，请稍后重试。',409);
      if(route==='/api/settings/capabilities') {
        if(config.mock || !config.configured)throw fail('请先配置模型连接。',409);
        const reservation = Symbol();
        reservations.add(reservation);
        try { return json(res,await (await runtime()).capabilities.change(input)); }
        finally { reservations.delete(reservation); }
      }
      if(route==='/api/scheduled-tasks') {
        if(switching)throw fail('正在应用设置，请稍后重试。',409);
        if(config.mock || !config.configured)throw fail('请先配置模型连接。',409);
        store.getTeacher(input.teacherId);
        const schedules=(await runtime()).schedules;
        if(input.action==='delete')return json(res,await schedules.delete(input.teacherId,input.id));
        if(input.action!=='create')throw fail('请选择建立或删除定时任务。');
        if(typeof input.title!=='string'||typeof input.prompt!=='string')
          throw fail('请填写任务名称和任务内容。');
        try { return json(res,await schedules.create(input.teacherId,input),201); }
        catch(error){ if(error.code==='bot/invalid')error.status=400;throw error; }
      }
      if ((match=route.match(/^\/api\/courses\/([^/]+)\/library-directory$/))) {
        const result=await directoryAction(store,match[1],input);emit({type:'state'});return json(res,result);
      }
      if(route==='/api/advisor/library-directory'){
        const result=await directoryAction(store,'advisor',input);emit({type:'state'});return json(res,result);
      }
      if((match=route.match(/^\/api\/courses\/([^/]+)\/groups$/))){
        const {name,teacherIds,clientRequestId}=input;
        const group=await store.createGroup(match[1],{name,teacherIds,operationId:clientRequestId});
        emit({type:'state'});return json(res,{group},201);
      }
      if(route==='/api/courses'){const value=await store.createCourse(input);emit({type:'state'});return json(res,value,201);}
      if((match=route.match(/^\/api\/courses\/([^/]+)\/teachers$/))){
        const {name,description,teachingGuidance,clientRequestId}=input;
        const teacher=await store.addCourseTeacher(match[1],{name,description,teachingGuidance,operationId:clientRequestId});
        emit({type:'state'});return json(res,{teacher},201);
      }
      if((match=route.match(/^\/api\/courses\/([^/]+)\/archive$/))) {
        const result=await store.setCourseArchived(match[1],input?.archived);
        if(!result.archived)scheduledTurns.wake();
        emit({type:'state'});return json(res,result);
      }
      if(route==='/api/messages')return sendMessage(input,res);
      if((match=route.match(/^\/api\/teachers\/([^/]+)\/messages\/([^/]+)\/handoff$/)))
        return sendCourseHandoff(match[1],match[2],input,res);
      if((match=route.match(/^\/api\/boards\/([^/]+)$/))) {
        if(match[1]==='advisor'||store.getTeacher(match[1]).role==='group')throw fail('教学板书保存在授课老师的课堂里。',403);
        if(runningFor(match[1])||reservations.has(match[1]))throw fail('老师正在写板书，请在本轮结束后继续。',409,'TURN_BUSY');
        const board=await store.saveBoard(match[1],input.board,{expectedVersion:input.expectedVersion??input.board?.version,operationId:input.operationId});emit({type:'board',teacherId:match[1],version:board.version});return json(res,{board});
      }
      if((match=route.match(/^\/api\/runs\/([^/]+)\/cancel$/))) {
        const run=store.getRun(match[1]);if(!run)throw fail('运行不存在。',404);
        if(run.status===scheduledPending&&await scheduledTurns.cancel(run.id))emit({type:'run',teacherId:run.teacherId,runId:run.id,status:'cancelled'});
        else controllers.get(run.id)?.abort(new Error('你已停止本轮，已完成的板书和原消息已保留。'));
        return json(res,{ok:true});
      }
      if((match=route.match(/^\/api\/runs\/([^/]+)\/retry$/))) {
        const previous=store.getRun(match[1]);if(!previous)throw fail('运行不存在。',404);
        if(previous.delegation?.kind==='course-handoff')throw fail('接手请求已保存，请回到原对话查看回执。',409);
        if(previous.status===scheduledPending)throw fail('定时任务正在排队，请等候当前对话结束。',409);
        const teacher=store.getTeacher(previous.teacherId);
        requireActiveCourse(teacher.courseId);
        if(teacher.role==='group'){
          if(previous.status==='complete')return json(res,{runId:previous.id,duplicate:true});
          if(!['error','cancelled','interrupted'].includes(previous.status))throw fail('群里正在处理这条消息，请等待本轮结束。',409);
          const latest=store.getMessages(previous.teacherId).findLast(m=>m.role==='user'||['advisor-post',scheduledOrigin].includes(m.source?.kind));
          if(!latest||latest.id!==previous.userMessageId)throw fail('群里已有后续讨论，请在当前对话继续。',409,'GROUP_TURN_SUPERSEDED');
        }
        const known=Object.values(store.getSnapshot().runs).find(r=>r.retryOf===previous.id);
        if(known)return json(res,{runId:known.id,duplicate:true});
        if(previous.status==='complete')return json(res,{runId:previous.id,duplicate:true});
        if(!recoverableLesson(previous))throw fail('本轮正在处理，请等候或停止。',409,'TURN_BUSY');
        const student=studentRetry(previous,teacher);
        if(!input.continuation && (previous.continuation || student && !originalCredential(previous)))
          throw fail('请核对独立续答会发送的内容后确认。',409,'CONFIRM_CONTINUATION');
        if(!input.continuation && !previous.delegation && teacher.role!=='group'){
          const latest=store.getMessages(previous.teacherId).findLast(message=>message.role==='user'||[scheduledOrigin,secretOrigin].includes(message.source?.kind));
          if(latest && latest.id!==previous.userMessageId)throw fail('已有后续课堂，请从原问题选择独立续答。',409,'TURN_SUPERSEDED');
        }
        const key=`retry:${previous.id}`;
        const pending=pendingRequests.get(key);
        if(pending){await pending.prepared;return json(res,{runId:pending.runId,duplicate:true});}
        if(runningFor(previous.teacherId)||reservations.has(previous.teacherId))throw fail('老师正在回复，请先等待或取消。',409);
        const revision=classroomModelRevision(config);
        let modelSelection, continuation, connectionConsent;
        if(input.continuation){
          if(!student)throw fail('只有失败的学生私聊问题可以独立续答。',409,'CONTINUATION_UNAVAILABLE');
          const {connectionId:expectedConnection,modelRevision:expectedRevision,modelSelection:expectedModel}=input.continuation;
          if(!expectedConnection||!expectedRevision||!expectedModel?.model)
            throw fail('请重新核对续答的目标模型和发送范围。',409,'CONFIRM_CONTINUATION');
          modelSelection=await selectForTurn(teacher,expectedModel,expectedConnection,expectedRevision);
          continuation={connectionId:expectedConnection,modelRevision:expectedRevision,historical:student.historical,sourceMessageId:student.message.id};
        }else{
          connectionConsent=requireConnectionConsent(input);
          if(!originalCredential(previous))throw fail('这轮的原连接凭据无法核对。请切回原连接，或在当前对话另发一轮。',409,'MODEL_CONNECTION_CHANGED');
          modelSelection=await resumeSelection(teacher,previous.modelSelection);
        }
        const joined=pendingRequests.get(key);
        if(joined){await joined.prepared;return json(res,{runId:joined.runId,duplicate:true});}
        const committed=Object.values(store.getSnapshot().runs).find(run=>run.retryOf===previous.id);
        if(committed)return json(res,{runId:committed.id,duplicate:true});
        if(switching || runningFor(previous.teacherId) || reservations.has(previous.teacherId))
          throw fail('老师正在回复或切换连接，请稍后再试。',409,'TURN_BUSY');
        checkModelSettings(modelSelection.connectionId,revision);
        const submission=previous.submission??student?.message.submission;
        const supportsImages=modelCatalog(config).find(entry=>entry.id===modelSelection.model)?.supportsImages===true;
        let run={...previous,...turnTarget(modelSelection),supportsImages,submission,...(continuation?{continuation}:{}),id:randomUUID(),assistantMessageId:randomUUID(),
          status:previous.submissionDraft&&!submission?'capturing':'queued',retryOf:previous.id,createdAt:new Date().toISOString(),error:null};
        for(const field of ['reusedConsultations','usage','evidence','startedAt','finishedAt','errorCode','inference','continuationSessionId','videoProposal'])delete run[field];
        if(continuation){delete run.deliveries;delete run.widgetTargets;}
        reservations.add(previous.teacherId);
        let persisted=false;
        const prepare=async()=>{
          let verifiedImages, recoveredSubmission;
          const verifyRetryEvidence=async (message,submission)=>{
            const checked=await frozenImages(config.dataDir,message,submission,{retain:true});
            if(checked.blocked)throw fail(checked.blocked,422,'RETRY_EVIDENCE_UNAVAILABLE');
            return checked.images;
          };
          if(continuation){
            const checked=await continuationPreview(previous,teacher,student,{retain:true});
            const {preview}=checked;
            if(preview.modelSelection.model!==modelSelection.model || preview.modelSelection.effort!==modelSelection.effort)
              throw fail('输入框的模型选择刚刚更新，请重新核对续答范围。',409,'MODEL_SETTINGS_CHANGED');
            if(preview.blocked)throw fail(preview.blocked,422,checked.evidenceUnavailable?'CONTINUATION_EVIDENCE_UNAVAILABLE':'CONTINUATION_UNAVAILABLE');
            run={...run,submission:checked.submission,status:'queued',failurePhase:null};
            verifiedImages=checked.images;
          }else if(supportsImages && !config.mock){
            const message=store.getMessage(previous.teacherId,previous.userMessageId);
            verifiedImages=await verifyRetryEvidence(message??{},submission);
          }
          const needsCapture=!continuation&&!run.submission?.imagePath&&!run.submission?.imageUrl&&
            (run.submissionDraft||run.failurePhase==='capture'||storedBoardReferences(student?.message??{}).length);
          if(teacher.role==='tutor'&&!run.delegation&&![scheduledOrigin,secretOrigin].includes(run.origin)&&needsCapture){
            if(!run.submissionDraft)throw fail('原轮次未保存可恢复的黑板画面，请保留原消息并重新提交当前黑板。',409,'SUBMISSION_UNAVAILABLE');
            const controller=new AbortController();controllers.set(run.id,controller);
            const prepared=await snapshots.prepareCapture?.(run.submissionDraft,{signal:controller.signal});
            try {
              const submission=await snapshots.capture(run.submissionDraft,{id:run.id,prepared});
              if(verifiedImages)verifiedImages.unshift(...await verifyRetryEvidence({},submission));
              controller.signal.throwIfAborted();
              recoveredSubmission=submission;
              run={...run,submission,submissionId:submission.id,status:'queued',failurePhase:null};
            } finally {await prepared?.close();}
          }
          await store.saveRun(run);
          persisted=true;
          if(recoveredSubmission)await store.updateMessage(run.teacherId,run.userMessageId,{submission:recoveredSubmission});
          if(connectionConsent)await confirmConnectionConsent(connectionConsent);
          json(res,{runId:run.id});void launchTurn(run,verifiedImages);
        };
        const job=prepare();preparations.add(job);pendingRequests.set(key,{runId:run.id,prepared:job});
        try{await job;return;}catch(error){
          const controller=controllers.get(run.id);
          controllers.delete(run.id);
          if(!persisted && controller && error.code!=='RETRY_EVIDENCE_UNAVAILABLE'){
            await store.saveRun(run);
            persisted=true;
          }
          if(persisted){
            const status=controller?.signal.aborted?'cancelled':'error';
            const classified=classifyError(error,{cancelled:Boolean(controller?.signal.aborted),closing});
            const code=classified==='UNKNOWN'?'CAPTURE_FAILED':classified;
            await store.updateRun(run.id,{status,error:safeError(error),errorCode:code,studentError:studentError(code,safeError(error)),failurePhase:'capture',finishedAt:new Date().toISOString()});
            error.code??=code;
            emit({type:'run',teacherId:run.teacherId,runId:run.id,status});
          }
          throw error;
        }finally{preparations.delete(job);reservations.delete(previous.teacherId);pendingRequests.delete(key);}
      }
      if((match=route.match(/^\/api\/teachers\/([^/]+)\/rollover$/))) {
        if(runningFor(match[1])||reservations.has(match[1]))throw fail('请先等待当前回复结束。',409);
        const teacher=store.getTeacher(match[1]);if(teacher.role==='group')throw fail('群聊按成员各自接续会话。');
        const connectionConsent=requireConnectionConsent(input);
        reservations.add(teacher.id);
        try{
          const modelSelection=await selectForTurn(teacher,input.modelSelection,input.connectionId,input.modelRevision);
          await confirmConnectionConsent(connectionConsent);
          const engine=await runtime();
          requireActiveCourse(teacher.courseId);
          const result=await engine.rollover(teacher,{summary:input.summary,modelSelection});
          if(result?.sessionId)await store.setSession(teacher.id,result);
          emit({type:'state'});return json(res,{ok:true,...result});
        }finally{reservations.delete(teacher.id);}
      }
      if(route==='/api/upload/batches'){
        const batch=await store.beginMaterialUpload(input);
        return json(res,store.getMaterialUploadBatch(batch.id),201);
      }
      if(route==='/api/upload'){const value=await store.uploadMaterial(input);emit({type:'state'});return json(res,value);}
      if(route==='/api/materials/annotate'){const note=await saveAnnotation(store,input);emit({type:'state'});return json(res,note);}
      if(route==='/api/materials/verify-directory')return json(res,await verifyCollection(store,input.courseId,input.id));
      if(route==='/api/materials/manage'){const value=await manageMaterial(store,input);emit({type:'state'});return json(res,value);}
      if(route==='/api/scan'){const value=await store.scanMaterials(input);emit({type:'state'});return json(res,value);}
      if(route==='/api/materials/route'){
        const controller=new AbortController();
        const abort=()=>controller.abort();
        res.once('close',abort);
        try {
          const value=await store.routeMaterial(input,{signal:controller.signal});
          emit({type:'state'});
          return json(res,value);
        } finally {res.off('close',abort);}
      }
      if(route==='/api/course-progress'){const result=await store.updateCourseProgress(input);emit({type:'state'});return json(res,result);}
      if(route==='/api/preferences'){const result=await store.updatePreferences(input);emit({type:'state'});return json(res,result);}
      if(route==='/api/plan/task'){const result=await store.updatePlanTask(input);emit({type:'state'});return json(res,result);}
      if(route==='/api/plan'){
        if(Array.isArray(input.items) && input.items.some(item=>item?.showcaseOnly===true) &&
           (!store.getWorkspace().showcase || activeJobs.size || reservations.size))
          throw fail('请在没有进行中对话的展厅空间写入展示安排。',409,'SHOWCASE_VIEW_ONLY');
        const result=await store.updatePlan(input);emit({type:'state'});
        return json(res,result);
      }
      if(route==='/api/settings/agent-access') {
        const mode = validateAgentAccess(input.mode);
        const current = agentAccessSettings(store);
        if (input.previousMode !== current.mode) throw fail('本机工具权限已在另一处修改，请重新打开设置。',409);
        if (mode === current.mode) return json(res,current);
        if (store.getState().running.length || reservations.size || activeJobs.size) throw fail('请先结束正在进行的回复，再修改本机工具权限。',409);
        switching = true;
        try {
          await stopRuntime();
          await store.updateConfig({agentAccess:mode});
          emit({type:'state'});
          return json(res,agentAccessSettings(store));
        } finally { switching = false; void wakeSchedules().catch(scheduleError); }
      }
      if(route==='/api/settings') {
        requireModelWorkspace();
        if(input.activate===false){
          const result=await saveConnection(config,store,input);
          return json(res,{...result,agentAccess:agentAccessSettings(store)});
        }
        if(store.getState().running.length||reservations.size||activeJobs.size||classroomDiscussions.size)throw fail('请先结束正在进行的回复，再修改连接。',409);
        switching=true;
        try {
          const result=await saveConnection(config,store,input);
          await stopRuntime();
          emit({type:'state'});return json(res,{...result,agentAccess:agentAccessSettings(store)});
        } finally { switching=false; void wakeSchedules().catch(scheduleError); }
      }
      if(route==='/api/settings/test') {
        requireModelWorkspace();
        const controller=new AbortController();
        const abort=()=>controller.abort();
        res.once('close',abort);
        try {return json(res,await discoverModels(config,input,controller.signal));}
        finally {res.off('close',abort);}
      }
    }
    if(req.method==='GET'&&route.startsWith('/files/')) {
      const relative=route.slice(7);
      const file = await libraryFileInfo(store,relative);
      if(!file)throw fail('文件不存在。',404);
      const filename=file.filename??path.join(config.dataDir,relative);
      const capture=/^submissions\/([a-z0-9-]+)\.png$/i.exec(relative);
      const submission=capture && store.getRun(capture[1])?.submission;
      let verifiedBytes;
      if(submission?.id===capture?.[1] && submission?.imageSha256){
        const {bytes,problem,status}=await readEvidenceBytes(config.dataDir,filename,submission.imageSha256);
        if(problem)throw fail('原板书截图：'+problem+'。',status,'ORIGINAL_SCREENSHOT_UNAVAILABLE');
        verifiedBytes=bytes;
      }
      return serveFile(res,filename,config.dataDir,{library:true,displayName:file.name,download:file.download,range:req.headers.range,verifiedBytes});
    }
    if(req.method==='GET'&&Object.hasOwn(openMaicAssets,route)) {
      const [directory,filename] = openMaicAssets[route];
      const root = path.resolve(config.root,directory);
      return serveFile(res,path.join(root,filename),root,{cors:true});
    }
    if(req.method==='GET'&&(match=route.match(/^\/vendor\/deep-view\/(react|core)\/([a-z-]+\.js)$/))) {
      const root=path.join(packageDirectory('deep-view'),'src',match[1]);
      return serveFile(res,path.join(root,match[2]),root);
    }
    if(req.method==='GET'&&['/vendor/jsxgraph/jsxgraphcore.js','/vendor/jsxgraph/jsxgraph.css'].includes(route)) {
      const dist=path.resolve(path.dirname(require.resolve('jsxgraph')),'..','distrib');
      return serveFile(res,path.join(dist,path.basename(route)),dist,{cors:true});
    }
    if(req.method==='GET'&&/^\/vendor\/openmaic-standalone\/fonts\/KaTeX_[\w-]+\.woff2$/.test(route)){
      const root=path.join(config.root,'public/vendor/openmaic-standalone/fonts');
      return serveFile(res,path.join(root,path.basename(route)),root,{cors:true});
    }
    if(req.method==='GET'&&route===widgetMathPath){
      const script=await widgetMathScript();
      res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8','X-Content-Type-Options':'nosniff'});
      return res.end(script);
    }
    if(req.method==='GET'&&route.startsWith('/vendor/katex/'))return serveFile(res,path.join(assetPackage('katex'),'dist',route.slice(14)),path.join(assetPackage('katex'),'dist'));
    // Older saved widgets still reference the original vendor route.
    if(req.method==='GET'&&(match=/^\/vendor\/mentory\/(markdown\.js|text-utils\.js|teaching-visuals\.js|graph-widget\.(?:js|css))$/.exec(route)))
      return serveFile(res,path.join(config.root,'public',match[1]),path.join(config.root,'public'),{cors:true});
    if(req.method==='GET'&&route.startsWith('/vendor/markdown-it/'))return serveFile(res,path.join(assetPackage('markdown-it'),'dist',route.slice('/vendor/markdown-it/'.length)),path.join(assetPackage('markdown-it'),'dist'));
    if(req.method==='GET'&&route.startsWith('/vendor/highlight/'))return serveFile(res,path.join(assetPackage('@highlightjs/cdn-assets'),route.slice('/vendor/highlight/'.length)),path.join(assetPackage('@highlightjs/cdn-assets')));
    if(req.method==='GET'&&route.startsWith('/vendor/interactive/katex@0.16.38/dist/'))return serveFile(res,path.join(assetPackage('katex'),'dist',route.slice('/vendor/interactive/katex@0.16.38/dist/'.length)),path.join(assetPackage('katex'),'dist'));
    if(req.method==='GET'&&!route.startsWith('/api/'))return serveFile(res,path.join(config.root,'public',route==='/'?'index.html':route),path.join(config.root,'public'));
    throw fail('没有找到这个入口。',404);
  }
  const handleRequest=(req,res)=>void handle(req,res).catch(error=>{
    if(res.headersSent){res.end();return;}json(res,{error:safeError(error),code:error.code,board:error.board,runId:error.runId,activeRunId:error.activeRunId,startedAt:error.startedAt,retryAfterMs:error.retryAfterMs},error.status||500);
  }).finally(()=>activeWrites.delete(req));
  const server=httpServer || http.createServer({requestTimeout:0},handleRequest);
  let closePromise;
  const close=()=>closePromise||=(async()=>{
    closing=true;
    shutdown.abort();
    // server.close() waits for active uploads, even if the peer stops sending.
    for(const req of activeWrites)if(!req.complete)req.destroy();
    const edits=video.stopEdits();
    const exports=[...activeClassroomExports.values()];
    for(const controller of activeClassroomExports.keys())controller.abort();
    try{
      await scheduledTurns.close();
      const queued=classroomQueue.splice(0);
      queuedClassroomJobs.clear();
      for(const controller of classroomControllers.values())controller.abort();
      await Promise.allSettled(queued.map(({job})=>store.finishClassroomJob(job.id,'interrupted','CLASSROOM_INTERRUPTED')));
      for(const c of controllers.values())c.abort(new Error('服务正在关闭，本轮可重试。'));
      for(const res of clients)res.end();
      const stopped=new Promise(resolve=>server.close(resolve));
      await Promise.allSettled([...preparations,...exports,edits]);
      while (activeJobs.size) await Promise.allSettled([...activeJobs]);
      await classroomTts.close();await speech.close();await snapshots?.close?.();if(runtimePromise)await(await runtimePromise).close?.();
      await store.flush();await stopped;
    }finally{await dataLock.close();}
  })();
  return {server,handleRequest,store,config,emit,close,async listen(){
    if(!server.listening){
      changingRoster=true;
      try{
        for(const plan of Object.values(store.getSnapshot().pendingCourseRemovals??{})){
          try{await finishRosterRemoval(plan);}
          catch(error){console.warn('课程清理尚未完成：'+safeError(error));}
        }
      }finally{changingRoster=false;}
    }
    if(!server.listening)await new Promise((resolve,reject)=>{
      server.once('error',reject);
      server.listen(config.port,config.host,()=>{server.off('error',reject);resolve();});
    });
    config.port=server.address().port;
    const baseUrl=`http://${config.host}:${config.port}`;
    snapshots??=new SnapshotService({root:config.root,dataDir:config.dataDir,baseUrl});
    void wakeSchedules().catch(scheduleError);
    return baseUrl;
  }};
  }catch(error){await dataLock.close();throw error;}
}
