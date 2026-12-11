import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import {unzipSync} from 'fflate';
import {buildLanguageText,buildOutlinePrompt,generateSceneActions} from '@openmaic/generation';
import {classroomRenderView,prepareClassroomArtifact,readClassroomArchive,readClassroomWave} from '../server/classroom-artifact.mjs';
import {canRecordClassroomStage,recordClassroomStage} from '../server/classroom-cover.mjs';
import {exportClassroomHtml,exportClassroomMp4,exportClassroomZip} from '../server/classroom-export.mjs';
import {classroomCheckpoint,classroomWork,openClassroomWorkFiles} from '../server/classroom-work.mjs';
import {createClassroomModelRequest} from '../server/classroom-provider.mjs';
import {runClassroomStageModel} from '../server/classroom-stage-model.mjs';
import {initializeInputs,recoveryApp,stageRequest,submitVideoProposal,videoExecution} from './fixtures/classroom-recovery.mjs';
import {dispatchOrigin,fulfillAppRequest} from './fixtures/browser-dispatch.mjs';
import {productClassroom} from './fixtures/classroom-product.mjs';
import {stageDraft} from './fixtures/classroom-native.mjs';
import {seedVideo,videoEndpoint} from './fixtures/classroom-portable.mjs';
import {waitFor} from './fixtures/tutor-wire.mjs';

async function fixture(t,controls={}) {
  const {legacyProposal=true,...runtimeControls}=controls;
  const dir=await fs.mkdtemp(path.join(tmpdir(),'mentory-classroom-recovery-'));
  await initializeInputs(dir);
  let runtime=await recoveryApp(dir,runtimeControls);
  t.after(async()=>{await runtime?.app.close();await fs.rm(dir,{recursive:true,force:true});});
  const {course}=await runtime.app.store.createCourse({name:'可恢复课堂'});
  const route=vid=>videoEndpoint(course.id,vid);
  const request=(url,input)=>stageRequest(runtime.app,url,input);
  const ok=async (url,input)=>{
    const result=await request(url,input);
    assert.ok(result.status<300,JSON.stringify(result));
    return result.value;
  };
  const make=()=>({title:'课堂段',goal:'冻结目标',outline:['冻结提纲']});
  async function proposal(item,outcome='complete',author=course.teacherId) {
    const {app}=runtime;
    const beforeReply=legacyProposal?async run=>app.store.mutate(draft=>{
      // Supply the exact pre-policy input shape, as if this proposal was made
      // before an upgrade. Confirmation and recovery must not rewrite it.
      const saved=draft.runs[run.id].videoProposal;
      const name=draft.teachers.find(teacher=>teacher.id===author).name;
      const {courseId,classroomId,teacherId,title,goal,outline,refs,sources,sceneKinds,sceneMix}=saved.input;
      saved.input={courseId,classroomId,teacherId,teacherName:name,title,goal,outline,refs,sources,
        ...(sceneKinds!==undefined && {sceneKinds}),...(sceneMix!==undefined && {sceneMix})};
      saved.inputDigest=createHash('sha256').update(JSON.stringify(saved.input)).digest('hex');
    }):undefined;
    return submitVideoProposal(app,{...course,teacherId:author},item,await videoExecution(app),{outcome,beforeReply});
  }
  const action=(job,name,extra={})=>request(route(job.classroomId)+'/jobs/'+job.id,{action:name,operationId:randomUUID(),...extra});
  const detail=job=>runtime.app.store.videoClassrooms.detail(course.id,job.classroomId);
  const getJob=job=>runtime.app.store.videoClassrooms.getJob(course.id,job.classroomId,job.id);
  const status=async (job,expected)=>waitFor(()=>{
    const value=getJob(job);
    if (value?.status==='failed' && expected!=='failed') throw Error(value.failureCode+' '+value.failureMessage);
    return value?.status===expected && value;
  },expected);
  const work=job=>runtime.app.store.getSnapshot().videoClassrooms.work?.[getJob(job).workId];
  const stop=async()=>{await runtime.app.close();runtime=null;};
  const restart=async options=>{runtime=await recoveryApp(dir,options);};
  const importOld=async item=>{
    const scope={courseId:course.id,classroomId:randomUUID()};
    item.classroomId=scope.classroomId;
    const old=await productClassroom(scope);
    try {
      const prepared=await prepareClassroomArtifact(old.artifactFile,{...scope,strict:true});
      return await seedVideo(runtime.app.store,course,prepared,{id:item.classroomId});
    } finally { await old.cleanup(); }
  };
  return {dir,course,route,make,proposal,action,detail,getJob,status,work,request,ok,stop,restart,importOld,
    get runtime(){return runtime;}};
}

test('新视频自动选角用教案而不是委托人，原生名册随成片和讨论保留',async t=>{
  const wire=[], sentence='先观察设置不变时的读数。', lead='视频主讲许老师';
  const f=await fixture(t,{legacyProposal:false,onModel:(phase,prompt)=>{
    wire.push({phase,...prompt});
    if(phase==='cast')return JSON.stringify({agents:[{role:'student',name:'观察员',voice:'sid:0'},
      {role:'teacher',name:lead,persona:'逐步讲解观测结果',voice:'sid:2'},
      {role:'assistant',name:'实验助教',persona:'补充校准条件',voice:'sid:0'}]});
    if(phase==='actions-1')return JSON.stringify([{type:'text',content:sentence},
      {type:'action',name:'discussion',params:{topic:'怎样复核读数？',agentId:'assistant'}}]);
  }});
  const authorA=await f.runtime.app.store.addCourseTeacher(f.course.id,{name:'仅委托甲甲'});
  const authorB=await f.runtime.app.store.addCourseTeacher(f.course.id,{name:'仅委托乙乙'});
  const jobs=[];
  for(const author of [authorA,authorB]){
    const job=await f.proposal({...f.make(),sceneMix:['slide']},'complete',author.id);
    jobs.push(job);
    assert.equal(job.teacherId,author.id);
    assert.equal(job.input.teacherName,undefined,'委托人姓名不进入新工单冻结的生成输入');
    const before=f.runtime.cloud.length;
    assert.equal(job.status,'pending');
    assert.equal((await f.action(job,'confirm')).status,200);
    await f.status(job,'published');
    assert.deepEqual(f.runtime.cloud.slice(before),['cast','content-1','actions-1']);
    const archive=await f.ok(f.detail(job).classroom.artifactUrl);
    assert.equal(archive.tts?.model,'synthetic-recovery');
    assert.deepEqual(archive.agents.map(({id,role,name,voice})=>[id,role,name,voice]),[
      ['student','student','观察员','sid:0'],['teacher','teacher',lead,'sid:2'],['assistant','assistant','实验助教','sid:0']]);
    assert.deepEqual(archive.scenes[0].actions.map(({type,agentId})=>[type,agentId]),[
      ['speech','teacher'],['discussion','assistant']]);
    assert.equal(f.detail(job).room.teacherId,author.id);
    assert.equal(f.getJob(job).consent.inputDigest,job.inputDigest);
  }
  const casts=wire.filter(turn=>turn.phase==='cast');
  assert.equal(casts.length,jobs.length);
  assert.equal(casts[0].body,casts[1].body);
  assert.match(casts[0].user,/冻结提纲/);
  assert.doesNotMatch(wire.map(turn=>turn.body).join('\n'),/仅委托甲甲|仅委托乙乙/);
  assert.deepEqual(f.runtime.clips,[sentence,sentence]);
  assert.deepEqual(f.runtime.voiceIds,[2,2]);
});

test('有效自动名册不足两人采用 OpenMAIC 预设，空白、格式错误、错误角色和拒答不替换',async t=>{
  const narration=JSON.stringify([{type:'text',content:'这里从第一次测量开始。'}]);
  const f=await fixture(t,{legacyProposal:false,onModel:(phase,{user})=>{
    if(phase==='actions-1')return narration;
    if(phase!=='cast')return;
    if(user.includes('名册空白'))return '{"agents":[]}';
    if(user.includes('正文空白'))return ' \n ';
    if(user.includes('名单格式错误'))return '{agents:[';
    if(user.includes('名单角色错误'))return '{"agents":[{"role":"observer","name":"观察员"}]}';
    if(user.includes('只返回主讲'))return JSON.stringify({agents:[{role:'teacher',name:'视频独讲者',voice:'sid:2'}]});
    return Response.json({usage:{prompt_tokens:40,completion_tokens:20},choices:[{
      finish_reason:'stop',message:{content:'{"agents":[]}',refusal:'服务方未生成这段内容'},
    }]});
  }});
  let preset;
  for(const title of ['名册空白','正文空白','名单格式错误','名单角色错误','只返回主讲','拒答不替换']){
    const job=await f.proposal({...f.make(),title,sceneMix:['slide']});
    const offset=f.runtime.cloud.length;
    const published=['名册空白','只返回主讲'].includes(title);
    assert.equal((await f.action(job,'confirm')).status,200);
    await f.status(job,published?'published':'failed');
    assert.deepEqual(f.runtime.cloud.slice(offset),published?['cast','content-1','actions-1']:['cast']);
    const artifact=f.detail(job).classroom;
    if(!published){assert.equal(artifact,null);continue;}
    const archive=await f.ok(artifact.artifactUrl);
    const roster=archive.agents.map(({id,role,name,voice})=>({id,role,name,voice}));
    assert.deepEqual(roster.map(agent=>agent.role),['teacher','assistant','student'],title);
    preset??=roster;
    assert.deepEqual(roster,preset,title);
    assert.deepEqual(archive.scenes[0].actions.map(({type,agentId})=>[type,agentId]),[['speech','teacher']],title);
  }
});

