import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { once } from 'node:events';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server/app.mjs';
import { boardReferenceHash } from '../public/board-reference.js';

async function fixture(t, overrides = {}) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'mindalong-api-'));
  const dataDir = path.join(temp, 'data');
  let app = await createApp({ port: 0, dataDir, mock: true, ...overrides });
  let base = await app.listen();
  t.after(async () => { await app.close(); await fs.rm(temp, { recursive: true, force: true }); });
  const request = async (route, input, headers = {}, method = 'POST') => {
    const response = await fetch(`${base}${route}`, input === undefined ? { headers } : { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(input) });
    return { status: response.status, body: await response.json() };
  };
  const waitRun = async (id, terminal = ['complete', 'error', 'cancelled', 'interrupted']) => {
    for (let i = 0; i < 150; i++) {
      const response = await request(`/api/runs/${id}`);
      if (terminal.includes(response.body?.status)) return response.body;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error(`Run ${id} did not finish`);
  };
  return { request, waitRun, get app() { return app; }, async restart() { await app.close(); app = await createApp({ port: 0, dataDir, mock: true, ...overrides }); base = await app.listen(); }, dataDir };
}

test('HTTP班主任消息完成，重复requestId返回同一轮且原消息只保存一次', async t => {
  const f = await fixture(t);
  const first = await f.request('/api/messages', { teacherId: 'advisor', text: '帮我安排两门课', requestId: 'request-1' });
  assert.equal(first.status, 200);
  assert.equal((await f.waitRun(first.body.runId)).status, 'complete');
  const second = await f.request('/api/messages', { teacherId: 'advisor', text: '不能重复执行', requestId: 'request-1' });
  assert.equal(second.body.runId, first.body.runId);
  assert.equal(second.body.duplicate, true);
  const view = await f.request('/api/teachers/advisor');
  assert.equal(view.body.messages.filter(m => m.role === 'user').length, 1);
  assert.equal(view.body.messages.filter(m => m.role === 'assistant' && m.runId === first.body.runId).length, 1);
});

test('长文本和超过 32 项的群引用经正常消息接口完整保存',async t=>{
  const f=await fixture(t);
  const {course,teacher}=await f.app.store.createCourse({name:'大型讨论课'});
  const teachers=[teacher];
  for(let index=1;index<33;index++)teachers.push(await f.app.store.addCourseTeacher(course.id,{name:'成员 '+index}));
  const ids=teachers.map(item=>item.id);
  const group=await f.app.store.createGroup(course.id,{name:'保留全部引用',teacherIds:ids});
  const text='开头'+ '课程讨论内容。'.repeat(8600)+'结尾';
  const input={teacherId:group.id,text,contextReferences:ids.map(id=>({type:'teacher',id})),
    groupTarget:{mode:'named',ids:[ids.at(-1)]},requestId:randomUUID()};
  const result=await f.request('/api/messages',input);
  assert.equal(result.status,200,JSON.stringify(result.body).slice(0,300));
  assert.equal((await f.waitRun(result.body.runId)).status,'complete');
  const saved=f.app.store.getMessages(group.id).find(message=>message.role==='user');
  assert.equal(saved.text,text);
  assert.deepEqual(saved.contextReferences.map(reference=>reference.id),ids);
  assert.deepEqual(saved.groupTeacherIds,[ids.at(-1)]);
});

test('课程安排引用只进入班主任对话，同一消息编号不能把回执带到另一位联系人', async t => {
  const f = await fixture(t);
  const { course, teacher } = (await f.request('/api/courses', { name: '数理统计' })).body;
  const input = { courseContextId: course.id, text: '把这门课的复习先排到周四', requestId: 'plan-this-course' };
  assert.equal((await f.request('/api/messages', { ...input, teacherId: teacher.id })).status, 400);
  assert.equal((await f.request('/api/messages', { ...input, courseContextId: 'missing', teacherId: 'advisor' })).status, 404);
  const accepted = await f.request('/api/messages', { ...input, teacherId: 'advisor' });
  assert.equal(accepted.status, 200);
  assert.equal((await f.waitRun(accepted.body.runId)).status, 'complete');
  const message = f.app.store.getMessages('advisor').find(item => item.role === 'user');
  assert.deepEqual(message.courseReference, { id: course.id, name: course.name });
  const collision = await f.request('/api/messages', { teacherId: teacher.id, requestId: input.requestId, text: '继续做题' });
  assert.equal(collision.status, 409);
  assert.equal(collision.body.code, 'REQUEST_CONTACT_CONFLICT');
  assert.equal(collision.body.runId, undefined);
  assert.equal(f.app.store.getMessages(teacher.id).some(item => item.role === 'user'), false);
  assert.equal((await f.request('/api/boards/advisor', { board: {} })).status, 403);
});

test('课程群建群重试保留原群，班主任可跨课引用，群内只能点名本群老师', async t => {
  const f=await fixture(t);
  const {course,teacher}= (await f.request('/api/courses',{name:'材料科学'})).body;
  const add=async name=>(await f.request('/api/courses/'+course.id+'/teachers',{name})).body.teacher;
  const second=await add('读题老师'),third=await add('实验老师');
  const other=(await f.request('/api/courses',{name:'艺术史'})).body;
  const route='/api/courses/'+course.id+'/groups',spec={name:'本课讨论',teacherIds:[teacher.id,second.id],clientRequestId:'unique-create'};
  const {group}=(await f.request(route,spec)).body;
  assert.equal((await f.request(route,spec)).body.group.id,group.id);
  assert.equal((await f.request(route,{...spec,name:'重复建群'})).status,409);
  assert.equal((await f.request(route,{name:'单人群',teacherIds:[teacher.id]})).status,400);
  assert.equal((await f.request(route,{name:'错课',teacherIds:[teacher.id,other.teacher.id]})).status,400);
  for(const ref of [{type:'teacher',id:third.id},{type:'group',id:teacher.id},{type:'course',id:other.course.id}]){
    assert.equal((await f.request('/api/messages',{teacherId:group.id,text:'问一下',contextReferences:[ref]})).status,400);
  }
  assert.equal((await f.request('/api/teachers/'+group.id)).body.messages.length,0);
  assert.equal((await f.request('/api/boards/'+group.id,{board:{}})).status,403);
  const refs=[{type:'course',id:other.course.id,name:'伪造名称'},{type:'group',id:group.id},{type:'group',id:group.id}];
  const receipt=await f.request('/api/messages',{teacherId:'advisor',text:'对照这门课和这个群',contextReferences:refs});
  await f.waitRun(receipt.body.runId);
  const message=f.app.store.getMessages('advisor').find(m=>m.role==='user');
  assert.deepEqual(message.contextReferences.map(({name})=>name),[other.course.name,group.name]);
  assert.equal(f.app.store.getMessages(group.id).length,0);
});

