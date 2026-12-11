import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

test('原生群成员的重启队列和中断轮次等待课堂范围确认后才恢复', {timeout:120_000}, async t => {
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-native-recovery-'));
  const inflightPath=path.join(dataDir,'harness','bot','inflight.json');
  const rosterPath=path.join(dataDir,'harness','bot','state.json');
  const keyA='fixture-native-recovery-a', keyB='fixture-native-recovery-b';
  const oldQuestion='合成群旧课堂原题：计算平均数。';
  const oldAnswer='合成公开原答：平均数为十五。';
  const queuedText='合成原生重启待办：复核前一位老师的计算。';
  const narrowQuestion='合成单题独立续答：仅核对 1 加 1。';
  const continuedText='DeepSeek Harness restarted while you were working';
  const recoveredAnswer='合成原生群恢复回执。';
  const calls=[];
  const provider=http.createServer(async (req,res)=>{
    if(req.method!=='POST'||!req.url.endsWith('/messages')){
      res.writeHead(404).end();
      return;
    }
    const request=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const key=req.headers['x-api-key']??req.headers.authorization?.replace(/^Bearer /,'');
    const prompt=JSON.stringify(request.messages);
    calls.push({
      account:key===keyA?'A':key===keyB?'B':'unknown', queued:prompt.includes(queuedText),
      resumed:prompt.includes(continuedText), narrow:prompt.includes(narrowQuestion),
      oldQuestion:prompt.includes(oldQuestion), oldAnswer:prompt.includes(oldAnswer),
    });
    if(key===keyA && prompt.includes(narrowQuestion)){
      res.writeHead(401,{'content-type':'application/json'});
      res.end(JSON.stringify({type:'error',error:{type:'authentication_error',message:'Synthetic rejection'}}));
      return;
    }
    const text=key===keyA?oldAnswer
      :prompt.includes(queuedText)||prompt.includes(continuedText)?recoveredAnswer
      :'合成续学回执。';
    respond(res,{text,model:request.model});
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const baseUrl='http://127.0.0.1:'+provider.address().port;
  let app,url;
  t.after(async ()=>{
    await app?.close();
    provider.closeAllConnections();
    await new Promise(resolve=>provider.close(resolve));
    await fs.rm(dataDir,{recursive:true,force:true});
  });
  async function start(){
    app=await createApp({dataDir,keyFile:'',port:0,previousPort:0,mock:false,lessonReview:false,timeoutMs:12_000});
    url=await app.listen();
  }
  async function api(route,input){
    const response=await fetch(url+route,input===undefined?{}:{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input),
    });
    const result=await response.json();
    assert.equal(response.status,200,JSON.stringify(result));
    return result;
  }
  async function until(probe,hint){
    const deadline=Date.now()+30_000;
    while(Date.now()<deadline){
      const result=await probe();
      if(result)return result;
      await delay(25);
    }
    assert.fail(hint);
  }
  const finished=id=>until(()=>{
    const run=app.store.getRun(id);
    return ['complete','error','cancelled','interrupted'].includes(run?.status)&&run;
  },'合成教学轮次未结束');
  const getNotice=async()=>(await api('/api/state')).config.pendingConnectionConsent;
  const readInflight=async()=>JSON.parse(await fs.readFile(inflightPath,'utf8'));
  const readRoster=async()=>JSON.parse(await fs.readFile(rosterPath,'utf8'));
  const requestsToB=()=>calls.filter(call=>call.account==='B');
  const connection={protocol:'deepseek',baseUrl,model:'deepseek-flash'};
  await start();
  const saved=await api('/api/settings',{id:'new',...connection,apiKey:keyA});
  const {course,teacher}=await app.store.createCourse({name:'原生续学合成课',teacherName:'合成主持老师'});
  const partner=await app.store.addCourseTeacher(course.id,{name:'合成复核老师'});
  const group=await app.store.createGroup(course.id,{name:'合成恢复组',teacherIds:[teacher.id,partner.id]});
  const groupTurn=await api('/api/messages',{
    teacherId:group.id,text:oldQuestion,contextReferences:[teacher.id,partner.id].map(id=>({type:'teacher',id})),
  });
  assert.equal((await finished(groupTurn.runId)).status,'complete');
  assert.equal(app.store.getMessages(group.id).find(message=>message.role==='assistant')?.text,oldAnswer);
  const failed=await api('/api/messages',{teacherId:'advisor',text:narrowQuestion});
  assert.equal((await finished(failed.runId)).status,'error');
  const rotated=await api('/api/settings',{id:saved.id,...connection,apiKey:keyB});
  assert.ok(rotated.pendingConnectionConsent?.id);
  const roomId=app.store.getTeacher(group.id).runtimeRoomId;
  await app.close();
  const roster=await readRoster();
  const room=roster.rooms[roomId];
  const queuedBot=roster.bots[room.admin];
  const queuedSession=room.sessions[queuedBot.id];
  const interruptedBot=room.members.find(id=>id!==queuedBot.id);
  const interruptedSession=room.sessions[interruptedBot];
  assert.ok(queuedSession&&interruptedSession,'两位群成员都应有原生会话');
  const inflight={
    turns:{[interruptedSession]:{since:Date.now(),botId:interruptedBot,roomId}},
    queued:{[queuedSession]:[{at:Date.now(),args:{toId:queuedBot.id,sessionId:queuedSession,
      exchangeId:randomUUID(),role:'room',roomId,text:queuedText}}]},
  };
  await fs.writeFile(inflightPath,JSON.stringify(inflight));

  await start();
  const groupPath='/api/teachers/'+encodeURIComponent(group.id);
  assert.ok((await api(groupPath)).groupWork,'课堂详情应打开原生宿主');
  await delay(3400);
  assert.deepEqual(requestsToB(),[]);
  assert.deepEqual(await readInflight(),inflight);
  assert.equal((await getNotice())?.id,rotated.pendingConnectionConsent.id);

  const retry='/api/runs/'+failed.runId+'/retry';
  const {mode,connectionId,modelRevision,modelSelection,blocked}=await api(retry);
  assert.equal(mode,'continuation');
  assert.equal(blocked,null);
  const resumed=await api(retry,{continuation:{connectionId,modelRevision,modelSelection}});
  const narrowRun=await finished(resumed.runId);
  assert.equal(narrowRun.status,'complete',narrowRun.error);
  assert.equal((await getNotice())?.id,rotated.pendingConnectionConsent.id);
  assert.deepEqual(requestsToB(),[{account:'B',queued:false,resumed:false,narrow:true,oldQuestion:false,oldAnswer:false}]);
  assert.deepEqual(await readInflight(),inflight);
  await app.close();

  await start();
  assert.ok((await api(groupPath)).groupWork,'重启后课堂详情应打开原生宿主');
  const notice=await getNotice();
  assert.equal(notice?.id,rotated.pendingConnectionConsent.id);
  assert.deepEqual(await readInflight(),inflight);
  const authorized=await api('/api/messages',{teacherId:'advisor',text:'合成广域授权后发起的新题。',connectionConsent:notice.id});
  const broadRun=await finished(authorized.runId);
  assert.equal(broadRun.status,'complete',broadRun.error);
  assert.equal(await getNotice(),undefined);
  const background=await until(()=>{
    const recovered=requestsToB().filter(call=>call.queued||call.resumed);
    return recovered.some(call=>call.queued)&&recovered.some(call=>call.resumed)&&recovered;
  },'明确确认后原生群待办仍未发送');
  assert.equal(background.filter(call=>call.queued).length,1);
  assert.ok(background.some(call=>call.queued&&call.oldQuestion&&call.oldAnswer));
  await until(async()=>{
    // DS Bot truncates and rewrites inflight.json in place while turns settle.
    const state=await readInflight().catch(error=>{
      if(!(error instanceof SyntaxError))throw error;
    });
    if(!state||Object.keys(state.queued).length||Object.keys(state.turns).length)return false;
    const published=(await readRoster()).rooms[roomId].log.filter(line=>line.text===recoveredAnswer);
    return [queuedBot.id,interruptedBot].every(id=>published.some(line=>line.botId===id));
  },'原生队列或中断轮次未完成并发布到群里');
  assert.equal(requestsToB().filter(call=>call.queued).length,1);
});
