#!/usr/bin/env node
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {paidSession,parseLiveArgs,waitLive} from './live-acceptance.mjs';

const args=parseLiveArgs(process.argv.slice(2),{values:['key-file','max-cny','max-seconds','out'],flags:['ui-only']});
assert.ok(args.out,'请指定新的 --out 验收目录。');
const root=fileURLToPath(new URL('../',import.meta.url));
const output=path.resolve(args.out);
await fs.mkdir(output,{mode:0o700});
const realFetch=globalThis.fetch, traces=[];
const paid=await paidSession(args,{fetchImpl:async(input,init)=>{
  if(new URL(input.url).origin==='https://api.deepseek.com')traces.push(await input.clone().json());
  return realFetch(input,init);
}});
delete process.env.MENTORY_API_KEY;
delete process.env.MINDALONG_API_KEY;
globalThis.fetch=paid.fetch;
process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(root,'.tools/browsers');
const {chromium,firefox}=createRequire(import.meta.url)(path.join(root,'.tools/node_modules/playwright'));
const {createApp}=await import('../server/app.mjs');
const dataDir=path.join(output,'learning');
const outside=path.join(output,'external-sample.txt');
const marker='composer-access-' + randomUUID();
await fs.writeFile(outside,marker+'\n',{mode:0o600});
const endpoint='/api/settings/agent-access';
const accessSelector='#composer-access-button', panelSelector='#composer-access-panel';
const full='danger-full-access', confined='course-only';
const report={ok:false,uiOnly:args['ui-only']===true,dataDir,ports:[],screenshots:[],switches:[]};
let app,base,phase='start';
const browsers=[];

async function start(){
  app=await createApp({root,dataDir,port:0,host:'127.0.0.1',previousPort:0,keyFile:args['key-file'],
    baseUrl:'https://api.deepseek.com',model:'deepseek-flash',mock:false,timeoutMs:paid.remaining()});
  base=await app.listen();
  paid.allowLocal(base);
  assert.notEqual(new URL(base).port,'3211');
  report.ports.push(base);
}
async function api(route,input){
  const result=await fetch(base+route,{method:input===undefined?'GET':'POST',headers:{
    'x-mentory-workspace':app.store.getWorkspace().id,'content-type':'application/json',
  },...(input!==undefined&&{body:JSON.stringify(input)})});
  const value=await result.json();
  assert.ok(result.ok,JSON.stringify(value));
  return value;
}
async function open(engine,teacherId){
  const browser=await engine.launch();
  browsers.push(browser);
  const context=await browser.newContext({viewport:{width:1440,height:900}});
  await context.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
  const page=await context.newPage();
  page.setDefaultTimeout(Math.min(30000,paid.remaining()));
  await goTo(page,teacherId);
  return page;
}
function goTo(page,id){return page.goto(base+'/#chat/'+encodeURIComponent(id));}
async function shot(page,name){
  await page.screenshot({path:path.join(output,name),animations:'disabled'});
  report.screenshots.push(name);
}
const label=(settings,mode)=>'权限 · '+settings.options.find(option=>option.value===mode).label;
async function expectChip(page,settings,mode){
  const chip=page.getByRole('button',{name:label(settings,mode),exact:true});
  await chip.waitFor();
  return chip;
}
async function openOptions(page,settings,mode){
  await (await expectChip(page,settings,mode)).click();
  const panel=page.locator(panelSelector);
  await panel.waitFor();
  assert.deepEqual(await panel.locator('strong').allTextContents(),settings.options.map(option=>option.label));
  assert.deepEqual(await panel.locator('[data-access-options] button span').allTextContents(),settings.options.map(option=>option.description));
  assert.equal(await panel.locator('[aria-pressed=true]').getAttribute('data-mode'),mode);
  return panel;
}
function option(panel,mode){return panel.locator('[data-mode="'+mode+'"]');}
async function openSettings(page,mode){
  await page.locator('#settings-button').click();
  await page.getByRole('button',{name:'本机工具',exact:true}).click();
  const form=page.locator('#agent-access-form');
  await form.locator('select:enabled').waitFor();
  assert.equal(await form.locator('select').inputValue(),mode);
  return form;
}
const post= (page,route) => page.waitForResponse(response=>
  new URL(response.url()).pathname===route && response.request().method()==='POST');