test('讨论语音使用精确发布版本的原模型和说话人，不能借同号音色换声',async t=>{
  const firstSpeech=Promise.withResolvers(), releaseSpeech=Promise.withResolvers();
  t.after(releaseSpeech.resolve);
  const f=await fixture(t,{legacyProposal:false,onAudio:async count=>{
    if(count===2){firstSpeech.resolve();await releaseSpeech.promise;}
  },onModel:phase=>phase==='cast' ? JSON.stringify({agents:[
    {name:'本课老师',role:'teacher',voice:'sid:0'},{name:'本课助教',role:'assistant',voice:'sid:2'},
  ]}) : phase==='actions-1' ? JSON.stringify([{type:'text',content:'先写下本次实验的第一个读数。'}]) : undefined});
  const job=await f.proposal({...f.make(),sceneMix:['slide']});
  assert.equal((await f.action(job,'confirm')).status,200);
  await f.status(job,'published');
  const base=f.detail(job).classroom, archive=await f.ok(base.artifactUrl);
  const text='核对第二次测量是否使用相同设置。';
  const route=f.route(job.classroomId)+'/stage/speech';
  const speak=(version,agentId='assistant')=>f.request(route,{artifactId:version.artifactId,version:version.version,
    sceneId:archive.scenes[0].id,agentId,text});
  assert.equal((await speak(base,'student')).status,422);
  const original=speak(base);
  await firstSpeech.promise;
  const following=speak(base,'teacher');
  const settled=await Promise.race([following.then(()=>true),new Promise(resolve=>setTimeout(resolve,100,false))]);
  releaseSpeech.resolve();
  assert.equal(settled,false,'下一段应等待同房语音合成和模型租约');
  for(const reply of await Promise.all([original,following])){
    assert.equal(reply.status,200,JSON.stringify(reply.value));
    assert.equal(Buffer.from(reply.value.base64,'base64').toString('ascii',0,4),'RIFF');
  }
  assert.deepEqual(f.runtime.voiceIds,[0,2,0]);

  const nativeDraft=stageDraft(archive);
  nativeDraft.stage={...archive.stage,generatedAgentConfigs:archive.agents};
  nativeDraft.scenes[0].title='另存的画面版';
  const {classroom:edited}=await f.ok(f.route(job.classroomId)+'/edit',{nativeDraft,expectedVersion:base.version,
    expectedArtifactId:base.artifactId,operationId:randomUUID()});
  assert.notEqual(edited.artifactId,base.artifactId);
  assert.equal((await speak(edited)).status,200,'画面编辑版沿已核实的发布出处用原声');
  assert.deepEqual(f.runtime.voiceIds,[0,2,0,2]);
  const media=Object.values(archive.audio)[0],wav=base.artifactUrl.replace('/classroom?','/classroom/'+media.path+'?');
  const file=(await f.request(wav)).value;

  await f.stop();
  await f.restart({voiceModelId:'same-speaker-numbers-other-model'});
  for(const version of [base,edited]){
    const wrong=await speak(version);
    assert.equal(wrong.status,409);
    assert.equal(wrong.value.code,'CLASSROOM_TTS_CHANGED');
  }
  assert.deepEqual(f.runtime.voiceIds,[]);
  assert.deepEqual((await f.request(wav)).value,file,'更换模型不影响已发布的旧音轨');
  await f.stop();
  await fs.writeFile(path.join(f.dir,'model.onnx'),'different local weights, same model identifier');
  await f.restart();
  assert.equal((await speak(edited)).value.code,'CLASSROOM_TTS_CHANGED');
  assert.deepEqual(f.runtime.voiceIds,[]);
});

test('原生编辑一条讲稿只补录该角色，旧版和未改的原音轨保持原字节',async t=>{
  const f=await fixture(t,{legacyProposal:false,onModel:phase=>phase==='cast' ? JSON.stringify({agents:[
    {name:'本课老师',role:'teacher',voice:'sid:0'},{name:'本课同学',role:'student',voice:'sid:2'},
  ]}) : phase==='actions-1' ? JSON.stringify([
    {type:'text',content:'先观察参考点。'},
    ...['把第一种情况记在左边。','接下来核对第二个观察点。'].map(text=>
      ({type:'action',name:'speech',params:{agentId:'student',text}})),
  ]) : undefined});
  const job=await f.proposal({...f.make(),sceneMix:['slide']});
  assert.equal((await f.action(job,'confirm')).status,200);
  await f.status(job,'published');
  const original=f.detail(job).classroom, manifest=await f.ok(original.artifactUrl);
  const readOriginal=()=>readClassroomArchive(f.runtime.app.store.dataDir,
    f.runtime.app.store.videoClassrooms.getOwner(f.course.id,job.classroomId),
    new URLSearchParams({artifactId:original.artifactId,version:original.version}),job.classroomId);
  const originalJson=(await readOriginal()).bytes;
  const getBytes=async url=>{
    const response=await f.request(url);
    assert.equal(response.status,200);
    return response.value;
  };
  const wavUrl=(version,asset)=>version.artifactUrl.replace('/classroom?','/classroom/'+asset.path+'?');
  const oldFiles=await Promise.all(Object.values(manifest.audio).map(asset=>getBytes(wavUrl(original,asset))));
  const [lead,first,second]=manifest.scenes[0].actions.filter(action=>action.type==='speech');
  const raw=stageDraft(manifest), text='把第一种情况记在右边。';
  const action=raw.scenes[0].actions.find(action=>action.id===first.id);
  action.text=text;
  delete action.audioId;
  const route=f.route(job.classroomId)+'/edit';
  const input={expectedArtifactId:original.artifactId,expectedVersion:original.version,operationId:randomUUID(),nativeDraft:raw};
  const receipt=await f.request(route,input);
  assert.equal(receipt.status,200,JSON.stringify(receipt.value));
  const latest=receipt.value.classroom;
  assert.equal(latest.version,original.version+1);
  const revised=await f.ok(latest.artifactUrl);
  const reviewed=revised.scenes[0].actions.filter(action=>action.type==='speech');
  assert.deepEqual([reviewed[0],reviewed[2]],[lead,second]);
  assert.equal(reviewed[1].text,text);
  assert.equal(reviewed[1].agentId,first.agentId);
  assert.notEqual(reviewed[1].audioId,first.audioId);
  assert.deepEqual(f.runtime.clips.slice(3),[text]);
  assert.deepEqual(f.runtime.voiceIds,[0,2,2,2]);
  for(const [index,[id,asset]] of Object.entries(manifest.audio).entries()){
    assert.deepEqual(await getBytes(wavUrl(original,asset)),oldFiles[index]);
    if(revised.audio[id])assert.deepEqual(await getBytes(wavUrl(latest,asset)),oldFiles[index]);
  }
  assert.deepEqual(await f.ok(original.artifactUrl),manifest);
  assert.deepEqual((await readOriginal()).bytes,originalJson);
  assert.deepEqual((await f.request(route,input)).value,receipt.value);
  assert.equal((await f.request(route,{...input,nativeDraft:{scenes:[]}})).status,409);
  assert.equal((await f.request(route,{...input,operationId:randomUUID()})).status,409);
  await f.runtime.app.store.setCourseArchived(f.course.id,true);
  const replay=await f.request(route,input);
  assert.equal(replay.status,200,'归档后可以找回已提交的回执，不接受新写入');
  assert.deepEqual(replay.value,receipt.value);
  assert.equal((await f.request(route,{...input,operationId:randomUUID()})).status,409);
  assert.deepEqual(f.runtime.clips.slice(3),[text]);
});

test('断开等待同一保存的窗口不会中止仍连接的窗口',async t=>{
  const f=await fixture(t);
  const item=f.make();
  await f.importOld(item);
  const {store}=f.runtime.app;
  const vid=item.classroomId;
  const original=store.videoClassrooms.detail(f.course.id,vid).classroom;
  const nativeDraft=stageDraft(await f.ok(original.artifactUrl));
  nativeDraft.scenes[0].title='两个窗口提交同一编辑';
  const input={expectedArtifactId:original.artifactId,expectedVersion:original.version,operationId:randomUUID(),nativeDraft};
  const saving=Promise.withResolvers(),continueSave=Promise.withResolvers();
  const first=store.videoClassrooms.edit(f.course.id,vid,input,{renderCover:async()=>{
    saving.resolve();
    await continueSave.promise;
  }});
  const controller=new AbortController();
  try{
    assert.equal(await Promise.race([saving.promise.then(()=>true),first.then(()=>false)]),true);
    const follower=store.videoClassrooms.edit(f.course.id,vid,input,{signal:controller.signal});
    const detaches=Promise.race([follower.then(()=>false,error=>error.name==='AbortError'),
      new Promise(resolve=>setImmediate(()=>resolve(false)))]);
    controller.abort();
    assert.equal(await detaches,true,'跟随窗口无需等首次保存完成才能结束自己的等待');
    assert.deepEqual(store.videoClassrooms.detail(f.course.id,vid).classroom,original);
  }finally{continueSave.resolve();await first;}
  assert.equal((await first).classroom.version,original.version+1);
  assert.deepEqual(await store.videoClassrooms.edit(f.course.id,vid,input),await first);
});

test('补录等待时不阻塞老师的写入；同一提交共用合成，课程归档使未提交的版本失效',async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const f=await fixture(t,{legacyProposal:false,onAudio:count=>{
    if(count===2){entered.resolve();return release.promise;}
  },onModel:phase=>phase==='actions-1' ? JSON.stringify([{type:'text',content:'先观察参考点。'}]) : undefined});
  const job=await f.proposal({...f.make(),sceneMix:['slide']});
  assert.equal((await f.action(job,'confirm')).status,200);
  await f.status(job,'published');
  const original=f.detail(job).classroom;
  const nativeDraft=stageDraft(await f.ok(original.artifactUrl));
  nativeDraft.scenes[0].actions.find(action=>action.type==='speech').text='先记录观察条件。';
  const input={expectedArtifactId:original.artifactId,expectedVersion:original.version,operationId:randomUUID(),nativeDraft};
  const edit=extra=>f.request(f.route(job.classroomId)+'/edit',{...input,...extra});
  const first=edit();
  let duplicate;
  try{
    assert.equal(await Promise.race([entered.promise.then(()=>true),first.then(()=>false)]),true,'补录必须开始');
    duplicate=edit();
    assert.equal((await edit({nativeDraft:{scenes:[]}})).status,409);
    assert.equal((await edit({operationId:randomUUID()})).status,409);
    const {app}=f.runtime;
    let saved;
    const note={id:randomUUID(),role:'assistant',text:'补录期间私聊仍可保存。'};
    const writing=app.store.addMessage(f.course.teacherId,note).then(()=>{saved=true;});
    await waitFor(()=>saved,'锁外补录期间私聊可保存');
    await writing;
    assert.ok(app.store.getMessages(f.course.teacherId).some(item=>item.id===note.id));
    await app.store.setCourseArchived(f.course.id,true);
  }finally{release.resolve();}
  for(const pending of [first,duplicate])assert.equal((await pending).status,409);
  assert.equal(f.detail(job).classroom.artifactId,original.artifactId);
  assert.equal(f.runtime.clips.length,2,'同一操作只合成一次');
  assert.equal((await f.request(original.artifactUrl)).status,200);
});

test('补录第二句失败时不发布半成品；同一份编辑可重新保存',async t=>{
  const f=await fixture(t,{legacyProposal:false,onAudio:count=>{if(count===4)throw Error('第二句补录失败');},
    onModel:phase=>phase==='actions-1'?JSON.stringify(['观察第一次读数。','观察第二次读数。']
      .map(content=>({type:'text',content}))):undefined});
  const job=await f.proposal({...f.make(),sceneMix:['slide']});
  assert.equal((await f.action(job,'confirm')).status,200);
  await f.status(job,'published');
  const original=f.detail(job).classroom;
  const room=()=>f.runtime.app.store.videoClassrooms.getOwner(f.course.id,job.classroomId);
  const files=async()=>(await fs.readdir(path.dirname(path.dirname(path.join(f.course.workDir,room().artifact.artifactPath))))).sort();
  const archive=async()=>readClassroomArchive(f.runtime.app.store.dataDir,room(),
    new URLSearchParams({artifactId:original.artifactId,version:original.version}),job.classroomId);
  const initial=await archive();
  const before=await files();
  const nativeDraft=stageDraft(initial.manifest);
  const replacements=['记录第一次读数。','记录第二次读数。'];
  nativeDraft.scenes[0].actions.filter(action=>action.type==='speech').forEach((action,index)=>{action.text=replacements[index];});
  const input={expectedArtifactId:original.artifactId,expectedVersion:original.version,operationId:randomUUID(),nativeDraft};
  const edit=()=>f.request(f.route(job.classroomId)+'/edit',input);
  const failed=await edit();
  assert.equal(failed.status,503);
  assert.equal(failed.value.code,'CLASSROOM_TTS_FAILED');
  assert.deepEqual(f.runtime.clips.slice(2),replacements);
  assert.deepEqual(f.detail(job).classroom,original);
  assert.deepEqual(await files(),before);
  assert.deepEqual((await archive()).bytes,initial.bytes);
  assert.deepEqual((await archive()).files,initial.files);
  const retried=await edit();
  assert.equal(retried.status,200,JSON.stringify(retried.value));
  assert.equal(retried.value.classroom.version,original.version+1);
  const updated=await f.ok(retried.value.classroom.artifactUrl);
  assert.deepEqual(updated.scenes[0].actions.filter(action=>action.type==='speech').map(action=>action.text),replacements);
  assert.deepEqual(f.runtime.clips.slice(2),[...replacements,...replacements]);
  assert.deepEqual((await archive()).files,initial.files);
});

