import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,open,readFile,rm,writeFile} from 'node:fs/promises';
import http from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {classroomRate} from '../server/classroom-budget.mjs';
import {versionClassroomTts} from '../server/classroom-tts.mjs';
import {classroomModelRevision} from '../server/connections.mjs';
import {initializeInputs,recoveryApp,submitVideoProposal,videoExecution} from './fixtures/classroom-recovery.mjs';
import {stageDraft} from './fixtures/classroom-native.mjs';
import {waitFor,wireFixture} from './fixtures/tutor-wire.mjs';

const options={standalone:true,host:'127.0.0.1',port:0,previousPort:0,mock:false,model:'deepseek-flash'};
const endpoint=(cid,vid)=>'/api/courses/'+encodeURIComponent(cid)+'/videos/'+vid;
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const operation=(action,extra={})=>({action,operationId:randomUUID(),...extra});
const archiveQuery=artifact=>new URLSearchParams({artifactId:artifact.artifactId,version:artifact.version});

async function request(base,workspaceId,url,input) {
  const response=await fetch(base+url,{method:input===undefined?'GET':'POST',
    headers:{'content-type':'application/json','x-mentory-workspace':workspaceId},
    body:input===undefined?undefined:JSON.stringify(input)});
  return {status:response.status,value:await response.json()};
}

async function fixture(t,controls={}) {
  const root=await mkdtemp(path.join(tmpdir(),'mentory-independent-jobs-'));
  await initializeInputs(root);
  let runtime,base;
  async function start(settings={}){
    runtime=await recoveryApp(root,{...options,...settings});
    base=await runtime.app.listen();
  }
  async function stop(){
    await runtime?.app.close();
    runtime=null;
  }
  t.after(async()=>{await stop();await rm(root,{recursive:true,force:true});});
  await start(controls);
  const {course}=await runtime.app.store.createCourse({name:'观测日志'});
  const workspaceId=runtime.app.store.getWorkspace().id;
  const route=vid=>endpoint(course.id,vid);
  const call=(url,input)=>request(base,workspaceId,url,input);
  async function ok(url,input) {
    const result=await call(url,input);
    assert.ok(result.status<300,JSON.stringify(result));
    return result.value;
  }
  async function proposal(title,args={}) {
    const {app}=runtime;
    const {config,store}=app;
    const model=await versionClassroomTts(await config.classroomTtsModels.pin());
    const target={connectionRevision:classroomModelRevision(config),baseUrl:config.baseUrl,model:config.model,
      rate:classroomRate(config.model,config.baseUrl),ttsModelId:model.spec.id,ttsVersion:model.version,
      ...(controls.nativeClassroomGeneration && {nativeGeneration:true})};
    const run={id:randomUUID(),requestId:randomUUID(),teacherId:course.teacherId,userMessageId:randomUUID(),
      assistantMessageId:randomUUID(),status:'running'};
    await store.saveTurnWithMessage(run,{id:run.userMessageId,role:'user',text:'请准备一段'+title+'视频课堂。'});
    const {classroomId}=await store.videoClassrooms.propose(run,{
      title,goal:'对照观测条件与实际读数',outline:['说明样本','读取数据','分析误差','回顾步骤'],...args,
    },undefined,target);
    assert.equal(store.videoClassrooms.teacherJobs(course.teacherId).some(job=>job.classroomId===classroomId && job.proposalMessageId===run.assistantMessageId),false);
    const duplicate=await ok('/api/messages',{teacherId:run.teacherId,requestId:run.requestId,text:'重复请求'});
    assert.equal(duplicate.runId,run.id);
    assert.equal(duplicate.duplicate,true);
    assert.equal(Object.hasOwn(duplicate.run,'videoProposal'),false);
    const reply={id:run.assistantMessageId,role:'assistant',text:'视频计划已经准备好，请确认。'};
    await store.settlePrivateTurn(run,reply,{status:'complete'},new AbortController().signal);
    return store.videoClassrooms.teacherJobs(course.teacherId).find(job=>job.proposalMessageId===reply.id);
  }
  const jobUrl=job=>route(job.classroomId)+'/jobs/'+job.id;
  const act=(job,action,extra)=>call(jobUrl(job),operation(action,extra));
  const getJob=job=>runtime.app.store.videoClassrooms.getJob(course.id,job.classroomId,job.id);
  const status=(job,expected)=>waitFor(()=>{
    const saved=getJob(job);
    if(saved.status==='failed' && expected!=='failed')assert.fail(saved.failureCode+' '+saved.failureMessage);
    return saved.status===expected && saved;
  },expected);
  const work=job=>runtime.app.store.getSnapshot().videoClassrooms.work?.[getJob(job).workId];
  return {root,course,workspaceId,route,call,ok,proposal,jobUrl,act,getJob,status,work,start,stop,get runtime(){return runtime;}};
}

