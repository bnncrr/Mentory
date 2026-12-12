import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {scheduledOrigin, scheduledPending} from '../server/scheduled-turns.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

const keys = {A:'credential-consent-synthetic-a', B:'credential-consent-synthetic-b', C:'credential-consent-synthetic-c'};
const model = 'deepseek-flash';
const groupReply = 'PUBLIC_OLD_REPLY：原群的公开核对。';
const privateReply = 'PRIVATE_OLD_REPLY：原班主任的核对。';
const oldGroup = 'PUBLIC_OLD_QUESTION：请保留这道合成群题。';
const oldPrivate = 'PRIVATE_OLD_QUESTION：请保留这道合成私题。';
const groupTask = 'PUBLIC_PENDING_TASK：以后复核公开作业。';
const privateTask = 'PRIVATE_PENDING_TASK：以后复核私聊作业。';
const oldFailure = 'PRIVATE_ORIGINAL_RETRY：请核对失败轮里的原图。';
const historicalQuestion = 'PRIVATE_HISTORICAL_RETRY：请稍后独立核对原图。';
const priorPrivate = 'PRIVATE_CONTEXT_EXCLUDED：独立续答范围以外的班主任原有题。';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAYAAABWdVznAAAAJklEQVR4AZXBAQEAAAiAIPP/5+qCMPsIJJJIIokkkkgiiSSSSKIDOz0EFAnPzXAAAAAASUVORK5CYII=';

async function until(probe, description) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(25);
  }
  assert.fail(description);
}

async function fixture(t, replyTo = () => ({}), {externalKey} = {}) {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(),'mentory-credential-consent-'));
  const keyDir = externalKey ? await fs.mkdtemp(path.join(tmpdir(),'mentory-consent-key-')) : null;
  if(keyDir)t.after(()=>fs.rm(keyDir,{recursive:true,force:true}));
  const keyFile = keyDir ? path.join(keyDir,'fixture-external-key') : '';
  async function replaceExternalKey(account) {
    await fs.writeFile(keyFile,keys[account],{mode:0o600});
  }
  if (externalKey) await replaceExternalKey(externalKey);
  const calls = [];
  const provider = http.createServer(async (req,res) => {
    const endpoint = new URL(req.url, 'http://127.0.0.1').pathname;
    const key = req.headers['x-api-key'] ?? req.headers.authorization?.replace(/^Bearer /, '');
    const account = Object.keys(keys).find(label => keys[label] === key);
    if (!account) return res.writeHead(401).end();
    if (req.method === 'GET' && endpoint.endsWith('/models')) {
      return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({data:[{id:model},{id:'fixture-extra-model'}]}));
    }
    if (req.method !== 'POST' || !endpoint.endsWith('/messages')) return res.writeHead(404).end();
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const call = {account, endpoint, model:body.model, prompt:JSON.stringify(body.messages),
      latest:JSON.stringify(body.messages.findLast(msg => msg.role === 'user')) ?? '',
      tools:body.tools?.map(tool => tool.name) ?? []};
    calls.push(call);
    const reply = replyTo(call);
    if (reply.denied) {
      return res.writeHead(401,{'content-type':'application/json'}).end(JSON.stringify({
        error:{type:'authentication_error',message:'HTTP 401：合成账号拒绝本次调用'},
      }));
    }
    respond(res,{text:'新的合成教学回执。', model:body.model, ...reply});
  });
  await new Promise(resolve => provider.listen(0,'127.0.0.1',resolve));
  const baseUrl = 'http://127.0.0.1:' + provider.address().port;
  const connection = {protocol:'deepseek',baseUrl,model};
  let app, url;
  async function start(port=0) {
    app = await createApp({port,previousPort:0,dataDir,keyFile,baseUrl,model,mock:false,lessonReview:false,timeoutMs:12000});
    url = await app.listen();
  }
  t.after(async () => {
    try { await app?.close(); }
    finally {
      provider.closeAllConnections();
      await new Promise(resolve => provider.close(resolve));
      await fs.rm(dataDir,{recursive:true,force:true});
    }
  });
  await start();
  async function request(route,input) {
    const response = await fetch(url + route,input===undefined ? {} : {
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input),
    });
    return {status:response.status,body:await response.json()};
  }
  async function api(route,input) {
    const {status,body} = await request(route,input);
    assert.ok(status < 300, status + ' ' + JSON.stringify(body));
    return body;
  }
  async function blocked(route,input,code='MODEL_CONNECTION_CONSENT_REQUIRED',status=409) {
    const result = await request(route,input);
    assert.equal(result.status,status,JSON.stringify(result.body));
    assert.equal(result.body.code,code);
  }
  async function finished(runId,status='complete') {
    const run = await until(() => {
      const current = app.store.getRun(runId);
      return ['complete','error','cancelled','interrupted'].includes(current?.status) && current;
    },'合成轮次未完成');
    assert.equal(run.status,status,run.error);
    return run;
  }
  const post = (teacherId,text,more={}) => api('/api/messages',{teacherId,text,...more});
  async function group(name='合成凭据课程') {
    const {course,teacher} = await api('/api/courses',{name,teacherName:'推导老师'});
    const {teacher:reviewer} = await api('/api/courses/'+course.id+'/teachers',{name:'复核老师'});
    const {group:room} = await api('/api/courses/'+course.id+'/groups',{name:'合成凭据群',teacherIds:[teacher.id,reviewer.id]});
    return room;
  }
  async function restart() {
    const port = app.config.port;
    await app.close();
    app = undefined;
    await start(port);
  }
  return {
    calls,api,blocked,finished,post,group,restart,replaceExternalKey,
    get url() { return url; },
    get store() { return app.store; },
    save:(id,account,more={})=>api('/api/settings',{id,...connection,...(account && {apiKey:keys[account]}),...more}),
    state:async()=> (await api('/api/state')).config,
  };
}