test('混合视频采用模型给出的发言名单，重启复用模型与音频检查点后自动发布',async t=>{
  const f=await fixture(t,{
    onModel: phase=>phase==='content-2'?'{':phase==='actions-1'?JSON.stringify([
      {type:'action',name:'speech',params:{agentId:'teacher',text:'我们先观察读数。'}},
      {type:'action',name:'speech',params:{agentId:'companion',text:'只看一次读数够吗？'}},
    ]):undefined,
    onAudio: count=>{if(count===3)throw Error('合成中断');},
  });
  const item={...await f.make(),outline:['读数','小练习','回顾','应用'],
    sceneKinds:['slide','quiz'],sceneMix:['slide','quiz','slide','slide']};
  const job=await f.proposal(item);
  assert.deepEqual(f.runtime.cloud,[]);
  assert.equal((await f.action(job,'confirm')).status,200);
  const failed=await f.status(job,'failed');
  assert.equal(failed.failureCode,'CLASSROOM_TTS_FAILED',JSON.stringify(failed));
  const calls=f.runtime.cloud;
  assert.deepEqual(calls.filter(phase=>phase.startsWith('content-2')),['content-2','content-2-repair']);
  assert.deepEqual(calls.filter(phase=>phase.startsWith('actions-1')),['actions-1']);
  const work=f.work(job);
  assert.ok(work.stages.cast);
  assert.deepEqual(work.stages['actions-1'].map(action=>action.agentId),['teacher','companion']);
  assert.ok(work.stages['content-2']);
  assert.ok(work.stages['audio-2']);
  assert.equal(work.replies['content-2'],undefined);
  assert.equal(work.replies['content-2-repair'],undefined);
  const firstClips=f.runtime.clips;
  await f.stop();
  await f.restart();
  const retry=(await f.action(job,'retry')).value;
  await f.status(retry,'published');
  assert.deepEqual(f.runtime.cloud,[]);
  assert.equal(firstClips.length+f.runtime.clips.length,9);
  assert.deepEqual((await Promise.all([f.action(retry,'confirm'),f.action(retry,'confirm')])).map(response=>response.status),[200,200]);
  assert.equal(f.detail(retry).classroom.version,1);
  const manifest=await f.ok(f.detail(retry).classroom.artifactUrl);
  assert.deepEqual(manifest.agents.map(agent=>agent.name),['课程老师','观察搭档','实验访谈嘉宾']);
  assert.ok(manifest.scenes[0].actions.every(action=>manifest.audio[action.audioId].durationSeconds>0));
});

test('OpenMAIC 原生文字旁白用课堂主讲的声音，和高亮动作保持原顺序',async t=>{
  const sentences=['先看图上的读数。','再核对选中的读数。'];
  const f=await fixture(t,{onModel:(phase,{user})=>{
    if(phase==='cast')return JSON.stringify({agents:[{role:'teacher',name:'本节主讲',voiceId:2}]});
    if(!phase.startsWith('actions-'))return;
    const elementId=/- id: "([^"]+)", type: "text"/.exec(user)?.[1];
    assert.ok(elementId);
    return JSON.stringify([
      {type:'text',content:sentences[0]},
      {type:'action',name:'spotlight',params:{elementId}},
      {type:'text',content:sentences[1]},
    ]);
  }});
  const job=await f.proposal({...f.make(),outline:['观察读数'],sceneMix:['slide']});
  assert.equal((await f.action(job,'confirm')).status,200);
  await f.status(job,'published');
  const archive=await f.ok(f.detail(job).classroom.artifactUrl);
  assert.deepEqual(archive.scenes[0].actions.map(a=>a.type),['speech','spotlight','speech']);
  const [lead,,ending]=archive.scenes[0].actions;
  assert.deepEqual([lead.text,ending.text],sentences);
  assert.deepEqual([lead.agentId,ending.agentId],['teacher','teacher']);
  assert.equal(archive.agents[0].voice,'sid:2');
  assert.deepEqual(f.runtime.clips,sentences);
  assert.deepEqual(f.runtime.voiceIds,[2,2]);
  assert.ok(archive.audio[lead.audioId].durationSeconds>0);
  assert.ok(archive.audio[ending.audioId].durationSeconds>0);
});

test('新大纲与动作实际发送 SDK 模板并沿用大纲的语言与设计',async t=>{
  const languageDirective='Teach in Chinese and retain the English word measurement.';
  const languageNote='Keep the chart axis labels in English.';
  const planned={title:'校准',type:'slide',description:'记录读数',keyPoints:['记录条件'],design:'把读数置于画布中央',languageNote};
  const requests={};
  const f=await fixture(t,{onModel:(phase,prompt)=>{
    requests[phase]=prompt;
    if(phase==='outline')return JSON.stringify({outlines:[planned],languageDirective});
    if(phase==='actions-1')return JSON.stringify([
      {type:'text',content:'记录 measurement 条件。'},
      {type:'action',name:'undefined-action',params:{}},
      {type:'action',name:'discussion',params:{topic:'怎样校准读数？',agentId:'companion'}},
      {type:'text',content:'讨论后没有预录旁白。'},
    ]);
  }});
  const job=await f.proposal(f.make());
  assert.equal((await f.action(job,'confirm')).status,200);
  await f.status(job,'published');
  const requirement='课堂：《课堂段》\n目标：冻结目标\n参考顺序：冻结提纲\n';
  const expected=buildOutlinePrompt({requirement});
  assert.equal(requests.outline.system,expected.system);
  assert.equal(requests.outline.user,expected.user);
  assert.match(requests['content-1'].user,/把读数置于画布中央/);
  assert.match(requests['content-1'].user,/Keep the chart axis labels in English/);
  const archive=await f.ok(f.detail(job).classroom.artifactUrl);
  assert.deepEqual(archive.scenes[0].actions.map(action=>action.type),['speech','discussion']);
  assert.equal(archive.scenes[0].actions[1].agentId,'companion');
  assert.deepEqual(f.runtime.clips,['记录 measurement 条件。']);
  const {elements,background}=archive.scenes[0].content.canvas;
  const agents=archive.agents.map(({id,name,role,persona})=>({id,name,role,persona}));
  await generateSceneActions({...planned,id:'outline-1',order:0},{elements,background},async(system,user)=>{
    assert.equal(requests['actions-1'].system,system);
    assert.equal(requests['actions-1'].user,user);
    return '[]';
  },{agents,languageDirective:buildLanguageText(languageDirective,languageNote),
    ctx:{pageIndex:1,totalPages:1,allTitles:[planned.title],previousSpeeches:[]}});
});

test('显式空、null 或陌生发言角色均不能用主讲或默认动作替代',async t=>{
  for(const agentId of ['',null,'outside-roster'])await t.test(JSON.stringify(agentId),async t=>{
    const f=await fixture(t,{onModel:phase=>phase.startsWith('actions-')
      ? JSON.stringify([{type:'action',name:'speech',params:{agentId,text:'验证读数。'}}])
      : undefined});
    const job=await f.proposal({...f.make(),sceneMix:['slide']});
    assert.equal((await f.action(job,'confirm')).status,200);
    const failed=await f.status(job,'failed');
    assert.match(failed.failureMessage,/发言角色/);
    assert.equal(f.detail(job).classroom,null);
    assert.deepEqual(f.runtime.clips,[]);
  });
});

test('旧动作首答和修复答按原摘要恢复，错场回复保留且不发送',async t=>{
  for(const mode of ['main','repair','wrapped repair','wrong digest','wrong phase','wrong repair digest','wrong repair chain'])await t.test(mode,async t=>{
    const paired=mode.includes('repair');
    const speech=text=>JSON.stringify([{type:'text',content:text}]);
    const paidText='已付费的旁白。', firstText='当时缺少角色的原生旁白。';
    const bodies={};
    const f=await fixture(t,{onModel:(phase,{body})=>{
      if(!phase.startsWith('actions-'))return;
      bodies[phase]=JSON.parse(body);
      if(paired && phase==='actions-1')
        return JSON.stringify([{type:'action',name:'speech',params:{agentId:'invalid',text:firstText}}]);
      return speech(paidText);
    }});
    const item={...f.make(),sceneMix:['slide']};
    const job=await f.proposal(item);
    const store=f.runtime.app.store;
    const api=store.videoClassrooms;
    const save=api.saveClassroomCheckpoint.bind(api), settle=api.settleClassroomModelRequest.bind(api);
    api.saveClassroomCheckpoint=(cid,vid,jid,phase,value)=>{
      if(phase==='actions-1')throw Error('在保存动作检查点之前停机');
      return save(cid,vid,jid,phase,value);
    };
    api.settleClassroomModelRequest=(jid,phase,receipt)=>{
      if(phase.startsWith('actions-') && receipt.reply){
        const state=store.getSnapshot().videoClassrooms;
        const work=state.work[state.jobs[jid].workId];
        const {canvas:{elements}}=work.stages['content-1'];
        const speakers=work.stages.cast.map(({id,name,role,persona})=>({id,name,role,persona}));
        const body=bodies[phase], [system,user]=body.messages;
        system.content+='\n根据场景编写自然、可直接朗读的讲稿。按教学需要选择发言者和顺序，可由老师一人讲解，也可由现有角色交谈。教学动作只指向本场景实际存在的对象。'+
          '每条预录讲稿用 {"type":"action","name":"speech","params":{"agentId":"角色 ID","text":"可直接朗读的文本"}}，用 agentId 绑定录音发言者。'+
          '保留上游合法教学动作，包括独立的 discussion；教具动作只使用当前教具的实际目标。';
        user.content=user.content.split('\n\n上一次输出不可用：',1)[0]+
          '\n\n课堂：《课堂段》\n目标：冻结目标\n参考顺序：冻结提纲\n\n第 1 个场景：冻结提纲（slide）'+
          '\n角色：'+JSON.stringify(speakers)+'\n内容：'+JSON.stringify({elements});
        if(phase.endsWith('-repair'))user.content+=
          '\n\n上一次输出不可用：视频课堂输出无效（actions-1）：课堂编号无效。。请严格按上面的结构重写，尤其确保 elements、questions、widget 或 project 里的数组非空且数量符合要求。';
        if(mode==='wrong phase')user.content=user.content.replace('第 1 个场景','第 2 个场景');
        const mismatch=mode==='wrong digest' || mode==='wrong repair digest' && phase==='actions-1-repair';
        const promptDigest=mismatch?'f'.repeat(64):createHash('sha256').update(JSON.stringify(body)).digest('hex');
        const firstReply=mode==='wrong repair chain'?
          JSON.stringify([{type:'action',name:'speech',params:{agentId:'teacher',text:firstText}}]):speech(firstText);
        const paidReply=mode==='wrapped repair'?JSON.stringify({actions:[
          {type:'action',name:'speech',params:{agentId:'teacher',text:paidText}},
        ]}):receipt.reply.text;
        const reply={promptDigest,text:paired && phase==='actions-1'?firstReply:paidReply};
        return settle(jid,phase,{...receipt,reply});
      }
      return settle(jid,phase,receipt);
    };
    assert.equal((await f.action(job,'confirm')).status,200);
    await f.status(job,'failed');
    const saved=f.work(job);
    const calls=store.getSnapshot().videoClassrooms.jobs[job.id].billing.calls;
    assert.equal(calls['actions-1'].state,'settled');
    assert.ok(saved.replies['actions-1']);
    if(paired)assert.equal(calls['actions-1-repair'].state,'settled');
    await f.stop();
    await f.restart({onModel:()=>assert.fail('已存回复恢复不应再次调用服务方')});
    const retry=(await f.action(job,'retry')).value;
    if(mode.startsWith('wrong')){
      const failed=await f.status(retry,'failed');
      assert.equal(failed.failureCode,'CLASSROOM_CHECKPOINT_PROMPT_CHANGED');
      assert.deepEqual(f.work(retry).replies,saved.replies);
      assert.equal(f.detail(retry).classroom,null);
    }else{
      await f.status(retry,'published');
      const archive=await f.ok(f.detail(retry).classroom.artifactUrl);
      assert.deepEqual(archive.scenes[0].actions.map(action=>action.text),[paidText]);
      assert.deepEqual(archive.scenes[0].content,saved.stages['content-1']);
    }
    assert.deepEqual(f.runtime.cloud,[]);
    const jobs=f.runtime.app.store.getSnapshot().videoClassrooms.jobs;
    assert.deepEqual(jobs[retry.id].billing.calls,{});
    assert.deepEqual(jobs[job.id].billing.calls,calls);
  });
});

