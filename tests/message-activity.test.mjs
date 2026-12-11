import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createStore} from '../server/store.mjs';
import {renderMessageActivity} from '../public/agent-activity.js';
import {waitFor,wireFixture} from './fixtures/tutor-wire.mjs';

test('finished assistant turns expose ordered and scoped tool outcomes',async t=>{
  const directory=await mkdtemp(path.join(tmpdir(),'mentory-message-activity-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const store=createStore({dataDir:directory});
  await store.init();
  const {course}=await store.createCourse({name:'处理过程验证'});
  const id=course.teacherId;
  const timing={startedAt:'2026-01-01T00:00:00Z',finishedAt:'2026-01-01T00:00:12Z'};
  const tool=(callId,name,status)=>({type:'tool',callId,name,status});
  const evidence=[
    tool('a','read_course_material','started'),
    tool('b','board_write','started'),
    tool('b','board_write','completed'),
    {type:'tool',name:'read_course_material',materials:[{name:'讲义 <第一册>.pdf',page:3}]},
    tool('a','read_course_material','completed'),
    tool('a','read_course_material','completed'),
    tool('c','write_course_agreement','failed'),
    tool('d','openmaic_widget','started'),
    tool('e','mcp__legacy__internal','completed'),
    {...tool('segment-a:shared','bash','failed'),exitCode:7},
    {...tool('segment-b:shared','bash','completed'),exitCode:0},
    {type:'status',status:'thinking',text:'不应出现在消息里'},
  ];
  await store.saveRun({id:'recorded',teacherId:id,status:'complete',...timing,evidence});
  await store.saveRun({id:'interrupted',teacherId:id,status:'interrupted',...timing,evidence:[
    tool('a','board_write','started'),tool('a','board_write','failed'),
    tool('b','read_course_material','started'),
  ]});
  await store.saveRun({id:'timing-only',teacherId:id,status:'complete',...timing});
  await store.saveRun({id:'missing-ended-time',teacherId:id,status:'running',startedAt:timing.startedAt});
  for(const runId of ['recorded','interrupted','timing-only','missing-ended-time','unknown'])
    await store.addMessage(id,{id:runId,role:'assistant',text:'回答',runId});
  const replies=Object.fromEntries(store.getTeacherView(id).messages.map(item=>[item.id,item]));
  const saved=replies.recorded;
  assert.equal(saved.processingMs,12_000);
  assert.deepEqual(saved.toolReceipts,[
    {name:'read_course_material',status:'completed'},{name:'board_write',status:'completed'},
    {name:'write_course_agreement',status:'failed'},{name:'openmaic_widget',status:'unknown'},
    {name:'bash',status:'failed',exitCode:7},{name:'bash',status:'completed',exitCode:0},
  ]);
  const html=renderMessageActivity(saved);
  assert.match(html,/<details class="message-activity">[\s\S]*工作步骤 · 12 秒/);
  assert.match(html,/退出码 7[\s\S]*退出码 0/);
  assert.match(html,/查阅课程资料[\s\S]*写入板书[\s\S]*保存授课约定[\s\S]*失败/);
  assert.doesNotMatch(html,/不应出现在消息里|讲义|写入了|MCP|internal|调用工具/);
  const interrupted=renderMessageActivity(replies.interrupted);
  assert.match(interrupted,/写入板书[\s\S]*失败/);
  assert.doesNotMatch(interrupted,/完成|写入了课堂板书/);
  assert.match(renderMessageActivity(replies['timing-only']),/^<div class="message-activity-time">用时 · 12 秒<\/div>$/);
  assert.equal(renderMessageActivity(replies['missing-ended-time']),'');
  assert.equal(renderMessageActivity(replies.unknown),'');
});

test('班主任保留真实目录写入的结果及老师说明',async t=>{
  const f=await wireFixture();
  const events=new AbortController();
  t.after(async()=>{events.abort();await f.close();await rm(f.directory,{recursive:true,force:true});});
  await f.start();
  const {course:first}=await f.api('/api/courses',{name:'听写'});
  const {course:second}=await f.api('/api/courses',{name:'合练'});
  const create=(courseId,path)=>({tool:'course_material_index',input:{courseId,directory:{action:'mkdir',path}}});
  const turn=async steps=>{
    f.queue.push(...steps);
    const {runId}=await f.api('/api/messages',{teacherId:'advisor',text:'请把这两门课的资料分别整理到文件夹。'});
    const run=await f.finished(runId);
    assert.equal(f.queue.length,0);
    return {run,message:f.app.store.getMessages('advisor').find(message=>message.id===run.assistantMessageId)};
  };

  const stream=await fetch(f.base+'/api/events',{signal:events.signal});
  let wire='';
  const collect=(async()=>{
    for await(const chunk of stream.body.pipeThrough(new TextDecoderStream()))wire+=chunk;
  })().catch(error=>{if(!events.signal.aborted)throw error;});
  const explanation='听写目录还没建好，合练的资料目录已建好。';
  const failed=await turn([create(first.id,'不存在的目录/待整理'),create(second.id,'资料'),{text:explanation}]);
  events.abort();
  await collect;
  assert.ok(failed.run.evidence.some(event=>event.name==='course_material_index'&&event.status==='failed'));
  assert.ok(wire.includes(explanation));
  assert.equal(failed.message.text,explanation);
  assert.deepEqual(f.app.store.getCourse(first.id).libraryFolders??[],[]);
  assert.deepEqual(f.app.store.getCourse(second.id).libraryFolders,['资料']);

  const recovered=await turn([create(first.id,'待整理'),{text:'听写的文件夹也建好了。'}]);
  assert.equal(recovered.message.text,'听写的文件夹也建好了。');
  assert.deepEqual(f.app.store.getCourse(first.id).libraryFolders,['待整理']);
  await f.stop();
  await f.start();
  assert.equal(f.app.store.getMessages('advisor').find(message=>message.id===failed.message.id).text,failed.message.text);
});

test('学生入口保留命令试错、结构化退出回执和重开的正文',async t=>{
  const f=await wireFixture();
  const events=new AbortController();
  let browser;
  const resume=Promise.withResolvers();
  t.after(async()=>{
    resume.resolve();
    events.abort();
    await browser?.close();
    await f.close();
    await rm(f.directory,{recursive:true,force:true});
  });
  await f.start();
  const {course,teacher}=await f.api('/api/courses',{name:'观测'});
  process.env.PLAYWRIGHT_BROWSERS_PATH??=path.resolve('.tools/browsers');
  const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
  browser=await chromium.launch();
  const page=await browser.newPage();
  await page.goto(f.base+'/#chat/'+teacher.id);
  await page.getByLabel('给老师发消息').fill('请把观测写到文件。');
  const stream=await fetch(f.base+'/api/events',{signal:events.signal});
  let wire='';
  const collect=(async()=>{
    for await(const chunk of stream.body.pipeThrough(new TextDecoderStream()))wire+=chunk;
  })().catch(error=>{if(!events.signal.aborted)throw error;});
  const secret='fixture-private-command-output';
  const bash=(command,extra={})=>({tool:'bash',input:{command,description:secret,...extra}});
  const reply='第一次命令退出，改用第二条后保存了记录。';
  f.queue.push(bash("printf '%s' "+secret+"; exit 7"),async request=>{
    assert.match(JSON.stringify(request.messages),/exit code: 7/);
    await resume.promise;
    return bash("printf fixture > observation.txt");
  },bash('sleep 1',{run_in_background:true}),{text:reply});
  const submitted=page.waitForResponse(response=>response.url().endsWith('/api/messages')&&response.request().method()==='POST');
  await page.getByRole('button',{name:'发送消息',exact:true}).click();
  const response=await submitted;
  assert.ok(response.ok());
  const {runId}=await response.json();
  const live=page.locator('[data-stream-message] details.message-activity');
  await live.locator('summary').click({timeout:10000});
  await live.getByText('失败 · 退出码 7',{exact:true}).waitFor({timeout:10000});
  resume.resolve();
  const stored=await f.finished(runId);
  await waitFor(()=>wire.includes(reply),'SSE 老师正文');
  events.abort();
  await collect;
  assert.equal(await readFile(path.join(course.workDir,'observation.txt'),'utf8'),'fixture');
  const run=await f.api('/api/runs/'+runId);
  const results=items=>items.filter(item=>item.type==='tool'&&item.name==='bash'&&item.status!=='started');
  const values=items=>items.map(({status,exitCode})=>[status,exitCode]);
  const expected=[['failed',7],['completed',0],['pending',undefined]];
  const eventsOnWire=wire.split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)));
  assert.deepEqual(values(results(eventsOnWire.filter(event=>event.runId===runId))),expected);
  assert.deepEqual(values(results(run.evidence)),expected);
  assert.ok(!wire.includes(secret));
  assert.ok(!JSON.stringify(run).includes(secret));
  await f.stop();
  await f.start();
  const {messages}=await f.api('/api/teachers/'+teacher.id);
  const message=messages.find(entry=>entry.id===stored.assistantMessageId);
  assert.equal(message.text,reply);
  assert.deepEqual(values(message.toolReceipts),expected);
  await page.goto(f.base+'/#chat/'+teacher.id);
  const reopened=page.locator('[data-message-id="'+message.id+'"]');
  await reopened.locator('summary').click({timeout:10000});
  assert.deepEqual(await reopened.locator('[data-tool-status]').allTextContents(),[
    '失败 · 退出码 7','完成 · 退出码 0','已受理',
  ]);
  assert.match(renderMessageActivity(message),/退出码 7[\s\S]*退出码 0[\s\S]*已受理/);
  const question='你想再核对哪一条记录？';
  f.queue.push({tool:'ask_user',input:{question,options:[{label:'第一条'},{label:'第二条'}]}});
  const cardTurn=await f.api('/api/messages',{teacherId:teacher.id,text:'先问我想核对什么。'});
  const cardRun=await f.finished(cardTurn.runId);
  assert.equal((await f.api('/api/teachers/'+teacher.id)).pendingQuestion.question,question);
  assert.ok(!cardRun.evidence.some(event=>event.type==='tool'&&event.name==='ask_user'));

});

test('原生输出截断保存部分正文并标为中断',async t=>{
  const f=await wireFixture();
  t.after(async()=>{await f.close();await rm(f.directory,{recursive:true,force:true});});
  await f.start();
  const reply='这是已经收到的部分正文。';
  f.queue.push({text:reply,stopReason:'max_tokens'});
  const {runId}=await f.api('/api/messages',{teacherId:'advisor',text:'请继续。'});
  const run=await waitFor(async()=>{
    const value=await f.api('/api/runs/'+runId);
    return ['error','complete'].includes(value.status)&&value;
  },'截断终态');
  assert.equal(run.status,'error');
  const {messages}=await f.api('/api/teachers/advisor');
  assert.equal(messages.find(entry=>entry.id===run.assistantMessageId).text,reply);
  assert.equal(messages.find(entry=>entry.id===run.assistantMessageId).status,'interrupted');
});