test('课程视频按首次成功发布排列，逆序提案、编辑、播放和重试都保留首发顺序', {timeout:40000},async t=>{
  let fail=false;
  const hooks={onModel:phase=>{
    if(fail && phase==='actions-1')throw Error('合成模型连接断开');
  }};
  const f=await fixture(t,hooks);
  t.mock.timers.enable({apis:['Date'],now:new Date('2026-09-01T08:00:00.000Z')});
  const later=()=>t.mock.timers.tick(1000);
  const list=async()=>(await f.ok('/api/video-classrooms?courseId='+encodeURIComponent(f.course.id))).classrooms;
  const at=url=>f.ok(url).then(detail=>detail.room.firstPublishedAt);
  const publish=async job=>{
    assert.equal((await f.act(job,'confirm')).status,200);
    return f.status(job,'published');
  };
  const a=await f.proposal('甲先提案');
  later();
  const b=await f.proposal('乙后提案');
  const aUrl=f.route(a.classroomId),bUrl=f.route(b.classroomId);
  assert.ok(a.createdAt<b.createdAt);
  assert.deepEqual(await list(),[]);
  assert.equal(await at(aUrl),null);

  later();
  const bFirst=await publish(b);
  assert.deepEqual((await list()).map(item=>item.classroomId),[b.classroomId]);
  later();
  const aFirst=await publish(a);
  const expected=[[a.classroomId,aFirst.finishedAt],[b.classroomId,bFirst.finishedAt]];
  const checkOrder=async()=>assert.deepEqual((await list()).map(item=>[item.classroomId,item.firstPublishedAt]),expected);
  await checkOrder();
  assert.ok(aFirst.finishedAt>bFirst.finishedAt);
  assert.equal(await at(aUrl),aFirst.finishedAt);

  later();
  const artifact=(await f.ok(aUrl)).classroom;
  const nativeDraft=stageDraft(await f.ok(artifact.artifactUrl));
  nativeDraft.scenes[0].title='新标题';
  const saved=await f.ok(aUrl+'/edit',{
    expectedVersion:artifact.version,expectedArtifactId:artifact.artifactId,operationId:randomUUID(),
    nativeDraft,
  });
  assert.equal(saved.classroom.version,2);
  await checkOrder();
  later();
  await f.ok(aUrl+'/playback',{roomId:a.classroomId,artifactId:saved.classroom.artifactId,version:2,page:0,turn:0,time:.04});
  await checkOrder();

  later();
  const revision=await f.proposal('乙视频修订版',{classroomId:b.classroomId});
  fail=true;
  assert.equal((await f.act(revision,'confirm')).status,200);
  await f.status(revision,'failed');
  await checkOrder();
  later();
  fail=false;
  const retry=(await f.act(revision,'retry')).value;
  await f.status(retry,'published');
  assert.equal((await f.ok(bUrl)).classroom.version,2);
  await checkOrder();
  const {store}=f.runtime.app;
  assert.equal(store.getSnapshot().videoClassrooms.rooms[b.classroomId].firstPublishedAt,bFirst.finishedAt);

  // Simulate an existing room whose first publication is recorded only in
  // its archived version and successful job. Do not use its current version.
  await store.mutate(draft=>{delete draft.videoClassrooms.rooms[b.classroomId].firstPublishedAt;});
  await f.stop();
  await f.start(hooks);
  await checkOrder();
  await f.runtime.app.store.mutate(draft=>{
    const rooms=draft.videoClassrooms.rooms;
    rooms[b.classroomId].firstPublishedAt=aFirst.finishedAt;
    draft.videoClassrooms.rooms={[b.classroomId]:rooms[b.classroomId],[a.classroomId]:rooms[a.classroomId]};
  });
  assert.deepEqual((await list()).map(item=>item.classroomId),[a.classroomId,b.classroomId].sort());
});