test('没有原请求摘要的断线阶段不能在升级后悄悄换提示重发',async t=>{
  const f=await fixture(t,{onModel:phase=>{
    if(phase==='actions-1')throw Error('模拟旧版发送动作后断线');
  }});
  const job=await f.proposal({...f.make(),sceneMix:['slide']});
  assert.equal((await f.action(job,'confirm')).status,200);
  assert.equal((await f.status(job,'failed')).failureCode,'CLASSROOM_BUDGET_UNKNOWN');
  await f.runtime.app.store.mutate(draft=>{
    // The previous build persisted only the uncertain charge, not its digest.
    draft.videoClassrooms.jobs[job.id].billing.calls['actions-1']={state:'unknown'};
  });
  assert.ok(f.work(job).stages['content-1']);
  await f.stop();
  await f.restart();
  const retry=(await f.action(job,'retry')).value;
  const rejected=await f.status(retry,'failed');
  assert.equal(rejected.failureCode,'CLASSROOM_CHECKPOINT_PROMPT_CHANGED');
  assert.deepEqual(f.runtime.cloud,[]);
  assert.deepEqual(f.runtime.app.store.getSnapshot().videoClassrooms.jobs[job.id].billing.calls['actions-1'],{state:'unknown'});
});

test('旧大纲回复按原请求摘要恢复后只请求后续阶段',async t=>{
  const language='用中文教学，保留 calibration。';
  let body;
  const f=await fixture(t,{onModel:(phase,prompt)=>{
    if(phase!=='outline')return;
    body=JSON.parse(prompt.body);
    return JSON.stringify({languageDirective:language,outlines:[{title:'校准',type:'slide'}]});
  }});
  const job=await f.proposal(f.make());
  const api=f.runtime.app.store.videoClassrooms;
  const save=api.saveClassroomCheckpoint.bind(api), settle=api.settleClassroomModelRequest.bind(api);
  api.saveClassroomCheckpoint=(cid,vid,jid,phase,value)=>{
    if(phase==='outline')throw Error('在保存大纲前停机');
    return save(cid,vid,jid,phase,value);
  };
  api.settleClassroomModelRequest=(jid,phase,receipt)=>{
    if(phase!=='outline' || !receipt.reply)return settle(jid,phase,receipt);
    const shape='{"availableTypes":["slide","quiz","interactive","pbl"]}';
    body.messages[0].content='编写简体中文课堂大纲，只返回 JSON {outlines:[{title,type,description,keyPoints}]}。根据目标和教案，自行决定场景数量、顺序和类型。';
    body.messages[1].content=shape+'\n\n课堂：《课堂段》\n目标：冻结目标\n参考顺序：冻结提纲\n\n'+shape;
    const reply={text:receipt.reply.text,promptDigest:createHash('sha256').update(JSON.stringify(body)).digest('hex')};
    return settle(jid,phase,{...receipt,reply});
  };
  assert.equal((await f.action(job,'confirm')).status,200);
  await f.status(job,'failed');
  assert.deepEqual(f.runtime.cloud,['outline']);
  await f.stop();
  let actionPrompt;
  await f.restart({onModel:(phase,{user})=>{if(phase==='actions-1')actionPrompt=user;}});
  const retry=(await f.action(job,'retry')).value;
  await f.status(retry,'published');
  assert.deepEqual(f.runtime.cloud,['cast','content-1','actions-1']);
  const jobs=f.runtime.app.store.getSnapshot().videoClassrooms.jobs;
  assert.equal(jobs[job.id].billing.calls.outline.state,'settled');
  assert.equal(jobs[retry.id].billing.calls.outline,undefined);
  assert.ok(actionPrompt.includes(language));
});

test('Responses 的显式空回复可恢复，完成状态缺失或正文缺失不能代替旁白',async ()=>{
  for(const [payload,accept] of [
    [{status:'completed',output_text:''},true],
    [{status:'incomplete',output_text:''},false],
    [{status:'completed'},false],
    [{status:'completed',output:[{type:'message',content:[{type:'refusal',refusal:'不能生成讲稿'}]}]},false],
    [{status:'completed',output_text:'',output:[{type:'message',content:[{type:'refusal',refusal:'不能生成讲稿'}]}]},false],
  ]){
    let recorded;
    const options={connection:{protocol:'openai-responses',baseUrl:'https://synthetic.invalid',model:'synthetic'},
      signal:new AbortController().signal,replies:{},reserve:async()=>{},markSending:async()=>{},beforeSend:async()=>{},
      fetchImpl:async()=>Response.json(payload),
      settle:async(_phase,receipt)=>{recorded=receipt.reply;return 'settled';}};
    const request=createClassroomModelRequest(options);
    const run=()=>request('actions-1','SDK system','SDK user');
    if(accept){
      assert.equal(await run(),'');
      const offline=createClassroomModelRequest({...options,replies:{'actions-1':recorded},
        reserve:()=>assert.fail('恢复已完成的空回复不应记新账')});
      assert.equal(await offline('actions-1','SDK system','SDK user'),'');
    }else{
      await assert.rejects(run,{code:'CLASSROOM_GENERATION_UPSTREAM'});
      assert.equal(recorded,undefined);
    }
  }
});

test('不可用的动作不能通过默认旁白或参数改写伪装成真实讲稿',async t=>{
  for(const action of [
    {type:'action',name:'unknown',params:{}},
    {type:'action',name:'unknown',params:{type:'speech',text:'这不是一条有效讲稿。'}},
    {type:'action',name:'discussion',params:{topic:'动手测量'}},
  ])await t.test(action.name+':'+String(action.params.type??''),async t=>{
    const kind=action.name==='discussion'?'interactive':'slide';
    const f=await fixture(t,{onModel:phase=>{
      if(phase.startsWith('actions-'))return JSON.stringify([action]);
      if(kind==='interactive'&&phase.startsWith('content-')){
        return '<!doctype html><html><head><title>测量</title></head><body><label>读数<input id="rate" type="range"></label></body></html>';
      }
    }});
    const job=await f.proposal({...f.make(),sceneMix:[kind]});
    assert.equal((await f.action(job,'confirm')).status,200);
    const failed=await f.status(job,'failed');
    assert.match(failed.failureMessage,/讲稿|动作/);
    assert.ok(f.runtime.cloud.includes('actions-1'),'确实到达动作输出');
    assert.equal(f.detail(job).classroom,null);
    assert.deepEqual(f.runtime.clips,[]);
  });
});

test('动作校验与执行使用 SDK 识别的同一个数组，不从推理段提取讲稿',async t=>{
  const disguised={type:'action',name:'unknown',params:{type:'speech',text:'不是实际旁白'}};
  const nativeText=[{type:'text',content:'请读出仪表上标的量。'}];
  const allowed='```json\n'+JSON.stringify(nativeText)+'\n```';
  const f=await fixture(t,{onModel:phase=>phase==='actions-1'
    ? JSON.stringify({actions:[disguised]})
    : phase==='actions-1-repair' ? '<think>'+JSON.stringify([disguised])+'</think>\n'+allowed : undefined});
  const job=await f.proposal({...f.make(),sceneMix:['slide']});
  assert.equal((await f.action(job,'confirm')).status,200);
  await f.status(job,'published');
  assert.deepEqual(f.runtime.cloud,['cast','content-1','actions-1','actions-1-repair']);
  assert.deepEqual(f.runtime.clips,nativeText.map(item=>item.content));
});

test('Completions 显式拒答不被空正文覆盖',async()=>{
  let received;
  const request=createClassroomModelRequest({connection:{protocol:'openai-completions',baseUrl:'https://synthetic.invalid',model:'synthetic'},
    signal:new AbortController().signal,replies:{},reserve:async()=>{},markSending:async()=>{},beforeSend:async()=>{},
    fetchImpl:async()=>Response.json({choices:[{finish_reason:'stop',message:{content:'',refusal:'拒绝'}}]}),
    settle:async(_phase,receipt)=>{received=receipt.reply;return 'settled';}});
  await assert.rejects(()=>request('actions-1','SDK system','SDK user'),{code:'CLASSROOM_GENERATION_UPSTREAM'});
  assert.equal(received,undefined);
});