test('只换凭据后普通群发送与旧私聊和群定时任务等待确认，重启保留待办', {timeout:40000}, async t => {
  const space = await fixture(t, ({latest}) => ({
    text:latest.includes(oldGroup) ? groupReply : latest.includes(oldPrivate) ? privateReply : '新的合成教学回执。',
  }));
  const a = await space.save('new','A');
  const group = await space.group();
  const contextReferences = [{type:'teacher',id:group.teacherIds[1]}];
  await space.finished((await space.post(group.id,oldGroup,{contextReferences})).runId);
  await space.finished((await space.post('advisor',oldPrivate)).runId);
  assert.equal((await space.state()).inferenceStatus,'ready');
  for (const key of ['A',undefined]) {
    const unchanged = await space.save(a.id,key);
    assert.equal(unchanged.pendingConnectionConsent,undefined);
    assert.equal(unchanged.inferenceStatus,'ready');
  }
  await space.api('/api/settings/test',{id:a.id});
  const listed = await space.save(a.id);
  assert.equal(listed.inferenceStatus,'ready');
  assert.equal(listed.modelListRead,true);
  const due = new Date(Date.now() + 3500).toISOString();
  const tasks = [[group.id,groupTask],['advisor',privateTask]];
  for (const [teacherId,prompt] of tasks) {
    const scheduled = await space.api('/api/scheduled-tasks',{
      action:'create',teacherId,title:prompt,prompt,when:{kind:'at',at:due},
    });
    assert.ok(scheduled.tasks.some(task => task.title === prompt));
  }

  const b = await space.save(a.id,'B');
  for (const field of ['id','protocol','baseUrl','model']) assert.equal(b[field],a[field]);
  assert.equal(b.inferenceStatus,'unverified');
  assert.equal(b.modelListRead,false);
  const token = b.pendingConnectionConsent?.id;
  assert.ok(token,'同一地址换账号应在保存时立下确认门槛');
  const backup = await space.save('new','C',{activate:false,displayName:'备用'});
  assert.equal(backup.id,b.id);
  assert.equal(backup.pendingConnectionConsent.id,token);
  assert.equal(backup.modelRevision,b.modelRevision);
  for (const key of ['B',undefined]) {
    assert.equal((await space.save(a.id,key)).pendingConnectionConsent?.id,token);
  }
  const newQuestion = 'PUBLIC_NEW_DRAFT：稍后随群历史确认发送。';
  const newPost = {teacherId:group.id,text:newQuestion,contextReferences};
  const accountB = () => space.calls.filter(call => call.account === 'B');

  let page, send, consent, evidence, input;
  const clientSends = [];
  if (process.env.MENTORY_CREDENTIAL_BROWSER === '1') {
    await fs.mkdir('test-results',{recursive:true});
    evidence = await fs.mkdtemp(path.resolve('test-results/credential-consent-'));
    process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve('.tools/browsers');
    const {chromium} = createRequire(import.meta.url)('../.tools/node_modules/playwright');
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const browserContext = await browser.newContext({serviceWorkers:'block'});
    await browserContext.route('**/*',route => new URL(route.request().url()).origin === space.url ? route.continue() : route.abort());
    page = await browserContext.newPage({viewport:{width:1320,height:900}});
    page.setDefaultTimeout(12000);
    page.on('request',req => {
      if (req.url() === space.url+'/api/messages' && req.method() === 'POST') clientSends.push(req.postDataJSON());
    });
    await page.goto(space.url+'/#chat/'+encodeURIComponent(group.id));
    input = page.locator('#message-input:enabled');
    await input.waitFor();
    await input.fill(newQuestion+' @复核老师');
    await input.press('Enter');
    await page.locator('.context-chip').getByText('复核老师').waitFor();
    send = page.getByRole('button',{name:'发送消息'});
    consent = page.getByRole('dialog',{name:'确认发送到新模型服务'});
    await send.click();
    await consent.waitFor();
    const disclosure = await consent.textContent();
    assert.match(disclosure,/API Key|密钥|凭据/);
    assert.match(disclosure,/定时任务/);
    assert.ok(disclosure.includes(a.baseUrl));
    await page.screenshot({path:path.join(evidence,'same-endpoint-consent.png')});
    await consent.getByRole('button',{name:'先不发送'}).click();
    assert.equal((await input.inputValue()).trim(),newQuestion);
    assert.equal(await page.locator('.context-chip').getByText('复核老师').count(),1);
    assert.deepEqual(clientSends,[]);
  }
  await space.blocked('/api/messages',newPost);
  assert.deepEqual(accountB(),[]);
  await until(() => space.store.getScheduledRuns().length === 2,'两条旧定时任务应在确认前持久排队');
  const queued = space.store.getScheduledRuns();
  assert.ok(queued.every(run => run.status === scheduledPending));
  assert.deepEqual(accountB(),[]);
  await space.restart();
  const waiting = await space.state();
  assert.equal(waiting.pendingConnectionConsent?.id,token);
  assert.ok(Object.values(keys).every(key => !JSON.stringify(waiting).includes(key)));
  assert.deepEqual(space.store.getScheduledRuns().map(run => run.id).sort(),queued.map(run => run.id).sort());
  await space.blocked('/api/messages',newPost);
  assert.deepEqual(accountB(),[]);
  assert.ok(!space.store.getMessages(group.id).some(message => message.text === newQuestion));

  let sent;
  if (page) {
    await page.reload();
    await input.waitFor();
    assert.equal((await input.inputValue()).trim(),newQuestion);
    await page.locator('.context-chip').getByText('复核老师').waitFor();
    await send.click();
    await consent.waitFor();
    assert.deepEqual(clientSends,[]);
    assert.deepEqual(accountB(),[]);
    const response = page.waitForResponse(res => res.url() === space.url+'/api/messages' && res.request().method() === 'POST');
    await consent.getByRole('button',{name:'确认并发送'}).click();
    const receipt = await response;
    assert.equal(receipt.status(),200);
    sent = await receipt.json();
    assert.equal(clientSends.length,1);
    assert.deepEqual(clientSends[0].contextReferences,contextReferences);
  } else {
    sent = await space.api('/api/messages',{...newPost,connectionConsent:token});
  }
  await space.finished(sent.runId);
  for (const {id} of queued) await space.finished(id);
  const groupSend = accountB().find(call => call.latest.includes(newQuestion));
  assert.ok(groupSend?.prompt.includes(oldGroup) && groupSend.prompt.includes(groupReply));
  const scheduledGroup = accountB().find(call => call.latest.includes(groupTask));
  assert.ok(scheduledGroup?.prompt.includes(oldGroup) && scheduledGroup.prompt.includes(groupReply));
  assert.ok(!scheduledGroup.prompt.includes(oldPrivate));
  const scheduledPrivate = accountB().find(call => call.latest.includes(privateTask));
  assert.ok(scheduledPrivate?.prompt.includes(oldPrivate) && scheduledPrivate.prompt.includes(privateReply));
  assert.equal(space.store.getMessages(group.id).filter(message => message.text === newQuestion).length,1);
  for (const [teacherId] of tasks) assert.equal(space.store.getMessages(teacherId).filter(message => message.source?.kind === scheduledOrigin).length,1);
  assert.equal((await space.state()).pendingConnectionConsent,undefined);

  const bCount = accountB().length;
  const c = await space.save(a.id,'C');
  assert.ok(c.pendingConnectionConsent?.id && c.pendingConnectionConsent.id !== token);
  await space.blocked('/api/messages',{...newPost,connectionConsent:token});
  assert.ok(!space.calls.some(call => call.account === 'C'));
  const protocol = await space.save(a.id,'C',{protocol:'anthropic-messages'});
  assert.ok(protocol.pendingConnectionConsent?.id && protocol.pendingConnectionConsent.id !== c.pendingConnectionConsent.id);
  await space.blocked('/api/messages',{...newPost,connectionConsent:c.pendingConnectionConsent.id});
  const location = await space.save(a.id,'C',{protocol:protocol.protocol,baseUrl:a.baseUrl+'/alternate'});
  assert.ok(location.pendingConnectionConsent?.id && location.pendingConnectionConsent.id !== protocol.pendingConnectionConsent.id);
  await space.blocked('/api/messages',{...newPost,connectionConsent:protocol.pendingConnectionConsent.id});
  assert.ok(!space.calls.some(call => call.account === 'C'));
  assert.equal(accountB().length,bCount);

  if (evidence) {
    await fs.writeFile(path.join(evidence,'verified.json'),JSON.stringify({
      requestsToBBeforeConfirmation:0,cancelPreservedDraft:true,restartPreservedDraft:true,oldTasksStillQueuedAfterRestart:queued.length,
      groupDraftMentionSurvived:true,
      ordinaryGroupSentPriorQuestionAndPublicReply:true,groupAndPrivateSchedulesResumedOnce:true,
      staleConfirmationRejectedAfterKeyProtocolAndAddressChanges:true,requestsToUnconfirmedC:0,
      wire:space.calls.map(({account,endpoint,model,prompt})=>({
        account,endpoint,model,oldGroup:prompt.includes(oldGroup),groupReply:prompt.includes(groupReply),
        oldPrivate:prompt.includes(oldPrivate),privateReply:prompt.includes(privateReply),
        groupTask:prompt.includes(groupTask),privateTask:prompt.includes(privateTask),newQuestion:prompt.includes(newQuestion),
      })),
    },null,2)+'\n');
    t.diagnostic(evidence);
  }
});

