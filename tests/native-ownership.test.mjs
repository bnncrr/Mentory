import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import {wireFixture} from './fixtures/tutor-wire.mjs';
import {groupBinding,groupForNativeRoom,nativeCourseRoomName,nativeTeacherId,teacherBinding} from '../server/runtime/native-ownership.mjs';

test('an exact native claim is required, and ambiguous claims never inherit an ID hint',()=>{
  const teacher={id:'teacher-甲',runtimeBotId:'wrong'};
  const line='[mindalong-teacher-id:teacher-甲]';
  const bot={id:'right',instructions:'身份\r\n'+line};
  const wrong={id:'wrong',mindalongTeacherId:'teacher-乙'};
  const state={bots:{right:bot,wrong},rooms:{}};
  assert.equal(teacherBinding(state,teacher).bot,bot);
  assert.equal(nativeTeacherId({instructions:'仅是正文 '+line}),undefined);
  assert.equal(nativeTeacherId({...bot,mindalongTeacherId:wrong.mindalongTeacherId}),undefined);
  assert.equal(teacherBinding({bots:{wrong}},teacher).conflict,true);
  assert.equal(teacherBinding({bots:{}},{id:'new-teacher'}).conflict,false);
  assert.deepEqual(teacherBinding({bots:{right:bot,duplicate:{...bot,id:'duplicate'}}},teacher),
    {bot:undefined,conflict:true});
  const group={id:'original-group',runtimeRoomId:'wrong'};
  const room={id:'right',name:nativeCourseRoomName(group)};
  assert.equal(groupBinding({rooms:{right:room,wrong:{id:'wrong',name:'另一间原生房间'}}},group).room,room);
  assert.equal(groupBinding({rooms:{}},group).conflict,true);
  assert.equal(groupForNativeRoom({rooms:{right:room,duplicate:{...room,id:'duplicate'}}},[group],room),undefined);
});