test('原生生成从已结算动作请求恢复，不重发模型请求并发布完整的当前格式',async t=>{
  const line={id:'path-one',type:'line',left:530,top:156,width:4,start:[230,80],end:[0,0],
    curve:[90,120],style:'dashed',color:'#3b4380',points:['dot','arrow']};
  const slide={elements:[
    {id:'intro',type:'text',left:50,top:55,width:680,height:56,content:'<p>比较不同设置的读数</p>'},
    {id:'example',type:'code',left:60,top:156,width:420,height:120,language:'python',
      lines:[{id:'record-value',content:'reading = 2 * sample'}],showLineNumbers:true},
    line,
  ],background:{type:'solid',color:'#eef0fa'}};
  const questions=[{id:'readout',type:'short_answer',question:'读数怎样随设置变化？',points:0,
    analysis:'明确读数与设置的关系。',commentPrompt:'先确认条件，再判断变化。'}];
  const widget='<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>读数实验</title>'+
    '<script type="application/json" id="widget-config">{"type":"simulation","initial":2}</script>'+
    '<style>body{background:#eef0fb}</style></head><body><p>$y=2x$</p>'+
    '<label>实验值 <input type="range" id="native-rate" min="1" max="7"></label><output id="readout"></output>'+
    '<p id="note"></p><p id="result" hidden>已展示读数</p><output id="widget-events"></output>'+
    '<script>const range=document.getElementById("native-rate"), out=document.getElementById("readout");'+
    'range.value=JSON.parse(document.getElementById("widget-config").textContent).initial;'+
    'const show=()=>out.textContent=Number(range.value)*2;range.addEventListener("input",show);show();'+
    'window.addEventListener("message",event=>{if(event.source!==parent)return;const type=event.data.type;'+
    'if(type==="HIGHLIGHT_ELEMENT")range.style.outline="4px solid #dd3388";'+
    'if(type==="SET_WIDGET_STATE"){range.value=event.data.state.value;show();}'+
    'if(type==="ANNOTATE_ELEMENT")document.getElementById("note").textContent=event.data.content;'+
    'if(type==="REVEAL_ELEMENT")document.getElementById("result").hidden=false;'+
    'if(["HIGHLIGHT_ELEMENT","SET_WIDGET_STATE","ANNOTATE_ELEMENT","REVEAL_ELEMENT"].includes(type))'+
    'document.getElementById("widget-events").textContent+=type+" ";});</script></body></html>';
  let actionPrompt;
  const onModel=(phase,prompt)=>{
    if(phase==='cast')return;
    if(phase==='content-1')return JSON.stringify({...slide,elements:slide.elements.map(element=>
      element.id===line.id?{...line,left:1000}:element)});
    if(phase==='content-2')return JSON.stringify(questions);
    if(phase==='content-3')return widget;
    if(phase.startsWith('content-'))return JSON.stringify(slide);
    let lineId;
    if(phase==='actions-1'){
      lineId=/"(line_[\w-]+)", type: "line"/.exec(prompt.user)?.[1];
      assert.ok(lineId);
      actionPrompt=prompt.body;
    }
    const speech=(agentId,text)=>({type:'action',name:'speech',params:{agentId,text}});
    return JSON.stringify(phase==='actions-1'?[
      {type:'action',name:'spotlight',params:{elementId:lineId,dimOpacity:.54}},
      speech('teacher','比较两种设置的读数。'),
      speech('companion','每次设置改变时，读数都发生变化吗？'),
      speech('guest-1','还要观察变化方向。'),
    ]:phase==='actions-3'?[
      {type:'action',name:'widget_highlight',params:{target:'#native-rate',content:'观察滑块。'}},
      {type:'action',name:'widget_setState',params:{state:{value:5},content:'把实验设置调到五。'}},
      {type:'action',name:'widget_annotation',params:{target:'#readout',content:'比较读数。'}},
      {type:'action',name:'widget_reveal',params:{target:'#readout',content:'展示结果。'}},
      speech('teacher','把设置调到五，观察读数。'),
      speech('companion','这一次先保持设置不动。'),
      {type:'action',name:'widget_setState',params:{state:{value:6},content:'再把设置调到六。'}},
      speech('teacher','比较两个设置对应的读数。'),
    ]:[speech('teacher','接下来自己试一试。')]);
  };
  const f=await fixture(t,{onModel,nativeClassroomGeneration:true});
  const item={...await f.make(),outline:['观察','练习','比较','应用'],sceneMix:['slide','quiz','interactive','slide']};
  const old=await f.importOld(item);
  const oldUrl=f.detail(item).classroom.artifactUrl;
  const job=await f.proposal(item);
  const store=f.runtime.app.store;
  const save=store.videoClassrooms.saveClassroomCheckpoint.bind(store.videoClassrooms);
  store.videoClassrooms.saveClassroomCheckpoint=(cid,lid,jid,phase,value)=>{
    if(phase==='actions-1')throw Error('测试在已结算动作与检查点之间中断');
    return save(cid,lid,jid,phase,value);
  };
  assert.equal((await f.action(job,'confirm')).status,200);
  await f.status(job,'failed');
  const saved=f.work(job);
  assert.deepEqual(f.runtime.cloud,['cast','content-1','content-1-repair','actions-1']);
  const generatedLine=saved.stages['content-1'].canvas.elements.find(element=>element.type==='line');
  assert.deepEqual(generatedLine,{...line,id:generatedLine.id});
  assert.equal(saved.stages['actions-1'],undefined);
  assert.doesNotMatch(actionPrompt,/开场前几段发言必须逐个使用以下角色/);
  const digest=createHash('sha256').update(actionPrompt).digest('hex');
  assert.equal(saved.replies['actions-1'].promptDigest,digest);
  assert.equal(store.getSnapshot().videoClassrooms.jobs[job.id].billing.calls['actions-1'].state,'settled');
  assert.equal(f.detail(item).classroom.artifactId,old.artifactId);
  await f.stop();
  await f.restart({nativeClassroomGeneration:true,onModel});
  const retry=(await f.action(job,'retry')).value;
  await f.status(retry,'published');
  assert.deepEqual(f.runtime.cloud,['content-2','actions-2','content-3','actions-3','content-4','actions-4']);
  assert.equal(f.runtime.app.store.getSnapshot().videoClassrooms.jobs[retry.id].billing.calls['actions-1'],undefined);
  const summary=f.detail(retry).classroom;
  const after=await f.ok(summary.artifactUrl);
  assert.equal(after.formatVersion,4);
  assert.equal(after.stage.createdAt,saved.archiveCreatedAt);
  assert.deepEqual(after.scenes.map(scene=>scene.type),item.sceneMix);
  assert.deepEqual(after.scenes[0].content,saved.stages['content-1']);
  assert.equal(after.scenes[0].actions[0].dimOpacity,.54);
  assert.equal(after.scenes[0].actions[0].elementId,generatedLine.id);
  assert.equal(after.scenes[0].actions[1].agentId,'teacher');
  assert.ok(after.audio[after.scenes[0].actions[1].audioId].durationSeconds>0);
  assert.equal(after.scenes[1].content.questions[0].type,'short_answer');
  assert.equal(after.scenes[1].content.questions[0].commentPrompt,questions[0].commentPrompt);
  assert.equal(after.scenes[2].content.widgetConfig.initial,2);
  assert.match(after.scenes[2].content.html,/data-mentory-widget-math/);
  assert.doesNotMatch(after.scenes[2].content.html,/data-openmaic-katex|\bnonce=/);
  assert.equal(after.scenes[2].actions.find(action=>action.type==='widget_setState').content,'把实验设置调到五。');
  const shape=classroomRenderView(after).scenes[0].content.canvas.elements.find(element=>element.id===generatedLine.id);
  assert.match(shape.path,/Q/);
  assert.match(shape.lineMarkers,/Z/);
  const exportUrl=summary.artifactUrl.replace('/classroom?','/classroom/export?');
  const deck=unzipSync((await f.request(exportUrl+'&format=pptx')).value);
  assert.ok(Object.keys(deck).some(name=>name.startsWith('ppt/media/') && name.endsWith('.svg')));
  assert.equal((await f.ok(oldUrl)).formatVersion,4);
  if(process.env.MENTORY_GENERATION_FIREFOX==='1'){
    const entry='#video/'+encodeURIComponent(f.course.id)+'/'+item.classroomId;
    const {firefox}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
    const browser=await firefox.launch({firefoxUserPrefs:{'media.cubeb.force_null_context':true}});
    try {
      const page=await browser.newPage();
      const errors=[];
      const remote=[];
      const live=page.frameLocator('#video-classroom iframe[data-engine="openmaic-stage"][data-ready="true"]');
      page.on('pageerror',error=>errors.push(error.message));
      page.on('request',request=>{
        if(/^https?:/.test(request.url()) && new URL(request.url()).origin!==dispatchOrigin)remote.push(request.url());
      });
      await page.route(dispatchOrigin+'/**',route=>fulfillAppRequest(f.runtime.app,route));
      await page.goto(dispatchOrigin+'/'+entry);
      const rendered=live.locator('[data-playback-stage] .base-element-line svg > path:not([data-testid="scene-list"] *)');
      await rendered.waitFor({state:'attached'});
      assert.match(await rendered.getAttribute('d'),/Q90,120/);
      assert.match(await rendered.getAttribute('marker-start'),/dot-start/);
      assert.match(await rendered.getAttribute('marker-end'),/arrow-end/);
      await live.getByTestId('scene-item').nth(2).click();
      const interactive=live.locator('iframe[title^="Interactive Scene "]').first();
      const inner=interactive.contentFrame();
      assert.equal(await interactive.getAttribute('sandbox'),'allow-scripts');
      await inner.locator('.katex').first().waitFor();
      const input=inner.locator('#native-rate'), output=inner.locator('#readout');
      const widgetEvents='HIGHLIGHT_ELEMENT SET_WIDGET_STATE ANNOTATE_ELEMENT REVEAL_ELEMENT';
      assert.equal(await output.innerText(),'4');
      const beforeWidget=after.scenes.slice(0,2).flatMap(scene=>scene.actions).filter(action=>action.type==='speech');
      const widgetOffset=beforeWidget.reduce((total,action)=>total+after.audio[action.audioId].durationSeconds,0);
      assert.equal(await live.locator('body').evaluate((_body,offset)=>window.mentoryStage.seekTimeline(offset+.05),widgetOffset),false);
      assert.equal(await output.innerText(),'4');
      await input.fill('3');
      assert.equal(await output.innerText(),'6');
      await live.getByRole('button',{name:'播放',exact:true}).click();
      await inner.getByText('10',{exact:true}).waitFor();
      await inner.getByText(widgetEvents,{exact:true}).waitFor();
      const offlineFile=path.join(f.dir,'generated-v3.html');
      await fs.writeFile(offlineFile,(await f.request(exportUrl+'&format=html')).value);
      await page.goto(pathToFileURL(offlineFile).href);
      const projected=page.locator('#slide [data-element='+JSON.stringify(generatedLine.id)+'] svg > path');
      await projected.first().waitFor({state:'attached'});
      assert.equal(await projected.count(),2);
      assert.match(await projected.first().getAttribute('d'),/Q/);
      assert.match(await projected.last().getAttribute('d'),/Z/);
      await page.locator('#next').click();
      await page.locator('#next').click();
      const offlineWidget=page.frameLocator('iframe[data-classroom-widget]');
      await offlineWidget.locator('.katex').first().waitFor();
      await offlineWidget.locator('#native-rate').fill('4');
      assert.equal(await offlineWidget.locator('#readout').innerText(),'8');
      await page.locator('#toggle').click();
      await offlineWidget.getByText('10',{exact:true}).waitFor();
      await offlineWidget.getByText(widgetEvents,{exact:true}).waitFor();
      const zip=unzipSync((await f.request(exportUrl+'&format=zip')).value);
      assert.equal(createHash('sha256').update(zip['classroom.json']).digest('hex'),summary.artifactId);
      const extracted=path.join(f.dir,'export');
      await fs.mkdir(path.join(extracted,'audio'),{recursive:true});
      await Promise.all(Object.entries(zip).map(([name,bytes])=>fs.writeFile(path.join(extracted,name),bytes)));
      await page.goto(pathToFileURL(path.join(extracted,'index.html')).href);
      await page.locator('#next').click();
      await page.locator('#next').click();
      await offlineWidget.locator('.katex').first().waitFor();
      await page.locator('#toggle').click();
      await offlineWidget.getByText(widgetEvents,{exact:true}).waitFor();
      const room=f.runtime.app.store.videoClassrooms.getOwner(f.course.id,item.classroomId);
      const portableFile=path.join(extracted,'standalone.html');
      await fs.writeFile(portableFile,await exportClassroomHtml(f.runtime.app.store.dataDir,room,summary,undefined,{nativeCandidate:true}));
      const portableZip=unzipSync(await exportClassroomZip(f.runtime.app.store.dataDir,room,summary,undefined,{nativeCandidate:true}));
      assert.deepEqual(portableZip['classroom.json'],zip['classroom.json']);
      await fs.writeFile(path.join(extracted,'standalone-zip.html'),portableZip['index.html']);
      const previous=after.scenes.slice(0,2).flatMap(scene=>scene.actions).filter(action=>action.type==='speech');
      const speech=after.scenes[2].actions.find(action=>action.type==='speech');
      const target=.05;
      const offset=previous.reduce((total,action)=>total+after.audio[action.audioId].durationSeconds,0);
      for(const file of [portableFile,path.join(extracted,'standalone-zip.html')]){
        await page.goto(pathToFileURL(file).href);
        const scene=page.getByTestId('scene');
        await scene.and(page.locator('[data-scene-index="0"]')).waitFor();
        await page.getByTestId('next').click();
        await page.getByTestId('next').click();
        const widget=scene.frameLocator('iframe');
        await widget.locator('.katex').first().waitFor();
        await page.getByTestId('play-toggle').click();
        await widget.getByText(widgetEvents,{exact:true}).waitFor();
        await widget.getByText('10',{exact:true}).waitFor();
        await page.reload();
        await page.locator('#classroom-seek').fill(String(offset+target));
        await scene.and(page.locator('[data-scene-index="2"]')).waitFor();
        await widget.getByText('SET_WIDGET_STATE REVEAL_ELEMENT',{exact:true}).waitFor();
        await widget.getByText('10',{exact:true}).waitFor();
        await page.waitForFunction(({target,inline,clip})=>{
          const audio=document.querySelector('audio');
          return audio.paused && audio.readyState>=1 && !audio.seeking && Math.abs(audio.currentTime-target)<.03 &&
            (inline?audio.currentSrc.startsWith('data:') : audio.currentSrc.endsWith(clip));
        },{target,inline:file===portableFile,clip:after.audio[speech.audioId].path});
      }
      assert.deepEqual(errors,[]);
      assert.deepEqual(remote,[]);
      t.diagnostic('Firefox '+browser.version()+' shows native curve, formula widget and four teaching actions in Stage, default export and native HTML/ZIP candidate, including cross-scene seek state');
    } finally {
      await browser.close();
    }
  }
  if(process.env.MENTORY_WIDGET_MP4==='1'){
    const room=f.runtime.app.store.videoClassrooms.getOwner(f.course.id,item.classroomId);
    await verifyRecordedWidget(t,f.runtime.app.store.dataDir,room,summary,after.scenes[2]);
  }
});