test('已保存的轮次绑定原凭据，普通确认消失后仍只允许核对冻结证据后独立续答', {timeout:35000}, async t => {
  let denyA = true;
  const failedGroupQuestion = 'PUBLIC_ORIGINAL_RETRY：请在原群核对这道题。';
  const space = await fixture(t,({account,latest})=>({
    denied:denyA && account === 'A' && [oldFailure,historicalQuestion,failedGroupQuestion].some(question => latest.includes(question)),
  }));
  const a = await space.save('new','A');
  const group = await space.group();
  const otherGroup = await space.group('旧失败轮群课');
  const groupFailure = await space.finished((await space.post(otherGroup.id,failedGroupQuestion)).runId,'error');
  await space.finished((await space.post('advisor',priorPrivate)).runId);
  const image = await space.api('/api/upload',{teacherId:'advisor',name:'原题合成图.png',data:png});
  const earlier = await space.finished((await space.post('advisor',historicalQuestion,{attachments:[image.id]})).runId,'error');
  const failed = await space.finished((await space.post('advisor',oldFailure,{attachments:[image.id]})).runId,'error');
  assert.match(failed.error,/401/);
  assert.equal(space.calls.at(-1).account,'A');
  assert.ok(space.calls.at(-1).prompt.includes(png));
  const retry = '/api/runs/'+failed.id+'/retry';
  await space.restart();
  assert.equal((await space.api(retry)).mode,'retry');

  await space.save(a.id,'B');
  const pending = (await space.state()).pendingConnectionConsent?.id;
  assert.ok(pending);
  const preview = await space.api(retry);
  assert.equal(preview.mode,'continuation');
  assert.equal(preview.historical,false);
  assert.equal(preview.blocked,null);
  await space.blocked(retry,{connectionConsent:pending},'CONFIRM_CONTINUATION');
  assert.equal(space.calls.filter(call => call.account === 'B').length,0);

  await space.finished((await space.post(group.id,'另一个房间的普通确认',{connectionConsent:pending})).runId);
  assert.equal((await space.state()).pendingConnectionConsent,undefined);
  const countB = space.calls.filter(call => call.account === 'B').length;
  assert.equal((await space.api(retry)).mode,'continuation');
  await space.blocked(retry,{},'CONFIRM_CONTINUATION');
  await space.blocked('/api/runs/'+groupFailure.id+'/retry',{},'MODEL_CONNECTION_CHANGED');
  const confirmation = {continuation:{
    connectionId:preview.connectionId,modelRevision:preview.modelRevision,modelSelection:preview.modelSelection,
  }};
  await fs.writeFile(image.path,'later bytes must never be sent');
  assert.match((await space.api(retry)).blocked,/变更|变化/);
  await space.blocked(retry,confirmation,'CONTINUATION_EVIDENCE_UNAVAILABLE',422);
  assert.equal(space.calls.filter(call => call.account === 'B').length,countB);
  assert.equal(space.store.getMessage('advisor',failed.userMessageId).text,oldFailure);
  assert.equal(space.store.getRun(failed.id).status,'error');

  await fs.writeFile(image.path,Buffer.from(png,'base64'));
  const earlierRetry = '/api/runs/'+earlier.id+'/retry';
  const narrow = await space.api(earlierRetry);
  assert.equal(narrow.mode,'continuation');
  assert.equal(narrow.blocked,null);
  await space.finished((await space.api(earlierRetry,{continuation:{
    connectionId:narrow.connectionId,modelRevision:narrow.modelRevision,modelSelection:narrow.modelSelection,
  }})).runId);
  const resumed = space.calls.at(-1);
  assert.equal(resumed.account,'B');
  assert.ok(resumed.prompt.includes(historicalQuestion));
  assert.ok(resumed.prompt.includes(png));
  assert.ok(!resumed.prompt.includes(priorPrivate) && !resumed.prompt.includes(oldFailure));
  assert.deepEqual(resumed.tools,[]);

  await space.save(a.id,'C');
  await space.blocked(retry,confirmation,'MODEL_SETTINGS_CHANGED');
  assert.ok(!space.calls.some(call => call.account === 'C'));
  await space.restart();
  assert.equal((await space.api(retry)).mode,'continuation');
  const backToA = await space.save(a.id,'A');
  assert.ok(backToA.pendingConnectionConsent?.id);
  assert.equal((await space.api(retry)).mode,'retry');
  denyA = false;
  const original = await space.finished((await space.api(retry,{connectionConsent:backToA.pendingConnectionConsent.id})).runId);
  assert.equal(original.userMessageId,failed.userMessageId);
  assert.equal(space.calls.at(-1).account,'A');
  assert.ok(space.calls.at(-1).prompt.includes(oldFailure));
  assert.ok(space.calls.at(-1).prompt.includes(png));

  denyA = true;
  const inactiveFailure = await space.finished((await space.post('advisor',oldFailure+'（旧配置）')).runId,'error');
  await space.save('new','B');
  await space.restart();
  const inactiveRetry = '/api/runs/'+inactiveFailure.id+'/retry';
  assert.equal((await space.api(inactiveRetry)).mode,'continuation');
  const reactivated = await space.save(a.id);
  assert.equal(reactivated.inferenceStatus,'unauthorized');
  assert.equal((await space.api(inactiveRetry)).mode,'retry');
});

