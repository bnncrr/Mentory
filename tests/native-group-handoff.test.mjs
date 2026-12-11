import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {wireFixture,waitFor} from './fixtures/tutor-wire.mjs';

const toolResult=request=>request.messages.flatMap(message=>message.content)
  .findLast(block=>block.type==='tool_result').content[0].text;

test('课程群经原生 DS Bot 查询同名成员并点名，改名与重启后继续交给原老师', {timeout:90000}, async t=>{
  const f=await wireFixture({inProcess:true});
  t.after(async()=>{await f.close();await rm(f.directory,{recursive:true,force:true});});
  await f.start();
  const {course,teacher:leader}=await f.app.store.createCourse({name:'协作课程',teacherName:'负责老师'});
  const peer=description=>f.app.store.addCourseTeacher(course.id,{name:'同名老师',description});
  const first=await peer('检查教材里的假设');
  const target=await peer('独立验证原题');
  const outsider=await peer('隔壁课程群分工');
  const others=[];
  for(let index=1;index<=23;index++)
    others.push(await f.app.store.addCourseTeacher(course.id,{name:'研讨成员 '+index}));
  const room=async(name,people)=>(await f.api('/api/courses/'+course.id+'/groups',{
    name,teacherIds:people.map(teacher=>teacher.id),clientRequestId:randomUUID(),
  })).group;
  const current=await room('原题研讨',[leader,first,...others,target]);
  const sibling=await room('隔壁群',[leader,outsider]);
  const send=(teacherId,text,groupTarget)=>f.api('/api/messages',{teacherId,text,groupTarget,requestId:randomUUID()});
  const probe='归档夹具中的私聊青竹';
  f.queue.push({text:'我已读到这个私聊问题。'});
  await f.finished((await send(target.id,probe)).runId);
  const siblingProbe='隔壁群已发布内容紫藤';
  f.queue.push({text:siblingProbe});
  await f.finished((await send(sibling.id,'隔壁群记录一次讨论。')).runId);
  const handoffStart=f.calls.length;
  const nativePath=path.join(f.dataDir,'harness','bot','state.json');
  const state=async()=>JSON.parse(await readFile(nativePath,'utf8'));
  const roomId=()=>f.app.store.getTeacher(current.id).runtimeRoomId;
  const targetBot=f.app.store.getTeacher(target.id).runtimeBotId;
  const entries=[];
  const lookup=input=>({tool:'list_bots',input});
  let groupWasNew,filtered,otherRoom,unlisted;
  f.queue.push(lookup({bot:'同名老师'}),async request=>{
    entries.push(...JSON.parse(toolResult(request)));
    groupWasNew=!(await state()).rooms[roomId()].sessions?.[targetBot];
    const selected=entries.find(item=>item.teacherId===target.id);
    return selected?lookup({group:current.name,bot:selected.mention}):{text:'未找到交接对象。'};
  },request=>{
    filtered=JSON.parse(toolResult(request));
    return lookup({group:sibling.id,bot:outsider.id});
  },request=>{
    otherRoom=toolResult(request);
    return lookup({group:current.id,bot:outsider.id});
  },request=>{
    unlisted=JSON.parse(toolResult(request));
    return {text:'请 '+filtered[0].mention+' 独立核对原审题条件。'};
  },{text:'收到，我来独立核对。'},{text:'[PASS]'});
  await f.finished((await send(current.id,'请负责老师把核对交给有对应公开分工的那位。')).runId);
  assert.deepEqual(entries.map(item=>item.teacherId),[first.id,target.id],JSON.stringify(entries));
  assert.deepEqual(entries.map(item=>item.name),[first.name,target.name]);
  assert.deepEqual(entries.map(item=>item.description),[first.description,target.description]);
  assert.ok(entries.every(item=>Object.keys(item).sort().join(',')==='description,mention,name,teacherId'));
  assert.equal(new Set(entries.map(item=>item.mention)).size,2);
  assert.equal(groupWasNew,true);
  assert.deepEqual(filtered,[entries[1]]);
  assert.match(otherRoom,/当前群/);
  assert.ok(!otherRoom.includes(outsider.id));
  assert.deepEqual(unlisted,[]);
  assert.ok(!JSON.stringify(f.calls[handoffStart].system).includes(entries[1].mention),'目标超出首轮同伴提示范围');
  const currentRequests=JSON.stringify(f.calls.slice(handoffStart));
  assert.ok(!currentRequests.includes(probe));
  assert.ok(!currentRequests.includes(siblingProbe));
  const replies=()=>f.app.store.getMessages(current.id).filter(message=>message.role==='assistant');
  assert.deepEqual(replies().map(message=>message.authorTeacherId),[leader.id,target.id]);
  const originalRoom=roomId();
  const previousSession=(await state()).rooms[originalRoom].sessions[targetBot];
  assert.ok(previousSession);

  const renamed='原样$&的老师';
  await f.app.store.renameCourseTeacher(course.id,target.id,{name:renamed});
  await f.stop();
  f.queue.length=0;
  await f.start();
  let updated;
  f.queue.push(lookup({group:current.id,bot:target.id}),request=>{
    updated=JSON.parse(toolResult(request));
    return {text:'请 '+updated[0].mention+' 接着看学生的下一步。'};
  },{text:'我接着看。'},{text:'[PASS]'});
  await f.finished((await send(current.id,'继续让上次负责核对的老师看下一步。')).runId);
  assert.deepEqual(updated,[{...entries[1],name:renamed}]);
  assert.equal(roomId(),originalRoom);
  assert.equal((await state()).rooms[originalRoom].sessions[targetBot],previousSession);
  assert.deepEqual(replies().map(message=>message.authorTeacherId),[leader.id,target.id,leader.id,target.id]);
  assert.match(replies().at(-2).text,/@原样\$&的老师/);
  assert.ok(!replies().at(-2).text.includes(entries[1].mention));

  // Simulate a stale browser roster by changing only the isolated native room.
  await f.stop();
  const changed=await state();
  changed.rooms[originalRoom].members=changed.rooms[originalRoom].members.filter(id=>id!==targetBot);
  await writeFile(nativePath,JSON.stringify(changed));
  await f.start();
  const before=f.calls.length;
  const stale=await send(current.id,'上一页仍显示这两位成员',{mode:'named',ids:[first.id,target.id]});
  const failed=await waitFor(()=>{
    const run=f.app.store.getRun(stale.runId);
    return ['complete','error'].includes(run?.status) && run;
  },stale.runId);
  assert.equal(failed.status,'error');
  assert.equal(failed.errorCode,'GROUP_ROSTER_CHANGED');
  assert.deepEqual(failed.groupPendingTeacherIds,[]);
  assert.equal(f.calls.length,before);
  assert.ok(!f.app.store.getTeacher(current.id).teacherIds.includes(target.id));
  assert.deepEqual(replies().map(message=>message.authorTeacherId),[leader.id,target.id,leader.id,target.id]);
  assert.deepEqual(f.app.store.getMessages(current.id).find(message=>message.id===failed.userMessageId).groupTeacherIds,[first.id,target.id]);
});