async function verifyRecordedWidget(t,dataDir,lesson,metadata,scene){
  const ffmpeg=process.env.MENTORY_FFMPEG;
  assert.ok(ffmpeg);
  const run=promisify(execFile);
  const query=new URL(metadata.artifactUrl,'http://localhost').searchParams;
  const archive=await readClassroomArchive(dataDir,lesson,query,metadata.classroomId);
  assert.ok(canRecordClassroomStage(archive.manifest));
  const out=await fs.mkdtemp(path.resolve('test-results','native-widget-recording-'));
  const frames=[], unexpectedRequests=[];
  const {firefox}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
  const captureBrowser=async (options,replaceAfterFrame=false)=>{
    const browser=await firefox.launch({timeout:options.timeout});
    const newPage=browser.newPage.bind(browser);
    browser.newPage=async options=>{
      const page=await newPage(options);
      page.on('request',request=>{
        const url=new URL(request.url());
        if(url.origin!=='https://mentory-classroom-preview.invalid' || url.pathname.startsWith('/api/'))
          unexpectedRequests.push(request.url());
      });
      const screenshot=page.screenshot.bind(page);
      page.screenshot=async options=>{
        const native=page.frames().find(frame=>new URL(frame.url()).pathname==='/classroom-player/stage.html');
        assert.ok(native,'MP4 capture uses native Stage');
        const bytes=await screenshot(options);
        const widget=native.locator('iframe[title="Interactive Scene '+scene.id+'"]');
        if(!await widget.isVisible())return bytes;
        const content=widget.contentFrame();
        const read=await content.locator('body').evaluate(body=>{
          const node=id=>body.querySelector('#'+id);
          return {value:node('readout').textContent,events:node('widget-events').textContent.trim().split(' '),
            outline:getComputedStyle(node('native-rate')).outlineWidth,note:node('note').textContent,revealed:!node('result').hidden};
        });
        if(replaceAfterFrame){
          await widget.evaluate(frame=>{
            window.widgetReplaced=new Promise(resolve=>frame.addEventListener('load',()=>resolve(true),{once:true}));
            frame.srcdoc=frame.srcdoc;
          });
          await native.evaluate(()=>window.widgetReplaced);
        }else{
          const index=Number(/frame-(\d+)\.jpg$/.exec(options.path)[1]);
          const filename=path.join(out,'widget-'+index+'.jpg');
          const caption=await native.locator('#mentory-recorded-caption').innerText();
          let start=0;
          for(let clip=0;clip<index;clip++)
            start+=(await readClassroomWave(path.join(path.dirname(options.path),'narration','voice-'+clip+'.wav'))).durationSeconds;
          await fs.writeFile(filename,bytes);
          frames.push({index,caption,start,filename,...read});
        }
        return bytes;
      };
      return page;
    };
    return browser;
  };
  const movie=await exportClassroomMp4(dataDir,lesson,metadata,undefined,{
    browserType:{launch:options=>captureBrowser(options)},edgeExecutable:path.join(out,'edge-unavailable'),
  });
  const video=path.join(out,'teaching-actions.mp4');
  await fs.writeFile(video,movie);
  await run(ffmpeg,['-nostdin','-v','error','-i',video,'-map','0:v','-map','0:a','-f','null','-']);
  assert.equal(frames.length,3);
  const once=['HIGHLIGHT_ELEMENT','SET_WIDGET_STATE','ANNOTATE_ELEMENT','REVEAL_ELEMENT'];
  assert.deepEqual(frames.map(frame=>frame.events),[once,once,[...once,'SET_WIDGET_STATE']]);
  assert.deepEqual(frames.map(frame=>frame.value),['10','10','12']);
  const speeches=scene.actions.filter(action=>action.type==='speech');
  for(const [index,frame] of frames.entries()){
    assert.ok(frame.caption.endsWith('：'+speeches[index].text));
    assert.equal(frame.outline,'4px');
    assert.equal(frame.note,'比较读数。');
    assert.equal(frame.revealed,true);
    const decoded=path.join(out,'decoded-'+frame.index+'.png');
    await run(ffmpeg,['-nostdin','-v','error','-ss',String(frame.start+.15),'-i',video,'-frames:v','1',decoded]);
    const {stderr}=await run(ffmpeg,['-nostdin','-i',frame.filename,'-i',decoded,
      '-lavfi','[0:v]format=yuv420p[a];[1:v]format=yuv420p[b];[a][b]ssim','-f','null','-']);
    frame.ssim=Number(/All:([\d.]+)/.exec(stderr)[1]);
    assert.ok(frame.ssim>.97);
  }
  await assert.rejects(recordClassroomStage({...archive,artifactId:metadata.artifactId},out,AbortSignal.timeout(45000),{
    browserType:{launch:options=>captureBrowser(options,true)},
  }),/Native Stage could not restore the recorded action/);
  assert.deepEqual(unexpectedRequests,[]);
  const original=await readClassroomArchive(dataDir,lesson,query,metadata.classroomId);
  assert.deepEqual(original.bytes,archive.bytes);
  assert.deepEqual([...original.files],[...archive.files]);
  await fs.writeFile(path.join(out,'evidence.json'),JSON.stringify({frames,unexpectedRequests,fullDecode:true,
    replacedWidgetRejected:true,wavDigests:archive.files.size,artifactId:metadata.artifactId},null,2));
  t.diagnostic('Native widget MP4 and decoded frames: '+out);
}

