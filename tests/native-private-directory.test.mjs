import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {wireFixture} from './fixtures/tutor-wire.mjs';

test('native teacher directory retains exact Bot and room lookup while peer profiles stay private', {timeout:60000}, async t=>{
  const f=await wireFixture({inProcess:true});
  t.after(async()=>{await f.close();await rm(f.directory,{recursive:true,force:true});});
  await f.start();
  const {course,teacher:first}=await f.api('/api/courses',{name:'私有名册验证',teacherName:'同名老师'});
  const courseUrl='/api/courses/'+course.id;
  const {teacher:peer}=await f.api(courseUrl+'/teachers',{name:first.name});
  const {teacher:third}=await f.api(courseUrl+'/teachers',{name:'协作老师'});
  const {group:shared}=await f.api(courseUrl+'/groups',{name:'可见讨论',teacherIds:[first.id,peer.id]});
  const {group:hidden}=await f.api(courseUrl+'/groups',{name:'另一间讨论',teacherIds:[peer.id,third.id]});
  const send=(teacherId,text)=>f.api('/api/messages',{teacherId,text,requestId:randomUUID()});
  const say=text=>({text});
  for(const group of [shared,hidden]){
    f.queue.push(say('讨论已开始。'));
    await f.finished((await send(group.id,'请先确认这间讨论。')).runId);
  }
  for(const teacher of [first,peer]){
    f.queue.push(say('已打开私聊。'));
    await f.finished((await send(teacher.id,'打开长期私聊。')).runId);
  }
  const contact=id=>f.app.store.getTeacher(id);
  const firstId=contact(first.id).runtimeBotId;
  const peerId=contact(peer.id).runtimeBotId;
  const peerSession=contact(peer.id).upstreamSessionId;
  const publicRoomId=contact(shared.id).runtimeRoomId;
  const otherRoomId=contact(hidden.id).runtimeRoomId;
  await f.stop();
  const nativePath=path.join(f.dataDir,'harness','bot','state.json');
  const native=JSON.parse(await readFile(nativePath,'utf8'));
  const privateHeader='课程老师的私有讲法 VERIFY-PRIVATE-NATIVE-INSTRUCTION';
  const peerProfile=privateHeader+'\n定制内容只对当前老师可见。\n[mindalong-teacher-id:'+peer.id+']';
  native.bots[peerId].instructions=peerProfile;
  const firstAlias=native.bots[firstId].name;
  const peerAlias=native.bots[peerId].name;
  const visibleRoom=native.rooms[publicRoomId].name;
  const hiddenRoom=native.rooms[otherRoomId].name;
  await writeFile(nativePath,JSON.stringify(native));
  await f.start();

  const entered=Promise.withResolvers();
  const release=Promise.withResolvers();
  f.queue.push(async()=>{
    entered.resolve();
    await release.promise;
    return say('另一个私聊问题已处理。');
  });
  const busy=await send(peer.id,'请处理我的另一条私有问题。');
  await entered.promise;
  const result=request=>request.messages.flatMap(message=>message.content)
    .findLast(block=>block.type==='tool_result').content[0].text;
  const list=input=>({tool:'list_bots',input});
  const receipts=[];
  try{
    f.queue.push(list({}),request=>{receipts.push(result(request));return list({bot:peerAlias});},
      request=>{receipts.push(result(request));return list({bot:peerAlias,group:visibleRoom});},
      request=>{receipts.push(result(request));return list({group:hiddenRoom});},
      request=>{receipts.push(result(request));return say('已查看本对话可用的教师目录。');});
    await f.finished((await send(first.id,'查看可协作的老师和我加入的讨论。')).runId);
  }finally{release.resolve();}
  await f.finished(busy.runId);
  assert.equal(receipts.length,4);
  assert.ok(receipts[0].includes(firstAlias)&&receipts[0].includes(peerAlias));
  for(const receipt of receipts.slice(0,3)){
    assert.ok(receipt.includes(peerAlias)&&receipt.includes(visibleRoom));
    assert.ok(!receipt.includes(hiddenRoom));
  }
  assert.ok(!receipts[3].includes('\n- "'+hiddenRoom+'"'));
  const privacy={instruction:receipts.slice(0,3).some(text=>text.includes(privateHeader)),
    activity:receipts.slice(0,3).some(text=>text.includes('\n  now:')),
    path:receipts[1].includes(native.bots[peerId].workDir)};
  assert.deepEqual(privacy,{instruction:false,activity:false,path:false});
  assert.ok(receipts[1].includes('- '+peerAlias+' (tutor)'));

  let own;
  f.queue.push(list({bot:peerAlias}),request=>{own=result(request);return say('已查看自己的档案。');});
  await f.finished((await send(peer.id,'只查我自己的原生身份。')).runId);
  assert.ok(own.includes(privateHeader)&&own.includes(native.bots[peerId].workDir));
  assert.equal(contact(peer.id).runtimeBotId,peerId);
  assert.equal(contact(peer.id).upstreamSessionId,peerSession);
  assert.equal(JSON.parse(await readFile(nativePath)).bots[peerId].instructions,peerProfile);
});

test('in-process native DS Bot keeps same-name teacher identity and sessions over rename and restart', {timeout:40000},async t=>{
  const f=await wireFixture({inProcess:true});
  t.after(()=>f.close());
  await f.start();
  const name='课程老师';
  const {course,teacher:first}=await f.api('/api/courses',{name:'同课课程',teacherName:name});
  const {teacher:second}=await f.api('/api/courses/'+course.id+'/teachers',{name});
  const identity=['PRIVATE-SCENE-ALPHA','PRIVATE-SCENE-BETA'];
  for(const [index,teacher] of [first,second].entries()){
    const workspace=f.app.store.getTeacher(teacher.id);
    await writeFile(path.join(workspace.instructionDir,'identity.md'),'# 老师身份\n'+identity[index]+'\n');
  }
  const speak=async(teacher,index)=>{
    f.queue.push(body=>{
      const wire=JSON.stringify(body);
      assert.ok(wire.includes(identity[index]));
      assert.ok(!wire.includes(identity[1-index]));
      return {text:'我们从当前这一步继续。'};
    });
    const {runId}=await f.api('/api/messages',{teacherId:teacher.id,text:'接着讲吧。',requestId:randomUUID()});
    await f.finished(runId);
    const {runtimeBotId,upstreamSessionId}=f.app.store.getTeacher(teacher.id);
    assert.ok(runtimeBotId && upstreamSessionId);
    return {runtimeBotId,upstreamSessionId};
  };
  const own=await speak(first,0);
  const peer=await speak(second,1);
  assert.notEqual(own.runtimeBotId,peer.runtimeBotId);
  assert.notEqual(own.upstreamSessionId,peer.upstreamSessionId);
  await f.app.store.renameCourseTeacher(course.id,second.id,{name:'数学讲解老师'});
  await f.stop();
  await f.start();
  assert.equal(f.app.store.getTeacher(second.id).name,'数学讲解老师');
  assert.deepEqual(await speak(second,1),peer);
  assert.deepEqual(await speak(first,0),own);
});
