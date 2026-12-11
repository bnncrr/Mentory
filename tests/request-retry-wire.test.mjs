import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import http from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

test('原生重试只重发失败的模型请求，按回执保留已发言成员与已写板书',{timeout:55000},async t=>{
  const temp=await mkdtemp(join(tmpdir(),'mentory-retry-')),keyFile=join(temp,'key');await writeFile(keyFile,'offline-recovery');
  let app,url,group,mode='group',groupFault='transient',held,unexpected;
  const counts={a:0,b:0},steps=[],privateRequests=[],groupRequests=[];
  const model=http.createServer(async(req,res)=>{
    if(!req.url.endsWith('/messages'))return res.end('{}');
    let raw='';for await(const c of req)raw+=c;const body=JSON.parse(raw),messages=JSON.stringify(body.messages);
    if(!body.tools?.length)return respond(res,{text:'课堂'});
    if(mode==='group'){
      if(messages.includes('你是先答甲。')){counts.a++;return respond(res,{text:'我已经核对题干。'});}
      if(messages.includes('你是后答乙。')){
        counts.b++;groupRequests.push(body);
        if(groupFault){
          for(let i=0;i<150&&!app.store.getMessages(group.id).some(m=>m.role==='assistant');i++)await delay(10);
          const fault=groupFault;groupFault=null;
          if(fault==='transient'){req.socket.destroy();return;}
          res.writeHead(400,{'content-type':'application/json'});
          return res.end(JSON.stringify({error:{type:'invalid_request_error',message:'需要调整请求'}}));
        }
        return respond(res,{text:'我已核对公式。'});
      }
      return respond(res,{text:'课堂'});
    }
    const action=steps.shift();privateRequests.push(body);
    if(!action){unexpected=true;return respond(res,{text:'意外重试'});}
    if(action==='hold'){held=res;return;}
    if(typeof action==='number'){
      const error={message:'HTTP '+action,type:action===401?'authentication_error':action===400?'invalid_request_error':'overloaded_error'};
      res.writeHead(action,{'content-type':'application/json'});return res.end(JSON.stringify({error}));
    }
    if(action==='partial'){
      res.writeHead(200,{'content-type':'text/event-stream'});
      const send=data=>res.write('data: '+JSON.stringify(data)+'\n\n');
      send({type:'message_start',message:{usage:{input_tokens:20,output_tokens:0}}});
      send({type:'content_block_start',index:0,content_block:{type:'tool_use',id:'incomplete',name:'board_write',input:{}}});
      send({type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:JSON.stringify({blockId:'partial',markdown:'未完成的流不应执行'})}});
      send({type:'content_block_stop',index:0});return res.end();
    }
    return respond(res,action);
  });
  await new Promise(r=>model.listen(0,'127.0.0.1',r));
  t.after(async()=>{held?.destroy();await app?.close();model.closeAllConnections();await new Promise(r=>model.close(r));await rm(temp,{recursive:true,force:true});});
  app=await createApp({port:0,dataDir:join(temp,'data'),keyFile,baseUrl:'http://127.0.0.1:'+model.address().port,model:'deepseek-flash',lessonReview:false,
    snapshotService:{capture:async (draft,{id})=>({id,board:draft.board,pageId:draft.pageId})}});
  url=await app.listen();const api=async(route,data)=>{const res=await fetch(url+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});assert.equal(res.status,200);return res.json();};
  const done=async id=>{for(let i=0;i<1700;i++){assert.ok(!unexpected,'意外模型请求');const r=app.store.getRun(id);if(!['capturing','queued','running'].includes(r.status))return r;await delay(15);}assert.fail('等待课堂超时');};
  const {course,teacher}=await app.store.createCourse({name:'讨论',teacherName:'先答甲'}),other=await app.store.addCourseTeacher(course.id,{name:'后答乙'});
  group=await app.store.createGroup(course.id,{name:'同堂',teacherIds:[teacher.id,other.id]});
  const retry=async run=>done((await api('/api/runs/'+run.id+'/retry',{})).runId);
  const askGroup=()=>api('/api/messages',{teacherId:group.id,text:'两位分别核对。',contextReferences:[teacher,other].map(t=>({type:'teacher',id:t.id}))});
  const recoveredGroup=await done((await askGroup()).runId);
  assert.equal(recoveredGroup.status,'complete',recoveredGroup.error);
  assert.deepEqual(counts,{a:1,b:2});
  groupFault='invalid';
  const interrupted=await done((await askGroup()).runId);
  assert.equal(interrupted.status,'error');
  assert.deepEqual(counts,{a:2,b:3});
  const r=await retry(interrupted);
  assert.equal(r.status,'complete',r.error);
  assert.deepEqual(counts,{a:2,b:4});
  assert.equal(r.userMessageId,interrupted.userMessageId);
  const ids=app.store.getMessages(group.id).filter(m=>m.role==='assistant').map(m=>m.authorTeacherId);
  assert.deepEqual(ids,[teacher.id,other.id,teacher.id,other.id]);
  mode='private';
  const start=text=>api('/api/messages',{teacherId:teacher.id,text});
  steps.push({tool:'board_write',input:{blockId:'once',markdown:'只写一次的算式'}},503,{text:'回复已完成。'});
  const fixed=await done((await start('请写下算式再说明。')).runId);
  assert.equal(fixed.status,'complete',fixed.error);
  assert.equal(privateRequests.length,3);
  assert.equal(fixed.evidence.filter(e=>e.name==='board_write'&&e.status==='started').length,1);
  assert.deepEqual(privateRequests[1].messages,privateRequests[2].messages);
  assert.match(JSON.stringify(app.store.getBoard(teacher.id)),/只写一次的算式/);
  steps.push('partial');
  assert.equal((await done((await start('看看一下。')).runId)).status,'error');
  assert.ok(!JSON.stringify(app.store.getBoard(teacher.id)).includes('未完成的流不应执行'));
  for(const status of [401,400]){
    const n=privateRequests.length;steps.push(status);
    assert.equal((await done((await start('请回答此题 '+status)).runId)).status,'error');
    assert.equal(privateRequests.length-n,1);
  }
  const n=privateRequests.length;steps.push('hold');const pending=(await start('本次取消。')).runId;
  for(let i=0;i<100&&!held;i++)await delay(15);assert.ok(held);await api('/api/runs/'+pending+'/cancel',{});
  assert.equal((await done(pending)).status,'cancelled');assert.equal(privateRequests.length-n,1);assert.equal(steps.length,0);
});
