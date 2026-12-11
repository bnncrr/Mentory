import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

test('班主任保存长期日常偏好，按聊天中的同意和拒绝维护正式安排',async t=>{
  const root=await mkdtemp(join(tmpdir(),'mentory-advisor-proof-'));
  const dataDir=join(root,'workspace'),keyFile=join(root,'key');
  await writeFile(keyFile,'isolated-wire-fixture',{mode:0o600});
  const responses=[],requests=[];
  const wire=createServer(async (req,res)=>{
    if(!req.url.endsWith('/messages'))return res.end('{}');
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    respond(res,responses.shift()??{text:'收到。'});
  });
  await new Promise(resolve=>wire.listen(0,'127.0.0.1',resolve));
  const options={port:0,dataDir,keyFile,baseUrl:'http://127.0.0.1:'+wire.address().port,mock:false};
  let app,base;
  const start=async()=>{
    app=await createApp(options);
    base=await app.listen();
  };
  t.after(async()=>{
    await app?.close();
    wire.closeAllConnections();
    await new Promise(resolve=>wire.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  await start();
  const request=async (path,input,expected=200)=>{
    const response=await fetch(base+path,input===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});
    const value=await response.json();
    assert.equal(response.status,expected,value.error);
    return value;
  };
  async function turn(text,...answers){
    responses.push(...answers);
    const {runId}=await request('/api/messages',{teacherId:'advisor',text,requestId:randomUUID()});
    for(let i=0;i<300;i++){
      const run=await request('/api/runs/'+runId);
      if(['error','cancelled','interrupted','complete'].includes(run.status)){
        assert.equal(run.status,'complete',run.error);
        const {messages}=await request('/api/teachers/advisor');
        const reply=messages.find(message=>message.id===run.assistantMessageId);
        assert.ok(reply.text);
        return reply;
      }
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    throw Error('班主任没有返回终态。');
  }
  const tool=(name,input)=>({tool:name,input});
  const plan=()=>request('/api/plan');
  const beforeMemory=await request('/api/advisor/memory');
  await turn('你好，我最近想把手头的学习整理一下，先来打个招呼。',{text:'你好！什么时候想聊都可以。'});
  assert.equal(app.store.getState().courses.length,0);
  assert.deepEqual((await plan()).items,[]);
  assert.deepEqual(await request('/api/advisor/memory'),beforeMemory);
  assert.match(JSON.stringify(requests[0]),/<available_skills>.*mentory-advisor-onboarding/);
  assert.doesNotMatch(JSON.stringify(requests[0]),/按学生明确授权的范围建课、记安排或保存长期约定/);
  const advisorRequest=JSON.stringify(requests[0]);
  assert.match(advisorRequest,/把原附件归到某门课时[^。]*。逐件用 route_material 移动原件/);
  assert.match(advisorRequest,/需要解包、转换或制作新文件时，用 course_workspace/);

  const availability='平时晚上四十分钟左右，周末多些。';
  await turn(availability,tool('remember',{text:'平时晚上有大约四十分钟学习，周末可多学。'}),{text:'那平日按四十分钟考虑，周末可以多留一点。'});
  const memory=await request('/api/advisor/memory');
  assert.equal(memory.personal.length,1);
  assert.equal(memory.team.length,0);
  assert.match(memory.personal[0].text,/四十分钟/);
  assert.ok(memory.personal[0].source);
  assert.deepEqual((await plan()).items,[]);
  const offered=await turn('帮我想这周怎么安排。',tool('update_plan',{}),
    {text:'建议十二月十日整理材料。要我记进安排吗？'});
  assert.deepEqual((await plan()).items,[]);
  assert.match(offered.text,/要我记进安排吗/);
  assert.ok(!offered.question && !offered.views?.length);
  await turn('先别记，我再想想。',{text:'好，想好了再告诉我。'});
  assert.deepEqual((await plan()).items,[]);
  await app.close();
  await start();
  await turn('就按你刚才的建议，行，记吧。',tool('update_plan',{}),
    tool('update_plan',{items:[{title:'整理材料',scheduledDate:'2026-12-10'}]}),{text:'已记进十二月十日的学习安排。'});
  const confirmed=await plan();
  assert.deepEqual(confirmed.items.map(({title,scheduledDate})=>({title,scheduledDate})),
    [{title:'整理材料',scheduledDate:'2026-12-10'}]);
  assert.deepEqual(await request('/api/advisor/memory'),memory);

  const names=['建筑速写','数字编辑','科学写作','声音制作'];
  await turn('请建四门课：'+names.join('、')+'。',tool('course_directory',{}),
    {calls:names.map(name=>tool('create_course',{name,handoff:'学生明确要求建立'+name+'。'}))},{text:'四门课都建好了。'});
  const before=app.store.getSnapshot().courses.map(row=>[row.id,row.handoff]);
  assert.equal(before.length,4);
  await turn('再帮我建一门建筑速写。',tool('create_course',{name:names[0],handoff:'不得覆盖的第二次交接。'}),{text:'这门课已经在清单里。'});
  assert.deepEqual(app.store.getSnapshot().courses.map(row=>[row.id,row.handoff]),before);

  await turn('把「整理材料」这一条记进安排。',tool('update_plan',{}),
    tool('update_plan',{items:[{title:'整理材料'}]}),{text:'已记进安排，日期待定。'});
  const saved=await plan();
  assert.equal(saved.items.length,2);
  const undated=saved.items.at(-1);
  assert.equal(undated.scheduledDate,undefined);
  assert.equal(undated.dueDate,'');

  const providerRequests=requests.length;
  await app.store.addMessage('advisor',{role:'user',text:'展厅读取夹具',source:{kind:'showcase-student'}});
  await request('/api/plan',{items:[{id:'display-only',title:'仅供展示的虚构安排',showcaseOnly:true}]});
  assert.equal((await plan()).items[0].id,'display-only');
  assert.deepEqual(app.store.getModelPlan().items,[]);
  assert.ok((await request('/api/teachers/advisor')).messages.length);
  const blocked=await request('/api/messages',{teacherId:'advisor',text:'展示安排是什么？'},409);
  assert.equal(blocked.code,'SHOWCASE_VIEW_ONLY');
  assert.equal(requests.length,providerRequests);
});
