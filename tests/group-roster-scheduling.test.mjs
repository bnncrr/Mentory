import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {rm} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {wireFixture,waitFor} from './fixtures/tutor-wire.mjs';

test('真实 DS Bot 处理 13 位同课老师，一次完成并按稳定编号恢复主动中断', {timeout:90000}, async t=>{
  const f=await wireFixture({inProcess:true});
  t.after(async()=>{await f.close();await rm(f.directory,{recursive:true,force:true});});
  const options={};
  await f.start(options);
  const {course,teacher}=await f.app.store.createCourse({name:'群规模验收',teacherName:'负责老师'});
  const make=async (name,teacherIds)=>{
    const result=await f.request('/api/courses/'+course.id+'/groups',{name,teacherIds,clientRequestId:randomUUID()});
    return result;
  };
  const send=(teacherId,text,groupTarget)=>f.api('/api/messages',{teacherId,text,groupTarget,requestId:randomUUID()});
  const finish=id=>waitFor(async()=>{
    const run=await f.api('/api/runs/'+id);
    return ['error','complete','cancelled','interrupted'].includes(run?.status)&&run;
  },id);
  const replyIds=id=>f.app.store.getMessages(id).filter(row=>row.role==='assistant').map(row=>row.authorTeacherId);
  assert.equal((await make('同一个人',[teacher.id,teacher.id])).status,400);
  f.queue.push({text:'私聊已到达。'});
  assert.equal((await finish((await send(teacher.id,'先单独问一道题')).runId)).status,'complete');

  const people=[teacher];
  for(let n=1;n<13;n++)people.push(await f.app.store.addCourseTeacher(course.id,{name:n>=11?'同名老师':'课程老师 '+n}));
  const ids=people.map(item=>item.id);
  const group3=(await make('三位老师',ids.slice(0,3))).value.group;
  const group13=(await make('十三位老师',[...ids,ids.at(-1)])).value.group;
  assert.deepEqual(group13.teacherIds,ids);
  const other=await f.app.store.createCourse({name:'其他课程'});
  assert.equal((await make('混入其他课',[teacher.id,other.teacher.id])).status,400);
  const forbidden=await f.request('/api/messages',{teacherId:group13.id,text:'这个目标不可用',
    groupTarget:{mode:'named',ids:[other.teacher.id]},requestId:randomUUID()});
  assert.equal(forbidden.status,400);
  assert.equal(f.calls.length,1);

  const last=people.at(-1).id;
  f.queue.push(request=>{
    assert.ok(request.tools?.some(tool=>tool.name==='read_shared_course_context'));
    return {tool:'read_shared_course_context',input:{section:'handoff'}};
  },request=>{
    const results=request.messages.flatMap(message=>Array.isArray(message.content)?message.content:[])
      .filter(block=>block.type==='tool_result');
    assert.ok(results.some(block=>!block.is_error && JSON.stringify(block).includes('content')));
    return {text:'最后选择的老师收到了。'};
  });
  const named=await send(group13.id,'只问最后一位',{mode:'named',ids:[last,last]});
  assert.equal((await finish(named.runId)).status,'complete');
  assert.deepEqual(replyIds(group13.id),[last]);
  const beforeRoom=f.app.store.getTeacher(group13.id).runtimeRoomId;
  await f.app.store.renameCourseTeacher(course.id,last,{name:'改过名的老师'});
  let active=0,peak=0;
  const observe=async()=>{
    active++;
    peak=Math.max(peak,active);
    try{
      if(peak===1)await waitFor(()=>peak>1,'第二个并行模型请求实际进入');
      await delay(120);
      return {text:'我看到了这轮问题。'};
    }
    finally{active--;}
  };
  for(let index=0;index<16;index++)f.queue.push(observe);
  const first=await send(group13.id,'请全体按自己的分工回答',{mode:'all'});
  const otherRoom=await send(group3.id,'三位老师请一起回答',{mode:'all'});
  const [limited,small]=await Promise.all([finish(first.runId),finish(otherRoom.runId)]);
  assert.equal(small.status,'complete');
  assert.equal(limited.status,'complete');
  assert.ok(peak>1,'实际模型请求峰值为 '+peak);
  assert.deepEqual(new Set(replyIds(group3.id)),new Set(ids.slice(0,3)));
  const replies=replyIds(group13.id).slice(1);
  assert.equal(replies.length,13);
  assert.deepEqual(new Set(replies),new Set(ids));
  assert.equal(f.app.store.getTeacher(group13.id).runtimeRoomId,beforeRoom);
  assert.equal(f.app.store.getMessages(group13.id).filter(row=>row.role==='user'&&row.id===limited.userMessageId).length,1);

  f.queue.push({text:'@all 请各位从自己的分工举一个例子。'});
  let waiting=0;
  const cancelledModel=async (_request,signal)=>{
    waiting++;
    await delay(10000,undefined,{signal});
    return {text:'这条回复来得太晚。'};
  };
  for(let index=0;index<12;index++)f.queue.push(cancelledModel);
  const ordinary=await send(group13.id,'先问负责老师，再请他找其他老师。');
  await waitFor(()=>waiting>=1,'原生管理员追加全员点名');
  await f.api('/api/runs/'+ordinary.runId+'/cancel',{});
  const stopped=await finish(ordinary.runId);
  assert.equal(stopped.status,'cancelled');
  assert.deepEqual(new Set(stopped.groupPendingTeacherIds),new Set(ids.slice(1)));
  assert.deepEqual(replyIds(group13.id).slice(14),[teacher.id]);
  await f.stop();
  await f.start(options);
  for(let index=0;index<12;index++)f.queue.push(index===0?{text:'[PASS]'}:{text:'接着举一个例子。'});
  const {runId}=await f.api('/api/runs/'+stopped.id+'/retry',{});
  const resumed=await finish(runId);
  assert.equal(resumed.status,'complete');
  assert.equal(resumed.userMessageId,stopped.userMessageId);
  assert.equal(replyIds(group13.id).slice(14).filter(id=>id===teacher.id).length,1);
  assert.equal(new Set(replyIds(group13.id).slice(14)).size,12);
  t.diagnostic(JSON.stringify({workspaceId:f.app.store.getWorkspace().id,groupId:group13.id,
    peak,cancelPending:stopped.groupPendingTeacherIds,retryRunId:resumed.id,participants:ids}));
});
