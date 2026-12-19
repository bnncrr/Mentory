import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server/app.mjs';
import { createStore } from '../server/store.mjs';
import { createScheduledTurns, scheduledOrigin, scheduledPending } from '../server/scheduled-turns.mjs';
import { upstreamImport } from '../server/runtime/bootstrap.mjs';
import { respond } from './fixtures/anthropic-wire.mjs';

async function until(check, description, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(30);
  }
  assert.fail('等待超时：' + description);
}

test('定时交付按原生任务和发生时间去重，包括崩溃后的部分批量重发', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'mentory-schedule-receipts-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createStore({ dataDir: root });
  await store.init();
  const { renderRecurringReminderBatchFraming } = await upstreamImport('@deepseek-ai/dsh-schedule');
  const item = name => ({ record: { id: 'schedule-' + name, prompt: '计划：' + name }, occurrenceAt: '2026-12-01T10:00:00.000Z' });
  const delivery = (id, records) => ({ id, source: { kind: 'schedule' },
    content: [{ type: 'text', text: renderRecurringReminderBatchFraming(records) }] });
  const controller = () => createScheduledTurns({ store, claim: () => null, onQueued: () => {}, onError: assert.fail });
  let turns = controller();
  await turns.enqueue('advisor', delivery('msg-1', [item('A'), item('B')]));
  await turns.close();
  turns = controller();
  await turns.enqueue('advisor', delivery('msg-retry', [item('B'), item('C')]));
  await turns.enqueue('advisor', delivery('msg-retry-2', [item('A')]));
  const runs = store.getScheduledRuns();
  assert.equal(runs.length, 2);
  assert.ok(runs.every(run => run.status === scheduledPending));
  const messages = store.getMessages('advisor').filter(item => item.source?.kind === scheduledOrigin);
  assert.deepEqual(messages.map(m => m.source.occurrences.map(i => i.id)), [['schedule-A', 'schedule-B'], ['schedule-C']]);
  assert.ok(messages.every(message => message.role === 'system'));
  await turns.close();
});

test('关停与定时交付落盘交错时释放等待，保留待办供重启接手', async t=>{
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'mentory-schedule-close-'));
  t.after(()=>fs.rm(dataDir,{recursive:true,force:true}));
  const store=await createStore({dataDir}).init();
  const {renderRecurringReminderBatchFraming}=await upstreamImport('@deepseek-ai/dsh-schedule');
  const turns=createScheduledTurns({store,claim:assert.fail,onQueued:()=>{},onError:assert.fail});
  const delivery={id:'closing',source:{kind:'schedule'},content:[{type:'text',
    text:renderRecurringReminderBatchFraming([{record:{id:'schedule-closing',prompt:'提醒'},
      occurrenceAt:'2026-12-01T10:00:00.000Z'}])}]};
  const pending=turns.enqueue('advisor',delivery);
  await turns.close();
  const {completion}=await pending;
  const settled=await Promise.race([completion.then(()=>true),new Promise(resolve=>setImmediate(()=>resolve(false)))]);
  assert.equal(settled,true,'关停后不应再挂起原生 whenIdle');
  const restored=await createStore({dataDir}).init();
  assert.equal(restored.getScheduledRuns().length,1);
  assert.equal(restored.getScheduledRuns()[0].status,scheduledPending);
});

test('选模型和启动失败分别退避，后续任务照常执行',async t=>{
  const runs=['model','launch','good'].map(id=>({id,teacherId:id,status:scheduledPending}));
  const errors=[], launched=[], released=[];
  const store={getScheduledRuns:()=>runs.filter(r=>r.status===scheduledPending),
    getRun:id=>runs.find(r=>r.id===id),updateRun:async id=>store.getRun(id)};
  const turns=createScheduledTurns({store,claim:id=>()=>released.push(id),
    turnTarget:id=>{if(id==='model'&&!errors.length)throw Error(id);return {};},
    launch:async run=>{
      if(run.id==='launch'&&errors.length===1)throw Error(run.id);
      launched.push(run.id);
      run.status='complete';
    },onError:error=>errors.push(error.message)});
  t.after(()=>turns.close());
  turns.wake();
  await until(()=>launched.includes('good'),'健康任务');
  await delay(250);
  assert.deepEqual(errors,['model','launch']);
  assert.deepEqual(launched,['good']);
  assert.equal(released.length,3);
  await until(()=>launched.length===3,'失败任务独立重试');
});