test('独立视频对并发确认幂等，断线续跑后发布', {timeout:40000},async t=>{
  let disconnections=0;
  const peer=http.createServer(request=>{disconnections++;request.socket.destroy();});
  await new Promise(resolve=>peer.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>peer.close(resolve)));
  let fault=true;
  const f=await fixture(t,{onModel:async phase=>{
    if(phase==='actions-1' && fault){
      fault=false;
      await fetch('http://127.0.0.1:'+peer.address().port,{method:'POST',body:'synthetic request'});
    }
  }});
  const job=await f.proposal('断线续跑');
  assert.equal(job.status,'pending');
  assert.equal((await f.call('/api/state')).value.lessonStage,undefined);
  assert.equal((await f.call('/api/courses/'+encodeURIComponent(f.course.id)+'/lessons')).status,404);
  assert.equal(f.getJob(job).status,'pending');
  const pair=await Promise.all([f.act(job,'confirm'),f.act(job,'confirm')]);
  assert.deepEqual(pair.map(result=>result.status),[200,200]);
  assert.deepEqual(pair.map(result=>result.value.id),[job.id,job.id]);
  const failed=await f.status(job,'failed');
  assert.equal(failed.failureCode,'CLASSROOM_BUDGET_UNKNOWN');
  assert.equal(disconnections,1);
  assert.equal(failed.billing.calls['actions-1'].state,'unknown');
  assert.equal(Object.hasOwn(failed.billing.calls['actions-1'],'amount'),false);
  assert.deepEqual(f.runtime.cloud,['outline','cast','content-1','actions-1']);
  assert.ok(f.work(job).stages['content-1']);
  assert.equal((await f.ok(f.route(job.classroomId))).classroom,null);

  const retry=(await f.act(job,'retry')).value;
  assert.equal(retry.retryOf,job.id);
  await f.status(retry,'published');
  assert.equal(f.runtime.cloud.filter(phase=>phase==='outline').length,1);
  assert.equal(f.runtime.cloud.filter(phase=>phase==='content-1').length,1);
  assert.equal(f.runtime.cloud.filter(phase=>phase==='actions-1').length,2);
  const detail=await f.ok(f.route(job.classroomId));
  const manifest=await f.ok(detail.classroom.artifactUrl);
  assert.equal(detail.classroom.version,1);
  assert.equal(manifest.classroomId,job.classroomId);
  assert.equal(Object.hasOwn(manifest,'lessonId'),false);
  assert.equal(JSON.stringify(f.runtime.app.store.getSnapshot()).includes('"lessonId":'),false);

  const other=(await f.runtime.app.store.createCourse({name:'另一门观察课'})).course;
  assert.equal((await f.call(endpoint(other.id,job.classroomId))).status,404);
  assert.equal((await f.call(detail.classroom.artifactUrl.replace(encodeURIComponent(f.course.id),encodeURIComponent(other.id)))).status,404);
});

