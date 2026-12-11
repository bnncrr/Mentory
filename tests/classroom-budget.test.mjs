import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {reserveClassroomCall} from '../server/classroom-budget.mjs';
import {wireFixture,waitFor} from './fixtures/tutor-wire.mjs';
import {submitVideoProposal,videoExecution} from './fixtures/classroom-recovery.mjs';
import {seedVideo,videoEndpoint} from './fixtures/classroom-portable.mjs';
import {productClassroom} from './fixtures/classroom-product.mjs';
import {prepareClassroomArtifact} from '../server/classroom-artifact.mjs';

test('原生任务保留高于原次数上限的用量记录并防止重复请求',()=>{
  const job={billing:{calls:{}}};
  for(let index=0;index<40;index++)reserveClassroomCall(job,'phase-'+index,1);
  assert.equal(Object.keys(job.billing.calls).length,40);
  assert.equal(Object.hasOwn(job.billing,'held'),false);
  assert.throws(()=>reserveClassroomCall(job,'phase-39',1),{code:'CLASSROOM_BUDGET_REQUEST_CONFLICT'});
});

async function fixture(t,{reply,preflight,beforePin}={}) {
  const f=await wireFixture({inProcess:true});
  t.after(()=>f.close());
  const voiceFile=path.join(f.directory,'voice.onnx');
  await writeFile(voiceFile,'synthetic voice');
  const calls=[];
  let pins=0;
  const start=()=>f.start({
    baseUrl:'https://api.deepseek.com',classroomProvider:undefined,
    classroomTtsModels:{
      pin:async ()=>{
        await beforePin?.(++pins,voiceFile);
        return {spec:{id:'synthetic',requiredFiles:['voice.onnx']},directory:f.directory,source:'test'};
      },
      close:async ()=>{},
    },
    classroomTtsPreflight:preflight ?? (async ()=>{}),
    classroomFetch:async (url,init)=>{
      assert.equal(url,'https://api.deepseek.com/chat/completions');
      assert.equal(init.headers.Authorization,'Bearer synthetic-local-wire-only');
      const payload=JSON.parse(init.body);
      calls.push(payload);
      if (reply) return reply(payload,calls.length);
      return Response.json({usage:{prompt_tokens:40,completion_tokens:20},
        choices:[{finish_reason:'stop',message:{content:'{}'}}]});
    },
  });
  await start();
  const {course}=await f.app.store.createCourse({name:'课堂预算测试'});
  const makeItem=({materialRefs,classroomId}={})=>({classroomId,title:'冻结标题',goal:'冻结目标',
    outline:['冻结提纲'],sources:materialRefs});
  const propose=async item=>submitVideoProposal(f.app,course,item,await videoExecution(f.app));
  const jobRequest=(job,action='confirm',extra={})=>f.request(videoEndpoint(course.id,job.classroomId)+'/jobs/'+job.id,{
    action,operationId:randomUUID(),...extra,
  });
  const readJob=job=>f.app.store.videoClassrooms.getJob(course.id,job.classroomId,job.id);
  const failed=job=>waitFor(()=>{
    const saved=readJob(job);
    return saved.status==='failed' && saved;
  },'生成失败');
  return {f,course,calls,voiceFile,makeItem,propose,jobRequest,failed,start,readJob};
}

test('确认后生成仍使用提案冻结目标，忽略 room 随后的标题和提纲',async t=>{
  const x=await fixture(t);
  const job=await x.propose(await x.makeItem());
  await x.f.app.store.mutate(draft=>{
    const room=draft.videoClassrooms.rooms[job.classroomId];
    Object.assign(room,{title:'被替换的标题',goal:'被替换的目标',outline:['被替换的提纲']});
  });
  assert.equal((await x.jobRequest(job)).status,200);
  const failed=await x.failed(job);
  assert.equal(failed.failureCode,'CLASSROOM_GENERATION_SCENE');
  const prompt=JSON.stringify(x.calls[0].messages);
  for (const value of ['冻结标题','冻结目标','冻结提纲']) assert.ok(prompt.includes(value));
  assert.ok(!prompt.includes('被替换的'));
});