test('HTTP并发相同requestId原子去重，只有一个轮次和原消息', async t => {
  const f = await fixture(t);
  const send = () => f.request('/api/messages', { teacherId: 'advisor', text: '并发重发', requestId: 'same-concurrent-request' });
  const responses = await Promise.all([send(), send(), send()]);
  const accepted = responses.filter(r => r.status === 200);
  assert.ok(accepted.length > 0);
  const ids = [...new Set(accepted.map(r => r.body.runId))];
  for (const id of ids) await f.waitRun(id);
  assert.equal(ids.length, 1, '相同requestId不能创建多个run');
  const view = await f.request('/api/teachers/advisor');
  assert.equal(view.body.messages.filter(m => m.role === 'user').length, 1);
});

test('HTTP模型错误和重试保留唯一原答；取消慢请求后可正常继续', async t => {
  const f = await fixture(t);
  const failed = await f.request('/api/messages', { teacherId: 'advisor', text: '原答 [[fail]]', requestId: 'failure-1' });
  const failedRun = await f.waitRun(failed.body.runId);
  assert.equal(failedRun.status, 'error');
  assert.match(failedRun.error, /暂时连不上模型服务/);
  const retry = await f.request(`/api/runs/${failedRun.id}/retry`, {});
  assert.equal(retry.status, 200);
  const retried = await f.waitRun(retry.body.runId);
  assert.equal(retried.retryOf, failedRun.id);
  assert.equal(retried.status, 'error');
  assert.equal(f.app.store.getMessages('advisor').filter(m => m.role === 'user').length, 1);
  const slow = await f.request('/api/messages', { teacherId: 'advisor', text: '慢请求 [[slow]]', requestId: 'slow-1' });
  const busy = await f.request('/api/messages', { teacherId: 'advisor', text: '过早的新消息', requestId: 'busy-1' });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, 'TURN_BUSY');
  const cancelled = await f.request(`/api/runs/${slow.body.runId}/cancel`, {});
  assert.equal(cancelled.status, 200);
  assert.equal((await f.waitRun(slow.body.runId)).status, 'cancelled');
  const next = await f.request('/api/messages', { teacherId: 'advisor', text: '继续刚才的目标', requestId: 'after-cancel' });
  assert.equal((await f.waitRun(next.body.runId)).status, 'complete');
});

test('HTTP重试旧失败轮次不会错误使用较新的学生消息', async t => {
  const f = await fixture(t);
  const first = await f.request('/api/messages', { teacherId: 'advisor', text: '这是第一条待重试原答 [[fail]]', requestId: 'old-failure' });
  assert.equal((await f.waitRun(first.body.runId)).status, 'error');
  const later = await f.request('/api/messages', { teacherId: 'advisor', text: '这是另一条新问题', requestId: 'new-success' });
  assert.equal((await f.waitRun(later.body.runId)).status, 'complete');
  const retry = await f.request(`/api/runs/${first.body.runId}/retry`, {});
  if (retry.status === 409) return;
  assert.equal(retry.status, 200);
  assert.equal((await f.waitRun(retry.body.runId)).status, 'error', '重试旧轮次应处理原来的[[fail]]原答，或明确拒绝过时重试');
});

test('HTTP黑板版本、偏好、资料上传/目录扫描与重启恢复', async t => {
  const f = await fixture(t);
  const created = await f.request('/api/courses', { name: '概率统计' });
  assert.equal(created.status, 201);
  const { course, teacher } = created.body;
  const board = (await f.request(`/api/teachers/${teacher.id}`)).body.board;
  board.pages[0].notes.push({ id: 'student-answer', text: '我算出1/8', x: 20, y: 30, color: '#b22' });
  const saved = await f.request(`/api/boards/${teacher.id}`, { board, expectedVersion: 0, operationId: 'ink-1' });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.board.version, 1);
  const stale = await f.request(`/api/boards/${teacher.id}`, { board, expectedVersion: 0 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'BOARD_VERSION_CONFLICT');
  const preferences = await f.request('/api/preferences', { scope: 'global', markdown: '放慢，一次只讲一步' });
  assert.equal(preferences.status, 200);
  assert.ok(preferences.body.affectedTeacherIds.includes(teacher.id));
  const upload = await f.request('/api/upload', { teacherId: teacher.id, name: '原答.md', data: Buffer.from('# 原答\n归一化得到k=1/8').toString('base64') });
  assert.equal(upload.status, 200);
  const duplicate = await f.request('/api/upload', { teacherId: teacher.id, name: '原答.md', data: Buffer.from('# 原答\n归一化得到k=1/8').toString('base64') });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.duplicate, true);
  await fs.writeFile(path.join(course.workDir, 'originals', '目录新增.txt'), '条件概率的新问题');
  const scanned = await f.request('/api/scan', { courseId: course.id });
  assert.equal(scanned.status, 200);
  assert.equal(scanned.body.imported, 1);
  await f.app.store.saveRun({ id: 'interrupted-run', teacherId: teacher.id, status: 'running', requestId: 'interrupted-request' });
  await f.restart();
  const restored = (await f.request(`/api/teachers/${teacher.id}`)).body;
  assert.equal(restored.teacher.id, teacher.id);
  assert.equal(restored.board.pages[0].notes[0].text, '我算出1/8');
  assert.equal(restored.course.materials.length, 2);
  assert.equal((await f.request('/api/runs/interrupted-run')).body.status, 'interrupted');
  assert.match(await fs.readFile(path.join(f.app.store.dataDir, 'AGENTS.md'), 'utf8'), /放慢/);
  assert.match(f.app.store.getAgreements(course.id), /放慢/);
});

test('HTTP拒绝跨来源写入和越界材料路径，不泄露凭据值', async t => {
  const f = await fixture(t);
  const denied = await f.request('/api/courses', { name: '恶意来源' }, { Origin: 'https://example.com' });
  assert.equal(denied.status, 403);
  assert.equal(f.app.store.getState().courses.length, 0);
  const { body: { course } } = await f.request('/api/courses', { name: '合法课程' });
  const illegal = await f.request('/api/import', { courseId: course.id, path: '/etc/passwd' });
  assert.equal(illegal.status, 410);
  assert.equal(illegal.body.code, 'PATH_IMPORT_RETIRED');
  const state = await f.request('/api/state');
  assert.doesNotMatch(JSON.stringify(state.body), /sk\x2d[A-Za-z0-9_-]{8,}/);
});

