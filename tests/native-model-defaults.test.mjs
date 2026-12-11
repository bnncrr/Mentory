import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import {dispatchAppRequest} from './fixtures/browser-dispatch.mjs';
import {wireFixture,waitFor} from './fixtures/tutor-wire.mjs';
import {bootUpstream} from '../server/runtime/bootstrap.mjs';
import {saveTeacherModel} from '../server/runtime/teacher-models.mjs';

test('native teacher defaults survive restart, while turn choices and rooms keep their own routes',{timeout:90000},async t=>{
  const f=await wireFixture({inProcess:true});
  t.after(async()=>{
    await f.close();
    await rm(f.directory,{recursive:true,force:true});
  });
  const start=()=>f.start({discoveredModels:['deepseek-v4-pro']});
  await start();
  const {course,teacher:first}=await f.api('/api/courses',{name:'选模验收',teacherName:'同名老师'});
  const {teacher:second}=await f.api('/api/courses/'+course.id+'/teachers',{name:first.name});
  const {group}=await f.api('/api/courses/'+course.id+'/groups',{name:'公开讨论',teacherIds:[first.id,second.id]});
  const route=id=>'/api/teachers/'+id+'/model';
  const roster=path.join(f.dataDir,'harness','bot','state.json');
  const binding=id=>f.app.store.getTeacher(id).runtimeBotId;
  const readNative=async()=>JSON.parse(await readFile(roster,'utf8'));
  const readSelection=async id=>(await f.api(route(id))).selection;
  async function save(id,effort){
    const {connectionId,modelRevision}=await f.api(route(id));
    const result=await dispatchAppRequest(f.app,route(id),{method:'PATCH',
      headers:{'content-type':'application/json','x-mentory-workspace':f.app.store.getWorkspace().id},
      body:JSON.stringify({connectionId,modelRevision,model:'deepseek-flash',effort})});
    assert.equal(result.status,200,result.body.toString());
    assert.deepEqual(JSON.parse(result.body).selection,{model:'deepseek-flash',effort});
    return connectionId;
  }
  async function send(id,expected,extra={},model='deepseek-flash'){
    const index=f.calls.length;
    f.queue.push({text:'按本轮模型继续。'});
    const {runId}=await f.api('/api/messages',{teacherId:id,text:'请继续。',requestId:randomUUID(),...extra});
    const run=await f.finished(runId);
    assert.equal(f.calls.length-index,1);
    assert.equal(f.calls[index].model,model);
    assert.equal(f.calls[index].output_config?.effort,expected);
    assert.equal(run.modelSelection.model,model);
    assert.equal(run.modelSelection.effort,expected);
    return run;
  }

  const connectionId=await save(first.id,'low');
  assert.ok(binding(first.id),'saving an empty conversation must persist the default on its native Bot');
  assert.equal((await readNative()).bots[binding(first.id)].effort,'low');
  await f.app.store.setTeacherModel(second.id,connectionId,{model:'deepseek-v4-pro',effort:'high'});
  await send(second.id,'high',{},'deepseek-v4-pro');
  await save(group.id,'max');
  await send(group.id,'max',{groupTarget:{mode:'named',ids:[first.id]}});
  await send(first.id,'max',{modelSelection:{model:'deepseek-flash',effort:'max'}});
  assert.equal((await readNative()).bots[binding(first.id)].effort,'low');
  const entered=Promise.withResolvers(), resume=Promise.withResolvers();
  f.queue.push(async request=>{
    entered.resolve(request.output_config?.effort);
    await resume.promise;
    return {text:'原轮继续。'};
  });
  const active=await f.api('/api/messages',{teacherId:first.id,text:'这轮保持已选档位。',requestId:randomUUID()});
  try{
    assert.equal(await entered.promise,'low');
    await save(first.id,'high');
  }finally{resume.resolve();}
  assert.equal((await f.finished(active.runId)).modelSelection.effort,'low');
  await send(first.id,'high');
  await save(first.id,'low');
  const firstBot=binding(first.id),secondBot=binding(second.id);
  const firstSession=f.app.store.getTeacher(first.id).upstreamSessionId;
  await f.stop();
  const native=await readNative();
  native.bots[firstBot].effort='high';
  native.bots[secondBot].effort='low';
  await writeFile(roster,JSON.stringify(native));
  await start();
  assert.equal((await readSelection(first.id)).effort,'high');
  assert.deepEqual(await readSelection(second.id),{model:'deepseek-v4-pro',effort:'low'});
  await send(first.id,'high');
  await send(second.id,'low',{},'deepseek-v4-pro');
  await send(group.id,'max',{groupTarget:{mode:'named',ids:[second.id]}});
  assert.equal(binding(first.id),firstBot);
  assert.equal(f.app.store.getTeacher(first.id).upstreamSessionId,firstSession);

  const delegationOffset=f.calls.length;
  f.queue.push({tool:'consult_teacher',input:{courseId:course.id,teacherId:second.id,question:'请核对公开题设。'}},
    {text:'已核对题设。'},{text:'指定的老师已经核对。'});
  const delegation=await f.api('/api/messages',{teacherId:'advisor',text:'请第二位老师核对题设。',requestId:randomUUID()});
  await f.finished(delegation.runId);
  assert.deepEqual(f.calls.slice(delegationOffset).map(call=>[call.model,call.output_config?.effort]),
    [['deepseek-flash','max'],['deepseek-v4-pro','low'],['deepseek-flash','max']]);

  f.queue.push({text:'这次请求中断。',error:'fixture turn failure'});
  const interrupted=await f.api('/api/messages',{teacherId:first.id,text:'保留这次选择。',requestId:randomUUID()});
  const previous=await waitFor(()=>{
    const run=f.app.store.getRun(interrupted.runId);
    return run?.status==='error' && run;
  },'本轮失败');
  assert.equal(previous.modelSelection.effort,'high');
  await save(first.id,'max');
  const offset=f.calls.length;
  f.queue.push({text:'仍用原模型档位完成。'});
  const retry=await f.api('/api/runs/'+previous.id+'/retry',{});
  const recovered=await f.finished(retry.runId);
  assert.equal(f.calls[offset].output_config?.effort,'high');
  assert.equal(recovered.userMessageId,previous.userMessageId);
  assert.equal((await readSelection(first.id)).effort,'max');

  const originalProfile=f.app.config.id;
  const originalFields=(await readNative()).bots[firstBot];
  const callsBeforeSwitch=f.calls.length;
  const switched=await f.api('/api/settings',{id:'new',protocol:'deepseek',baseUrl:f.origin+'/alternate',
    model:'deepseek-flash',apiKey:'fixture-connection-two'});
  assert.notEqual(switched.id,originalProfile);
  const alternate=await f.api(route(first.id));
  assert.notEqual(alternate.connectionId,connectionId);
  assert.equal(alternate.selection.effort,'max');
  assert.deepEqual((await readNative()).bots[firstBot],originalFields,'reading defaults must not start a Bot');
  const blocked=await f.request('/api/messages',{teacherId:first.id,text:'暂未同意传给新连接。',requestId:randomUUID()});
  assert.equal(blocked.status,409);
  assert.equal(blocked.value.code,'MODEL_CONNECTION_CONSENT_REQUIRED');
  await save(first.id,'low');
  assert.equal(f.calls.length,callsBeforeSwitch,'saving never sends a prompt or confirms the connection');
  assert.equal((await f.api(route(first.id))).pendingConnectionConsent.id,alternate.pendingConnectionConsent.id);
  await send(first.id,'low',{connectionConsent:alternate.pendingConnectionConsent.id});
  const alternateNative=(await readNative()).bots[firstBot];
  assert.equal(alternateNative.mentoryModelConnection,alternate.connectionId);
  assert.equal(alternateNative.mentoryModelArchive[connectionId].effort,'max');
  await save(second.id,'low');
  const scheduledOffset=f.calls.length;
  f.queue.push({text:'按当前老师的默认档位完成定时交付。'});
  await f.api('/api/scheduled-tasks',{action:'create',teacherId:second.id,title:'定时归属',prompt:'请继续定时任务。',
    when:{kind:'at',at:new Date(Date.now()+1300).toISOString()}});
  const scheduled=await waitFor(()=>Object.values(f.app.store.getSnapshot().runs)
    .find(run=>run.teacherId===second.id && run.origin==='native-schedule' && run.status==='complete'),'原生定时交付');
  assert.equal(scheduled.modelSelection.effort,'low');
  assert.equal(f.calls[scheduledOffset].output_config?.effort,'low');

  await f.api('/api/settings',{id:originalProfile});
  const restored=await f.api(route(first.id));
  assert.equal(restored.connectionId,connectionId);
  assert.equal(restored.selection.effort,'max');
  assert.equal((await readNative()).bots[firstBot].mentoryModelConnection,alternate.connectionId);
  await send(first.id,'max',{connectionConsent:restored.pendingConnectionConsent.id});
  assert.equal((await readNative()).bots[firstBot].mentoryModelArchive[alternate.connectionId].effort,'low');
  assert.equal(binding(first.id),firstBot);
  assert.equal(f.app.store.getTeacher(first.id).upstreamSessionId,firstSession);

  await f.api('/api/settings',{id:switched.id,baseUrl:f.origin+'/edited-alternate',model:'deepseek-flash',
    apiKey:'fixture-connection-two'});
  const edited=await f.api(route(first.id));
  assert.notEqual(edited.connectionId,alternate.connectionId);
  assert.equal(edited.selection.effort,'max');
  assert.equal((await readNative()).bots[firstBot].mentoryModelArchive[alternate.connectionId].effort,'low');
  await f.api('/api/settings',{id:originalProfile});
  const config={...f.app.config,baseURL:f.app.config.baseUrl,home:path.join(f.dataDir,'harness'),teacherOnlyMemory:true};
  await f.stop();
  const host=await bootUpstream(config);
  try{
    const nativeBot=host.bots.botOf(firstBot);
    const original=structuredClone(nativeBot);
    const prior=host.bots.save({required:true});
    const failed=saveTeacherModel({botOf:id=>host.bots.botOf(id),save:options=>host.bots.save({
      ...options,beforeSnapshot:()=>{
        const rollback=options.beforeSnapshot();
        // The native write must fail after applying fields, before serializing them.
        host.bots.state.fixtureInvalid=1n;
        return ()=>{delete host.bots.state.fixtureInvalid;rollback();};
      },
    })},config,first,nativeBot,{model:'deepseek-flash',effort:'low'});
    const later=host.bots.save({required:true});
    await assert.rejects(failed,/BigInt/);
    await Promise.all([prior,later]);
    assert.deepEqual(nativeBot,original);
    assert.equal((await readNative()).bots[firstBot].effort,'max');
  }finally{await host.close();}
});