test('模型可自行选择一页或九页，发布按实际场景生成检查点',async t=>{
  for(const count of [1,9]){
    const f=await fixture(t,{sceneCount:count,nativeClassroomGeneration:true});
    const job=await f.proposal('由模型安排场景',{outline:['这份提纲仅作参考']});
    assert.equal((await f.act(job,'confirm')).status,200);
    await f.status(job,'published');
    const detail=await f.ok(f.route(job.classroomId));
    const manifest=await f.ok(detail.classroom.artifactUrl);
    assert.equal(manifest.formatVersion,4);
    assert.equal(manifest.scenes.length,count);
    assert.equal(f.runtime.cloud.length,2+count*2);
    assert.ok(f.runtime.cloud.includes('cast'));
    assert.ok(f.runtime.cloud.includes('actions-'+count));
    await f.stop();
  }
});

test('完整课堂正文可发布，未提供的用量单独标记',async t=>{
  const f=await fixture(t,{omitUsage:true});
  const job=await f.proposal('用量未知的完整课堂');
  assert.equal((await f.act(job,'confirm')).status,200);
  const published=await f.status(job,'published');
  assert.equal(f.runtime.cloud.length,10);
  assert.equal(Object.values(published.billing.calls).every(call=>call.state==='unknown'),true);
  const detail=await f.ok(f.route(job.classroomId));
  assert.equal(detail.jobs.find(item=>item.id===job.id).usageUnknown,true);
  assert.equal((await f.ok(detail.classroom.artifactUrl)).scenes.length,4);
});

test('独立视频生成进程硬退出后保留旧版停点、未明预算与检查点', {timeout:45000},async t=>{
  const f=await fixture(t);
  const original=await f.proposal('原视频');
  assert.equal((await f.act(original,'confirm')).status,200);
  await f.status(original,'published');
  const vid=original.classroomId, url=f.route(vid);
  const first=(await f.ok(url)).classroom;
  const firstManifest=await f.ok(first.artifactUrl);
  assert.equal(first.version,1);
  const playback={roomId:vid,artifactId:first.artifactId,version:first.version,page:0,turn:0,time:.04};
  await f.ok(url+'/playback',playback);
  const saved=(await f.ok(url)).room.playback;

  const {app}=f.runtime;
  const firstArtifact=app.store.videoClassrooms.getOwner(f.course.id,vid).artifact;
  const originalPath=path.join(f.course.workDir,firstArtifact.artifactPath);
  const originalHash=digest(await readFile(originalPath));
  const next=await f.proposal('更新视频',{classroomId:vid});
  await f.stop();

  const childCode=`
    import {recoveryApp} from './tests/fixtures/classroom-recovery.mjs';
    const fault=phase=>{
      if(phase!=='actions-1')return;
      console.log('MODEL_IN_FLIGHT');
      return new Promise(()=>{});
    };
    const {app}=await recoveryApp(process.argv[1],{...JSON.parse(process.argv[2]),onModel:fault});
    console.log(await app.listen());
  `;
  const logfile=path.join(f.root,'child.log');
  const logfileHandle=await open(logfile,'w');
  const child=spawn(process.execPath,['--input-type=module','-e',childCode,f.root,JSON.stringify(options)],
    {stdio:['ignore',logfileHandle.fd,logfileHandle.fd]});
  const closed=once(child,'close');
  void closed.catch(()=>{});
  t.after(async()=>{
    if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL');
    await closed.catch(()=>{});
  });
  await logfileHandle.close();
  const log=()=>readFile(logfile,'utf8');
  const childReady=async(check,label)=>Promise.race([
    closed.then(async()=>assert.fail(await log())),waitFor(async()=>check(await log()),label),
  ]);
  const childUrl=await childReady(output=>/^http:\/\/127\.0\.0\.1:\d+$/m.exec(output)?.[0],'crash child listener');
  const confirmed=await request(childUrl,f.workspaceId,f.jobUrl(next),operation('confirm'));
  assert.equal(confirmed.status,200,JSON.stringify(confirmed));
  await childReady(output=>output.includes('MODEL_IN_FLIGHT'),'model send in progress');
  const stateFile=path.join(f.root,'data','state.json');
  const busy=(JSON.parse(await readFile(stateFile,'utf8'))).videoClassrooms;
  const inFlight=busy.jobs[next.id];
  assert.equal(inFlight.status,'running');
  assert.equal(inFlight.billing.calls['actions-1'].state,'reserved');
  assert.ok(busy.work[inFlight.workId].stages['content-1']);
  await assert.rejects(recoveryApp(f.root,options),{code:'DATA_DIR_IN_USE'});
  child.kill('SIGKILL');
  assert.deepEqual(await closed,[null,'SIGKILL']);
  assert.equal(digest(await readFile(originalPath)),originalHash);

  await f.start();
  assert.equal(f.getJob(next).status,'interrupted');
  assert.equal(f.getJob(next).billing.calls['actions-1'].state,'unknown');
  assert.equal(Object.hasOwn(inFlight.billing.calls['actions-1'],'amount'),false);
  assert.equal(Object.hasOwn(f.getJob(next).billing.calls['actions-1'],'amount'),false);
  assert.ok(f.work(next).stages['content-1']);
  assert.deepEqual((await f.ok(url)).room.playback,saved);
  assert.deepEqual(await f.ok(first.artifactUrl),firstManifest);
  const retry=(await f.act(next,'retry')).value;
  assert.equal(retry.retryOf,next.id);
  await f.status(retry,'published');
  assert.deepEqual(f.runtime.cloud.slice(0,2),['actions-1','content-2']);
  assert.ok(!f.runtime.cloud.includes('outline'));
  assert.ok(!f.runtime.cloud.includes('content-1'));
  const latest=await f.ok(url);
  assert.equal(latest.classroom.version,2);
  assert.equal(latest.room.playback,null);
  assert.deepEqual(latest.room.versions[0].playback,saved);
  assert.deepEqual(await f.ok(first.artifactUrl),firstManifest);
  assert.equal(digest(await readFile(originalPath)),originalHash);
  assert.equal((await f.call(url+'/playback',playback)).status,409);
  const mismatched=url+'/classroom?'+archiveQuery({...latest.classroom,version:first.version});
  assert.equal((await f.call(mismatched)).status,404);
});