test('本机外部密钥文件按运行实例使用，重启发现新值后等待课堂范围确认', {timeout:25000}, async t => {
  const previous = process.env.MENTORY_API_KEY;
  process.env.MENTORY_API_KEY = '';
  t.after(() => {
    if (previous === undefined) delete process.env.MENTORY_API_KEY;
    else process.env.MENTORY_API_KEY = previous;
  });
  const space = await fixture(t,undefined,{externalKey:'A'});
  await space.replaceExternalKey('B');
  await space.finished((await space.post('advisor',oldPrivate)).runId);
  assert.equal(space.calls.at(-1).account,'A');
  await space.finished((await space.post('advisor','本次还在同一个运行实例')).runId);
  assert.equal(space.calls.at(-1).account,'A');

  await space.restart();
  const pending = (await space.state()).pendingConnectionConsent;
  assert.ok(pending?.id);
  await space.blocked('/api/messages',{teacherId:'advisor',text:'重启后等我确认'});
  assert.ok(!space.calls.some(call => call.account === 'B'));
  await space.finished((await space.post('advisor','确认使用新的本机外部凭据',{connectionConsent:pending.id})).runId);
  const confirmed = space.calls.at(-1);
  assert.equal(confirmed.account,'B');
  assert.ok(confirmed.prompt.includes(oldPrivate));
});

