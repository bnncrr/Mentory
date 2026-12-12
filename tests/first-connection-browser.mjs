import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server/app.mjs';

const root = path.resolve('.');
await fs.mkdir('test-results',{recursive:true});
const dir = await fs.mkdtemp(path.join(root,'test-results','first-connection-'));
const calls = [];
let denyA = true;
const provider = http.createServer(async (req, res) => {
  const service = req.url?.split('/')[1];
  if (!['a','b'].includes(service)) {res.writeHead(404).end();return;}
  if (req.url.endsWith('/v1/models')) {
    calls.push({service,type:'list'});
    res.writeHead(200,{'Content-Type':'application/json'});res.end('{"data":[{"id":"test-tutor"}]}');return;
  }
  if (!req.url.endsWith('/v1/chat/completions')) {res.writeHead(404);res.end();return;}
  const request = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
  const authError = service === 'a' && denyA;
  calls.push({service,type:'inference',status:authError?401:200,messages:JSON.stringify(request.messages)});
  if (authError) {
    res.writeHead(401,{'Content-Type':'application/json'});
    res.end(JSON.stringify({error:{message:'隔离替身只允许读取列表',type:'invalid_request_error',code:'invalid_api_key'}}));
    return;
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  for (const [delta,finish_reason] of [[{role:'assistant',content:'收到讲义和提问。'},null],[{},'stop']]) {
    res.write('data: '+JSON.stringify({id:'chatcmpl-test',object:'chat.completion.chunk',created:1,model:'test-tutor',choices:[{index:0,delta,finish_reason}]})+'\n\n');
  }
  res.end('data: [DONE]\n\n');
});
await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(root,'.tools/browsers');
// A separate product has credentials; this student space is still unconfigured.
process.env.DEEPSEEK_API_KEY='sk\x2dother-product-fixture';
delete process.env.MINDALONG_API_KEY;
delete process.env.MENTORY_API_KEY;
const config={port:0,dataDir:path.join(dir,'classroom'),keyFile:'',mock:false,lessonReview:false};
let app=await createApp(config);
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
let browser;
try {
  let url=await app.listen();
  const endpoint = service => 'http://127.0.0.1:'+provider.address().port+'/'+service+'/v1';
  const get = route => fetch(url+route).then(response=>response.json());
  const api = (route, input) => fetch(url+route,{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input),
  });
  const state = () => get('/api/state').then(value=>value.config);
  const until = async (check, description) => {
    const deadline=Date.now()+12000;
    while (Date.now()<deadline) { if (await check()) return; await delay(50); }
    assert.fail(description);
  };
  const inference = service => calls.filter(call=>call.type==='inference' && (service===undefined || call.service===service));
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1120,height:840}});
  const errors=[];let sends=0;
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',req=>{if(req.url()===url+'/api/messages'&&req.method()==='POST')sends++;});
  await page.goto(url);
  await page.getByRole('button',{name:'连接我的模型'}).waitFor();
  assert.equal(await page.locator('#connection-label').textContent(),'待设置模型连接');
  assert.equal(await page.locator('#composer-model-button [data-model-name]').textContent(),'待配置模型');
  await page.getByRole('button',{name:'连接我的模型'}).click();
  await page.locator('#settings-form').waitFor();
  assert.match(await page.locator('#connection-access').textContent(),/本机用户权限.*当前登录用户能读写的本机文件/);
  await page.getByRole('button',{name:'本机工具',exact:true}).click();
  await page.locator('#agent-access-form select:enabled').waitFor();
  assert.equal(await page.locator('#agent-access-form select').inputValue(),'danger-full-access');
  assert.equal(await page.getByRole('option',{name:'本机用户权限'}).count(),1);
  await page.locator('#settings-page [data-return]').click();
  await page.locator('#settings-page').waitFor({state:'hidden'});
  // Importing lessons with example messages must not override the model status.
  await app.store.addMessage('advisor',{role:'assistant',text:'旧空间的一节示范课'});
  await page.reload();
  await page.locator('#messages').getByText('旧空间的一节示范课',{exact:true}).waitFor();
  assert.equal(await page.locator('#connection-label').textContent(),'待设置模型连接');
  assert.equal(await page.locator('.status-dot.needs-model').count(),1);
  await page.locator('#file-input').setInputFiles({name:'课程讲义.md',mimeType:'text/markdown',buffer:Buffer.from('这是共享给老师的本课讲义。')});
  await page.locator('.attachment-chip').waitFor();
  const draft='请结合这份讲义安排第一节课。';
  await page.getByLabel('给老师发消息').fill(draft);
  await page.getByRole('button',{name:'发送消息'}).click();
  await page.locator('#settings-form').waitFor();
  assert.equal(sends,0);
  assert.equal(app.store.getMessages('advisor').filter(m=>m.role==='user').length,0);
  const draftInput=page.getByLabel('给老师发消息');
  const send=page.getByRole('button',{name:'发送消息'});
  const form=page.locator('#settings-form');
  const verify=page.locator('#connection-inference-status');
  const list=page.locator('#connection-list-status');
  const assertDraft = async (text, file) => {
    assert.equal(await draftInput.inputValue(),text);
    assert.ok((await page.locator('.attachment-chip').allTextContents()).some(chip=>chip.includes(file)));
  };
  const openSettings = () => page.locator('#settings-button').click();
  const fill = async service => {
    await page.locator('[data-provider=custom]').click();
    await form.locator('[name="protocol"]').selectOption('openai-completions');
    await form.locator('[name="baseUrl"]').fill('https://old-endpoint.invalid/v1');
    await form.locator('[name="apiKey"]').fill('fixture-old-endpoint-only');
    await form.locator('[name="baseUrl"]').fill(endpoint(service));
    assert.equal(await form.locator('[name="apiKey"]').inputValue(),'');
    await form.locator('[name="model"]').fill('test-tutor');
    assert.ok((await page.locator('#connection-destination').textContent()).includes(endpoint(service)));
  };
  await page.getByRole('button',{name:'本机工具',exact:true}).click();
  await page.reload();
  await page.locator('#settings-page [data-return]').click();
  await page.locator('#settings-page').waitFor({state:'hidden'});
  await draftInput.waitFor();
  await assertDraft(draft,'课程讲义');
  assert.deepEqual(calls,[]);
  await send.click();
  await form.waitFor();
  await fill('a');
  const notice = await page.locator('.connection-disclosure').textContent();
  for (const text of ['课堂上下文','资料','板书','图片','当前登录用户能读写的本机文件']) assert.ok(notice.includes(text));
  await page.locator('.connection-disclosure').scrollIntoViewIfNeeded();
  await page.screenshot({path:path.join(dir,'first-connection.png'),animations:'disabled'});
  await form.getByRole('button',{name:'检查连接'}).click();
  await list.getByText(/已读取 1 个模型/).waitFor();
  assert.match(await verify.textContent(),/尚未.*验证/);
  assert.deepEqual(calls,[{service:'a',type:'list'}]);
  await form.getByRole('button',{name:/保存并使用|设为默认并启用/}).click();
  await page.locator('#settings-page').waitFor({state:'hidden'});
  assert.equal(await page.locator('#connection-label').textContent(),'模型连接已配置');
  assert.equal(await page.locator('#connection-label').getAttribute('title'),'默认模型：test-tutor');
  assert.equal(await page.locator('.status-dot.needs-model').count(),0);
  await assertDraft(draft,'课程讲义');
  assert.equal((await state()).inferenceStatus,'unverified');
  const modelButton=page.locator('#composer-model-button');
  await modelButton.click();
  await page.locator('[data-model-option][aria-pressed=true]').waitFor({state:'attached'});
  assert.equal(await page.locator('[data-model-option][aria-pressed=true]').getAttribute('data-model-option'),'test-tutor');
  assert.equal(await page.locator('#composer-model-efforts input').count(),0);
  assert.equal(await page.locator('[data-effort-note]').isVisible(),true);
  assert.equal(await modelButton.locator('[data-model-effort]').isVisible(),false);
  await page.keyboard.press('Escape');
  assert.equal(sends,0);
  const failedResponse=page.waitForResponse(response=>response.url()===url+'/api/messages' && response.request().method()==='POST');
  await send.click();
  const {runId:failedId}=await (await failedResponse).json();
  await until(async ()=>(await get('/api/runs/'+failedId)).status==='error','A 推理应返回失败');
  await page.locator('#message-input:enabled').waitFor();
  assert.equal(sends,1);
  await openSettings();
  await verify.getByText(/鉴权失败.*401/).waitFor();
  assert.match(await list.textContent(),/模型列表已读取/);
  await page.screenshot({path:path.join(dir,'list-ok-inference-401.png'),animations:'disabled'});
  await page.locator('#settings-page [data-return]').click();
  await page.locator('#settings-page').waitFor({state:'hidden'});
  const failedOriginal=app.store.getMessages('advisor').find(message=>message.text===draft);
  assert.equal(failedOriginal.attachments[0].name,'课程讲义.md');

  denyA=false;
  const prior='A 的合成原答：17。';
  await draftInput.fill(prior);
  await send.click();
  await page.locator('#messages').getByText('收到讲义和提问。',{exact:true}).waitFor();
  await page.locator('#message-input:enabled').waitFor();
  await openSettings();
  await verify.getByText(/已通过实际辅导验证/).waitFor();
  await page.locator('#settings-page [data-return]').click();
  await page.locator('#settings-page').waitFor({state:'hidden'});

  const reminder='TEST_SCHEDULE_CONSENT：本机样本复习提醒。';
  const scheduled=await api('/api/scheduled-tasks',{action:'create',teacherId:'advisor',title:'样本复习提醒',
    prompt:reminder,when:{kind:'at',at:new Date(Date.now()+2500).toISOString()}});
  assert.equal(scheduled.status,201);
  await openSettings();
  await fill('b');
  assert.match(await list.textContent(),/尚未验证/);
  assert.match(await verify.textContent(),/尚未.*验证/);
  await form.getByRole('button',{name:/保存并使用|设为默认并启用/}).click();
  await form.locator('#settings-status').getByText(/连接已保存/).waitFor();
  const switched=await state();
  assert.ok(switched.pendingConnectionConsent?.id);
  assert.equal(switched.inferenceStatus,'unverified');
  assert.equal(switched.modelListRead,false);
  assert.equal(switched.connections.find(connection=>connection.baseUrl===endpoint('a')).inferenceStatus,'ready');
  await page.locator('#settings-page [data-return]').click();
  await page.locator('#settings-page').waitFor({state:'hidden'});

  const next='请用新服务核对 17 加 23。';
  await page.locator('#file-input').setInputFiles({name:'第二份讲义.md',mimeType:'text/markdown',buffer:Buffer.from('合成观测值。')});
  await page.locator('.attachment-chip').waitFor();
  await draftInput.fill(next);
  await send.click();
  const confirmation=page.getByRole('dialog',{name:'确认发送到新模型服务'});
  await confirmation.waitFor();
  assert.ok((await confirmation.textContent()).includes(endpoint('b')));
  assert.match(await confirmation.textContent(),/课堂上下文.*资料.*板书.*图片/);
  assert.match(await page.locator('#run-status').textContent(),/等待确认发送范围/);
  await page.screenshot({path:path.join(dir,'switch-consent.png'),animations:'disabled'});
  await confirmation.getByRole('button',{name:'先不发送'}).click();
  await assertDraft(next,'第二份讲义');
  assert.equal(sends,2);
  const blocked=await api('/api/messages',{teacherId:'advisor',text:'未确认的发送'});
  assert.equal(blocked.status,409);
  assert.equal((await blocked.json()).code,'MODEL_CONNECTION_CONSENT_REQUIRED');
  assert.equal(inference('b').length,0);
  await until(()=>app.store.getScheduledRuns().length===1,'定时任务应排队等待连接确认');
  assert.equal(inference('b').length,0);

  const activePort=app.config.port;
  await app.close();
  app=await createApp({...config,port:activePort});
  url=await app.listen();
  await page.reload();
  await draftInput.waitFor();
  await assertDraft(next,'第二份讲义');
  assert.equal((await state()).pendingConnectionConsent.id,switched.pendingConnectionConsent.id);
  await send.click();
  await confirmation.getByRole('button',{name:'确认并发送'}).click();
  await until(()=>inference('b').some(call=>call.messages.includes(next)&&call.messages.includes(prior)),'B 应收到新问题和相关的旧课堂上下文');
  await until(()=>inference('b').some(call=>call.messages.includes(reminder)),'确认后应接续已排队的定时任务');
  await until(async ()=>(await state()).inferenceStatus==='ready','实际成功后应验证 B 的推理状态');
  assert.equal((await state()).pendingConnectionConsent,undefined);
  const messages=app.store.getMessages('advisor').filter(m=>m.role==='user');
  assert.deepEqual(messages.map(message=>message.text),[draft,prior,next]);
  assert.equal(messages.at(-1).attachments[0].name,'第二份讲义.md');
  assert.deepEqual(errors,[]);
  await fs.writeFile(path.join(dir,'verified.json'),JSON.stringify({
    freshMode:'danger-full-access',draftsSurviveReloadAndCancel:true,
    listSuccessWithInference401:true,inferenceReadyOnlyAfterActualLesson:true,scopeWarningBeforeB:true,
    rejectUnconfirmedStudentAPI:true,scheduledDeliveryWaitedForConsent:true,
    BReceivedPriorClassroomAfterConsent:true,duplicateStudentMessages:0,
    wire:calls.map(({service,type,status})=>({service,type,status})),
  },null,2)+'\n');
  console.log('✓ 首次连接数据去向、权限、列表与推理状态、草稿重载及切换服务确认均通过。',dir);
} finally {
  await browser?.close();await app.close();await new Promise(resolve=>provider.close(resolve));
}