test('归档期间的定时任务留在原对话并等待恢复',async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'mentory-archived-task-'));
  const store=await createStore({dataDir:root}).init();
  const {course,teacher}=await store.createCourse({name:'暂休课程'});
  await store.setCourseArchived(course.id,true);
  const {renderRecurringReminderBatchFraming}=await upstreamImport('@deepseek-ai/dsh-schedule');
  const launched=[];
  const turns=createScheduledTurns({store,claim:()=>()=>{},turnTarget:()=>({}),
    eligible:id=>!store.getCourse(store.getTeacher(id).courseId).archived,
    onQueued:()=>{},onError:assert.fail,launch:async run=>{
      launched.push(run.id);
      await store.updateRun(run.id,{status:'complete'});
    }});
  t.after(async()=>{await turns.close();await fs.rm(root,{recursive:true,force:true});});
  const delivery={id:'archived-reminder',source:{kind:'schedule'},content:[{type:'text',
    text:renderRecurringReminderBatchFraming([{record:{id:'schedule-restore',prompt:'复查材料'},
      occurrenceAt:'2026-12-01T10:00:00.000Z'}])}]};
  const {completion}=await turns.enqueue(teacher.id,delivery);
  const saved=store.getMessages(teacher.id).find(message=>message.source?.kind===scheduledOrigin);
  await delay(150);
  assert.deepEqual(launched,[]);
  assert.equal(store.getRun(saved.runId).status,scheduledPending);
  await store.setCourseArchived(course.id,false);
  turns.wake();
  await completion;
  assert.deepEqual(launched,[saved.runId]);
});