test('普通重试保留已经发布的题面，并把恢复的作答邀请关联到原题', {timeout:60000}, async t=>{
  const f=await wireFixture();
  t.after(()=>f.close());
  await f.start();
  const {course}=await f.api('/api/courses',{name:'鸟类观察'});
  const teacherId=course.teacherId;
  const statement='两次鸟类观察分别记录十三只和九只。一共记录了多少只？';
  const invitation='请独立写下合计过程。';
  f.queue.push({tool:'board_problem',input:{statement}},
    ()=>{throw Error('在已经保存题面后中断本轮。');});
  const {runId,message}=await f.api('/api/messages',{teacherId,text:'写下完整题面，让我自行合计。',requestId:randomUUID()});
  const failed=await waitFor(()=>{
    const run=f.app.store.getRun(runId);
    return run?.status==='error'&&run;
  },'题面已发布后回复中断');
  assert.equal(Object.hasOwn(failed,'exerciseReply'),false);
  const originalBoard=f.app.store.getBoard(teacherId);
  const original=[...Object.values(f.app.store.getSnapshot().exercises)].find(row=>row.teacherId===teacherId);
  const publication=original.publications.find(row=>row.blockId===original.statementBlockId);
  assert.equal(publication.runId,runId);
  assert.deepEqual(original.publications,[publication]);

  f.queue.push({text:invitation});
  const retry=await f.finished((await f.api('/api/runs/'+runId+'/retry',{})).runId);
  assert.equal(retry.retryOf,runId);
  assert.equal(retry.userMessageId,message.id);
  assert.equal(f.app.store.getMessages(teacherId).filter(row=>row.role==='user').length,1);
  assert.equal(f.app.store.getMessage(teacherId,retry.assistantMessageId).text,invitation);
  assert.deepEqual(f.app.store.getBoard(teacherId),originalBoard);
  assert.deepEqual(f.app.store.getSnapshot().exercises[original.id].publications,[publication]);
  const recovered=f.app.store.getMessage(teacherId,retry.assistantMessageId);
  assert.equal(recovered.runId,retry.id);
  assert.equal(recovered.exerciseSources[0].id,original.id);
  assert.ok(recovered.exerciseSources[0].order>publication.order);

  await f.stop();
  await f.start();
  const answer='我把十三和九相加，合计二十二只。';
  const feedback='相加得二十二只，正确。';
  f.queue.push({tool:'record_learning',input:{attempt:answer,summary:'学生自己合计'}},
    {text:feedback});
  const attempt=await f.api('/api/messages',{teacherId,text:answer,requestId:randomUUID()});
  const completed=await f.finished(attempt.runId);
  const record=f.app.store.getLearningRecords(course.id).find(row=>row.messageId===attempt.message.id);
  assert.equal(record.attempt,answer);
  assert.equal(Object.hasOwn(record,'evidenceLevel'),false);
  assert.equal(record.exercise.prompt.id,publication.id);
  assert.equal(record.exercise.priorPublications.find(item=>item.messageId===recovered.id).text,invitation);
  assert.equal(record.exercise.reply.messageId,completed.assistantMessageId);
});

