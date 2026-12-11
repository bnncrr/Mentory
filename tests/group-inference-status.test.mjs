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

const defaultModel = 'deepseek-flash';
const alternateModel = 'deepseek-v4-pro';
const names = ['推导甲', '核验乙'];
const denied = {status:401, error:'Fixture denied access'};

async function eventually(probe, message) {
  for (let attempt=0; attempt<650; attempt++) {
    const result = probe();
    if (result) return result;
    await delay(20);
  }
  assert.fail(message);
}

async function fixture(t, replyTo, {protocol='deepseek'}={}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(),'mentory-group-inference-'));
  const calls = [];
  const completionPath = protocol==='openai-completions' ? '/chat/completions' : '/messages';
  const provider = http.createServer(async (request, response) => {
    if (request.method !== 'POST' || !request.url.endsWith(completionPath)) {
      response.writeHead(404).end();
      return;
    }
    const wire = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    const prompt = JSON.stringify(wire.messages);
    const name = names.find(candidate => prompt.includes('你是'+candidate+'。'));
    const call = {name,model:wire.model};
    if (name) calls.push(call);
    const reply = name ? await replyTo(call,prompt) : {text:'合成系统回执。'};
    if (reply.status) {
      response.writeHead(reply.status,{'content-type':'application/json'});
      response.end(JSON.stringify({type:'error',error:{type:reply.status===401?'authentication_error':'invalid_request_error',message:reply.error}}));
    } else {
      respond(response,{text:reply.text,model:wire.model});
    }
  });
  await new Promise(resolve => provider.listen(0,'127.0.0.1',resolve));
  const baseUrl = 'http://127.0.0.1:'+provider.address().port;
  let app;
  t.after(async () => {
    await app?.close();
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    await fs.rm(dataDir,{recursive:true,force:true});
  });
  app = await createApp({dataDir,keyFile:'',port:0,previousPort:0,mock:false,lessonReview:false,timeoutMs:12000,
    model:defaultModel,discoveredModels:[alternateModel],baseUrl});
  const url = await app.listen();
  async function api(route, input) {
    const response = await fetch(url+route,input===undefined ? {} :
      {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
    const result = await response.json();
    assert.equal(response.status,200,JSON.stringify(result));
    return result;
  }
  if (protocol==='openai-completions') {
    const saved = await api('/api/settings',{id:'new',protocol,baseUrl:baseUrl+'/v1',model:defaultModel,apiKey:'fixture-openai'});
    assert.equal(saved.protocol,protocol);
  }
  const {course,teacher} = await app.store.createCourse({name:'合成平均数课',teacherName:names[0]});
  const reviewer = await app.store.addCourseTeacher(course.id,{name:names[1]});
  const makeGroup = name => app.store.createGroup(course.id,{name,teacherIds:[teacher.id,reviewer.id]});
  const group = await makeGroup('平均数讨论');
  async function send(text,{ids=[],model=defaultModel,target=group.id}={}) {
    const result = await api('/api/messages',{teacherId:target,text,requestId:randomUUID(),modelSelection:{model},
      contextReferences:ids.map(id => ({type:'teacher',id}))});
    return result.runId;
  }
  const wait = id => eventually(() => {
    const run = app.store.getRun(id);
    return ['complete','error','cancelled','interrupted'].includes(run.status) ? run : undefined;
  },'群轮次未结束');
  const replies = (run, target=group.id) => app.store.getMessages(target).filter(message => message.role==='assistant' && message.runId===run.id);
  const status = async () => (await api('/api/state')).config.inferenceStatus;
  const retry = async id => (await api('/api/runs/'+id+'/retry',{})).runId;
  return {calls,teacher,reviewer,makeGroup,send,wait,replies,status,retry};
}

test('课程群普通公开答复验证推理，点名成员的 PASS 和非 401 失败不改变状态', {timeout:25000},async t => {
  let reply = {text:'[PASS]'};
  const group = await fixture(t, () => reply);
  assert.equal(await group.status(),'unverified');
  const pass = await group.wait(await group.send('请看看是否需要补充。',{ids:[group.reviewer.id]}));
  assert.equal(pass.status,'complete',pass.error);
  assert.deepEqual(group.calls.splice(0),[{name:names[1],model:defaultModel}]);
  assert.deepEqual(group.replies(pass),[]);
  assert.equal(await group.status(),'unverified');

  reply = {text:'13 和 17 的平均数是 15。'};
  const lesson = await group.wait(await group.send('请核算 13 和 17 的平均数。'));
  assert.equal(lesson.status,'complete',lesson.error);
  assert.deepEqual(group.calls.splice(0),[{name:names[0],model:defaultModel}]);
  assert.deepEqual(group.replies(lesson).map(message => [message.authorTeacherId,message.text]),[[group.teacher.id,reply.text]]);
  assert.equal(await group.status(),'ready');

  reply = {status:400,error:'401 是题号'};
  const failure = await group.wait(await group.send('请复核第 401 题。',{ids:[group.reviewer.id]}));
  assert.equal(failure.status,'error',failure.error);
  assert.deepEqual(group.replies(failure),[]);
  assert.equal(await group.status(),'ready');
});

test('点名群成员的明确 401 可重试为成功，部分公开答复和 401 不覆盖已有状态', {timeout:30000},async t => {
  const answer = {text:'13 和 17 相加后除以 2，得 15。'};
  let replies = [answer,denied];
  const group = await fixture(t, ({name}) => replies[names.indexOf(name)]);
  const members = [group.teacher.id,group.reviewer.id];
  const partial = await group.wait(await group.send('请两位老师分别复核。',{ids:members}));
  assert.equal(partial.status,'error',partial.error);
  assert.deepEqual(group.calls.splice(0).map(call => call.name).sort(),[...names].sort());
  assert.deepEqual(group.replies(partial).map(message => message.authorTeacherId),[group.teacher.id]);
  assert.equal(await group.status(),'unverified');

  replies = [answer,{text:'[PASS]'}];
  const resumed = await group.wait(await group.retry(partial.id));
  assert.equal(resumed.status,'complete',resumed.error);
  assert.deepEqual(group.calls.splice(0),[{name:names[1],model:defaultModel}]);
  assert.deepEqual(group.replies(resumed),[]);
  assert.equal(await group.status(),'unverified');

  replies = [answer,denied];
  const failure = await group.wait(await group.send('请核验老师复算。',{ids:[group.reviewer.id]}));
  assert.equal(failure.status,'error',failure.error);
  assert.deepEqual(group.calls.splice(0),[{name:names[1],model:defaultModel}]);
  assert.deepEqual(group.replies(failure),[]);
  assert.equal(await group.status(),'unauthorized');

  replies = [answer,answer];
  const recovered = await group.wait(await group.retry(failure.id));
  assert.equal(recovered.status,'complete',recovered.error);
  assert.equal(recovered.userMessageId,failure.userMessageId);
  assert.deepEqual(group.calls.splice(0),[{name:names[1],model:defaultModel}]);
  assert.deepEqual(group.replies(recovered).map(message => message.authorTeacherId),[group.reviewer.id]);
  assert.equal(await group.status(),'ready');

  replies = [denied,denied];
  const allFailed = await group.wait(await group.send('请两位老师核算另一题。',{ids:members}));
  assert.equal(allFailed.status,'error',allFailed.error);
  assert.deepEqual(group.calls.splice(0).map(call => call.name).sort(),[...names].sort());
  assert.deepEqual(group.replies(allFailed),[]);
  assert.equal(await group.status(),'unauthorized');

  replies = [answer,{text:'[PASS]'}];
  const mixedPass = await group.wait(await group.send('请推导老师作答，核验老师按需补充。',{ids:members}));
  assert.equal(mixedPass.status,'complete',mixedPass.error);
  assert.deepEqual(group.replies(mixedPass).map(message => message.authorTeacherId),[group.teacher.id]);
  assert.equal(await group.status(),'ready');
});

test('并行课程群分别记录所用模型的公开答复和 401', {timeout:25000},async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  const group = await fixture(t, async ({model}) => {
    if (model!==alternateModel) return denied;
    entered.resolve();
    await release.promise;
    return {text:'另一模型的群答复。'};
  });
  const other = await group.makeGroup('另一模型讨论');
  const alternate = await group.send('请用另一模型解释平均数。',{target:other.id,ids:[group.reviewer.id],model:alternateModel});
  await Promise.race([entered.promise,delay(7000,undefined,{ref:false}).then(() => assert.fail('另一模型尚未发出请求'))]);
  const failure = await group.wait(await group.send('请当前默认模型复核。',{ids:[group.reviewer.id]}));
  assert.equal(failure.status,'error',failure.error);
  assert.equal(await group.status(),'unauthorized');
  release.resolve();
  const success = await group.wait(alternate);
  assert.equal(success.status,'complete',success.error);
  assert.deepEqual(group.replies(success,other.id).map(message => message.authorTeacherId),[group.reviewer.id]);
  assert.equal(success.inference?.status,'ready');
  assert.deepEqual(group.calls,[{name:names[1],model:alternateModel},{name:names[1],model:defaultModel}]);
  assert.equal(await group.status(),'unauthorized');
});