test('真实 DSH 定时任务从停服后唤醒原群，忙碌私聊排队后恢复到原老师和实际模型', { timeout: 45000 }, async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'mentory-schedule-wire-'));
  const dataDir = path.join(root, 'learning');
  const wire = [];
  const secret = '合成私聊标识「白鹭次序」只属于原老师。';
  const publicTask = 'GROUP_CLOCK_FIXTURE：在课程群提醒大家检查公用作业。';
  const privateTask = 'PRIVATE_CLOCK_FIXTURE：给原老师发送本次续学事项。';
  const busyText = 'BUSY_CLOCK_FIXTURE：保持这一轮私聊在进行。';
  const busy = Promise.withResolvers();
  let holdBusy = true;
  let app, base;
  const model = http.createServer(async (req, res) => {
    if (!req.url.endsWith('/messages')) {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }));
    }
    const request = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const latest = JSON.stringify(request.messages.filter(message => message.role === 'user').at(-1));
    wire.push({ latest, context: JSON.stringify(request.messages), effort: request.output_config?.effort,
      tools: (request.tools ?? []).map(tool => tool.name) });
    if (holdBusy && latest?.includes(busyText)) { busy.resolve(); return; }
    const text = latest?.includes(publicTask) ? '群提醒已按原公开范围发出。' :
      latest?.includes(privateTask) ? '私聊定时事项现已处理。' : '本轮情况已保存在原会话。';
    respond(res, { text });
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    try { await app?.close(); }
    finally {
      model.closeAllConnections();
      await new Promise(resolve => model.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  const config = { dataDir, port: 0, model: 'deepseek-flash', baseUrl: 'http://127.0.0.1:' + model.address().port, lessonReview: false,
    snapshotService: { capture: async (draft, { id }) => ({ id, pageId: draft.pageId, board: draft.board }) } };
  async function start() { app = await createApp(config); base = await app.listen(); }
  async function stop() { await app.close(); app = undefined; }
  async function api(route, input, method = 'POST') {
    const response = await fetch(base + route, input && { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
    const result = await response.json();
    assert.ok(response.ok, result.error || route);
    return result;
  }
  const taskRoute = '/api/scheduled-tasks';
  const arm = async (teacherId, title, prompt, at) => {
    const created = await api(taskRoute, { action: 'create', teacherId, title, prompt, when: { kind: 'at', at: new Date(at).toISOString() } });
    return created.tasks.find(task => task.title === title);
  };
  const received = (id, prompt) => app.store.getMessages(id).find(message => message.source?.kind === scheduledOrigin && message.text.includes(prompt));
  async function done(runId) {
    return until(async () => {
      const run = await api('/api/runs/' + runId);
      assert.ok(!['error','cancelled','interrupted'].includes(run.status), run.error || run.status);
      return run.status === 'complete' && run;
    }, '对话结束');
  }
  await start();
  const { course, teacher } = await api('/api/courses', { name: '合成表格课' });
  const { teacher: other } = await api('/api/courses/' + course.id + '/teachers', { name: '第二老师' });
  const { group } = await api('/api/courses/' + course.id + '/groups', { name: '公开复习', teacherIds: [teacher.id, other.id] });
  const setting = async (id, effort) => {
    const before = await api('/api/teachers/' + id + '/model');
    await api('/api/teachers/' + id + '/model', { model: 'deepseek-flash', effort,
      connectionId: before.connectionId, modelRevision: before.modelRevision }, 'PATCH');
  };
  await setting(teacher.id, 'low');
  await setting(group.id, 'high');
  await done((await api('/api/messages', { teacherId: teacher.id, text: secret })).runId);
  const groupQuestion='GROUP_STUDENT_FIXTURE：请在群内帮我整理一份文件。';
  await done((await api('/api/messages',{teacherId:group.id,text:groupQuestion})).runId);
  assert.ok(wire.some(item=>item.latest?.includes(groupQuestion)&&item.tools.includes('bash')));

  const groupAt = Date.now() + 1700;
  const groupTask = await arm(group.id, '群公示', publicTask, groupAt);
  assert.ok(groupTask?.id);
  assert.deepEqual(app.store.getScheduledRuns(), []);
  await stop();
  await delay(Math.max(groupAt - Date.now(), 0) + 100);
  await start();
  // No GET to the schedule API to start the host. A persisted overdue native
  // task activates the product on its own after the new HTTP server opens.
  const groupMessage = await until(() => received(group.id, publicTask), '原生群定时交付');
  await done(groupMessage.runId);
  const publicRequests = wire.filter(item => item.latest?.includes(publicTask));
  assert.ok(publicRequests.length >= 1);
  assert.ok(publicRequests.every(item => item.effort === 'high' && !item.context.includes(secret)));
  assert.ok(publicRequests.every(item => !item.tools.some(tool =>
    ['read','read_image','write','edit','bash','present','deliver_file','remember','read_own_chat'].includes(tool))));
  assert.equal(received(teacher.id, publicTask), undefined);
  const groupResult = (await api(taskRoute + '?teacherId=' + group.id)).tasks.find(task => task.id === groupTask.id);
  assert.equal(groupResult.lastDelivery.messageId, groupMessage.source.nativeMessageId);

  const privateAt = Date.now() + 1500;
  const teacherTask = await arm(teacher.id, '私聊续学', privateTask, privateAt);
  assert.ok(teacherTask?.id);
  await api('/api/messages', { teacherId: teacher.id, text: busyText });
  await busy.promise;
  const queued = await until(() => received(teacher.id, privateTask), '私聊忙碌时先持久写入');
  assert.equal((await api('/api/runs/' + queued.runId)).status, scheduledPending);
  assert.ok(!wire.some(item => item.latest?.includes(privateTask)));
  await stop();
  holdBusy = false;
  await start();
  const completed = await done(queued.runId);
  const ownerRequests = wire.filter(item => item.latest?.includes(privateTask));
  assert.equal(ownerRequests.length, 1);
  assert.equal(ownerRequests[0].effort, 'low');
  assert.ok(ownerRequests[0].context.includes(secret));
  assert.ok(ownerRequests[0].tools.includes('bash'));
  assert.equal(received(group.id, privateTask), undefined);
  assert.equal(received(other.id, privateTask), undefined);
  assert.equal(app.store.getMessages(teacher.id).filter(message => message.source?.kind === scheduledOrigin).length, 1);
  assert.equal(app.store.getMessage(teacher.id, completed.assistantMessageId).text, '私聊定时事项现已处理。');
  const privateResult = (await api(taskRoute + '?teacherId=' + teacher.id)).tasks.find(task => task.id === teacherTask.id);
  assert.equal(privateResult.lastDelivery.messageId, queued.source.nativeMessageId);

  const cancelled='CANCEL_BEFORE_LAUNCH：不应调用模型';
  const update=app.store.updateRun;
  const bound=Promise.withResolvers(),release=Promise.withResolvers();
  app.store.updateRun=async(id,patch)=>{
    const result=await update(id,patch);
    if(result.status===scheduledPending && result.modelSelection){
      bound.resolve(id);
      await release.promise;
    }
    return result;
  };
  await arm(teacher.id,'领取时取消',cancelled,Date.now()+1200);
  const id=await bound.promise;
  try{await api('/api/runs/'+id+'/cancel',{});}finally{release.resolve();}
  await delay(250);
  assert.equal(app.store.getRun(id).status,'cancelled');
  assert.ok(!wire.some(item=>item.latest?.includes(cancelled)));
});