test('原生项目规划的两条回执分别恢复，任务编号绑定导师与反馈请求',async t=>{
  const project={projectInfo:{title:'用观测证据讲述变化',description:'选择一组数据，说明现象和原因。',
    learningObjective:'区分观察和推断。',gains:['记录数据','写出解释','说明限制']},
  instructorRole:{name:'证据项目导师',description:'指导记录',systemPrompt:'每次只提供一条提示。'},
  milestones:[{title:'建立记录',description:'制作观察表',briefing:'从两个读数开始。',
    completionCriteria:'写明条件和出处。',debrief:'回顾解释与证据的关系。',
    microtasks:[{title:'比较读数变化',description:'记录两个设置。',hints:['保留单位。']}]}]};
  const onModel=(phase,prompt)=>{
    if(phase==='cast')return;
    if(phase==='outline' && prompt.user.startsWith('{"agents"')){
      const attempt=JSON.parse(prompt.user);
      assert.ok(attempt.task?.id);
      if(attempt.action==='evaluate')return JSON.stringify({feedback:'保留了观测条件和单位。',strengths:['出处明确'],improvements:[],score:88});
      return JSON.stringify([{agentId:attempt.agents[0].id,text:'请先记录第一个设置的数值。'}]);
    }
    if(phase==='content-1')return '{}';
    if(phase==='content-1-repair')return JSON.stringify(project);
    if(phase.startsWith('content-'))return JSON.stringify({elements:[
      {type:'text',left:50,top:35,width:600,height:80,content:'<p>从原来的读数继续。</p>'},
    ]});
    if(phase==='actions-1')assert.match(prompt.system,/建立记录/);
    return JSON.stringify((phase==='actions-1'?['teacher','companion','guest-1']:['teacher']).map(agentId=>
      ({type:'action',name:'speech',params:{agentId,text:'先追踪读数的变化。'}})));
  };
  const controls={nativeClassroomGeneration:true,onModel};
  const f=await fixture(t,controls);
  const item={...await f.make(),outline:['证据项目','解释','因素','应用'],sceneMix:['pbl','slide','slide','slide']};
  const job=await f.proposal(item);
  const cutAfter=phaseToCut=>{
    const store=f.runtime.app.store;
    const settle=store.videoClassrooms.settleClassroomModelRequest.bind(store.videoClassrooms);
    store.videoClassrooms.settleClassroomModelRequest=async (id,phase,receipt)=>{
      const accounting=await settle(id,phase,receipt);
      if(phase===phaseToCut && accounting==='settled')throw Error('测试在项目规划回执结算后中断');
      return accounting;
    };
  };
  cutAfter('content-1');
  assert.equal((await f.action(job,'confirm')).status,200);
  await f.status(job,'failed');
  assert.deepEqual(f.runtime.cloud,['cast','content-1']);
  const first=f.work(job).replies['content-1'];
  assert.ok(first.promptDigest);
  await f.stop();
  await f.restart(controls);
  cutAfter('content-1-repair');
  const retry=(await f.action(job,'retry')).value;
  await f.status(retry,'failed');
  assert.deepEqual(f.runtime.cloud,['content-1-repair']);
  const pending=f.work(retry);
  assert.deepEqual(pending.replies['content-1'],first);
  assert.ok(pending.replies['content-1-repair'].promptDigest);
  assert.equal(pending.stages['content-1'],undefined);
  await f.stop();
  await f.restart(controls);
  const resumed=(await f.action(retry,'retry')).value;
  await f.status(resumed,'published');
  assert.deepEqual(f.runtime.cloud,['actions-1','content-2','actions-2','content-3','actions-3','content-4','actions-4']);
  const classroom=await f.ok(f.detail(resumed).classroom.artifactUrl);
  assert.equal(classroom.formatVersion,4);
  const scene=classroom.scenes[0];
  const {roles,milestones}=scene.content.projectV2;
  assert.equal(milestones.length,1);
  assert.equal(milestones[0].microtasks[0].hints[0],'保留单位。');
  const [milestone]=milestones,[task]=milestone.microtasks;
  const invoke=(input,fetchImpl)=>runClassroomStageModel({operation:'project-discussion',classroom,
    input:{sceneId:scene.id,taskId:task.id,milestoneId:milestone.id,messages:[{role:'user',content:'从哪开始？'}],...input},
    connection:{baseUrl:'https://api.deepseek.com',key:'fixture',model:'deepseek-flash'},signal:new AbortController().signal,fetchImpl});
  const wire=expected=>async (url,{body})=>{
    const prompt=JSON.parse(JSON.parse(body).messages[1].content);
    assert.equal(prompt.task.id,task.id);
    assert.equal(prompt.agents[0].id,roles[0].id);
    assert.match(prompt.agents[0].persona,/一条提示/);
    if(expected.feedback)assert.deepEqual(prompt.submissions.map(row=>row.content),submissions.map(row=>row.content));
    return Response.json({choices:[{message:{content:JSON.stringify(expected)}}]});
  };
  const {turns}=await invoke({},wire([{agentId:roles[0].id,text:'先写下两个条件。'}]));
  assert.equal(turns[0].roleType,'instructor');
  const submissions=Array.from({length:7},(_,index)=>({milestoneId:milestone.id,microtaskId:task.id,
    content:'读数'.repeat(1600)+'第 '+index+' 份提交到末尾'}));
  const {evaluation}=await invoke({projectAction:'evaluate',kind:'task',messages:[],submissions},
    wire({feedback:'已经写清条件。',strengths:['保留单位'],improvements:[],score:95}));
  assert.deepEqual([evaluation.milestoneId,evaluation.microtaskId,evaluation.score],[milestone.id,task.id,95]);
  await assert.rejects(invoke({milestoneId:'another-project'},()=>assert.fail('错配任务不得调用模型')),{status:422});
  if(process.env.MENTORY_PROJECT_FIREFOX==='1'){
    const {firefox}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
    const browser=await firefox.launch({firefoxUserPrefs:{'media.cubeb.force_null_context':true}});
    try{
      const page=await browser.newPage();
      const errors=[];
      page.on('pageerror',error=>errors.push(error.message));
      const modelResponses=[];
      page.on('response',async response=>{
        if(new URL(response.url()).pathname.endsWith('/stage/project-discussion'))
          modelResponses.push({status:response.status(),body:await response.text().catch(()=>null)});
      });
      await page.route(dispatchOrigin+'/**',route=>fulfillAppRequest(f.runtime.app,route));
      const entry='#video/'+encodeURIComponent(f.course.id)+'/'+job.classroomId;
      await page.goto(dispatchOrigin+'/'+entry);
      const live=page.frameLocator('#video-classroom iframe[data-engine="openmaic-stage"][data-ready="true"]');
      await live.getByRole('button',{name:'开始项目',exact:true}).click();
      await live.getByText('请先记录第一个设置的数值。',{exact:true}).first().waitFor({timeout:10000}).catch(async error=>{
        t.diagnostic(JSON.stringify({modelResponses,errors,ui:(await live.locator('body').innerText()).slice(-2000)}));
        throw error;
      });
      const output=await live.locator('body').evaluate(async (body,request)=>{
        const response=await body.ownerDocument.defaultView.fetch('/api/pbl/v2/evaluate',{
          method:'POST',body:JSON.stringify(request),
        });
        return {status:response.status,events:await response.text()};
      },{project:scene.content.projectV2,kind:'task',milestoneId:milestone.id,microtaskId:task.id});
      assert.equal(output.status,200,output.events);
      const feedback=output.events.split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)))
        .find(event=>event.patch?.kind==='evaluation')?.patch.evaluation;
      assert.deepEqual([feedback.milestoneId,feedback.microtaskId,feedback.score],[milestone.id,task.id,88]);
      assert.deepEqual(errors,[]);
      t.diagnostic('Firefox '+browser.version()+' opens the generated native PBL and returns scoped instructor and evaluation patches');
    }finally{await browser.close();}
  }
});

test('原生项目两次规划均无效时终止，无第三次请求或空项目发布',async t=>{
  const f=await fixture(t,{nativeClassroomGeneration:true,onModel:phase=>phase==='cast'?undefined:'{}'});
  const item={...await f.make(),outline:['证据项目','解释','因素','应用'],sceneMix:['pbl','slide','slide','slide']};
  const job=await f.proposal(item);
  assert.equal((await f.action(job,'confirm')).status,200);
  assert.equal((await f.status(job,'failed')).failureCode,'CLASSROOM_GENERATION_SCENE');
  assert.deepEqual(f.runtime.cloud,['cast','content-1','content-1-repair']);
  assert.equal(f.work(job).candidate,undefined);
  assert.equal(f.work(job).stages['content-1'],undefined);
});

test('音频中途失败后只重做剩余片段，旧产物可播，自动发布只切换一次',async t=>{
  const f=await fixture(t,{onAudio:count=>{if(count===3)throw Error('合成中断');}});
  const item=await f.make();
  const old=await f.importOld(item);
  const oldUrl=f.detail(item).classroom.artifactUrl;
  const job=await f.proposal(item);
  assert.equal((await f.action(job,'confirm')).status,200);
  assert.equal(f.detail(job).room.status,'ready');
  assert.equal((await f.status(job,'failed')).failureCode,'CLASSROOM_TTS_FAILED');
  assert.equal(f.runtime.cloud.length,10);
  assert.equal(f.runtime.clips.length,3);
  assert.ok(f.work(job).stages['audio-2']);
  assert.equal(f.work(job).stages['audio-3'],undefined);
  assert.equal(f.detail(job).classroom.artifactId,old.artifactId);
  const retry=(await f.action(job,'retry')).value;
  await f.status(retry,'published');
  assert.equal(f.detail(retry).classroom.slideCount,4);
  assert.equal(f.runtime.cloud.length,10);
  assert.equal(f.runtime.clips.length,9);
  const candidate=f.detail(retry).classroom;
  assert.notEqual(candidate.artifactId,old.artifactId);
  assert.equal(candidate.version,2);
  assert.equal((await f.request(oldUrl)).status,200);
  await f.stop();
  await f.restart();
  assert.equal(f.getJob(retry).status,'published');
  const published=f.detail(retry);
  assert.equal(published.classroom.artifactId,candidate.artifactId);
  assert.equal(published.room.versions.length,1);
  assert.equal((await f.request(oldUrl)).status,200);
  assert.deepEqual(f.runtime.cloud,[]);
  assert.deepEqual(f.runtime.clips,[]);
});

test('单人课堂 保留第 251 个动作和第 501 条录音并可原生另存', {timeout:90000}, async t=>{
  const counts=[251,250], actionRequests=[];
  const f=await fixture(t,{nativeClassroomGeneration:true,onModel:(phase,prompt)=>{
    if(phase==='cast')return JSON.stringify({agents:[{name:'本节主讲老师',role:'teacher',voiceId:2}]});
    if(!phase.startsWith('actions-'))return;
    actionRequests.push(prompt.system);
    const index=Number(phase.split('-')[1])-1;
    return JSON.stringify(Array.from({length:counts[index]},(_,part)=>({type:'action',name:'speech',
      params:{agentId:'teacher',text:'观察记录 '+(part+1)}})));
  }});
  const item={...f.make(),outline:['第一部分','第二部分'],sceneMix:['slide','slide']};
  const job=await f.proposal(item);
  assert.equal((await f.action(job,'confirm')).status,200);
  const room=await waitFor(()=>{
    const current=f.getJob(job);
    if(current.status==='failed')throw Error(current.failureCode+' '+current.failureMessage);
    return current.status==='published'&&f.detail(job).classroom;
  },'501 条音轨发布',85000);
  assert.equal(actionRequests.length,2);
  assert.ok(actionRequests.every(prompt=>!/turnType|顺序不可变/.test(prompt)));
  const old=await f.ok(room.artifactUrl);
  assert.equal(old.formatVersion,4);
  assert.deepEqual(old.agents.map(agent=>[agent.role,agent.voice]),[['teacher','sid:2']]);
  assert.deepEqual(old.scenes.map(scene=>scene.actions.length),counts);
  assert.equal(Object.keys(old.audio).length,501);
  assert.deepEqual(new Set(old.scenes.flatMap(scene=>scene.actions.map(action=>action.agentId))),new Set(['teacher']));
  assert.equal(old.scenes[0].actions[250].audioId,'speech-251');
  const last=old.scenes[1].actions.at(-1);
  assert.equal(last.audioId,'speech-501');
  const scenes=structuredClone(old.scenes);
  for(const scene of scenes)for(const action of scene.actions)action.audioId=scene.id+'/'+action.id;
  scenes[1].title='另存第二部分';
  const changed=await f.ok(f.route(job.classroomId)+'/edit',{
    expectedVersion:room.version,expectedArtifactId:room.artifactId,nativeDraft:{scenes},
  });
  const next=await f.ok(changed.classroom.artifactUrl);
  assert.equal(next.formatVersion,4);
  assert.equal(next.scenes[1].title,'另存第二部分');
  assert.deepEqual(next.scenes.map(scene=>scene.actions.length),counts);
  assert.deepEqual(next.audio,old.audio);
  assert.deepEqual(await f.ok(room.artifactUrl),old);
});

test('名册已结算且尚未保存时，重启直接使用原回复和音色',async t=>{
  const onModel=(phase)=>{
    if(phase==='cast')return JSON.stringify({agents:[
      {role:'teacher',name:'讲课老师',voiceId:2},
      {role:'guest',name:'实验室来宾',persona:'提供仪器记录',voiceId:0},
      ...Array.from({length:11},(_,index)=>({role:'guest',name:'讲解组成员 '+(index+1),voiceId:0})),
    ]});
    if(phase.startsWith('actions-'))return JSON.stringify(['guest-1','teacher'].map(agentId=>({
      type:'action',name:'speech',params:{agentId,text:'Explanation of the measurement.'},
    })));
  };
  const controls={nativeClassroomGeneration:true,onModel};
  const f=await fixture(t,controls);
  const job=await f.proposal({...f.make(),outline:['实验说明'],sceneMix:['slide']});
  const api=f.runtime.app.store.videoClassrooms;
  const save=api.saveClassroomCheckpoint.bind(api);
  api.saveClassroomCheckpoint=async(cid,lid,jid,phase,value)=>{
    if(phase==='cast')throw Error('名册回复结算之后断开');
    return save(cid,lid,jid,phase,value);
  };
  assert.equal((await f.action(job,'confirm')).status,200);
  await f.status(job,'failed');
  assert.deepEqual(f.runtime.cloud,['cast']);
  const work=f.work(job);
  assert.ok(work.replies.cast.promptDigest);
  assert.equal(work.stages.cast,undefined);
  await f.stop();
  await f.restart(controls);
  const next=(await f.action(job,'retry')).value;
  await f.status(next,'published');
  assert.deepEqual(f.runtime.cloud,['content-1','actions-1']);
  const archive=await f.ok(f.detail(next).classroom.artifactUrl);
  assert.equal(archive.agents.length,13);
  assert.deepEqual(archive.agents.slice(0,2).map(agent=>[agent.id,agent.voice]),[['teacher','sid:2'],['guest-1','sid:0']]);
  assert.equal(archive.agents[1].name,'实验室来宾');
  assert.equal(archive.scenes[0].actions[0].agentId,'guest-1');
});

