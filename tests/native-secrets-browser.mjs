import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import {createRequire} from 'node:module';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

await fs.mkdir('test-results',{recursive:true});
const root=await fs.mkdtemp(path.resolve('test-results/native-secrets-'));
const dataDir=path.join(root,'data'), keyFile=path.join(root,'model-fixture');
await fs.writeFile(keyFile,'local-model-fixture',{mode:0o600});
const value=randomBytes(24).toString('hex');
const name='MENTORY_E2E_TOKEN';
const ask={tool:'request_secret',input:{name,purpose:'复验本机程序所需的凭据授权。'}};
const report={checks:[]};
const queue=[],wire=[],errors=[];
const model=http.createServer(async(req,res)=>{
  if(!req.url.endsWith('/messages')){
    res.setHeader('content-type','application/json');
    return res.end('{"data":[{"id":"deepseek-flash"}]}');
  }
  const request=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
  if(!request.tools?.length)return respond(res,{text:'已准备。'});
  wire.push(request);
  respond(res,queue.shift()??{text:'测试模型收到额外调用。'});
});
process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
let app,browser,page,base;
async function start(port) {
  app=await createApp({port,dataDir,keyFile,lessonReview:false,model:'deepseek-flash',baseUrl:'http://127.0.0.1:'+model.address().port});
  return app.listen();
}
async function settled(runId) {
  for(let attempt=0;attempt<500;attempt++){
    const run=app.store.getRun(runId);
    if(['complete','error','cancelled','interrupted'].includes(run?.status)){
      assert.equal(run.status,'complete',run.error);
      await page.locator('#message-input:enabled').waitFor();
      return run;
    }
    await delay(40);
  }
  assert.fail('凭据后续轮次超过时限');
}
async function transact(route,click,replies) {
  const count=wire.length;
  queue.push(...replies);
  const received=page.waitForResponse(response=>response.url()===base+route&&response.request().method()==='POST');
  await click();
  const response=await received, result=await response.json();
  assert.ok(response.ok(),result.error);
  const run=await settled(result.runId);
  assert.equal(wire.length-count,replies.length);
  assert.equal(queue.length,0);
  return run;
}
async function send(text,replies) {
  await page.getByLabel('给老师发消息').fill(text);
  return transact('/api/messages',()=>page.getByRole('button',{name:'发送消息'}).tap(),replies);
}
const card=()=>page.getByRole('form',{name:new RegExp('凭据请求 '+name)});
const route=(teacherId,requestId)=>'/api/teachers/'+encodeURIComponent(teacherId)+'/secret-requests/'+requestId;
const transcriptContains=(request,text)=>JSON.stringify(request.messages).includes(text);

