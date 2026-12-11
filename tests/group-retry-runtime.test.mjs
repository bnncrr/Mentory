import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {nativeCourseRoomName} from '../server/runtime/native-ownership.mjs';

function answer(res,text){
  res.writeHead(200,{'content-type':'text/event-stream'});
  const event=body=>res.write('event: '+body.type+'\ndata: '+JSON.stringify(body)+'\n\n');
  event({type:'message_start',message:{id:randomUUID(),type:'message',role:'assistant',model:'deepseek-flash',content:[],usage:{input_tokens:40,output_tokens:10}}});
  event({type:'content_block_start',index:0,content_block:{type:'text',text:''}});
  event({type:'content_block_delta',index:0,delta:{type:'text_delta',text}});
  event({type:'content_block_stop',index:0});
  event({type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:10}});
  event({type:'message_stop'});res.end();
}

test('群聊重启后重试只找未完成的成员，尊重已答和 PASS，保留同一条上游原消息', {timeout:45000},async t=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-group-retry-'));
  const keyFile=path.join(temp,'key');await fs.writeFile(keyFile,'sk\x2dlocal-fixture');
  const calls=new Map(),requests=[];
  let failOne=true,hold=false,waitingResponse,app,url;
  const model=http.createServer(async (req,res)=>{
    if(!req.url.endsWith('/messages')){res.setHeader('content-type','application/json');res.end(JSON.stringify({data:[{id:'deepseek-flash'}]}));return;}
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw),system=JSON.stringify(body.messages||'');
    const tag=['推导甲','核验乙','旁听丙'].find(name=>system.includes('你是'+name+'。'));
    if(!tag||!body.tools?.length)return answer(res,'课堂');
    requests.push({model:body.model,effort:body.output_config?.effort,thinking:body.thinking?.type});
    calls.set(tag,(calls.get(tag)||0)+1);
    if(tag==='核验乙'){
      if(hold){waitingResponse=res;return;}
      if(failOne){res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'fixture model error'}}));return;}
    }
    return answer(res,tag==='旁听丙'?'[PASS]':'已经完成'+tag+'的部分。');
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  const config={lessonReview:false,port:0,mock:false,dataDir:path.join(temp,'workspace'),keyFile,baseUrl:'http://127.0.0.1:'+model.address().port,model:'deepseek-flash',discoveredModels:['deepseek-v4-pro'],timeoutMs:15000};
  async function boot(){app=await createApp(config);url=await app.listen();}
  t.after(async()=>{waitingResponse?.destroy();await app?.close();model.closeAllConnections();await new Promise(resolve=>model.close(resolve));await fs.rm(temp,{recursive:true,force:true});});
  await boot();
  async function send(route,input){const response=await fetch(url+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});return {status:response.status,value:await response.json()};}
  async function wait(id){for(let i=0;i<650;i++){const run=app.store.getRun(id);if(['complete','error','interrupted','cancelled'].includes(run.status))return run;await delay(20);}assert.fail('群轮次超时');}
  const {course,teacher}=await app.store.createCourse({name:'期末复习',teacherName:'推导甲'});
  const second=await app.store.addCourseTeacher(course.id,{name:'核验乙'});
  const third=await app.store.addCourseTeacher(course.id,{name:'旁听丙'});
  const members=[teacher.id,second.id,third.id];
  const group=await app.store.createGroup(course.id,{name:'作业讨论',teacherIds:members});
  const modelSelection={model:'deepseek-v4-pro',effort:'low'};
  const post=async (text,ids=members)=>{
    const result=await send('/api/messages',{teacherId:group.id,text,modelSelection,contextReferences:ids.map(id=>({type:'teacher',id})),requestId:randomUUID()});
    assert.equal(result.status,200,JSON.stringify(result.value));return result.value.runId;
  };
  const retry=id=>send('/api/runs/'+id+'/retry',{});
  const first=await post('请分别核对这次解法。');
  assert.equal((await wait(first)).status,'error');
  assert.deepEqual(Object.fromEntries(calls),{'推导甲':1,'核验乙':1,'旁听丙':1});
  assert.equal(app.store.getMessages(group.id).filter(m=>m.role==='assistant').length,1);
  await app.close();await boot();
  // The first retry still fails; a later attempt should see all earlier outcomes.
  const retry1=(await retry(first)).value.runId;
  assert.equal((await wait(retry1)).status,'error');
  failOne=false;
  const retry2=(await retry(retry1)).value.runId;
  const complete=await wait(retry2);assert.equal(complete.status,'complete',complete.error);
  assert.deepEqual(Object.fromEntries(calls),{'推导甲':1,'核验乙':3,'旁听丙':1});
  assert.equal((await retry(retry2)).value.runId,retry2);
  assert.equal(app.store.getMessages(group.id).filter(m=>m.role==='user').length,1);
  assert.deepEqual(app.store.getMessages(group.id).filter(m=>m.role==='assistant').map(m=>m.authorTeacherId).sort(),[teacher.id,second.id].sort());
  const files=await fs.readdir(config.dataDir,{recursive:true});
  const book=files.find(f=>f.endsWith('.jsonl')&&f.includes(path.join('ledger','group-')));
  assert.ok(book);const ledger=(await fs.readFile(path.join(config.dataDir,book),'utf8')).trim().split('\n').map(row=>JSON.parse(row));
  assert.equal(ledger.filter(row=>row.session===true&&!row.botId&&row.text.includes('请分别核对')).length,1);
  // The group can be interrupted after one member posted, and continue only the remaining work.
  hold=true;
  const interrupted=await post('中断后再继续',[teacher.id,second.id]);
  for(let i=0;i<250&&(!waitingResponse||!app.store.getMessages(group.id).some(m=>m.runId===interrupted&&m.role==='assistant'));i++)await delay(20);
  assert.ok(waitingResponse);
  await send('/api/runs/'+interrupted+'/cancel',{});
  assert.equal((await wait(interrupted)).status,'cancelled');
  waitingResponse?.destroy();hold=false;
  const restart=(await retry(interrupted)).value.runId;
  const restartRun=await wait(restart);assert.equal(restartRun.status,'complete',restartRun.error);
  assert.equal(calls.get('推导甲'),2);
  assert.equal(calls.get('核验乙'),5);
  // A later advisor post is a new opener even if the timestamps coincide.
  failOne=true;
  const stale=await post('旧问题',[second.id]);assert.equal((await wait(stale)).status,'error');
  const old=app.store.getRun(stale);
  await app.store.addMessage(group.id,{id:'newer-advisor',createdAt:old.createdAt,role:'system',source:{kind:'advisor-post'},text:'班主任发起的随后一轮'});
  const denied=await retry(stale);
  assert.equal(denied.status,409);
  assert.equal(denied.value.code,'GROUP_TURN_SUPERSEDED');
  for(const body of requests)assert.deepEqual(body,{...modelSelection,thinking:'enabled'});
});