test('旧原生提问卡在换凭据后要求确认并保留原卡及结构化答案', {timeout:25000}, async t => {
  const cardQuestion = '选择稍后核对的合成步骤';
  const answer = '先核对条件';
  const space = await fixture(t,({account,latest})=>account === 'A' && latest.includes('NATIVE_CARD_A_START') ?
    {tool:'ask_user',input:{question:cardQuestion,options:[{label:answer},{label:'先核对结果'}]}} : {});
  const a = await space.save('new','A');
  const asked = await space.finished((await space.post('advisor','NATIVE_CARD_A_START')).runId);
  const question = space.store.getMessage('advisor',asked.assistantMessageId).question;
  assert.equal(question.question,cardQuestion);
  const b = await space.save(a.id,'B');
  const token = b.pendingConnectionConsent?.id;
  assert.ok(token);
  const input = {teacherId:'advisor',questionAnswer:{id:question.id,selected:[answer]}};
  await space.blocked('/api/messages',input);
  await space.restart();
  await space.blocked('/api/messages',input);
  assert.ok(!space.calls.some(call => call.account === 'B'));
  assert.equal(space.store.getMessage('advisor',asked.assistantMessageId).question.id,question.id);
  const answered = await space.finished((await space.api('/api/messages',{...input,connectionConsent:token})).runId);
  assert.equal(space.store.getMessage('advisor',answered.userMessageId).questionId,question.id);
  assert.ok(space.calls.some(call => call.account === 'B' && call.prompt.includes(question.id) && call.prompt.includes(answer)));
});