test('换连接密钥、换同尺寸 TTS 文件或改来源后均无生成请求',async t=>{
  const x=await fixture(t);
  const material=await x.f.app.store.uploadMaterial({courseId:x.course.id,name:'引用.md',mime:'text/markdown',
    data:Buffer.from('确凿的课堂资料').toString('base64')});
  const item=await x.makeItem({materialRefs:[{materialId:material.id,quote:'确凿的课堂资料'}]});
  const job=await x.propose(item);
  const original=await readFile(material.path);
  await writeFile(material.path,'资料变化');
  assert.equal((await x.jobRequest(job)).value.code,'CLASSROOM_SOURCE_CHANGED');
  await writeFile(material.path,original);
  const connectionJob=await x.propose(item);
  const key=await readFile(x.f.keyFile);
  await writeFile(x.f.keyFile,'replacement-key');
  assert.equal((await x.jobRequest(connectionJob)).value.code,'CLASSROOM_CONNECTION_CHANGED');
  await writeFile(x.f.keyFile,key);
  const voiceJob=await x.propose(item);
  await writeFile(x.voiceFile,'synthetic noise');
  assert.equal((await x.jobRequest(voiceJob)).value.code,'CLASSROOM_TTS_CHANGED');
  assert.equal(x.calls.length,0);
});

test('合成器预检失败在模型调用之前结束任务',async t=>{
  const x=await fixture(t,{preflight:async ()=>{
    throw Object.assign(new Error('坏的语音权重'),{code:'CLASSROOM_TTS_LOAD_FAILED'});
  }});
  const job=await x.propose(await x.makeItem());
  assert.equal((await x.jobRequest(job)).status,200);
  const failed=await x.failed(job);
  assert.equal(failed.failureCode,'CLASSROOM_TTS_LOAD_FAILED');
  assert.deepEqual(failed.billing,{calls:{}});
  assert.equal(x.calls.length,0);
});

test('请求占款后语音版本变化会在发送前退回全部占款',async t=>{
  const x=await fixture(t,{beforePin:async (count,file)=>{
    if (count===4) await writeFile(file,'synthetic noise');
  }});
  const job=await x.propose(await x.makeItem());
  assert.equal((await x.jobRequest(job)).status,200);
  const failed=await x.failed(job);
  assert.equal(failed.failureCode,'CLASSROOM_TTS_CHANGED');
  assert.deepEqual(failed.billing,{calls:{outline:{state:'unsent',amount:0}}});
  assert.equal(x.calls.length,0);
});

test('最后一次语音检查期间修改资料或密钥仍会阻止发送',async t=>{
  for (const kind of ['source','connection']) await t.test(kind,async t=>{
    let changeFile;
    const x=await fixture(t,{beforePin:async count=>{
      if (count===4) await writeFile(changeFile,'送出前换过');
    }});
    const material=await x.f.app.store.uploadMaterial({courseId:x.course.id,name:'引用.md',mime:'text/markdown',
      data:Buffer.from('稳定引用').toString('base64')});
    changeFile=kind==='source' ? material.path : x.f.keyFile;
    const item=await x.makeItem({materialRefs:[{materialId:material.id,quote:'稳定引用'}]});
    const job=await x.propose(item);
    assert.equal((await x.jobRequest(job)).status,200);
    const failed=await x.failed(job);
    assert.equal(failed.failureCode,kind==='source' ? 'CLASSROOM_SOURCE_CHANGED' : 'CLASSROOM_CONNECTION_CHANGED');
    assert.equal(failed.billing.calls.outline.state,'unsent');
    assert.equal(x.calls.length,0);
  });
});

test('更换语音后的同内容重提产生新提案，原提案不能付款',async t=>{
  const x=await fixture(t);
  const classroomId=randomUUID();
  const scope={courseId:x.course.id,classroomId,strict:true};
  const source=await productClassroom(scope);
  try{
    await seedVideo(x.f.app.store,x.course,await prepareClassroomArtifact(source.artifactFile,scope),{id:classroomId});
  }finally{await source.cleanup();}
  const first=x.makeItem({classroomId});
  const original=await x.propose(first);
  await writeFile(x.voiceFile,'synthetic noise');
  assert.equal((await x.jobRequest(original)).value.code,'CLASSROOM_TTS_CHANGED');
  const fresh=await x.propose(first);
  assert.notEqual(fresh.id,original.id);
  assert.equal(fresh.inputDigest,original.inputDigest);
  assert.equal((await x.jobRequest(fresh)).status,200);
  await x.failed(fresh);
  assert.deepEqual(x.calls.map(call=>call.messages[0].role),['system','system']);
});

test('未生成即取消的新版提案可由现有重试操作首次授权',async t=>{
  const x=await fixture(t);
  const original=await x.propose(await x.makeItem());
  assert.equal((await x.jobRequest(original,'cancel')).status,200);
  const restarted=await x.jobRequest(original,'retry');
  assert.equal(restarted.status,200);
  assert.equal(x.readJob(restarted.value).consent.messageId,original.origin.messageId);
  await x.failed(restarted.value);
  assert.deepEqual(x.calls.map(call=>call.messages[0].role),['system','system']);
});