test('取消私聊保留学生原话，未回复的提案无法确认',async t=>{
  const f=await fixture(t);
  const {app}=f.runtime,{store}=app;
  const {run,classroomId}=await submitVideoProposal(app,f.course,
    {title:'未确认试片',goal:'比较观测',outline:['说明样本']},await videoExecution(app),{outcome:'cancelled'});
  assert.equal(store.getRun(run.id).status,'cancelled');
  assert.equal(store.getMessage(f.course.teacherId,run.userMessageId).text,'请准备视频课堂。');
  assert.deepEqual(store.videoClassrooms.teacherJobs(f.course.teacherId),[]);
  assert.equal((await f.call(f.route(classroomId))).status,404);
  assert.deepEqual(f.runtime.cloud,[]);
  await f.stop();
  await f.start();
  assert.equal(f.runtime.app.store.getMessage(f.course.teacherId,run.userMessageId).text,'请准备视频课堂。');
  assert.equal((await f.call(f.route(classroomId))).status,404);
});

test('独立视频拒绝跨课资料、已更改的资料和原始学生发言',async t=>{
  const f=await fixture(t);
  const {store}=f.runtime.app;
  const other=(await store.createCourse({name:'另一门材料课'})).course;
  const source=courseId=>store.uploadMaterial({courseId,name:'测量.txt',mime:'text/plain',
    data:Buffer.from('合成测量原文。').toString('base64')});
  const foreign=await source(other.id);
  await assert.rejects(f.proposal('跨课来源',{sources:[{materialId:foreign.id}]}),
    {status:422,code:'VIDEO_INVALID'});
  const material=await source(f.course.id);
  const original=await readFile(material.path);
  const job=await f.proposal('冻结课程来源',{sources:[{materialId:material.id}]});
  await writeFile(material.path,'合成测量变更。');
  const rejected=await f.act(job,'confirm');
  assert.equal(rejected.value.code,'CLASSROOM_SOURCE_CHANGED');
  assert.equal(f.getJob(job).status,'pending');
  await writeFile(material.path,original);
  const saved=f.getJob(job);
  assert.equal(saved.input.sources[0].sha256,material.sha256);
  assert.equal(store.getMessage(saved.teacherId,saved.origin.messageId).text,'请准备一段冻结课程来源视频课堂。');
  await store.updateMessage(saved.teacherId,saved.origin.messageId,{text:'撤回原请求'});
  assert.equal((await f.act(job,'confirm')).value.code,'CLASSROOM_CONSENT_REQUIRED');
  assert.equal(f.getJob(job).status,'pending');
  assert.deepEqual(f.runtime.cloud,[]);
});
