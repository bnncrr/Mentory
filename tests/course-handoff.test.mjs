import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {wireFixture} from './fixtures/tutor-wire.mjs';

test('同课交接经原生投递保留授权范围、一次性回执和双向出处', {timeout:90000},async t=>{
  const f=await wireFixture({inProcess:true});
  t.after(async()=>{await f.close();await rm(f.directory,{recursive:true,force:true});});
  const start=()=>f.start({checkTokens:200000,snapshotService:{capture:async (draft,{id})=>({id,pageId:draft.pageId,board:draft.board})}});
  await start();
  const {course,teacher:origin}=await f.api('/api/courses',{name:'代数',teacherName:'原老师'});
  const target=await f.app.store.addCourseTeacher(course.id,{name:'辅导老师',description:'收件人'});
  const namesake=await f.app.store.addCourseTeacher(course.id,{name:target.name,description:'同名对照'});
  const {teacher:outside}=await f.api('/api/courses',{name:'几何',teacherName:target.name});
  const {board}=await f.api('/api/teachers/'+origin.id);
  board.pages[0].blocks.push({id:'shared-block',type:'markdown',markdown:'冻结原页中的铜色方格'});
  board.pages.push({...board.pages[0],id:'unshared-page',title:'私有页灰鹭',notes:[],ink:[],
    blocks:[{id:'unshared-block',type:'markdown',markdown:'不授权的第二页墨竹'}]});
  await f.api('/api/boards/'+origin.id,{board,expectedVersion:board.version});
  const say=async(teacherId,text,reply,submission)=>{
    f.queue.push({text:reply});
    return f.finished((await f.api('/api/messages',{teacherId,text,submission,requestId:randomUUID()})).runId);
  };
  await say(origin.id,'另一条没选中的原话是蓝尾鸫。','我们先说这一题。');
  const answer='我把 5(x-2) 展开成 5x-2，不知道下一步。';
  const submittedBoard=(await f.api('/api/teachers/'+origin.id)).board;
  const first=await say(origin.id,answer,'先看看括号里的减号。',{board:submittedBoard});
  const source=f.app.store.getMessage(origin.id,first.userMessageId);
  assert.equal(source.text,answer);
  const current=(await f.api('/api/teachers/'+origin.id)).board;
  current.pages[0].blocks[0].markdown='后来修改后的纸面白鹤';
  await f.api('/api/boards/'+origin.id,{board:current,expectedVersion:current.version});
  f.queue.push({tool:'forward_student_request',input:{kind:'message',recipient:namesake.id,sourceMessageId:source.id,quote:answer}},
    {text:'这条原答仍留在这里。'});
  await f.finished((await f.api('/api/messages',{teacherId:origin.id,text:'这条原答先留在原对话。',requestId:randomUUID()})).runId);
  assert.match(JSON.stringify(f.calls.at(-1).messages),/核对后授权分享/);
  const url='/api/teachers/'+origin.id+'/messages/'+source.id+'/handoff';
  const stuckPoint='我卡在怎么处理常数项。';
  const request={teacherId:target.id,stuckPoint,authorized:true};
  const post=f.fetchApp;
  const before=f.calls.length;
  for(const [address,data,status] of [
    [url,{...request,authorized:false},403],
    [url,{...request,teacherId:outside.id},403],
    [url.replace(origin.id,namesake.id),request,404],
    [url.replace(source.id,first.assistantMessageId),request,404],
  ]) assert.equal((await post(address,data)).status,status);
  assert.equal(f.calls.length,before);
  const reply='卡在分配律的常数项。把括号看成两块，再分别乘外面的 5。';
  f.queue.push({text:reply});
  const results=await Promise.all([post(url,request),post(url,{...request,stuckPoint:' '+stuckPoint+' '})]);
  assert.deepEqual(results.map(result=>result.status).sort(),[200,201]);
  const [a,b]=await Promise.all(results.map(result=>result.json()));
  assert.equal(a.runId,b.runId);
  const run=await f.finished(a.runId);
  assert.equal(f.calls.length,before+1);
  const wire=f.calls.at(-1), serialized=JSON.stringify(wire);
  for(const included of [answer,stuckPoint,'冻结原页中的铜色方格'])assert.ok(serialized.includes(included),included);
  for(const excluded of ['蓝尾鸫','私有页灰鹭','第二页墨竹','纸面白鹤'])assert.ok(!serialized.includes(excluded),excluded);
  assert.ok(wire.tools.every(tool=>tool.name==='read_course_material'),wire.tools.map(tool=>tool.name).join(','));
  const dispatch=run.evidence.find(event=>event.status==='delegated');
  assert.equal(dispatch.exchangeId,run.id);
  assert.equal(dispatch.toTeacherId,target.id);
  assert.equal(dispatch.fromTeacherId,origin.id);
  const native=JSON.parse(await readFile(path.join(f.dataDir,'harness','bot','state.json'),'utf8'));
  assert.equal(native.requests[dispatch.fromBotId+'\0chat\0'+run.id].outcome,'delivered');
  for(const other of [outside,namesake])assert.equal(f.app.store.getMessages(other.id).length,1);

  const replay=async()=>{
    assert.deepEqual(await (await post(url,request)).json(),{runId:run.id,duplicate:true});
    assert.equal((await post('/api/runs/'+run.id+'/retry',{})).status,409);
    const detail=await f.api('/api/teachers/'+origin.id+'?summary=1&history=links');
    const original=detail.messages.find(message=>message.id===source.id);
    assert.deepEqual(original.handoffs,[{id:run.id,teacherId:target.id,status:'complete',stuckPoint,
      page:{pageId:source.submission.pageId,version:source.submission.board.version},reply:{id:run.assistantMessageId,text:reply}}]);
    const received=(await f.api('/api/teachers/'+target.id)).messages.find(message=>message.id===run.assistantMessageId);
    assert.equal(received.text,reply);
    assert.deepEqual(received.courseLinks,[{teacherId:origin.id,messageId:source.id,label:'查看学生原答'}]);
  };
  await replay();
  await say(target.id,'我们新看一道题。','请说新题的题面。');
  const ordinary=JSON.stringify(f.calls.at(-1));
  for(const excluded of [answer,stuckPoint,'原页中的铜色方格'])assert.ok(!ordinary.includes(excluded),excluded);
  const consumed=f.calls.length;
  await f.stop();
  await start();
  await replay();
  assert.equal(f.calls.length,consumed);

  const retry={...request,stuckPoint:'常数项为什么也要乘五？'};
  f.queue.push(()=>{throw Error('模拟已投递后的推理失败');});
  const failed=await f.api(url,retry);
  for(let i=0;i<300 && f.app.store.getRun(failed.runId).status!=='error';i++)
    await new Promise(resolve=>setTimeout(resolve,20));
  const previous=f.app.store.getRun(failed.runId);
  assert.equal(previous.status,'error');
  assert.ok(previous.evidence.some(event=>event.status==='delegated'));
  f.queue.push({text:'因为五乘以整个括号。'});
  const again=await f.api(url,retry);
  assert.equal(again.duplicate,undefined);
  assert.equal(again.runId,failed.runId);
  const recovered=await f.finished(again.runId);
  assert.equal(recovered.userMessageId,previous.userMessageId);
  assert.equal(f.app.store.getMessages(target.id).filter(m=>m.text===retry.stuckPoint).length,1);
  assert.equal((await f.api(url,retry)).duplicate,true);
});