test('HTTP班主任文件可以回收恢复和移动，原消息保留同一原件', async t => {
  const f = await fixture(t);
  const { body: { course } } = await f.request('/api/courses', { name: '微观经济学' });
  const uploaded = await f.request('/api/upload', { teacherId: 'advisor', name: '微观题目.md', data: Buffer.from('生产技术与边际产量').toString('base64') });
  assert.equal(uploaded.status, 200);
  assert.equal((await f.request('/api/advisor/library-directory',{action:'trashFile',id:uploaded.body.id})).status,200);
  assert.equal((await f.request('/api/advisor/library-directory',{action:'restoreFile',id:uploaded.body.id})).status,200);
  const sent = await f.request('/api/messages', { teacherId: 'advisor', text: '请把这份资料归到微观经济学', attachments: [uploaded.body.id], requestId: 'advisor-file-message' });
  assert.equal(sent.status, 200);
  assert.equal((await f.waitRun(sent.body.runId)).status, 'complete');
  const routed = await f.request('/api/materials/route', { materialId: uploaded.body.id, courseId: course.id });
  assert.equal(routed.status, 200);
  assert.equal(routed.body.id, uploaded.body.id);
  assert.equal((await f.request('/api/materials/manage',{action:'trash',materialId:uploaded.body.id})).status,404);
  assert.deepEqual((await f.request('/api/state?summary=1')).body.advisorFiles,[]);
  const view = (await f.request('/api/teachers/advisor')).body;
  assert.equal(view.messages.find(m => m.id === sent.body.message.id).attachments[0].id, routed.body.id);
  await assert.rejects(fs.access(uploaded.body.path),{code:'ENOENT'});
  const source=await fetch(`http://127.0.0.1:${f.app.server.address().port}/api/teachers/advisor/messages/${sent.body.message.id}/attachments/0`);
  assert.equal(await source.text(),'生产技术与边际产量');
  await fs.access(routed.body.path);
});