test('四位数语音阶段检查点保存后恢复同一份 PCM 字节',async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(tmpdir(),'mentory-audio-checkpoint-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const workId=randomUUID(), original=await productClassroom({courseId:'course',classroomId:'classroom'});
  t.after(original.cleanup);
  const manifest=JSON.parse(await fs.readFile(original.artifactFile));
  const source=path.join(path.dirname(original.artifactFile),Object.values(manifest.audio)[0].path);
  const key='a'.repeat(64), first=await openClassroomWorkFiles(root,workId), work={stages:{},replies:{}};
  try{
    classroomCheckpoint(work,'audio-1000',await first.keep(source,key));
  }finally{await first.close();}
  const restored=JSON.parse(JSON.stringify(work));
  const next=await openClassroomWorkFiles(root,workId);
  try{
    const target=path.join(next.directory,'restored.wav');
    assert.equal(await next.restore(target,restored.stages['audio-1000'],key),true);
    assert.deepEqual(await fs.readFile(target),await fs.readFile(source));
    assert.equal(await next.restore(path.join(next.directory,'wrong.wav'),restored.stages['audio-1000'],'b'.repeat(64)),false);
  }finally{await next.close();}
});

test('第二个视频发布后两个视频及历史版本分别恢复停点',async t=>{
  const f=await fixture(t);
  const a=f.make(), b=f.make();
  const olderA=await f.importOld(a), olderB=await f.importOld(b);
  const stop=(item,artifact,time)=>({roomId:item.classroomId,artifactId:artifact.artifactId,
    version:artifact.version,page:0,turn:0,time});
  const stopA=stop(a,olderA,.25), stopB=stop(b,olderB,.5);
  const routeA=f.route(a.classroomId),routeB=f.route(b.classroomId);
  const savedA=(await f.ok(routeA+'/playback',stopA)).playback;
  const savedB=(await f.ok(routeB+'/playback',stopB)).playback;
  assert.equal((await f.request(routeB+'/playback',stopA)).status,409);
  assert.equal((await f.request(routeA+'/playback',{...stopA,time:999})).status,422);
  const previous=f.detail(b).classroom;
  const job=await f.proposal(b);
  assert.equal((await f.action(job,'confirm')).status,200);
  await f.status(job,'published');
  assert.equal((await f.request(routeB+'/playback',stopB)).status,409);
  await f.stop();
  await f.restart();
  assert.deepEqual((await f.ok(routeA)).room.playback,savedA);
  const reopened=await f.ok(routeB);
  assert.equal(reopened.room.playback,null);
  assert.deepEqual(reopened.room.versions[0].playback,savedB);
  assert.equal((await f.request(previous.artifactUrl)).status,200);
});

test('强杀后复用已结算回执，并释放只预留未发送的请求', {timeout:25000},async parent=>{
  for (const mode of ['reply','held']) await parent.test(mode,async t=>{

    const f=await fixture(t);
    const job=await f.proposal(await f.make());
    const url=f.route(job.classroomId)+'/jobs/'+job.id;
    const payload={action:'confirm',operationId:randomUUID()};
    const code=`
      import {recoveryApp,stageRequest} from './tests/fixtures/classroom-recovery.mjs';
      const [root,url,payload,mode]=process.argv.slice(1);
      const {app}=await recoveryApp(root);
      const barrier=()=>{
        console.log('RECOVERY_BOUNDARY');
        return new Promise(()=>{});
      };
      if(mode==='reply') {
        const original=app.store.videoClassrooms.saveClassroomCheckpoint;
        app.store.videoClassrooms.saveClassroomCheckpoint=(...args)=>args[3]==='outline'?barrier():original(...args);
      } else app.store.videoClassrooms.verifyClassroomModelRequest=barrier;

      setInterval(()=>{},1000);
      const result=await stageRequest(app,url,JSON.parse(payload));
      if(result.status!==200) console.error(result);
    `;
    await f.stop();
    const log=path.join(f.dir,'child.log');
    const file=await fs.open(log,'w');
    const child=spawn(process.execPath,['--input-type=module','-e',code,f.dir,url,JSON.stringify(payload),mode],
      {stdio:['ignore',file.fd,file.fd]});
    const closed=once(child,'close');
    void closed.catch(()=>{});
    await file.close();
    t.after(async()=>{if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL');await closed.catch(()=>{});});
    await Promise.race([waitFor(async()=>(await fs.readFile(log,'utf8')).includes('RECOVERY_BOUNDARY'),'持久化边界'),
      closed.then(()=>assert.fail('子进程未保存大纲回执'))]);
    const data=path.join(f.dir,'data');
    const state=JSON.parse(await fs.readFile(path.join(data,'state.json'),'utf8')).videoClassrooms;
    assert.equal(state.jobs[job.id].billing.calls.outline.state,mode==='reply'?'settled':'held');
    assert.equal(Boolean(state.work[state.jobs[job.id].workId].replies.outline),mode==='reply');
    assert.equal(state.work[state.jobs[job.id].workId].stages.outline,undefined);
    assert.ok((await fs.readdir(path.join(data,'.classroom-work','tmp'))).length>0);
    child.kill('SIGKILL');
    assert.deepEqual(await closed,[null,'SIGKILL']);
    await f.restart();
    assert.equal(f.getJob(job).status,'interrupted');
    assert.equal(f.detail(job).room.status,'interrupted');
    await assert.rejects(fs.stat(path.join(data,'.classroom-work','tmp')),{code:'ENOENT'});
    const retry=(await f.action(job,'retry')).value;
    await f.status(retry,'published');
    assert.equal(f.runtime.cloud.length,mode==='reply'?9:10);
    assert.equal(f.runtime.cloud.includes('outline'),mode==='held');
    assert.equal(f.getJob(job).billing.calls.outline.state,mode==='reply'?'settled':'unsent');
    assert.equal(f.runtime.clips.length,8);
  });
});

test('取消后到达的模型响应只结原账，不能登记检查点或候选',async t=>{
  const request=Promise.withResolvers();
  const arrived=Promise.withResolvers();
  const f=await fixture(t,{onModel:async phase=>{arrived.resolve(phase);await request.promise;}});
  t.after(()=>request.resolve());
  const job=await f.proposal(await f.make());
  assert.equal((await f.action(job,'confirm')).status,200);
  try {
    assert.equal(await arrived.promise,'outline');
    assert.equal((await f.action(job,'cancel')).status,200);
  } finally { request.resolve(); }
  await waitFor(()=>f.getJob(job).billing.calls.outline.state==='settled','迟到结算');
  assert.equal(f.getJob(job).status,'cancelled');
  assert.deepEqual(f.work(job).replies,{});
  assert.deepEqual(f.work(job).stages,{});
  assert.equal(f.work(job).candidate,undefined);
  assert.equal(f.detail(job).classroom,null);
  assert.equal((await f.action(job,'confirm')).status,409);
});

test('候选及发布事务失败均可重试，完整归档与已完成阶段复用',async t=>{
  const f=await fixture(t);
  const job=await f.proposal(await f.make());
  const store=f.runtime.app.store;
  const mutate=store.mutate;
  let failStatus='published';
  store.mutate=fn=>mutate(async (draft,...args)=>{
    const before=Object.values(draft.videoClassrooms.jobs).map(item=>item.status);
    const result=await fn(draft,...args);
    if (failStatus && Object.values(draft.videoClassrooms.jobs).some((item,index)=>item.status===failStatus && before[index]!==failStatus)) {
      failStatus=null;
      throw Error('模拟 Store 提交失败');
    }
    return result;
  });
  assert.equal((await f.action(job,'confirm')).status,200);
  assert.match((await f.status(job,'failed')).failureMessage,/Store 提交失败/);
  assert.equal(f.detail(job).classroom,null);
  const candidates=path.join(f.course.workDir,'classroom',job.classroomId);
  const saved=await fs.readdir(candidates);
  assert.equal(saved.length,1);
  assert.ok(f.work(job).stages['audio-8']);
  const retry=(await f.action(job,'retry')).value;
  await f.status(retry,'published');
  assert.equal(f.runtime.cloud.length,10);
  assert.equal(f.runtime.clips.length,8);
  assert.deepEqual(await fs.readdir(candidates),saved);
  assert.equal(f.detail(retry).classroom.artifactId,saved[0]);
});

test('SDK 默认动作只用于完整的空动作回复，传输截断保留账目且不发布',async t=>{
  let result='[]';
  const f=await fixture(t,{onModel:phase=>phase.startsWith('actions-') ? result : undefined});
  const item={...f.make(),sceneMix:['slide']};
  for(result of ['[]','']) {
    const job=await f.proposal(item);
    assert.equal((await f.action(job,'confirm')).status,200);
    await f.status(job,'published');
    const archive=await f.ok(f.detail(job).classroom.artifactUrl);
    assert.deepEqual(archive.scenes[0].actions.map(action=>action.type),['spotlight','speech']);
  }
  assert.deepEqual(f.runtime.clips,['冻结提纲。','冻结提纲。']);
  assert.deepEqual(f.runtime.cloud,['cast','content-1','actions-1','cast','content-1','actions-1']);

  await f.stop();
  await f.restart({onModel:phase=>phase.startsWith('actions-') ? Response.json({
    usage:{prompt_tokens:40,completion_tokens:20},
    choices:[{finish_reason:'length',message:{content:'[{"type":"text","content":"未完成的讲稿"}]'}}],
  }) : undefined});
  const incomplete=await f.proposal(item);
  assert.equal((await f.action(incomplete,'confirm')).status,200);
  const failed=await f.status(incomplete,'failed');
  assert.equal(failed.failureCode,'CLASSROOM_GENERATION_UPSTREAM');
  assert.equal(f.runtime.app.store.getSnapshot().videoClassrooms.jobs[incomplete.id].billing.calls['actions-1'].state,'settled');
  assert.equal(f.work(incomplete).replies['actions-1'],undefined);
  assert.equal(f.detail(incomplete).classroom,null);
  assert.deepEqual(f.runtime.clips,[]);
  assert.deepEqual(f.runtime.cloud,['cast','content-1','actions-1']);
  const retry=await f.action(incomplete,'retry');
  assert.equal(retry.status,200,JSON.stringify(retry.value));
  assert.equal((await f.status(retry.value,'failed')).failureCode,'CLASSROOM_CHECKPOINT_PROMPT_CHANGED');
  assert.deepEqual(f.runtime.cloud,['cast','content-1','actions-1'],'同一笔已结算截断的讲稿不得重发');
  assert.equal(f.detail(retry.value).classroom,null);
});