async function recordSwitch(response,previousMode,mode){
  assert.equal(response.status(),200,await response.text());
  assert.deepEqual(response.request().postDataJSON(),{mode,previousMode});
  assert.equal((await response.json()).mode,mode);
  assert.equal((await api(endpoint)).mode,mode);
  report.switches.push({previousMode,mode,status:response.status()});
}
async function verifyPendingSwitch(page,panel,settings){
  let release, received;
  const barrier=new Promise(resolve=>{release=resolve;});
  const entered=new Promise(resolve=>{received=resolve;});
  const handler=async route=>{
    if(route.request().method()!=='POST')return route.continue();
    received();
    await barrier;
    await route.continue();
  };
  await page.route('**'+endpoint,handler);
  try {
    const change=post(page,endpoint);
    await option(panel,confined).click();
    await entered;
    assert.equal(await page.locator(accessSelector).innerText(),label(settings,full));
    assert.match(await panel.getByRole('status').innerText(),/正在应用权限/);
    const input=page.getByLabel('给老师发消息');
    await input.fill('权限尚未保存时不要发送此消息');
    assert.equal(await page.locator('#send-button').isDisabled(),true);
    await input.press('Enter');
    assert.match(await page.locator('#toast').innerText(),/权限正在应用/);
    await input.clear();
    assert.equal(Object.keys(app.store.getSnapshot().runs).length,0);
    release();
    await recordSwitch(await change,full,confined);
  }finally{
    release();
    await page.unroute('**'+endpoint,handler);
  }
}