test('native DS Bot finds the original teachers and rooms after contact hints are swapped', {timeout:90000}, async t=>{
  const f=await wireFixture({inProcess:true});
  t.after(async()=>{
    await f.close();
    await rm(f.directory,{recursive:true,force:true});
  });
  await f.start();
  const {course,teacher:first}=await f.api('/api/courses',{name:'归属验收',teacherName:'同名老师'});
  const {teacher:second}=await f.api('/api/courses/'+course.id+'/teachers',{name:first.name});
  const courseUrl='/api/courses/'+course.id;
  const roster=[first.id,second.id];
  const {group:left}=await f.api(courseUrl+'/groups',{name:'左侧讨论',teacherIds:roster});
  const {group:right}=await f.api(courseUrl+'/groups',{name:'右侧讨论',teacherIds:roster});
  const privateFacts=['我的私人作品叫河岸笔记。','我的私人作品叫山路札记。'];
  const identities=['FIRST-PRIVATE-TEACHING-STYLE','SECOND-PRIVATE-TEACHING-STYLE'];
  const publicHistory=['仅在左侧讨论写过的代号是松林。','仅在右侧讨论写过的代号是竹林。'];
  const get=id=>f.app.store.getTeacher(id);
  const say=text=>({text});
  async function turn(id,text,responses,extra={}){
    const offset=f.calls.length;
    f.queue.push(...responses);
    const {runId}=await f.api('/api/messages',{teacherId:id,text,requestId:randomUUID(),...extra});
    const run=await f.finished(runId);
    assert.equal(f.queue.length,0);
    assert.equal(f.calls.length-offset,responses.length);
    return {run,wire:JSON.stringify(f.calls.slice(offset))};
  }
  const groupTarget={mode:'named',ids:[first.id]};
  for(const [index,teacher] of [first,second].entries()){
    await writeFile(path.join(get(teacher.id).instructionDir,'identity.md'),identities[index]);
    const fact=privateFacts[index];
    const text='请长期记住。'+fact;
    const {wire}=await turn(teacher.id,text,[{tool:'remember',input:{text:fact}},say('个人记忆已保存。')]);
    assert.ok(wire.includes('recall finds it now'));
    assert.ok(wire.includes(identities[index]));
    assert.ok(!wire.includes(identities[1-index]));
  }
  await turn(left.id,publicHistory[0],[{tool:'group_todo',input:{action:'add',text:'左群待办标识'}},say('本群已记录。')],{groupTarget});
  await turn(right.id,publicHistory[1],[{tool:'group_todo',input:{action:'add',text:'右群待办标识'}},say('本群已记录。')],{groupTarget});
  const secretTurn=await turn(first.id,'请发一张本机凭据测试卡。',[
    {tool:'request_secret',input:{name:'MENTORY_OWNER_TEST',purpose:'合成授权归属测试。'}},
  ]);
  const secret=f.app.store.getMessage(first.id,secretTurn.run.assistantMessageId).secretRequests[0];
  const questionTurn=await turn(second.id,'先给我一个选项确认。',[
    {tool:'ask_user',intro:'先确认下一步。',input:{question:'想先看哪个步骤？',options:[{label:'条件'},{label:'例题'}]}},
  ]);
  const question=f.app.store.getMessage(second.id,questionTurn.run.assistantMessageId).question;
  const schedules='/api/scheduled-tasks';
  const schedule=async target=>{
    const {tasks}=await f.api(schedules,{action:'create',teacherId:target,title:'归属测试 '+target,
      prompt:'请继续本对话。',when:{kind:'at',at:new Date(Date.now()+86400_000).toISOString()}});
    const task=tasks.find(item=>item.title==='归属测试 '+target);
    assert.ok(task);
    return task.id;
  };
  const leftSchedule=await schedule(left.id);
  const rightSchedule=await schedule(right.id);
  const capabilities='/api/settings/capabilities';
  const capabilityName='ownership-fixture';
  const library=await f.api(capabilities,{action:'save',name:capabilityName,kind:'skill',
    description:'合成的老师归属验证',content:'按本次任务继续。'});
  const capability=library.items.find(item=>item.name===capabilityName);
  assert.ok(capability?.revision);
  const owners=roster.map(id=>({bot:get(id).runtimeBotId,session:get(id).upstreamSessionId}));
  const rooms=[get(left.id).runtimeRoomId,get(right.id).runtimeRoomId];
  assert.notEqual(owners[0].bot,owners[1].bot);
  assert.notEqual(owners[0].session,owners[1].session);
  assert.notEqual(rooms[0],rooms[1]);

  for(const [index,id] of roster.entries())
    await f.app.store.updateTeacher(id,{runtimeBotId:owners[1-index].bot,upstreamSessionId:owners[1-index].session});
  for(const [index,group] of [left,right].entries())
    await f.app.store.updateTeacher(group.id,{runtimeRoomId:rooms[1-index]});
  await f.app.store.renameCourseTeacher(course.id,second.id,{name:'改名后的老师'});
  await f.stop();
  const nativePath=path.join(f.dataDir,'harness','bot','state.json');
  const native=JSON.parse(await readFile(nativePath,'utf8'));
  delete native.bots[owners[0].bot].mindalongTeacherId;
  native.bots[owners[0].bot].capabilities=[capabilityName];
  await writeFile(nativePath,JSON.stringify(native));
  await f.start();

  const details=await Promise.all(roster.map(id=>f.api('/api/teachers/'+id)));
  assert.deepEqual(details[0].secretRequests.map(item=>item.id),[secret.id]);
  assert.deepEqual(details[1].secretRequests,[]);
  assert.equal(details[0].pendingQuestion,undefined);
  assert.equal(details[1].pendingQuestion.id,question.id);
  const rejectSecret=await f.request('/api/teachers/'+second.id+'/secret-requests/'+secret.id,{action:'decline'});
  assert.equal(rejectSecret.status,404);
  const foreignAnswer=await f.request('/api/messages',{teacherId:first.id,questionAnswer:{id:question.id,selected:['条件']}});
  assert.equal(foreignAnswer.status,409);
  for(const [group,taskId] of [[left,leftSchedule],[right,rightSchedule]]){
    const {tasks}=await f.api(schedules+'?teacherId='+group.id);
    assert.deepEqual(tasks.map(item=>item.id),[taskId]);
  }
  const attachmentOrder=data=>roster.map(id=>data.teachers.find(teacher=>teacher.id===id).attached);
  assert.deepEqual(attachmentOrder(await f.api(capabilities)),[[capabilityName],[]]);
  const detach=teacherId=>f.api(capabilities,{action:'attach',teacherId,name:capabilityName,
    revision:capability.revision,attached:false});
  // The revision key is tied to this running instance.
  capability.revision=(await f.api(capabilities)).items.find(item=>item.name===capabilityName).revision;
  assert.deepEqual(attachmentOrder(await detach(second.id)),[[capabilityName],[]]);
  assert.deepEqual(attachmentOrder(await detach(first.id)),[[],[]]);

  const {files}=await f.api(courseUrl+'/memory/files');
  for(const [index,id] of roster.entries()){
    const rows=files.filter(file=>file.scope===id);
    assert.ok(rows.length,'bound teacher must have its own memory documents');
    const documents=await Promise.all(rows.map(async file=>(await f.fetchApp(file.url)).text()));
    assert.ok(documents.some(document=>document.includes(privateFacts[index])),'memory scope must use the owning Bot');
    assert.ok(documents.every(document=>!document.includes(privateFacts[1-index])));
  }
  for(const [index,group] of [left,right].entries()){
    const {groupWork}=await f.api('/api/teachers/'+group.id);
    assert.deepEqual(groupWork.todos.map(item=>item.text),[index===0?'左群待办标识':'右群待办标识']);
  }
  await schedule(second.id);

  for(const [index,id] of roster.entries()){
    const {wire}=await turn(id,'接着刚才的私聊。',[say('继续上次的讨论。')],
      index===1?{questionAnswer:{id:question.id,selected:['条件']}}:{});
    assert.ok(wire.includes(privateFacts[index]) && wire.includes(identities[index]));
    assert.ok(!wire.includes(privateFacts[1-index]) && !wire.includes(identities[1-index]));
    assert.equal(get(id).runtimeBotId,owners[index].bot);
    assert.equal(get(id).upstreamSessionId,owners[index].session);
  }
  assert.equal(get(second.id).name,'改名后的老师');
  for(const [index,group] of [left,right].entries()){
    const {wire,run}=await turn(group.id,'接着刚才本群的讨论。',[say('接着本群的话题。')],{groupTarget});
    assert.ok(wire.includes(publicHistory[index]));
    assert.ok(!wire.includes(publicHistory[1-index]));
    assert.ok(privateFacts.every(fact=>!wire.includes(fact)));
    assert.equal(f.app.store.getMessage(group.id,run.assistantMessageId)?.authorTeacherId ??
      f.app.store.getMessages(group.id).filter(message=>message.role==='assistant').at(-1)?.authorTeacherId,first.id);
    assert.equal(get(group.id).runtimeRoomId,rooms[index]);
  }
  const repaired=JSON.parse(await readFile(nativePath,'utf8'));
  assert.deepEqual(Object.keys(repaired.bots).sort(),Object.keys(native.bots).sort());
  assert.deepEqual(Object.keys(repaired.rooms).sort(),Object.keys(native.rooms).sort());
  assert.deepEqual(owners.map(({bot})=>repaired.bots[bot].mindalongTeacherId),roster);
});