test('已结算失败保留原用量；没有可用结果的阶段必须重新提出并确认',async t=>{
  const x=await fixture(t,{reply:async ()=>Response.json({usage:{prompt_tokens:40,completion_tokens:5000},
    choices:[{finish_reason:'stop',message:{content:'{}'}}]})});
  const job=await x.propose(await x.makeItem());
  assert.equal((await x.jobRequest(job,'confirm')).status,200);
  const failed=await x.failed(job);
  assert.deepEqual(Object.keys(failed.billing.calls),['outline','outline-repair']);
  assert.ok(Object.values(failed.billing.calls).every(call=>call.state==='settled' && call.amount>0));
  const ledger=structuredClone(failed.billing);
  const requestCount=x.calls.length;
  assert.equal(requestCount,2);
  const retry=await x.jobRequest(job,'retry');
  assert.equal(retry.status,200);
  const blocked=await x.failed(retry.value);
  assert.equal(blocked.failureCode,'CLASSROOM_CHECKPOINT_PROMPT_CHANGED');
  assert.deepEqual(blocked.billing,{calls:{}});
  assert.equal(x.calls.length,requestCount);
  assert.deepEqual(x.readJob(job).billing,ledger);

  const fresh=await x.propose(await x.makeItem());
  assert.notEqual(fresh.id,job.id);
  assert.equal(fresh.status,'pending');
  assert.equal(x.calls.length,requestCount);
  assert.equal((await x.jobRequest(fresh,'confirm')).status,200);
  assert.deepEqual((await x.failed(fresh)).billing,ledger);
  assert.equal(x.calls.length,requestCount*2);
  assert.deepEqual(x.readJob(job).billing,ledger);
});

test('课堂结果不可续用时提示重新提出，不误报资料或设置变化',async ()=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,'addEventListener');
  Object.defineProperty(globalThis,'addEventListener',{configurable:true,value:()=>{}});
  try{
    const {renderVideoJob}=await import('../public/video-stage.js');
    const job={id:randomUUID(),status:'failed',failureCode:'CLASSROOM_CHECKPOINT_PROMPT_CHANGED'};
    const html=renderVideoJob(job);
    assert.match(html,/先前的生成结果无法继续使用，需要重新提出并确认。/);
    assert.match(html,/data-video-action="prepare"/);
    assert.doesNotMatch(html,/data-video-action="retry"|课程资料、模型连接或语音设置有变化/);
    assert.match(renderVideoJob({...job,failureCode:'CLASSROOM_SOURCE_CHANGED'}),/课程资料、模型连接或语音设置有变化/);
  }finally{
    if(previous)Object.defineProperty(globalThis,'addEventListener',previous);
    else delete globalThis.addEventListener;
  }
});

test('未知提交跨重启保留账目，可继续重试同一阶段',async t=>{
  const x=await fixture(t,{reply:async ()=>{throw new Error('模拟已提交后连接断开');}});
  const job=await x.propose(await x.makeItem());
  assert.equal((await x.jobRequest(job)).status,200);
  const failed=await x.failed(job);
  assert.equal(failed.failureCode,'CLASSROOM_BUDGET_UNKNOWN');
  assert.equal(failed.billing.calls.outline.state,'unknown');
  assert.equal(Object.hasOwn(failed.billing.calls.outline,'amount'),false);
  assert.equal(Object.hasOwn(failed.billing,'held'),false);
  await x.f.stop();
  await x.start();
  const replay=await x.jobRequest(job,'retry');
  assert.equal(replay.status,200);
  await x.failed(replay.value);
  assert.deepEqual((await x.failed(job)).billing,failed.billing);
  const third=await x.jobRequest(replay.value,'retry');
  assert.equal(third.status,200);
  await x.failed(third.value);
  assert.equal(x.calls.length,3);
});

test('缺失学生授权的独立视频提案可读取和取消，生成被拒绝',async t=>{
  const x=await fixture(t);
  const job=await x.propose(x.makeItem());
  await x.f.app.store.mutate(draft=>{delete draft.videoClassrooms.jobs[job.id].origin;});
  assert.equal((await x.f.api(videoEndpoint(x.course.id,job.classroomId))).jobs[0].id,job.id);
  assert.equal((await x.jobRequest(job)).value.code,'CLASSROOM_CONSENT_REQUIRED');
  assert.equal((await x.jobRequest(job,'cancel')).value.status,'cancelled');
  assert.equal(x.calls.length,0);
});