test('群成员在原轮结束后才交回核算，等群主持会话落地后再结束', async () => {
  const {courseGroupRuntime} = await import('../server/runtime/course-groups.mjs');
  const member = {id:'bot',name:'群成员',mindalongTeacherId:'teacher'};
  const group = {id:'group'};
  const room = {id:'room',name:nativeCourseRoomName(group),admin:member.id,members:[member.id],seq:0,mentoryManaged:true};
  const host = {id:'host',status:'idle',ctx:{tools:{register:()=>{}}}};
  const history = [];
  let onLine;
  function append(line) {
    history.push(line);
    room.seq = line.seq;
    onLine?.(room,line);
  }
  const bots = {
    state:{rooms:{[room.id]:room}},
    load:async () => {},botOf:id=>id===member.id?member:undefined,
    roomOf:() => room, resolveAgent:async () => host, sessionOfRoom:() => host.id,
    save:async () => {},
    groupOwners:new Map([['speaker',{roomId:room.id,botId:member.id}]]),
    roomInbox:new Map(), mentoryGroupScopes:new Map(), roomRounds:() => [], roomActive:() => false, workingInRoom:() => [],
    roomBatchPending:() => false, deliver:async () => {}, stopRoomWork:async () => {},
    ledger:{records:() => history, lastSeq:() => room.seq, written:async () => {}},
    onRoomLine:(listener) => {onLine=listener; return () => {onLine=undefined;};},
    lateRoomFailure:async () => {},
    lateRoomReply:async () => {
      await delay(50);
      // Native postToRoom queues the replay to the host and flushes its inbox.
      // The host then writes the actual public message on a later relay turn.
      host.status='running';
      setTimeout(() => {
        append({seq:3,botId:member.id,text:'我已复核原式。',time:Date.now()});
        host.status='idle';
      },45);
    },
  };
  const context = {systemPrompt:{context:() => () => {}},on:() => () => {}};
  const reply=[];
  const teacher = {id:'teacher',name:'验算',role:'tutor',courseId:'c'};
  const runGroup = courseGroupRuntime({
    bots, ctx:context, store:{getTeacher:()=>teacher,getMessages:()=>[],updateRun:async()=>{}},
    ensureTeacher:async()=>({bot:member}), roomModels:new Map(),
    lessonModel:()=>({route:{provider:'fixture',model:'fixture'},supportsImages:false}),
    relay:{execute:async()=>{
      append({seq:1,text:'复核一下',session:true});
      append({seq:2,botId:member.id,kind:'working'});
      void bots.lateRoomReply('speaker',{roomId:room.id},'我已复核原式。');
    }},
  });
  await runGroup({group:{...group,runtimeRoomId:room.id,teacherIds:[teacher.id]},course:{id:'c'},
    message:{id:'m',text:'复核一下'},run:{id:'turn'},tools:[],signal:new AbortController().signal,
    onReply:async line=>{reply.push(line);}});
  assert.equal(reply.length,1);
  assert.equal(reply[0].text,'我已复核原式。');
  assert.equal(reply[0].authorTeacherId,teacher.id);
});