async function runCommand(page,mode){
  const startIndex=traces.length;
  const command='cat -- '+"'"+outside.replaceAll("'","'\\''")+"'";
  const input=page.getByLabel('给老师发消息');
  await input.fill('请实际用 Bash 运行一次这条读取合成验收文件的命令，保留系统原样输出或失败信息，不要换路径或改用其他工具：'+command);
  const response=post(page,'/api/messages');
  await input.press('Enter');
  const sent=await response;
  assert.equal(sent.status(),200,await sent.text());
  const {runId}=await sent.json();
  const run=await waitLive(paid,async()=>{
    const saved=await api('/api/runs/'+runId);
    return !['capturing','queued','running'].includes(saved.status)&&saved;
  },runId);
  assert.equal(run.status,'complete',JSON.stringify(run));
  const messages=traces.slice(startIndex).flatMap(request=>request.messages??[]);
  const blocks=messages.flatMap(message=>Array.isArray(message.content)?message.content:[]);
  const invocation=blocks.findLast(block=>block.type==='tool_use'&&block.name==='bash'&&
    block.input?.command?.includes(outside)&&block.input.command.includes('cat '));
  assert.ok(invocation,'真实模型未实际调用 Bash 读取所选测试文件');
  const result=blocks.findLast(block=>block.type==='tool_result'&&block.tool_use_id===invocation.id);
  assert.ok(result,'未收到实际命令回执');
  const text=result.content.map(block=>block.text??'').join('\n');
  if(mode===confined){
    assert.doesNotMatch(text,new RegExp(marker));
    assert.match(text,/No such file|课程外路径已隔离|Permission denied|not permitted/i);
  }else{
    assert.match(text,new RegExp(marker));
  }
  const toolEvents=run.evidence.filter(event=>event.type==='tool'&&event.name==='bash');
  assert.ok(toolEvents.some(event=>event.status==='started'));
  return {runId,mode,toolEvents,model:run.modelSelection.model,invocation,result,usage:run.usage,
    reply:app.store.getMessage(run.teacherId,run.assistantMessageId).text};
}
async function layout(page,settings){
  for(const width of [320,390,1440]){
    await page.setViewportSize({width,height:width===1440?900:800});
    const panel=await openOptions(page,settings,full);
    for(const selector of [accessSelector,'#composer-model-button','#send-button',panelSelector]){
      const box=await page.locator(selector).boundingBox();
      assert.ok(box && box.x>=0 && box.x+box.width<=width+0.5 && box.y>=0,selector+' '+width);
    }
    const model=await page.locator('#composer-model-button').boundingBox();
    const access=await page.locator(accessSelector).boundingBox();
    assert.ok(access.x>=model.x+model.width && Math.abs(access.y-model.y)<2,'模型与权限应同列相邻 '+width);
    if(width===1440)assert.ok(await panel.evaluate(node=>node.scrollHeight<=node.clientHeight));
    await page.keyboard.press('Escape');
    await panel.waitFor({state:'hidden'});
    assert.equal(await page.locator(accessSelector).evaluate(node=>document.activeElement===node),true);
  }
  await page.setViewportSize({width:1440,height:900});
}
try{
  await start();
  const settings=await api(endpoint);
  assert.equal(settings.mode,full);
  assert.deepEqual((await api('/api/state?summary=1')).config.agentAccess,settings);
  const {course,teacher}=await api('/api/courses',{name:'本机工具权限验收'});
  const peer=await app.store.addCourseTeacher(course.id,{name:'协作老师'});
  const {group}=await api('/api/courses/'+encodeURIComponent(course.id)+'/groups',{
    name:'权限范围对照群',teacherIds:[teacher.id,peer.id],clientRequestId:randomUUID(),
  });
  phase='Chromium default and narrow chat';
  const chrome=await open(chromium,teacher.id);
  await layout(chrome,settings);
  const panel=await openOptions(chrome,settings,full);
  await shot(chrome,'chromium-chat-permissions.png');
  phase='pending switch and Chromium restricted turn';
  await verifyPendingSwitch(chrome,panel,settings);
  await expectChip(chrome,settings,confined);
  await chrome.locator(panelSelector).waitFor({state:'hidden'});
  if(!report.uiOnly)report.restricted=await runCommand(chrome,confined);
  await chrome.reload();
  await expectChip(chrome,settings,confined);
  await openSettings(chrome,confined);
  await chrome.locator('#settings-page [data-return]').click();
  await goTo(chrome,group.id);
  await chrome.getByRole('heading',{name:group.name,exact:true}).waitFor();
  assert.equal(await chrome.locator(accessSelector).isVisible(),false);
  report.groupHidden=true;
  await browsers.pop().close();
  await app.close();

  phase='Firefox after restart';
  await start();
  const fox=await open(firefox,teacher.id);
  const reopenedPanel=await openOptions(fox,settings,confined);
  await shot(fox,'firefox-chat-permissions.png');
  await reopenedPanel.getByRole('button',{name:'关闭权限选择'}).click();
  const form=await openSettings(fox,confined);
  await shot(fox,'firefox-settings.png');
  await form.locator('select').selectOption(full);
  const restore=post(fox,endpoint);
  await form.getByRole('button',{name:'保存权限'}).click();
  await recordSwitch(await restore,confined,full);
  await form.getByText('权限已保存。').waitFor();
  await fox.locator('#settings-page [data-return]').click();
  await expectChip(fox,settings,full);
  phase='Firefox restored full turn';
  if(!report.uiOnly)report.restored=await runCommand(fox,full);
  await fox.reload();
  await expectChip(fox,settings,full);

  phase='server conflict';
  const stale=async route=>{
    if(route.request().method()!=='POST')return route.continue();
    await route.continue({postData:JSON.stringify({...route.request().postDataJSON(),previousMode:confined})});
  };
  await fox.route('**'+endpoint,stale);
  const conflictPanel=await openOptions(fox,settings,full);
  const conflict=post(fox,endpoint);
  await option(conflictPanel,confined).click();
  const rejected=await conflict;
  assert.equal(rejected.status(),409);
  await conflictPanel.getByText(/权限切换失败.*已在另一处修改/).waitFor();
  assert.equal((await api(endpoint)).mode,full);
  await expectChip(fox,settings,full);
  report.conflict={status:rejected.status(),body:await rejected.json(),confirmedMode:full};
  await fox.unroute('**'+endpoint,stale);
  await goTo(fox,'advisor');
  await expectChip(fox,settings,full);
  assert.equal(await fs.readFile(outside,'utf8'),marker+'\n');
  report.ok=true;
}catch(error){
  report.failure={phase,message:error.message};
  process.exitCode=1;
}finally{
  await Promise.allSettled(browsers.map(browser=>browser.close()));
  await app?.close();
  globalThis.fetch=realFetch;
  report.provider=paid.report();
  await fs.writeFile(path.join(output,'verification.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
  console.log(JSON.stringify({ok:report.ok,output,phase,provider:report.provider,failure:report.failure},null,2));
}