try{
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  base=await start(0);
  const {teacher}=await app.store.createCourse({name:'本机计算'});
  const {teacher:other}=await app.store.createCourse({name:'独立课堂'});
  browser=await chromium.launch();
  page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base+'/#chat/'+encodeURIComponent(teacher.id));
  const initial=await send('为本机计算请求一张测试授权卡。',[ask]);
  const first=app.store.getMessage(teacher.id,initial.assistantMessageId).secretRequests[0];
  assert.equal(first.kind,'fill');
  await card().getByLabel('凭据值').waitFor();
  assert.ok(wire[0].tools.some(tool=>tool.name==='request_secret'));
  assert.ok(!wire[0].tools.some(tool=>tool.name==='request_connector'));
  const foreign=await page.request.post(base+route(other.id,first.id),{data:{action:'decline'}});
  assert.equal(foreign.status(),404);
  const foreignOrigin=await page.request.post(base+route(teacher.id,first.id),{
    headers:{origin:'http://127.0.0.1:1'},data:{action:'decline'},
  });
  assert.equal(foreignOrigin.status(),403);
  await page.screenshot({path:path.join(root,'secret-request.png'),animations:'disabled'});

  await page.getByLabel('给老师发消息').fill('另一个问题留在草稿。');
  const port=app.config.port;
  await app.close();app=undefined;
  assert.equal(await start(port),base);
  await page.reload();
  const password=card().getByLabel('凭据值');
  await password.waitFor();
  assert.equal(await password.getAttribute('type'),'password');
  assert.equal(await password.inputValue(),'');
  await password.fill(value);
  const resumed=await transact(route(teacher.id,first.id),()=>password.press('Enter'),[
    {tool:'bash',input:{command:'test -n "$DSH_SECRET_MENTORY_E2E_TOKEN" && printf "fixture-available"'}},
    {text:'本机程序可以继续处理。'},
  ]);
  assert.ok(transcriptContains(wire.at(-2),'[Secret card]'));
  assert.ok(transcriptContains(wire.at(-1),'fixture-available'));
  await page.getByText('已保存给这位老师',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('给老师发消息').inputValue(),'另一个问题留在草稿。');
  const replay=await page.request.post(base+route(teacher.id,first.id),{data:{action:'save'}});
  assert.equal((await replay.json()).runId,resumed.id);
  const vaultPath=path.join(dataDir,'harness','bot','secrets.json');
  const vault=JSON.parse(await fs.readFile(vaultPath,'utf8'));
  const key=vault.secrets.find(secret=>secret.name===name);
  assert.ok(key.value===value,'真实保存的合成凭据与输入一致');
  assert.deepEqual(key.scope,[app.store.getTeacher(teacher.id).runtimeBotId]);
  assert.equal((await fs.stat(vaultPath)).mode&0o777,0o600);
  report.checks.push('重启保留原生待填卡，键盘保存后原老师的本机程序可以在作用域中使用凭据');

  await app.close();app=undefined;
  assert.equal(await start(port),base);
  await page.goto(base+'/#chat/'+encodeURIComponent(other.id));
  const requestAccess=await send('请申请同名本机凭据。',[ask]);
  const second=app.store.getMessage(other.id,requestAccess.assistantMessageId).secretRequests[0];
  assert.equal(second.kind,'allow');
  await card().getByRole('button',{name:'允许使用'}).waitFor();
  assert.equal(await card().locator('[type=password]').count(),0);
  await transact(route(other.id,second.id),()=>card().getByRole('button',{name:'拒绝'}).tap(),[
    {tool:'bash',input:{command:'test -z "$DSH_SECRET_MENTORY_E2E_TOKEN" && printf "fixture-denied"'}},
    {text:'已按你的决定继续。'},
  ]);
  assert.ok(transcriptContains(wire.at(-1),'fixture-denied'));
  await page.getByText('已拒绝',{exact:true}).waitFor();
  assert.ok((await fs.readFile(vaultPath,'utf8')).includes(value),'拒绝访问保留原老师的凭据');
  report.checks.push('另一位老师只能申请使用现存凭据，拒绝结果回到该老师的原会话且作用域未扩大');

  assert.ok(wire.every(request=>!JSON.stringify(request).includes(value)),'模型请求中未出现凭据值');
  for(const relative of await fs.readdir(dataDir,{recursive:true})){
    if(!/\.jsonl?$/.test(relative)||relative===path.join('harness','bot','secrets.json'))continue;
    assert.ok(!(await fs.readFile(path.join(dataDir,relative),'utf8')).includes(value),'对话状态中未出现凭据值');
  }
  assert.ok(!(await page.locator('body').innerText()).includes(value),'页面正文中未出现凭据值');
  assert.deepEqual(errors,[]);
  report.checks.push('模型请求、产品状态、原生记录和页面正文均不包含凭据值');
  report.passed=true;
  console.log(root);
}catch(error){
  report.passed=false;
  report.failure=String(error.message).replaceAll(value,'[合成凭据]');
  throw Error(report.failure);
}finally{
  await fs.writeFile(path.join(root,'evidence.json'),JSON.stringify(report,null,2)+'\n');
  await browser?.close();
  await app?.close();
  model.closeAllConnections();
  await new Promise(resolve=>model.close(resolve));
  await fs.rm(dataDir,{recursive:true,force:true});
  await fs.rm(keyFile,{force:true});
}