test('upload batch request dispatch returns the durable receipt and serves the original', async t => {
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-upload-routes-'));
  const dataDir=path.join(temp,'data');
  let app=await createApp({dataDir,port:0,mock:true});
  t.after(async()=>{await app.close();await fs.rm(temp,{recursive:true,force:true});});
  async function dispatch(url,input,workspaceId,target=app) {
    const chunks=[];
    const req=Readable.from(input===undefined?[]:[Buffer.from(JSON.stringify(input))]);
    req.url=url;
    req.method=input===undefined?'GET':'POST';
    req.headers={host:'127.0.0.1',...(workspaceId && {'x-mentory-workspace':workspaceId})};
    const res=new Writable({write(bytes,encoding,callback){chunks.push(bytes);callback();}});
    const headers={};
    res.setHeader=(name,value)=>{headers[name.toLowerCase()]=value;};
    res.writeHead=code=>{res.statusCode=code;res.headersSent=true;};
    const finish=once(res,'finish');
    target.server.emit('request',req,res);
    await finish;
    const text=Buffer.concat(chunks).toString();
    return {code:res.statusCode,body:url.startsWith('/files/')?text:JSON.parse(text),headers};
  }
  const {body:state}=await dispatch('/api/state');
  const workspaceId=state.workspace.id;
  const {body:{course,teacher}}=await dispatch('/api/courses',{name:'上传事务'},workspaceId);
  const text='可单独核对的文件原文';
  const bytes=Buffer.from(text);
  const id=randomUUID(),itemId=randomUUID(),name='有效.md';
  const item={id:itemId,name,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  const declaration={id,workspaceId,courseId:course.id,teacherId:teacher.id,attach:false,items:[item]};
  assert.equal((await dispatch('/api/upload/batches',declaration,randomUUID())).code,409);
  assert.equal((await dispatch('/api/upload/batches',declaration,workspaceId)).code,201);
  const upload={batchId:id,itemId,name,data:bytes.toString('base64')};
  const {code,body:receipt}=await dispatch('/api/upload',upload,workspaceId);
  assert.equal(code,200);
  assert.equal(receipt.sha256,item.sha256);
  assert.equal((await dispatch(receipt.url)).body,text);
  assert.equal(receipt.text,undefined);
  const indexed=await dispatch('/api/materials/page?'+new URLSearchParams({courseId:course.id,id:receipt.id}));
  assert.equal(indexed.code,200);
  assert.equal(indexed.body.text,text);
  await app.close();
  app=await createApp({dataDir,port:0,mock:true});
  const saved=await dispatch('/api/upload/batches/'+id,undefined,workspaceId);
  assert.deepEqual(saved.body.items[0].receipt,receipt);
  assert.deepEqual((await dispatch('/api/upload',upload,workspaceId)).body,receipt);
  assert.equal((await dispatch('/api/upload/batches')).body.batches.length,1);
  const replacement=await createApp({dataDir:path.join(temp,'replacement'),port:0,mock:true});
  try{
    const newId=replacement.store.getWorkspace().id;
    assert.notEqual(newId,workspaceId);
    const rejected=await dispatch('/api/upload',upload,workspaceId,replacement);
    assert.equal(rejected.code,409);
    assert.equal(rejected.body.code,'WORKSPACE_CHANGED');
    assert.equal(rejected.headers['x-mentory-workspace'],newId);
    assert.deepEqual((await dispatch('/api/upload/batches',undefined,newId,replacement)).body.batches,[]);
    assert.deepEqual((await dispatch('/api/state',undefined,newId,replacement)).body.advisorFiles,[]);
    assert.deepEqual((await dispatch('/api/upload/batches/'+id,undefined,workspaceId)).body.items[0].receipt,receipt);
  }finally{await replacement.close();}
});

test('关停时释放未收完的请求，重开后没有部分消息',async t=>{
  const f=await fixture(t);
  const received=once(f.app.server,'request');
  const client=http.request({host:'127.0.0.1',port:f.app.config.port,path:'/api/messages',
    method:'POST',headers:{'content-type':'application/json'}});
  client.on('error',()=>{});
  try {
    client.write('{"teacherId":"advisor","text":"unfinished');
    const [req]=await received;
    assert.equal(req.complete,false);
    const closed=await Promise.race([
      f.app.close().then(()=>true),
      delay(2000,false,{ref:false}),
    ]);
    assert.equal(closed,true,'关停仍在等待客户端补齐请求');
    assert.equal(req.destroyed,true);
  } finally {client.destroy();}
  await f.restart();
  assert.deepEqual(f.app.store.getMessages('advisor'),[]);
});

test('HTTP服务优雅重启等待取消完成，不留下晚到轮次写入', async t => {
  const f = await fixture(t);
  const sent = await f.request('/api/messages', { teacherId: 'advisor', text: '服务重启中的原答 [[slow]]', requestId: 'shutdown-request' });
  await f.restart();
  const run = (await f.request(`/api/runs/${sent.body.runId}`)).body;
  assert.ok(['cancelled', 'interrupted'].includes(run.status));
  assert.equal((await f.request('/api/state')).body.running.length, 0);
  const again = await f.request('/api/messages', { teacherId: 'advisor', text: '重启以后继续', requestId: 'after-restart' });
  assert.equal((await f.waitRun(again.body.runId)).status, 'complete');
});

test('HTTP班主任委派持久子run与原私教对话，同请求重复调用复用已完成子轮次', async t => {
  const f = await fixture(t);
  const { body: { course, teacher } } = await f.request('/api/courses', { name: '微观经济学' });
  const parent = await f.request('/api/messages', { teacherId: 'advisor', text: `[[consult:${course.id}:repeat]]`, requestId: 'consult-repeat' });
  assert.equal(parent.status, 200);
  assert.equal((await f.waitRun(parent.body.runId)).status, 'complete');
  const children = Object.values(f.app.store.getSnapshot().runs).filter(run => run.parentRunId === parent.body.runId);
  assert.equal(children.length, 1, '同一父请求、课程与问题应复用已完成委派');
  const child = children[0];
  assert.equal(child.status, 'complete');
  assert.equal(child.teacherId, teacher.id);
  assert.equal(child.delegation.fromTeacherId, 'advisor');
  const view = (await f.request(`/api/teachers/${encodeURIComponent(teacher.id)}`)).body;
  assert.equal(view.teacher.id, teacher.id);
  const requestMessage = view.messages.find(message => message.id === child.userMessageId);
  assert.equal(requestMessage.role, 'system');
  assert.equal(requestMessage.source.kind, 'delegation');
  assert.equal(requestMessage.source.parentRunId, parent.body.runId);
  assert.ok(view.messages.some(message => message.id === child.assistantMessageId && message.role === 'assistant'));
  const advisor = (await f.request('/api/teachers/advisor?summary=1')).body;
  assert.equal(advisor.messages.find(message=>message.role==='assistant' && message.runId===parent.body.runId).courseLinks[0].messageId,child.assistantMessageId);
  const boardVersion = view.board.version;
  const retry = await f.request(`/api/runs/${parent.body.runId}/retry`, {});
  assert.equal((await f.waitRun(retry.body.runId)).status, 'complete');
  assert.equal(Object.values(f.app.store.getSnapshot().runs).filter(run => run.teacherId === teacher.id).length, 1);
  assert.equal(f.app.store.getBoard(teacher.id).version, boardVersion);
  await f.restart();
  const restored = (await f.request('/api/teachers/advisor?summary=1')).body;
  for(const id of [parent.body.runId,retry.body.runId]){
    assert.deepEqual(restored.messages.find(m=>m.role==='assistant' && m.runId===id).courseLinks.map(link=>link.messageId),[child.assistantMessageId]);
  }
  assert.equal((await f.request(`/api/runs/${child.id}`)).body.parentRunId, parent.body.runId);
  assert.equal(f.app.store.getState().teachers.length, 2);
});

test('HTTP停止班主任会级联取消委派子run，期间目标私教保持编辑锁', async t => {
  const f = await fixture(t);
  const { body: { course, teacher } } = await f.request('/api/courses', { name: '概率统计' });
  const parent = await f.request('/api/messages', { teacherId: 'advisor', text: `[[consult:${course.id}:slow]]`, requestId: 'consult-cancel' });
  let child;
  for (let i = 0; i < 150; i++) {
    child = Object.values(f.app.store.getSnapshot().runs).find(run => run.parentRunId === parent.body.runId);
    if (child?.status === 'running') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(child, '父轮次应创建持久委派子轮次');
  assert.equal(child.status, 'running');
  const lockedBoard = await f.request(`/api/boards/${encodeURIComponent(teacher.id)}`, { board: f.app.store.getBoard(teacher.id), expectedVersion: 0 });
  assert.equal(lockedBoard.status, 409);
  assert.equal(lockedBoard.body.code, 'TURN_BUSY');
  const lockedMessage = await f.request('/api/messages', { teacherId: teacher.id, text: '委派期间的新消息', requestId: 'during-consult' });
  assert.equal(lockedMessage.status, 409);
  await f.request(`/api/runs/${parent.body.runId}/cancel`, {});
  assert.equal((await f.waitRun(parent.body.runId)).status, 'cancelled');
  assert.equal((await f.waitRun(child.id)).status, 'cancelled');
  assert.equal((await f.request('/api/state')).body.running.length, 0);
  assert.ok(f.app.store.getMessages(teacher.id).some(message => message.id === child.userMessageId));
  const next = await f.request('/api/messages', { teacherId: 'advisor', text: '停止委派后继续安排', requestId: 'consult-after-cancel' });
  assert.equal((await f.waitRun(next.body.runId)).status, 'complete');
});

test('HTTP班主任拒绝委派给正忙私教，保持其原轮次和课程记录', async t => {
  const f = await fixture(t);
  const { body: { course, teacher } } = await f.request('/api/courses', { name: '财务会计' });
  await f.app.store.saveRun({ id: 'existing-tutor-work', teacherId: teacher.id, requestId: 'student-original', status: 'running' });
  const beforeMessages = f.app.store.getMessages(teacher.id).length;
  const parent = await f.request('/api/messages', { teacherId: 'advisor', text: `[[consult:${course.id}:normal]]`, requestId: 'consult-busy' });
  const result = await f.waitRun(parent.body.runId);
  assert.equal(result.status, 'error');
  assert.match(result.error, /这轮还没完成/);
  assert.equal(f.app.store.getRun('existing-tutor-work').status, 'running');
  assert.equal(f.app.store.getMessages(teacher.id).length, beforeMessages);
  assert.equal(Object.values(f.app.store.getSnapshot().runs).filter(run => run.parentRunId === parent.body.runId).length, 0);
  await f.app.store.updateRun('existing-tutor-work', { status: 'complete' });
  const retry = await f.request(`/api/runs/${parent.body.runId}/retry`, {});
  assert.equal((await f.waitRun(retry.body.runId)).status, 'complete');
  assert.equal(f.app.store.getState().teachers.length, 2);
});

test('HTTP截图失败重试使用原固定画面，并发重试只创建一个新run和一份原答', async t => {
  const captures = [];
  let failCapture = true;
  let dataDir;
  const snapshotService = { async capture(submission, { id }) {
    captures.push(structuredClone(submission));
    if (failCapture) throw new Error('截图服务暂时不可用');
    await new Promise(resolve => setTimeout(resolve, 60));
    const imagePath = path.join(dataDir, 'submissions', `${id}.png`);
    await fs.mkdir(path.dirname(imagePath), { recursive: true });
    await fs.writeFile(imagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X5N8AAAAASUVORK5CYII=', 'base64'));
    return { ...structuredClone(submission), id, imagePath, imageUrl: `/files/submissions/${id}.png`, createdAt: new Date().toISOString() };
  } };
  const f = await fixture(t, { snapshotService });
  dataDir = f.dataDir;
  const { body: { teacher } } = await f.request('/api/courses', { name: '截图恢复' });
  const board = f.app.store.getBoard(teacher.id);
  board.pages[0].notes.push({ id: 'original-note', text: '原提交圈住的条件', x: 20, y: 100, color: '#c33' });
  const submission = { board, pageId: board.currentPageId, viewport: { width: 480, height: 550, scrollX: 0, scrollY: 80 }, captureScale: 0.48 };
  const saveTurn = f.app.store.saveTurnWithMessage;
  let firstWrite;
  f.app.store.saveTurnWithMessage = async (...args) => {
    await saveTurn(...args);
    firstWrite = f.app.store.getRun(args[0].id);
  };
  const first = await f.request('/api/messages', { teacherId: teacher.id, text: '请看我圈住的条件', submission, requestId: 'capture-fixed-draft' });
  assert.equal(first.status, 500);
  const failed = Object.values(f.app.store.getSnapshot().runs).find(run => run.requestId === 'capture-fixed-draft');
  assert.equal(failed.status, 'error');
  assert.deepEqual(firstWrite.submissionDraft, submission);
  assert.equal(failed.failurePhase, 'capture');
  assert.equal(failed.submissionDraft.board.pages[0].notes[0].text, '原提交圈住的条件');
  const laterBoard = f.app.store.getBoard(teacher.id);
  laterBoard.pages[0].notes[0].text = '后来已经改过的黑板';
  await f.request(`/api/boards/${encodeURIComponent(teacher.id)}`, { board: laterBoard, expectedVersion: laterBoard.version });
  failCapture = false;
  const retries = await Promise.all([1, 2, 3].map(() => f.request(`/api/runs/${failed.id}/retry`, {})));
  assert.ok(retries.every(response => response.status === 200));
  const ids = [...new Set(retries.map(response => response.body.runId))];
  assert.equal(ids.length, 1);
  const finished = await f.waitRun(ids[0]);
  assert.equal(finished.status, 'complete');
  assert.equal(captures.length, 2, '失败一次、恢复捕获一次，重复请求不能重复截图');
  assert.equal(captures[1].board.pages[0].notes[0].text, '原提交圈住的条件');
  assert.deepEqual(captures[1].viewport, submission.viewport);
  assert.equal(captures[1].captureScale, submission.captureScale);
  assert.equal(finished.submission.board.pages[0].notes[0].text, '原提交圈住的条件');
  assert.equal(f.app.store.getBoard(teacher.id).pages[0].notes[0].text, '后来已经改过的黑板');
  const userMessages = f.app.store.getMessages(teacher.id).filter(message => message.role === 'user');
  assert.equal(userMessages.length, 1);
  assert.equal(userMessages[0].id, failed.userMessageId);
  assert.equal(userMessages[0].submission.id, finished.submission.id);
  assert.equal(Object.values(f.app.store.getSnapshot().runs).filter(run => run.retryOf === failed.id).length, 1);
  await fs.access(finished.submission.imagePath);
});

test('HTTP重试真实提交的截图再次失败仍为capture错误，无板书原题可继续', async t => {
  let captures = 0;
  const f = await fixture(t, { snapshotService: { async capture() { captures++; throw new Error('截图始终不可用'); } } });
  const { body: { teacher } } = await f.request('/api/courses', { name: '截图错误边界' });
  const board = f.app.store.getBoard(teacher.id);
  board.pages[0].notes.push({id:'student-mark',text:'我标出的条件',x:20,y:50,color:'#a33443'});
  const first = await f.request('/api/messages', { teacherId: teacher.id, text: '请看板书里我标的条件', submission:{board}, requestId: 'capture-always-fails' });
  assert.equal(first.status, 500);
  const original = Object.values(f.app.store.getSnapshot().runs).find(run => run.requestId === 'capture-always-fails');
  const retried = await f.request(`/api/runs/${original.id}/retry`, {});
  assert.equal(retried.status, 500);
  const failedAgain = Object.values(f.app.store.getSnapshot().runs).find(run => run.retryOf === original.id);
  assert.equal(failedAgain.status, 'error');
  assert.equal(failedAgain.failurePhase, 'capture');
  assert.equal(captures, 2);
  assert.equal(f.app.store.getMessages(teacher.id).filter(message => message.role === 'user').length, 1);
  assert.ok(!f.app.store.getMessages(teacher.id).some(message => message.runId === failedAgain.id && message.role === 'assistant'));
  assert.equal(f.app.store.getBoard(teacher.id).pages[0].notes[0].id,'student-mark');
  await f.app.store.addMessage(teacher.id, { id: 'legacy-user', role: 'user', text: '旧版没有保存画面草稿' });
  await f.app.store.saveRun({ id: 'legacy-capture-failure', teacherId: teacher.id, userMessageId: 'legacy-user', assistantMessageId: 'legacy-assistant', requestId: 'legacy-request', status: 'error' });
  const legacy = await f.request('/api/runs/legacy-capture-failure/retry', {});
  assert.equal(legacy.status, 200);
  assert.equal((await f.waitRun(legacy.body.runId)).status,'complete');
  assert.equal(captures, 2);
});

test('HTTP板书引用核对所属课堂与原文，截图失败后从同一原题继续', async t => {
  let captures=0;
  const f=await fixture(t,{snapshotService:{async capture(submission,{id}){
    if (++captures===1) throw Error('截图暂时不可用');
    return {...structuredClone(submission),id};
  }}});
  const {course,teacher}=await f.app.store.createCourse({name:'纸面推导'});
  const other=await f.app.store.addCourseTeacher(course.id,{name:'同课另一位老师'});
  const draft=f.app.store.getBoard(teacher.id);
  const page=draft.pages[0];
  const block={id:'jacobian',type:'markdown',title:'原式',markdown:'$$u=X+Y$$\n\n$$X=u(1-v)$$'};
  page.blocks.push(block);
  const board=await f.app.store.saveBoard(teacher.id,draft);
  const formula={ordinal:2,tex:'X=u(1-v)'};
  const boardReference={pageId:page.id,blockId:block.id,sourceHash:await boardReferenceHash(block),formula};
  const input={teacherId:teacher.id,text:'这个 u 从哪来的？',boardReference};
  const send=(patch={})=>f.request('/api/messages',{...input,...patch});
  assert.equal((await send({teacherId:other.id})).body.code,'BOARD_REFERENCE_GONE');
  assert.equal((await send({teacherId:'advisor'})).body.code,'BOARD_REFERENCE_INVALID');
  assert.equal((await send({boardReference:{...boardReference,formula:{...formula,ordinal:1}}})).body.code,'BOARD_REFERENCE_CHANGED');
  const forged=structuredClone(board);
  forged.pages[0].blocks[0].markdown='$$u=X-Y$$';
  const rejected=await send({submission:{board:forged}});
  assert.equal(rejected.status,409);
  assert.equal(rejected.body.code,'BOARD_REFERENCE_CHANGED');
  assert.equal(rejected.body.runId,undefined);
  assert.ok(!f.app.store.getMessages(teacher.id).some(message=>message.role==='user'));

  const failed=await send({requestId:'reference-capture'});
  assert.equal(failed.body.code,'CAPTURE_FAILED');
  const original=f.app.store.getRun(failed.body.runId);
  const changed=f.app.store.getBoard(teacher.id);
  changed.pages[0].blocks[0].markdown='$$u=X/Y$$';
  await f.app.store.saveBoard(teacher.id,changed);
  assert.equal((await send()).body.code,'BOARD_REFERENCE_CHANGED');
  changed.pages=[{...changed.pages[0],id:'another-page',blocks:[]}];
  changed.currentPageId=changed.pages[0].id;
  await f.app.store.saveBoard(teacher.id,changed);
  assert.equal((await send()).body.code,'BOARD_REFERENCE_GONE');
  const repeated=await send({requestId:'reference-capture'});
  assert.equal(repeated.body.runId,original.id);
  assert.equal(repeated.body.duplicate,true);
  const scopedHistory=(teacherId=teacher.id)=>f.request(`/api/teachers/${teacherId}/messages/${original.userMessageId}/board`);
  await f.restart();
  const draftHistory=await scopedHistory();
  assert.equal(draftHistory.body.board.pages[0].blocks[0].markdown,block.markdown);
  assert.equal(draftHistory.body.boardReference.sourceHash,boardReference.sourceHash);
  assert.deepEqual(draftHistory.body.boardReference.formula,formula);
  assert.equal((await scopedHistory(other.id)).status,404);

  const retry=await f.request(`/api/runs/${original.id}/retry`,{});
  assert.equal(retry.status,200,JSON.stringify(retry.body));
  assert.equal((await f.waitRun(retry.body.runId)).status,'complete');
  assert.equal(captures,2);
  const messages=f.app.store.getMessages(teacher.id);
  assert.equal(messages.filter(message=>message.role==='user').length,1);
  assert.equal(messages.at(-1).boardReferenceMessageId,original.userMessageId);
  const frozen=await scopedHistory();
  assert.equal(frozen.body.board.pages[0].blocks[0].markdown,block.markdown);
  assert.ok(f.app.store.getBoard(teacher.id).pages.every(item=>item.id!==page.id));
});

test('HTTP委派子run失败后可无截图重试，保留来源和唯一system请求', async t => {
  let captures = 0;
  const f = await fixture(t, { snapshotService: { async capture() { captures++; throw new Error('非学生委派不应截图'); } } });
  const { body: { teacher } } = await f.request('/api/courses', { name: '委派重试' });
  await f.app.store.saveRun({ id: 'delegation-parent', teacherId: 'advisor', requestId: 'parent-request', status: 'error' });
  const source = { kind: 'delegation', fromTeacherId: 'advisor', parentRunId: 'delegation-parent' };
  const delegation = { fromTeacherId: 'advisor', requestId: 'delegation-child' };
  await f.app.store.addMessage(teacher.id, { id: 'delegation-question', role: 'system', text: '班主任委派：请核对本课待续内容', runId: 'delegation-child', source });
  await f.app.store.saveRun({ id: 'delegation-child', teacherId: teacher.id, requestId: 'parent-request:consult:retry-case', parentRunId: 'delegation-parent', userMessageId: 'delegation-question', assistantMessageId: 'failed-child-answer', delegation, status: 'error', error: '先前私教调用失败' });
  const response = await f.request('/api/runs/delegation-child/retry', {});
  assert.equal(response.status, 200);
  const retried = await f.waitRun(response.body.runId);
  assert.equal(retried.status, 'complete');
  assert.equal(retried.retryOf, 'delegation-child');
  assert.equal(retried.parentRunId, 'delegation-parent');
  assert.deepEqual(retried.delegation, delegation);
  assert.equal(retried.submission, undefined);
  assert.equal(captures, 0);
  const messages = f.app.store.getMessages(teacher.id);
  const systemMessages = messages.filter(message => message.role === 'system');
  assert.equal(systemMessages.length, 1);
  assert.equal(systemMessages[0].id, 'delegation-question');
  assert.deepEqual(systemMessages[0].source, source);
  assert.equal(messages.filter(message => message.role === 'user').length, 0);
  assert.ok(messages.some(message => message.id === retried.assistantMessageId && message.role === 'assistant'));
  assert.equal(f.app.store.getTeacher(teacher.id).onboarding,undefined);
  const duplicate = await f.request('/api/runs/delegation-child/retry', {});
  assert.equal(duplicate.body.runId, retried.id);
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(captures, 0);
});

test('资料库读取真实课程文档，回收、重命名及扫描均保留课程引用', async t => {
  const f = await fixture(t);
  const { course } = (await f.request('/api/courses', { name: '测试课程' })).body;
  const id = course.id, prefix = '/files/courses/' + encodeURIComponent(id) + '/';
  await fs.writeFile(path.join(course.workDir, '课程札记.md'), '# 我写的原文');
  const library = () => f.request(`/api/courses/${encodeURIComponent(id)}/library`);
  const note = (await library()).body.documents.find(doc => doc.name === '课程札记.md');
  const base = `http://127.0.0.1:${f.app.server.address().port}`;
  assert.equal(await (await fetch(base + note.url)).text(), '# 我写的原文');
  await f.app.store.updatePlan({items:[{id:'exam',title:'期末复习',dueDate:'2027-01-08',courseId:id}]});
  const agreementFile=await fetch(base+'/files/AGENTS.md');
  assert.equal(agreementFile.status,200);
  assert.equal(await agreementFile.text(),await fs.readFile(path.join(f.dataDir,'AGENTS.md'),'utf8'));
  const current=await f.request('/api/plan');
  assert.deepEqual(current.body,f.app.store.getPlan());
  assert.equal(current.body.items[0].courseId,id);
  assert.equal(current.body.items[0].dueDate,'2027-01-08');
  await assert.rejects(fs.stat(path.join(f.dataDir,'PLAN.md')),{code:'ENOENT'});
  for (const file of ['AGENTS.md', 'LEARNING.md', 'INDEX.md']) assert.ok((await library()).body.documents.some(d => d.name === file));
  const memo = (await f.request('/api/upload', {courseId:id,name:'供给.txt',data:Buffer.from('供给曲线').toString('base64')})).body;
  const compact = await f.request('/api/state?summary=1');
  assert.equal(compact.body.courses[0].materials[0].text,undefined);
  assert.equal((await f.request(`/api/materials/excerpt?courseId=${encodeURIComponent(id)}&id=${memo.id}`)).body.text,'供给曲线');
  const upload = { courseId:id, name:'数据.xlsx', data:Buffer.from('test-workbook-bytes').toString('base64') };
  const file = (await f.request('/api/upload', upload)).body;
  const change = (action, name) => f.request('/api/materials/manage', {courseId:id, materialId:file.id, action, name});
  assert.equal((await change('rename','路径/错误.xlsx')).status,400);
  assert.equal((await change('rename','错误格式.pdf')).status,400);
  assert.equal((await change('rename','期中数据.xlsx')).status,200);
  assert.match(await fs.readFile(path.join(course.workDir,'INDEX.md'),'utf8'),/期中数据.xlsx/);
  assert.equal(await (await fetch(base+file.url)).text(),'test-workbook-bytes');
  assert.equal((await change('trash')).status,200);
  assert.equal((await change('trash')).status,200);
  assert.equal((await library()).body.trash.length,1);
  assert.equal((await f.request('/api/scan',{courseId:id})).body.imported,0);
  assert.doesNotMatch(await fs.readFile(path.join(course.workDir,'INDEX.md'),'utf8'),/期中数据.xlsx/);
  assert.equal(await (await fetch(base+file.url)).text(),'test-workbook-bytes');
  await fs.symlink(path.join(f.dataDir,'state.json'),path.join(course.workDir,'私密.md'));
  for (const route of ['/files/state.json', '/files/.model-keys/test.key', prefix+'私密.md']) assert.equal((await fetch(base+route)).status,404);
  await f.restart();
  assert.equal((await library()).body.trash[0].name,'期中数据.xlsx');
  assert.equal((await change('restore')).status,200);
  assert.equal((await library()).body.trash.length,0);
  await change('trash');
  const restored = (await f.request('/api/upload',upload)).body;
  assert.equal(restored.url,file.url);
  assert.equal(restored.name,'期中数据.xlsx');
});

test('班主任按引用的条目 ID 商量同名安排，移除后的引用不能误指另一条', async t=>{
  const f=await fixture(t);
  await f.app.store.updatePlan({items:[{id:'one',title:'对账题'},{id:'two',title:'对账题'}]});
  const sent=await f.request('/api/messages',{teacherId:'advisor',text:'把这条挪一天。',planItemId:'two'});
  assert.equal(sent.status,200);
  assert.deepEqual(sent.body.message.planReference,{id:'two',title:'对账题'});
  await f.waitRun(sent.body.runId);
  await f.app.store.updatePlan({removeIds:['two']});
  const gone=await f.request('/api/messages',{teacherId:'advisor',text:'还在吗？',planItemId:'two'});
  assert.equal(gone.status,409);
  assert.equal(gone.body.code,'PLAN_ITEM_GONE');
  const view=await f.request('/api/teachers/advisor');
  assert.deepEqual(view.body.messages.filter(m=>m.role==='user').map(m=>m.planReference),[{id:'two',title:'对账题'}]);
});

test('归档和恢复保留同一课堂、原件与安排，重试和重启保持状态', async t => {
  const f = await fixture(t);
  const {course, teacher} = (await f.request('/api/courses',{name:'学期课程'})).body;
  const url = '/api/courses/'+encodeURIComponent(course.id);
  const archive = archived => f.request(url+'/archive',{archived});
  const memo = (await f.request('/api/upload',{courseId:course.id,name:'课程笔记.txt',data:Buffer.from('保留原文').toString('base64')})).body;
  const store = f.app.store;
  await store.addMessage(teacher.id,{id:'course-question',role:'user',text:'为什么这里可交换极限？'});
  await store.addLearningRecord(course.id,{messageId:'course-question',summary:'已找到交换条件'});
  await store.updatePlan({items:[{id:'next-lesson',title:'期末后复习',courseId:course.id}]});
  const board = store.getBoard(teacher.id);
  board.pages[0].notes.push({id:'note',text:'一致收敛'});
  await store.saveBoard(teacher.id,board,{expectedVersion:0});
  const before = store.getSnapshot();
  assert.equal((await archive('yes')).status,400);
  assert.equal((await f.request('/api/courses/missing/archive',{archived:true})).status,404);
  assert.equal((await f.request(url+'/archive',{archived:true},{'X-Mentory-Workspace':'previous-workspace'})).status,409);
  const responses = await Promise.all([archive(true),archive(true)]);
  for(const response of responses) assert.deepEqual(response,{status:200,body:{courseId:course.id,archived:true,archiveRevision:1}});
  const firstWrite = (await f.request(url)).body.updatedAt;
  await archive(true);
  assert.equal((await f.request(url)).body.updatedAt,firstWrite);
  const blocked = await f.request('/api/messages',{teacherId:teacher.id,text:'归档后不能开始新的辅导。'});
  assert.equal(blocked.status,409);
  assert.equal(blocked.body.code,'COURSE_ARCHIVED');
  assert.deepEqual(store.getSnapshot().runs,before.runs);
  await f.restart();
  const state = (await f.request('/api/state?summary=1')).body;
  assert.equal(state.courses[0].archived,true);
  assert.equal(state.courses[0].archiveRevision,1);
  assert.equal(state.courses[0].accent,course.accent);
  assert.equal(state.teachers[1].id,teacher.id);
  assert.deepEqual(f.app.store.getCourseDirectory(),[{id:course.id,name:course.name,teacherId:teacher.id,archived:true}]);
  assert.deepEqual(f.app.store.getCourseProgressSummaries(),[]);
  const duplicate = (await f.request('/api/courses',{name:course.name})).body;
  assert.equal(duplicate.existing,true);
  assert.equal(duplicate.course.archived,true);
  const view = (await f.request('/api/teachers/'+encodeURIComponent(teacher.id))).body;
  assert.deepEqual(view.messages,before.messages[teacher.id]);
  assert.deepEqual(view.board,before.boards[teacher.id]);
  assert.equal((await f.request(url)).body.records[0].summary,'已找到交换条件');
  assert.deepEqual(state.plan,before.plan);
  const file = await fetch('http://127.0.0.1:'+f.app.server.address().port+memo.url);
  assert.equal(await file.text(),'保留原文');
  assert.deepEqual((await archive(false)).body,{courseId:course.id,archived:false,archiveRevision:2});
  assert.deepEqual((await archive(false)).body,{courseId:course.id,archived:false,archiveRevision:2});
  assert.equal(f.app.store.getCourseProgressSummaries()[0].id,course.id);
  await f.restart();
  assert.equal((await f.request(url)).body.archived,false);
  assert.equal((await f.request(url)).body.accent,course.accent);
  const resumed = await f.request('/api/messages',{teacherId:teacher.id,text:'恢复后继续。'});
  assert.equal(resumed.status,200);
  assert.equal((await f.waitRun(resumed.body.runId)).status,'complete');
});


test('聊天选择按房间与连接保存，每次发送、重试和委派都有各自确定的模型', async t => {
  const f=await fixture(t,{baseUrl:'https://api.deepseek.com',model:'deepseek-flash'});
  const {course,teacher}=(await f.request('/api/courses',{name:'概率课堂'})).body;
  const second=(await f.request('/api/courses/'+course.id+'/teachers',{name:'作业老师'})).body.teacher;
  const group=(await f.request('/api/courses/'+course.id+'/groups',{name:'讨论',teacherIds:[teacher.id,second.id]})).body.group;
  const room=id=>'/api/teachers/'+id+'/model';
  const get=async id=>(await f.request(room(id))).body;
  const set=(id,input)=>f.request(room(id),input,{},'PATCH');
  const initial=await get('advisor'), connectionId=initial.connectionId;
  const flash={model:'deepseek-flash',effort:'max'},pro={model:'deepseek-v4-pro',effort:'low'};
  for(const id of [teacher.id,second.id,group.id,'advisor'])assert.deepEqual((await get(id)).selection,flash);
  assert.deepEqual((await set(teacher.id,{...pro,connectionId})).body.selection,pro);
  await f.restart();
  assert.deepEqual((await get(teacher.id)).selection,pro);
  for(const bad of [{...flash,effort:'off'},{model:'unknown'},null]) {
    const invalid=await f.request('/api/messages',{teacherId:'advisor',text:'提交',modelSelection:bad,connectionId});
    assert.equal(invalid.status,400);
  }
  assert.equal(Object.keys(f.app.store.getSnapshot().runs).length,0);
  const ask=(teacherId,text,rest)=>f.request('/api/messages',{teacherId,text,...rest});
  const send=await ask('advisor',`[[consult:${course.id}:normal]]`);
  const parent=await f.waitRun(send.body.runId);
  assert.equal(parent.status,'complete',parent.error);
  assert.deepEqual(parent.modelSelection,{...flash,connectionId});
  const child=Object.values(f.app.store.getSnapshot().runs).find(run=>run.parentRunId===parent.id);
  assert.deepEqual(child.modelSelection,{...pro,connectionId});
  assert.deepEqual(f.app.store.getMessage(teacher.id,child.assistantMessageId).modelSelection,child.modelSelection);
  const groupChoice={...flash,effort:'high'};
  const sent=await ask(group.id,'一起讨论',{modelSelection:groupChoice,connectionId});
  const finished=await f.waitRun(sent.body.runId);
  assert.equal(finished.status,'complete',finished.error);
  for(const msg of f.app.store.getMessages(group.id).filter(msg=>msg.runId===finished.id))assert.deepEqual(msg.modelSelection,{...groupChoice,connectionId});
  assert.deepEqual((await get(teacher.id)).selection,pro);
  const failed=await ask('advisor','故障测试 [[fail]]',{modelSelection:pro,connectionId});
  assert.equal((await f.waitRun(failed.body.runId)).status,'error');
  await set('advisor',{...flash,connectionId});
  const retry=await f.request('/api/runs/'+failed.body.runId+'/retry',{});
  assert.deepEqual((await f.waitRun(retry.body.runId)).modelSelection,{...pro,connectionId});
  const switched=await f.request('/api/settings',{id:'new',protocol:'openai-completions',baseUrl:'http://127.0.0.1:9009',model:'local-text',supportsImages:false});
  assert.equal(switched.status,200);
  assert.deepEqual((await get(teacher.id)).selection,{model:'local-text',effort:null});
  const local=await get('advisor');
  const changed=await f.request('/api/settings',{id:switched.body.id,model:'local-new'});
  assert.equal(changed.status,200,JSON.stringify(changed.body));
  const revised=await get('advisor');
  assert.equal(revised.connectionId,local.connectionId);
  assert.notEqual(revised.modelRevision,local.modelRevision);
  assert.equal((await ask('advisor','旧标签页提交',{modelRevision:local.modelRevision,connectionId:local.connectionId})).body.code,'MODEL_SETTINGS_CHANGED');
  assert.equal((await set(teacher.id,{...pro,connectionId})).body.code,'MODEL_CONNECTION_CHANGED');
  assert.equal((await ask('advisor','旧页面的发送',{modelSelection:pro,connectionId})).body.code,'MODEL_CONNECTION_CHANGED');
  assert.equal((await f.request('/api/runs/'+retry.body.runId+'/retry',{})).body.code,'MODEL_CONNECTION_CHANGED');
});

test('普通轮次越过 600 秒不被停止，图片在写入消息前校验模型能力', async t => {
  const f=await fixture(t,{baseUrl:'https://api.deepseek.com',model:'deepseek-flash',timeoutMs:600000});
  const upload=await f.request('/api/upload',{teacherId:'advisor',name:'question.png',data:'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAYAAABWdVznAAAAJklEQVR4AZXBAQEAAAiAIPP/5+qCMPsIJJJIIokkkkgiiSSSSKIDOz0EFAnPzXAAAAAASUVORK5CYII='});
  assert.equal(upload.status,200);
  const before=f.app.store.getMessages('advisor').length;
  const blocked=await f.request('/api/messages',{teacherId:'advisor',text:'读图',attachments:[upload.body.id],modelSelection:{model:'deepseek-v4-pro',effort:'high'}});
  assert.equal(blocked.body.code,'MODEL_IMAGE_UNSUPPORTED',JSON.stringify(blocked.body));
  assert.equal(f.app.store.getMessages('advisor').length,before);
  const realTimer=globalThis.setTimeout, now=Date.now.bind(Date);
  let shifted=0, deadlineArmed=false;
  t.mock.method(Date,'now',()=>now()+shifted);
  t.mock.method(globalThis,'setTimeout',(callback,ms,...args)=>{
    if(ms===600000){deadlineArmed=true;return realTimer(callback,5,...args);}
    if(ms===15000){shifted=601000;return realTimer(callback,30,...args);}
    return realTimer(callback,ms,...args);
  });
  const waiting=await f.request('/api/messages',{teacherId:'advisor',text:'测试等待 [[slow]]'});
  const result=await f.waitRun(waiting.body.runId);
  assert.equal(shifted,601000);
  assert.equal(deadlineArmed,false);
  assert.equal(result.status,'complete');
  assert.equal(result.errorCode,undefined);
});


test('并发投递遇到截图失败时两次返回同一已保存原消息和可重试的错误', async t => {
  const gate=Promise.withResolvers(),entered=Promise.withResolvers();
  const f=await fixture(t,{snapshotService:{async capture(){entered.resolve();await gate.promise;throw Error('截图暂时失败');}}});
  const {teacher}=await f.app.store.createCourse({name:'重复发送'});
  const board=f.app.store.getBoard(teacher.id);
  board.pages[0].notes.push({id:'student-mark',text:'请看这条笔记',x:20,y:50,color:'#a33443'});
  const input={teacherId:teacher.id,text:'请看当前板书',submission:{board},requestId:'double-submit'};
  const first=f.request('/api/messages',input);
  await entered.promise;
  const second=f.request('/api/messages',input);
  // A distinct HTTP request can arrive after the turn has been persisted but before capture finishes.
  await new Promise(resolve=>setTimeout(resolve,25));
  gate.resolve();
  const results=await Promise.all([first,second]);
  for(const response of results){
    assert.equal(response.status,500);
    assert.equal(response.body.code,'CAPTURE_FAILED');
    assert.equal(response.body.runId,results[0].body.runId);
  }
  assert.equal(f.app.store.getRun(results[0].body.runId).status,'error');
  assert.equal(f.app.store.getMessages(teacher.id).filter(m=>m.role==='user').length,1);
});
