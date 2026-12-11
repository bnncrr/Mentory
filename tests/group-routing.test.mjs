import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

async function eventually(probe, message, attempts = 300) {
  for (let i = 0; i < attempts; i++) {
    const value = probe();
    if (value) return value;
    await delay(20);
  }
  assert.fail(message);
}

test('advisor post without recipients reaches the whole group and a busy turn exposes activeRunId, not a saved runId', {timeout:30000}, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mentory-group-routing-'));
  const keyFile = path.join(dir, 'key');
  await writeFile(keyFile, 'fixture-key', {mode:0o600});
  let posted = false;
  let hold = false;
  const held = [];
  let group;
  const model = http.createServer(async (req, res) => {
    if (!req.url.endsWith('/messages')) {
      res.writeHead(200, {'content-type':'application/json'});
      return res.end(JSON.stringify({data:[{id:'deepseek-flash'}]}));
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (!body.tools?.length) return respond(res,{text:'课堂'});
    const system = JSON.stringify(body.system);
    if (system.includes('这是学生的课程群')) {
      const name = /你是([^。]+)。/.exec(system)?.[1] ?? '群成员';
      names.push(name);
      if (hold) {
        await new Promise(resolve => { held.push(resolve); });
      }
      return respond(res,{text:name + '已经看过 L09。'});
    }
    if (body.tools.some(tool => tool.name === 'course_groups')) {
      if (!posted) {
        posted = true;
        return respond(res,{tool:'course_groups',input:{action:'post',groupId:group.id,text:'请两位老师一起看 L09。'}});
      }
      return respond(res,{text:'已转达群里。'});
    }
    return respond(res,{text:'收到。'});
  });
  await new Promise(resolve => model.listen(0,'127.0.0.1',resolve));
  let app;
  t.after(async () => {
    hold=false; for (const resolve of held.splice(0)) resolve();
    await app?.close();
    model.closeAllConnections();
    await new Promise(resolve => model.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  app = await createApp({port:0, dataDir:path.join(dir,'data'), keyFile, mock:false, lessonReview:false,
    model:'deepseek-flash', baseUrl:'http://127.0.0.1:'+model.address().port, timeoutMs:10000, groupTimeoutMs:5000});
  const base = await app.listen();
  const {course, teacher} = await app.store.createCourse({name:'生成课程 · 群聊路由' , teacherName:'课程老师'});
  const second = await app.store.addCourseTeacher(course.id,{name:'习题老师'});
  group = await app.store.createGroup(course.id,{name:'两人讨论', teacherIds:[teacher.id, second.id]});

  const send = async (teacherId, text) => {
    const response = await fetch(base + '/api/messages', {method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({teacherId, text, requestId:Math.random().toString(36).slice(2)})});
    return {status:response.status, body:await response.json()};
  };
  const advisor = await send('advisor','请把 L09 发给两位老师一起看。');
  assert.equal(advisor.status,200, JSON.stringify(advisor.body));
  const replies = await eventually(() => {
    const rows = app.store.getMessages(group.id).filter(message => message.role === 'assistant');
    return rows.length >= 2 ? rows : null;
  }, '两位群成员没有都收到默认全群消息');
  assert.deepEqual(replies.map(row => row.authorTeacherId).sort(), [teacher.id, second.id].sort());

  // Hold the next member response and verify the HTTP busy response never
  // presents the active run as a newly saved student message.
  posted = false; hold = true;
  const next = await send('advisor','请再一起看一道题。');
  assert.equal(next.status,200, JSON.stringify(next.body));
  const active = await eventually(() => app.store.getState().running.find(run => run.teacherId === group.id && run.status === 'running'), '群轮次没有开始');
  const blocked = await send(group.id,'再发一条');
  assert.equal(blocked.status,409);
  assert.equal(blocked.body.code,'TURN_BUSY');
  assert.equal(blocked.body.activeRunId, active.id);
  assert.equal(blocked.body.runId, undefined);
  assert.ok(blocked.body.startedAt);
  assert.equal(blocked.body.retryAfterMs, 5000);
  hold = false; for (const resolve of held.splice(0)) resolve();
  await eventually(() => {
    const run = app.store.getRun(next.body.runId);
    return ['complete','error','cancelled'].includes(run.status) ? run : null;
  }, '释放后群轮次没有结束');
});