test('同一模型的并行群轮次按推理结果时间更新状态', {timeout:25000},async t => {
  const release = Promise.withResolvers();
  t.after(release.resolve);
  const laterQuestion = '请复查另一个合成题。';
  const group = await fixture(t, async ({name},prompt) => {
    if (prompt.includes(laterQuestion)) return denied;
    if (name===names[0]) return {text:'先给出平均数推导。'};
    await release.promise;
    return {text:'[PASS]'};
  });
  const other = await group.makeGroup('并行复核');
  const olderId = await group.send('请两位老师给出推导。',{ids:[group.teacher.id,group.reviewer.id]});
  await eventually(() => group.replies({id:olderId}).length,'没有收到较早的公开答复');
  const newer = await group.wait(await group.send(laterQuestion,{target:other.id,ids:[group.reviewer.id]}));
  assert.equal(newer.status,'error',newer.error);
  assert.equal(await group.status(),'unauthorized');
  release.resolve();
  const older = await group.wait(olderId);
  assert.equal(older.status,'complete',older.error);
  assert.equal(older.inference?.status,'ready');
  assert.ok(older.finishedAt>newer.finishedAt);
  assert.equal(await group.status(),'unauthorized');
});

test('OpenAI 兼容群响应依据 401 状态而非错误正文里的数字', {timeout:25000},async t => {
  let reply = {status:400,error:'401 is a question number'};
  const group = await fixture(t, () => reply, {protocol:'openai-completions'});
  const ids = [group.reviewer.id];
  for (const [response,expected] of [[reply,'unverified'],[{status:403,error:reply.error},'unverified'],[denied,'unauthorized']]) {
    reply = response;
    const run = await group.wait(await group.send('请核对合成题 '+reply.status+' 对应的试教记录。',{ids}));
    assert.equal(run.status,'error',run.error);
    assert.deepEqual(group.replies(run),[]);
    assert.deepEqual(group.calls.splice(0),[{name:names[1],model:defaultModel}]);
    assert.equal(await group.status(),expected);
  }
});
