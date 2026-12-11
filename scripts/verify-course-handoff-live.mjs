#!/usr/bin/env node
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {paidSession,parseLiveArgs,waitLive} from './live-acceptance.mjs';

const args=parseLiveArgs(process.argv.slice(2),{values:['key-file','max-cny','max-seconds','out'],flags:['continue','reopen']});
assert.ok(args.out,'请指定 --out 验收目录。');
assert.ok(!(args.continue&&args.reopen));
const root=fileURLToPath(new URL('../',import.meta.url));
const output=path.resolve(args.out);
const previous=args.continue||args.reopen?JSON.parse(await fs.readFile(path.join(output,'receipt.json'),'utf8')):null;
if(previous)assert.ok(previous.attempt && previous.source && Boolean(previous.handoff)===Boolean(args.reopen));
else await fs.mkdir(output,{mode:0o700});
const realFetch=globalThis.fetch;
const traces=[];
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
const dataDir=path.join(output,'data');
const report={ok:false,dataDir,ports:[],screenshots:previous?.screenshots??[],...(previous&&{
  earlierAttempt:(args.reopen&&previous.earlierAttempt)||{provider:previous.provider,ports:previous.ports,failure:previous.failure},
})};
let app,base,phase='startup';
const browsers=[];

async function start(){
  app=await createApp({root,dataDir,port:0,host:'127.0.0.1',previousPort:0,keyFile:args['key-file'],
    baseUrl:'https://api.deepseek.com',model:'deepseek-flash',mock:false,timeoutMs:paid.remaining(),activationToken:undefined});
  base=await app.listen();
  paid.allowLocal(base);
  report.ports.push(base);
  assert.notEqual(new URL(base).port,'3211');
}
async function request(route,input){
  return fetch(base+route,{method:input===undefined?'GET':'POST',headers:{
    'x-mentory-workspace':app.store.getWorkspace().id,'content-type':'application/json',
  },...(input!==undefined&&{body:JSON.stringify(input)})});
}
async function api(route,input){
  const result=await request(route,input);
  const value=await result.json();
  assert.ok(result.ok,JSON.stringify(value));
  return value;
}
async function open(engine,address){
  const browser=await engine.launch();
  browsers.push(browser);
  const context=await browser.newContext({viewport:{width:1440,height:900}});
  await context.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
  const page=await context.newPage();
  page.setDefaultTimeout(Math.min(35000,paid.remaining()));
  await page.goto(base+'/'+address);
  return page;
}
async function shot(page,name){
  await page.screenshot({path:path.join(output,name),animations:'disabled'});
  if(!report.screenshots.includes(name))report.screenshots.push(name);
}
const messagePath=(teacherId,messageId)=>'/api/teachers/'+teacherId+'/messages/'+messageId;
const chat=(teacherId,messageId)=>'#chat/'+[teacherId,messageId].filter(Boolean).map(encodeURIComponent).join('/');
const messageAt=(page,id)=>page.locator('[data-message-id="'+id+'"]');
const receiptAt=(page,id)=>page.locator('[data-handoff-receipt="'+id+'"]');
async function responseFor(page,route,act){
  const response=page.waitForResponse(result=>decodeURIComponent(new URL(result.url()).pathname)===route&&result.request().method()==='POST');
  await act();
  const result=await response;
  const value=await result.json();
  assert.ok(result.ok(),JSON.stringify(value));
  return {value,input:result.request().postDataJSON()};
}
async function done(runId){
  const run=await waitLive(paid,async()=>{
    const value=await api('/api/runs/'+runId);
    return !['capturing','queued','running'].includes(value.status)&&value;
  },runId);
  assert.equal(run.status,'complete',JSON.stringify(run));
  return run;
}
async function studentMessage(page,text){
  const composer=page.getByLabel('给老师发消息');
  await composer.fill(text);
  const {value}=await responseFor(page,'/api/messages',()=>composer.press('Enter'));
  const run=await done(value.runId);
  const {id:runId,userMessageId,assistantMessageId,teacherId,usage}=run;
  return {runId,userMessageId,assistantMessageId,usage,reply:app.store.getMessage(teacherId,assistantMessageId).text};
}
async function handoffForm(page,source,target,stuckPoint){
  await messageAt(page,source.id).getByRole('button',{name:'消息操作'}).click();
  await page.locator('#message-actions:popover-open').getByRole('button',{name:'请另一位老师接手',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'请另一位老师接手'});
  await dialog.getByLabel('接手老师').selectOption(target.id);
  await dialog.getByLabel('卡在哪里').fill(stuckPoint);
  return dialog.getByRole('button',{name:'确认分享并请老师接手'});
}
function assertNoClassroom(courseId){
  const state=app.store.getSnapshot();
  assert.ok(!Object.hasOwn(state,'lessonStage'));
  assert.deepEqual(Object.keys(state.videoClassrooms.rooms),[]);
  assert.equal(app.store.videoClassrooms.list(courseId).length,0);
}
try{
  await start();
  let course,origin,target,namesake,outside;
  if(previous){
    ({initial:report.initial,attempt:report.attempt}=previous);
    course=app.store.getCourse(previous.teachers.courseId);
    ({origin,target,namesake,outside}=Object.fromEntries(['origin','target','namesake','outside'].map(role=>
      [role,app.store.getTeacher(previous.teachers[role])])));
    if(args.continue)assert.ok(!Object.values(app.store.getSnapshot().runs).some(run=>run.delegation?.kind==='course-handoff'));
  }else{
    ({course,teacher:origin}=await api('/api/courses',{name:'初中代数 · 隔离验收',teacherName:'林老师'}));
    namesake=await app.store.addCourseTeacher(course.id,{name:'许老师',description:'同名对照'});
    target=await app.store.addCourseTeacher(course.id,{name:'许老师',description:'接手老师'});
    ({teacher:outside}=await api('/api/courses',{name:'统计 · 跨课对照',teacherName:'许老师'}));
    const board=app.store.getBoard(origin.id);
    board.pages.push({...board.pages[0],id:'unselected',title:'不分享的第二页·青梨鸦',
      notes:[],ink:[],blocks:[{id:'private-mark',type:'markdown',markdown:'不分享的黑板内容·玫红鸢'}]});
    await app.store.saveBoard(origin.id,board,{expectedVersion:board.version});
  }
  report.teachers={origin:origin.id,target:target.id,namesake:namesake.id,outside:outside.id,courseId:course.id};
  phase='chromium tutoring';
  const page=await open(chromium,chat(origin.id,previous?.source.id));
  const answer='我把 3(x−2)=12 展开成 3x−2=12。我以为只有 x 要乘 3，原来那个 −2 抄下来。';
  if(!previous){
    const unrelated='同一私聊的另一条信息是「铅蓝狐」。它与本题无关，请保留在这条聊天里。';
    report.initial=await studentMessage(page,unrelated+'我在解 3(x−2)=12。请在黑板写题目，用分配律展开作为一种开头，在聊天里给我一个提示，先别给出 x。');
    report.attempt=await studentMessage(page,answer);
  }
  await messageAt(page,report.attempt.assistantMessageId).waitFor();
  const source=app.store.getMessage(origin.id,report.attempt.userMessageId);
  assert.equal(source.text,answer);
  const frozen=await api(messagePath(origin.id,source.id)+'/board');
  const originalPage=frozen.board.pages.find(item=>item.id===frozen.pageId);
  assert.ok(originalPage.blocks.length,'甲应已在原页留下提示');
  assert.match(JSON.stringify(originalPage.blocks),/分配律|分别乘|展开/);
  report.source={id:source.id,answer,board:{pageId:originalPage.id,version:frozen.board.version,title:originalPage.title}};
  const stuckPoint='我卡在括号外的 3 到底乘到了哪一项。';
  const route=messagePath(origin.id,source.id)+'/handoff';
  const captured=traces.length;
  phase='authorization';
  for(const [label,requestBody] of [
    ['同课但未经授权',{teacherId:namesake.id,stuckPoint,authorized:false}],
    ['已确认但跨课',{teacherId:outside.id,stuckPoint,authorized:true}],
  ]){
    const response=await request(route,requestBody);
    assert.equal(response.status,403);
    (report.refusals??=[]).push({label,status:response.status,error:(await response.json()).error});
  }
  assert.equal(traces.length,captured);
  assert.equal(app.store.getMessages(namesake.id).length,1);
  assert.equal(app.store.getMessages(outside.id).length,1);
  phase='Chromium confirmed handoff';
  let runId=previous?.handoff?.id;
  if(!args.reopen){
    const confirm=await handoffForm(page,source,target,stuckPoint);
    const options=await page.locator('#course-handoff-form select option').allTextContents();
    assert.deepEqual(options,['选择本课老师','许老师 · 1 号','许老师 · 2 号']);
    await shot(page,'chromium-authorize.png');
    const sent=await responseFor(page,route,()=>confirm.click());
    runId=sent.value.runId;
  }
  const run=await done(runId);
  assert.equal(run.teacherId,target.id);
  const dispatch=run.evidence.find(event=>event.status==='delegated');
  assert.equal(dispatch.exchangeId,run.id);
  assert.equal(dispatch.fromTeacherId,origin.id);
  assert.equal(dispatch.toTeacherId,target.id);
  const native=JSON.parse(await fs.readFile(path.join(dataDir,'harness','bot','state.json'),'utf8'));
  const admission=native.requests[dispatch.fromBotId+'\0chat\0'+run.id];
  assert.equal(admission.outcome,'delivered');
  assert.equal(admission.receipt,run.id);
  let tools=previous?.handoff?.tools, providerSteps=previous?.handoff?.providerSteps;
  if(!args.reopen){
    const projected=traces.slice(captured).filter(item=>JSON.stringify(item).includes(run.id));
    assert.ok(projected.length>0);
    const wire=JSON.stringify(projected[0]);
    for(const included of [answer,stuckPoint,originalPage.id])assert.ok(wire.includes(included),included);
    for(const excluded of ['铅蓝狐','青梨鸦','玫红鸢'])assert.ok(!wire.includes(excluded),excluded);
    tools=projected[0].tools.map(tool=>tool.name);
    assert.ok(tools.every(tool=>tool==='read_course_material'));
    providerSteps=projected.length;
  }
  assert.equal(app.store.getMessages(namesake.id).length,1);
  assert.equal(app.store.getMessages(outside.id).length,1);
  const reply=app.store.getMessage(target.id,run.assistantMessageId);
  assert.match(reply.text,/常数项|负二|−2|-2/);
  report.handoff={id:run.id,stuckPoint,replyId:reply.id,reply:reply.text,nativeDispatch:dispatch,nativeAdmission:admission,tools,providerSteps,usage:run.usage};
  const approaches=[/除以\s*(?:\\\(|\$)?\s*3|先除|同除|同时除|两边除/,/三个括号|三个.*相加|3.*个.*相加/];
  const earlierTeaching=report.initial.reply+report.attempt.reply;
  assert.ok(approaches.some(approach=>approach.test(reply.text)&&!approach.test(earlierTeaching)),'乙应给出甲未用过的等价起步方法');
  const receipt=receiptAt(page,run.id);
  const openReply=receipt.getByRole('link',{name:'打开许老师 · 2 号的回复'});
  await openReply.waitFor();
  await receipt.scrollIntoViewIfNeeded();
  await shot(page,'chromium-origin-receipt.png');
  await openReply.click();
  await page.waitForURL(url=>url.hash===chat(target.id,reply.id));
  await messageAt(page,reply.id).waitFor();
  await messageAt(page,reply.id).getByRole('button',{name:'查看学生原答'}).click();
  await page.waitForURL(url=>url.hash===chat(origin.id,source.id));
  assertNoClassroom(course.id);
  phase='restart and Firefox';
  const originalWireCount=traces.length;
  for(const browser of browsers)await browser.close();
  browsers.length=0;
  await app.close();
  await start();
  const reopened=await open(firefox,chat(origin.id,source.id));
  const original=messageAt(reopened,source.id);
  assert.ok((await original.innerText()).includes(answer));
  await original.getByRole('button',{name:'查看当时板书'}).click();
  await reopened.getByRole('dialog',{name:'当时的板书'}).getByLabel('历史板书阅读区').waitFor();
  await shot(reopened,'firefox-original-board.png');
  await reopened.getByRole('button',{name:'关闭历史板书'}).click();
  const duplicate=await handoffForm(reopened,source,target,stuckPoint);
  const resent=await responseFor(reopened,route,()=>duplicate.click());
  assert.deepEqual(resent.value,{runId:run.id,duplicate:true});
  assert.equal(traces.length,originalWireCount);
  const reopenedLink=receiptAt(reopened,run.id).getByRole('link',{name:'打开许老师 · 2 号的回复'});
  await reopenedLink.waitFor();
  await reopenedLink.click();
  await reopened.waitForURL(url=>url.hash===chat(target.id,reply.id));
  const reopenedReply=messageAt(reopened,reply.id);
  await reopenedReply.getByRole('button',{name:'查看学生原答'}).waitFor();
  await shot(reopened,'firefox-reopened-reply.png');
  await reopenedReply.getByRole('button',{name:'查看学生原答'}).click();
  await reopened.waitForURL(url=>url.hash===chat(origin.id,source.id));
  await original.waitFor();
  assertNoClassroom(course.id);
  report.duplicate={sameRunId:resent.value.runId,extraProviderRequests:traces.length-originalWireCount};
  report.ok=true;
}catch(error){
  report.failure={phase,message:error.message};
  process.exitCode=1;
}finally{
  await Promise.allSettled(browsers.map(browser=>browser.close()));
  await app?.close();
  globalThis.fetch=realFetch;
  report.provider=paid.report();
  await fs.writeFile(path.join(output,'receipt.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
  console.log(JSON.stringify({ok:report.ok,output,phase,provider:report.provider,failure:report.failure},null,2));
}
