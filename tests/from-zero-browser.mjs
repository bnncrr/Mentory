import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {journeyFixture} from './fixtures/student-journey.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';
import {openMaterialPage,waitForPdfPage} from '../scripts/live-reader-browser.mjs';
import {dispatchAppRequest,dispatchOrigin,fulfillAppRequest} from './fixtures/browser-dispatch.mjs';

const arg=name=>process.argv.includes(name)?process.argv[process.argv.indexOf(name)+1]:undefined;
const mode=arg('--mode'), fixtureName=arg('--case');
const learningLoop=process.argv.includes('--learning-loop');
const inProcess=process.argv.includes('--in-process');
const browserName=arg('--browser')??'chromium';
assert.equal(mode,'wire','Usage: node tests/from-zero-browser.mjs --mode wire --case minimal|four-courses [--browser firefox|chromium] [--in-process]');
assert.ok(['minimal','four-courses'].includes(fixtureName),'Unknown case');
assert.ok(['firefox','chromium'].includes(browserName),'Unknown browser');
const fixture=journeyFixture(fixtureName);
const root=path.resolve('.');
const results=path.join(root,'test-results');
await fs.mkdir(results,{recursive:true});
const output=await fs.mkdtemp(path.join(results,(learningLoop?'learning-loop-':'from-zero-')+fixtureName+'-'));
const dataDir=path.join(output,'workspace');
const keyFile=path.join(output,'fixture-key');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const fixtureKey='mentory-wire-fixture-only';
const fixtureModel='deepseek-flash';
const started=Date.now();
const report={ok:false,mode,case:fixtureName,browser:browserName,provider:'controlled Anthropic wire replies',
  transport:inProcess?'in-process application dispatch and finite workspace event':'loopback HTTP and persistent SSE',
  startedAt:new Date(started).toISOString(),checks:[],runs:[],wire:[],processes:[]};
const steps=[];
const nativeFetch=globalThis.fetch;
const fixtureOrigin='https://from-zero-fixture.test';
let wireError, child, app, origin, browser, page;
const blocks=body=>body.messages.flatMap(message=>Array.isArray(message.content)?message.content:[]);
const wireText=body=>JSON.stringify([body.system,body.messages]);
const tool=(name,input)=>({tool:name,input});
const say=text=>({text});
const checked=name=>report.checks.push(name);

function toolReceipt(body,name) {
  const all=blocks(body);
  const call=all.findLast(block=>block.type==='tool_use' && block.name===name);
  assert.ok(call,'找不到工具请求 '+name);
  const receipt=all.findLast(block=>block.type==='tool_result' && block.tool_use_id===call.id);
  assert.ok(receipt && !receipt.is_error,'找不到成功的工具回执 '+name);
  const value=typeof receipt.content==='string'?receipt.content:receipt.content?.find(block=>block.type==='text')?.text;
  assert.equal(typeof value,'string');
  const bodyValue=JSON.parse(value);
  report.wire.push({result:name,callId:call.id});
  return bodyValue;
}
async function handleModel(req,res){
  try {
    assert.ok(req.headers['x-api-key']===fixtureKey || req.headers.authorization==='Bearer '+fixtureKey,'只接受测试连接凭据');
    if (req.method==='GET' && new URL(req.url,'http://fixture').pathname.endsWith('/models')) {
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({data:[{id:fixtureModel}]}));
      return;
    }
    if (req.method==='POST' && new URL(req.url,'http://fixture').pathname.endsWith('/files')) {
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({id:'file_fixture_1',type:'file',mime_type:'image/png',size_bytes:1,created_at:new Date().toISOString(),filename:'fixture.png'}));
      return;
    }
    assert.ok(req.method==='POST' && req.url.endsWith('/messages'),'意外的模型接口');
    const request=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const system=JSON.stringify(request.system), tail=JSON.stringify(request.messages.at(-1));
    assert.ok(!system.includes('独立的课堂事实核对员'),'私教直接发布讲解，无独立审校请求');
    if(system.includes('You are the context steward')) {
      respond(res,say(JSON.stringify({action:'compact',reason:'保留原题和学习进度'})));
      return;
    }
    if(tail.includes('You are now writing a checkpoint')) {respond(res,say('保留当前原题和原答。'));return;}
    if(tail.includes('You are now writing a handoff note')) {
      respond(res,say(['Goals','Constraints and preferences','Progress','Decisions','Facts to keep','Open threads','Next step','Where to look']
        .map(heading=>'## '+heading+'\n依原题、学生原答和保存的下一步继续。').join('\n')));
      return;
    }
    assert.equal(request.model,fixtureModel);
    const pending=steps.shift();
    assert.ok(pending,'收到未安排的模型请求');
    const reply=await pending(request);
    if(reply.rejectRequest){
      report.wire.push({kind:'turn',status:400});
      res.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify({
        error:{type:'invalid_request_error',message:'Synthetic first request failure'},
      }));
      return;
    }
    if (reply.tool) assert.ok(request.tools?.some(tool=>tool.name===reply.tool),'未公开所需工具 '+reply.tool);
    report.wire.push({kind:'turn',tool:reply.tool??null});
    respond(res,reply);
  } catch(error) {
    wireError??=error;
    res.writeHead(500).end();
  }
}

const provider=inProcess?null:createServer(handleModel);

function responseFromDispatch({status,headers,body}){
  return new Response([204,205,304].includes(status)?null:body,{status,headers});
}

async function dispatchFetch(input,init){
  const request=new Request(input,init);
  const url=new URL(request.url);
  const headers=Object.fromEntries(request.headers);
  const body=request.body?Buffer.from(await request.arrayBuffer()):undefined;
  request.signal.throwIfAborted();
  if(url.origin===dispatchOrigin)
    return responseFromDispatch(await dispatchAppRequest(app,url.href,{method:request.method,headers,body}));
  assert.equal(url.origin,fixtureOrigin,'仅使用受控协议端点');
  return new Promise(resolve=>{
    let status, fields;
    const chunks=[];
    void handleModel({headers,method:request.method,url:url.pathname,[Symbol.asyncIterator]:async function*(){if(body)yield body;}},{
      writeHead(code,values){status=code;fields=values;return this;},
      write(chunk){chunks.push(chunk);},
      end(chunk){if(chunk!==undefined)chunks.push(chunk);resolve(new Response(chunks.join(''),{status,headers:fields}));},
    });
  });
}

async function poll(read,label,timeout=30000) {
  const until=Date.now()+timeout;
  while(Date.now()<until) {
    if(wireError)throw wireError;
    const result=await read();
    if(result)return result;
    await delay(35);
  }
  throw Error('等待超时 '+label);
}
const statePath='/api/state';
async function get(endpoint) {
  const response=await fetch(origin+endpoint);
  assert.ok(response.ok,endpoint+' '+response.status);
  return response.json();
}
async function getBytes(endpoint) {
  const response=await fetch(origin+endpoint);
  assert.ok(response.ok,endpoint+' '+response.status);
  return Buffer.from(await response.arrayBuffer());
}
async function stop() {
  if(app){
    await app.close();
    app=null;
    report.processes.at(-1).closed=true;
    return;
  }
  const process=child;
  if(!process)return;
  child=null;
  if(process.exitCode!==null || process.signalCode!==null)return;
  const exited=once(process,'exit');
  process.kill('SIGTERM');
  const deadline=setTimeout(()=>process.kill('SIGKILL'),10000);
  try {
    const [exitCode,signal]=await exited;
    report.processes.at(-1).exitCode=exitCode;
    report.processes.at(-1).signal=signal;
    assert.equal(exitCode,0,'学习应用应正常关闭');
  } finally {
    clearTimeout(deadline);
  }
}
async function start(env,port=0) {
  if(inProcess){
    const [{createApp},{SnapshotService}]=await Promise.all([import('../server/app.mjs'),import('../server/snapshots.mjs')]);
    const snapshots=new SnapshotService({root,dataDir,baseUrl:dispatchOrigin});
    // Keep the capture service's allowlist and PNG writer. Only its approved
    // browser requests need to cross the test transport.
    snapshots.browser=async()=>({async newContext(options){
      const context=await browser.newContext(options);
      const originalRoute=context.route.bind(context);
      context.route=(pattern,handler)=>originalRoute(pattern,route=>handler({
        request:route.request.bind(route), abort:route.abort.bind(route), fulfill:route.fulfill.bind(route),
        continue:()=>fulfillAppRequest(app,route),
      }));
      return context;
    }});
    app=await createApp({dataDir,port:0,keyFile,baseUrl:fixtureOrigin,model:fixtureModel,mock:false,
      openMaic:undefined,activationToken:undefined,previousPort:0,draftRecoveryOnDemand:false,
      timeoutMs:45000,snapshotService:snapshots});
    const profile=path.join(dataDir,'harness','profiles','mentory');
    await fs.mkdir(profile,{recursive:true});
    await fs.writeFile(path.join(profile,'cordis.patch.yml'),'- id: webserver\n  disabled: true\n- id: web-runtime\n  disabled: true\n');
    origin=dispatchOrigin;
    report.processes.push({pid:process.pid,instance:report.processes.length+1});
    const health=await get('/api/health');
    assert.equal(health.appId,'mentory');
    assert.equal(health.mock,false);
    report.version=health.version;
    return;
  }
  const filename=path.join(output,'application-'+(report.processes.length+1)+'.log');
  const log=await fs.open(filename,'w',0o600);
  try {
    child=spawn(process.execPath,['server/index.mjs'],{cwd:root,
      env:{...env,MENTORY_PORT:String(port)},stdio:['ignore',log.fd,log.fd]});
    await once(child,'spawn');
  } finally {
    await log.close();
  }
  report.processes.push({pid:child.pid});
  origin=await poll(async()=>{
    const logs=await fs.readFile(filename,'utf8');
    if(child.exitCode!==null || child.signalCode!==null) throw Error('学习应用未启动 '+logs.trim().slice(-400));
    return logs.match(/Mentory · (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  },'启动学习应用');
  report.processes.at(-1).port=Number(new URL(origin).port);
  const health=await get('/api/health');
  assert.equal(health.appId,'mentory');
  assert.equal(health.mock,false);
  report.version=health.version;
}
async function cleanReport() {
  const filename=path.join(output,'clean-report.json');
  const file=await fs.open(filename,'w',0o600);
  let code;
  try {
    const cli=spawn(process.execPath,['scripts/verify-workspace.mjs','--workspace',dataDir,'--profile','clean','--allow-configured','--json'],
      {cwd:root,stdio:['ignore',file.fd,'inherit']});
    [code]=await once(cli,'close');
  } finally {
    await file.close();
  }
  assert.equal(code,0);
  return JSON.parse(await fs.readFile(filename,'utf8'));
}
async function teacherBindingOnDisk(teacherId){
  const {teacherBinding}=await import('../server/runtime/native-ownership.mjs');
  const workspace=JSON.parse(await fs.readFile(path.join(dataDir,'state.json'),'utf8'));
  const native=JSON.parse(await fs.readFile(path.join(dataDir,'harness','bot','state.json'),'utf8'));
  const teacher=workspace.teachers.find(item=>item.id===teacherId);
  const {bot}=teacherBinding(native,teacher);
  assert.ok(bot);
  return {botId:bot.id,sessionId:bot.sessionId??bot.id};
}
async function newPage() {
  const context=await browser.newContext({viewport:{width:1440,height:940},serviceWorkers:'block'});
  const tab=await context.newPage();
  tab.setDefaultTimeout(20000);
  tab.on('pageerror',error=>{wireError??=error;});
  await tab.route(/^https?:/,route=>new URL(route.request().url()).origin===origin
    ? inProcess ? fulfillAppRequest(app,route) : route.continue() : route.abort());
  await tab.goto(origin);
  await tab.locator('#pinned-advisor [data-teacher="advisor"]').waitFor({state:'attached'});
  return tab;
}
const thread=teacherId=>get('/api/teachers/'+encodeURIComponent(teacherId));
async function submitMessage(text) {
  const composer=page.getByLabel('给老师发消息');
  await composer.fill(text);
  const response=page.waitForResponse(response=>response.url()===origin+'/api/messages' && response.request().method()==='POST');
  await page.getByRole('button',{name:'发送消息',exact:true}).click();
  const posted=await response;
  const sent=await posted.json();
  assert.ok(posted.ok(),sent.error);
  return sent;
}
const terminalRun=id=>poll(async()=>{
  const current=await get('/api/runs/'+id);
  return ['complete','error','interrupted','cancelled'].includes(current?.status) && current;
},id);

async function retryStudentMessage(failed,message){
  assert.equal(failed.status,'error',failed.error);
  assert.equal(failed.userMessageId,message.id);
  assert.ok(failed.submission?.id&&failed.submission.imageSha256);
  const address=origin+'/api/runs/'+encodeURIComponent(failed.id)+'/retry';
  const responseFor=method=>page.waitForResponse(response=>response.url()===address&&response.request().method()===method);
  const [preview,receipt]=await Promise.all([
    responseFor('GET'),responseFor('POST'),
    page.locator('[data-message-id="'+message.id+'"] [data-retry="'+failed.id+'"]').click(),
  ]);
  assert.ok(preview.ok()&&receipt.ok());
  assert.equal((await preview.json()).mode,'retry');
  const queued=await receipt.json();
  assert.notEqual(queued.runId,failed.id);
  const recovered=await terminalRun(queued.runId);
  assert.equal(recovered.retryOf,failed.id);
  assert.equal(recovered.userMessageId,message.id);
  assert.equal(recovered.submission?.id,failed.submission.id);
  assert.equal(recovered.submission?.imageSha256,failed.submission.imageSha256);
  assert.equal((await thread(failed.teacherId)).messages.filter(item=>item.role==='user'&&item.text===message.text).length,1);
  report.retry={failedRunId:failed.id,runId:recovered.id,messageId:message.id,submissionId:failed.submission.id,
    submissionSha256:failed.submission.imageSha256};
  return recovered;
}

async function send(text,script,{retry=false}={}) {
  const submitted=Date.now();
  assert.equal(steps.length,0);
  steps.push(...(retry?[request=>{
    assert.ok(wireText(request).includes(text));
    return {rejectRequest:true};
  }]:[]),...script);
  const sent=await submitMessage(text);
  const first=await terminalRun(sent.runId);
  // Finite application dispatch has no live turn events. Read saved replies
  // and recovery controls through the same browser entry point.
  if(inProcess)await page.reload();
  const run=retry?await retryStudentMessage(first,sent.message):first;
  if(inProcess && retry)await page.reload();
  assert.equal(run.status,'complete',run.error);
  assert.equal(run.modelSelection?.model,fixtureModel);
  assert.equal(steps.length,0,'每个预期的教师请求均完成');
  const reply=page.locator('[data-message-id="'+run.assistantMessageId+'"]');
  await reply.locator('.message-model[title^="本轮模型与思考强度"]').waitFor();
  assert.equal(await page.getByText('这一段先到这里',{exact:true}).count(),0);
  await page.locator('#message-input:enabled').waitFor();
  report.runs.push({runId:run.id,teacherId:run.teacherId,userMessageId:sent.message.id,assistantMessageId:run.assistantMessageId,
    ...(run.submission?.id && {submissionId:run.submission.id}),elapsedMs:Date.now()-submitted});
  return {run,message:sent.message};
}
async function openCourse(id) {
  const home=page.locator('[data-course-home="'+id+'"]');
  if(!await home.isVisible())await page.locator('[data-space="'+id+'"]').click();
  await home.click();
  await page.locator('.course-home').waitFor();
}
async function openCourseTutor(courseId,teacherId) {
  await openCourse(courseId);
  await page.locator('.course-home [data-course-teacher="'+teacherId+'"]').click();
  await page.waitForURL(url=>url.hash==='#chat/'+encodeURIComponent(teacherId));
  await page.locator('#workspace:not([aria-busy]) #message-input:enabled').waitFor();
}
async function openTeacherChat(teacher){
  await page.goto(origin+'/#chat/'+encodeURIComponent(teacher.id));
  await page.locator('#header-title').getByRole('heading',{name:teacher.name,exact:true}).waitFor();
  await page.locator('#workspace:not([aria-busy]) #message-input:enabled').waitFor();
}
async function returnToBoard() {
  const reader=page.locator('#tutor-reader');
  await reader.waitFor();
  const toolbar=page.locator('#course-modes');
  const board=toolbar.getByRole('button',{name:'学习黑板',exact:true});
  assert.equal(await toolbar.locator('#open-reader').getAttribute('aria-pressed'),'true');
  assert.equal(await board.getAttribute('aria-pressed'),'false');
  await board.click();
  await reader.waitFor({state:'hidden'});
  await page.locator('#board-viewport:visible').waitFor();
  assert.equal(await board.getAttribute('aria-pressed'),'true');
  assert.equal(await toolbar.locator('#open-reader').getAttribute('aria-pressed'),'false');
}
async function citePage(courseId,materialId,wantedPage) {
  await openMaterialPage(page,{courseId,materialId,physicalPage:wantedPage});
  await page.locator('[data-reader-drawer]').click();
  await page.getByRole('button',{name:'引用本页',exact:true}).click();
  await page.locator('[data-draft-ref]').filter({hasText:'第 '+wantedPage+' 页'}).waitFor();
  await returnToBoard();
}
const readBoundPage=(materialId,wantedPage)=>tool('read_course_material',{fileId:materialId,page:wantedPage});
const originalDate='2026-12-09', newDate='2026-12-12';
const originalTask='重做讲义里第一道练习';
const courseRecords=async id=>(await get('/api/courses/'+encodeURIComponent(id))).records;

async function checkRejectedShare(courseId,original,recipient){
  const address=origin+'/api/messages';
  const before=await thread(recipient.teacherId);
  await openTeacherChat(before.teacher);
  const records=await courseRecords(recipient.courseId);
  const wireCount=report.wire.length;
  const text='请讨论浏览器选中的记录。';
  const ref={type:'learning-record',id:original.id,courseId,revision:original.revision};
  await page.route(address,async route=>{
    const request=route.request();
    const payload=request.postDataJSON();
    assert.equal(payload.teacherId,recipient.teacherId);
    const postData={...payload,contextReferences:[ref]};
    if(inProcess){
      const headers=await request.allHeaders();
      delete headers['content-length'];
      return route.fulfill(await dispatchAppRequest(app,address,{method:'POST',headers,body:JSON.stringify(postData)}));
    }
    const response=await route.fetch({postData});
    await route.fulfill({response});
  },{times:1});
  const composer=page.getByLabel('给老师发消息');
  await composer.fill(text);
  const [response]=await Promise.all([
    page.waitForResponse(response=>response.url()===address&&response.request().method()==='POST'),
    page.getByRole('button',{name:'发送消息',exact:true}).click(),
  ]);
  assert.equal(response.status(),400);
  const rejected=await response.json();
  assert.equal(rejected.code,'LEARNING_RECORD_SCOPE');
  assert.equal(rejected.runId,undefined);
  await page.locator('#toast').filter({hasText:'请选择本课的私教来分享原答。'}).waitFor();
  assert.equal(await composer.inputValue(),text);
  const after=await thread(recipient.teacherId);
  assert.deepEqual(after.messages,before.messages);
  assert.equal(after.run?.id,before.run?.id);
  assert.deepEqual(await courseRecords(recipient.courseId),records);
  assert.equal(report.wire.length,wireCount);
  return {teacherId:recipient.teacherId,courseId:recipient.courseId,status:response.status(),code:rejected.code};
}

async function drawCircle(teacherId,pageId,statement){
  const pageFor=board=>board.pages.find(item=>item.id===pageId);
  const prior=new Set((pageFor((await thread(teacherId)).board)?.ink??[]).map(mark=>mark.id));
  await statement.scrollIntoViewIfNeeded();
  await page.getByRole('button',{name:'彩色画笔',exact:true}).click();
  const area=await statement.boundingBox();
  assert.ok(area);
  for(let step=0;step<=32;step++){
    const angle=step*Math.PI/16;
    await page.mouse.move(area.x+Math.min(120,area.width*.45)+55*Math.cos(angle),area.y+area.height*.5+14*Math.sin(angle));
    if(!step)await page.mouse.down();
  }
  await page.mouse.up();
  return poll(async()=>{
    const {board}=await thread(teacherId);
    return pageFor(board)?.ink?.find(mark=>!prior.has(mark.id));
  },'当前题页的学生笔迹');
}

async function checkExerciseSequence(courseId,teacherId){
  await openTeacherChat((await thread(teacherId)).teacher);
  const values=fixture.target.values.map(value=>value+12);
  const mean=values.reduce((sum,value)=>sum+value,0)/values.length;
  const statement='New observations: '+values.join(' and ')+'. Find their arithmetic mean.';
  const invitation='先看完整题面，并试着写出求平均值的第一步。';
  let problem;
  await send('请另写一道平均值练习，先让我自己试。',[
    ()=>tool('board_problem',{title:'新的观测记录',statement}),
    req=>{problem=toolReceipt(req,'board_problem');return say(invitation);},
  ]);
  await page.getByLabel('选择黑板页面').selectOption(problem.pageId);
  const printed=page.locator('[data-block-id="'+problem.statementBlockId+'"]');
  const mark=await drawCircle(teacherId,problem.pageId,printed);
  const hint='先把两个观测数相加，再看有几个观测值。';
  const asked=await send('我圈了这一步，为什么要这么做？请记下学习记录。',[
    ()=>tool('board_read',{source:'submission',view:'marks',pageId:problem.pageId}),
    req=>{
      assert.ok(JSON.stringify(toolReceipt(req,'board_read')).includes(mark.id));
      return tool('record_learning',{attempt:statement,summary:'学生圈出题面并问了方法'});
    },
    req=>{
      assert.ok(toolReceipt(req,'record_learning').attemptOmitted);
      return say(hint);},
  ]);
  const answer='我把两数相加再除以二，平均值是 '+mean+'。';
  const followHint='可以用题面的两个原数再验一遍。';
  const answered=await send(answer,[
    ()=>tool('record_learning',{attempt:answer,summary:'学生按提示算出了平均值'}),
    ()=>say(followHint),
  ]);
  const solution='合计 '+values.reduce((sum,value)=>sum+value,0)+'，除以 '+values.length+' 得 '+mean+'。';
  let solved;
  const exposed=await send('请现在公布这一题的完整解析。',[
    ()=>tool('board_solve',{pageId:problem.pageId,statement,work:solution}),
    req=>{solved=toolReceipt(req,'board_solve');return say(solution);},
  ]);
  assert.equal(solved.statementBlockId,problem.statementBlockId);
  assert.notEqual(solved.workBlockId,problem.statementBlockId);
  await page.locator('[data-block-id="'+solved.workBlockId+'"]').waitFor();
  const copied=await send('我复述一下，'+solution,[
    ()=>tool('record_learning',{attempt:solution,summary:'学生复述了已公开的解析'}),
    ()=>say('已保留这次复述。'),
  ]);
  const persisted=await courseRecords(courseId);
  const recorded=message=>persisted.find(item=>item.messageId===message.id);
  const points=recorded(asked.message), guided=recorded(answered.message), after=recorded(copied.message);
  assert.ok([points,guided,after].every(item=>!Object.hasOwn(item,'evidenceLevel')));
  assert.equal(points.attempt,'');
  assert.equal(points.submissionId,asked.run.submission.id);
  assert.equal(guided.attempt,answer);
  assert.ok(guided.exercise.priorPublications.every(event=>!event.blockId));
  assert.equal(after.attempt,solution);
  for(const item of [points,guided,after]){
    assert.equal(item.exercise.id,points.exercise.id);
    assert.equal(item.exercise.prompt.blockId,problem.statementBlockId);
  }
  const hintEvidence=guided.exercise.priorPublications.find(event=>event.messageId===asked.run.assistantMessageId);
  const solutionEvidence=after.exercise.priorPublications.find(event=>event.blockId===solved.workBlockId);
  assert.ok(points.exercise.order<hintEvidence.order&&hintEvidence.order<guided.exercise.order);
  assert.ok(guided.exercise.order<solutionEvidence.order&&solutionEvidence.order<after.exercise.order);
  assert.ok(after.exercise.priorPublications.some(event=>event.messageId===exposed.run.assistantMessageId));
  const frozen=await get('/api/teachers/'+teacherId+'/messages/'+asked.message.id+'/board');
  assert.ok(frozen.board.pages.find(item=>item.id===problem.pageId).ink.some(item=>item.id===mark.id));
  const ids=[points,guided,after].map(item=>({recordId:item.id,revision:item.revision,messageId:item.messageId}));
  await page.goto(origin+'/#records/'+encodeURIComponent(courseId)+'/'+encodeURIComponent(after.id));
  const row=page.locator('[data-record-id="'+after.id+'"]');
  await row.locator('summary').filter({hasText:/^题面$/}).waitFor();
  assert.ok(await row.locator('summary').filter({hasText:/^当时的板书$/}).count());
  return {exerciseId:points.exercise.id,pageId:problem.pageId,statementBlockId:problem.statementBlockId,markId:mark.id,
    submissionId:points.submissionId,hintPublicationId:hintEvidence.id,solutionPublicationId:solutionEvidence.id,records:ids};
}

async function learningCycle({courseId,original,courseRecord,taskId,answer}) {
  const secondName='变式老师';
  await page.locator('[data-teacher="advisor"]').click();
  let second;
  await send('请给这门课添加一位名字叫「'+secondName+'」的老师。',[
    ()=>tool('course_teachers',{action:'add',courseId,name:secondName}),
    req=>{second=toolReceipt(req,'course_teachers').teacher;return say('已添加变式老师。');},
  ]);
  await openTeacherChat(second);
  await send('请先告诉我你能怎样带我练习。',[req=>{
    assert.ok(!wireText(req).includes(answer),'另一位老师还未收到原答');
    return say('我可以根据你愿意分享的内容另出一题。');
  }]);
  await page.goto(origin+'/#records/'+encodeURIComponent(courseId)+'/'+encodeURIComponent(original.id));
  const row=page.locator('[data-record-id="'+original.id+'"]');
  await row.getByText(answer,{exact:true}).waitFor();
  await row.getByRole('button',{name:'把原答交给另一位老师'}).click();
  assert.deepEqual(await page.locator('#share-learning-record select option').evaluateAll(options=>options.map(option=>option.value)),[second.id]);
  await page.getByRole('button',{name:'取消',exact:true}).click();
  const foreign=report.imports.find(item=>item.courseId!==courseId);
  const rejectedShare=await checkRejectedShare(courseId,original,foreign);
  await page.goto(origin+'/#records/'+encodeURIComponent(courseId)+'/'+encodeURIComponent(original.id));
  await row.getByRole('button',{name:'把原答交给另一位老师'}).click();
  await page.getByLabel('同课老师').selectOption(second.id);
  await page.getByRole('button',{name:'放入输入框',exact:true}).click();
  await page.locator('#attachment-tray').getByText(/学习记录.*我的原答/).waitFor();
  const basis={courseId,recordId:original.id,revision:original.revision};
  const updatedValues=fixture.target.values.map(value=>value+4);
  const expected=(updatedValues[0]+updatedValues[1])/updatedValues.length;
  const problem='Find the mean of '+updatedValues.join(' and ')+'.';
  const prompt='我改动了两项观测。请你先自己写出平均值。';
  let variant;
  await send('根据我分享的原答，把观测数值改掉，再给我一道题。',[
    req=>{
      assert.equal(wireText(req).split(answer).length-1,1,'授权原答进入当次请求一次');
      assert.ok(JSON.stringify(req.messages).includes('学生本轮明确分享的原答。'));
      return tool('board_problem',{title:'换一组观测',statement:problem,sourceRecordId:basis.recordId});
    },
    req=>{variant=toolReceipt(req,'board_problem');return say(prompt);},
  ]);
  const variantPage=(await thread(second.id)).board.pages.find(item=>item.id===variant.pageId);
  assert.equal(variantPage?.blocks.find(item=>item.id===variant.statementBlockId)?.markdown,problem);
  const student='我算出平均值是 '+expected+'。', feedback='你的平均值 '+expected+' 正确。';
  let result;
  await send(student,[
    req=>{
      assert.ok(!wireText(req).includes(answer),'授权原答只进入原发送轮');
      assert.ok(JSON.stringify(req.messages).includes(student));
      return tool('record_learning',{attempt:student,summary:'独立求出了变式的平均值'});
    },
    req=>{result=toolReceipt(req,'record_learning');return say(feedback);},
  ]);
  const detail=await get('/api/courses/'+courseId);
  const published=detail.records.find(record=>record.id===result.id);
  assert.equal(Object.hasOwn(published,'evidenceLevel'),false);
  assert.equal(published.exercise.prompt.blockId,variant.statementBlockId);
  assert.deepEqual(published.exercise.variantOf,basis);
  assert.equal(published.attempt,student);
  assert.ok(published.exercise.reply.messageId);
  assert.ok((await thread(second.id)).messages.every(message=>!message.text?.includes(answer)));
  await page.goto(origin+'/#records/'+encodeURIComponent(courseId)+'/'+encodeURIComponent(published.id));
  await page.locator('[data-record-id="'+published.id+'"]').getByRole('button',{name:'用作学习安排依据'}).click();
  await page.locator('#message-input:enabled').waitFor();
  const update={items:[{id:taskId,scheduledDate:newDate}]};
  const question='请帮我根据'+courseRecord+'里刚做完的变式，同本课老师核实后把原复习安排改期。';
  let applied;
  await send(question,[
    ()=>tool('consult_teacher',{courseId,teacherId:second.id,question:'根据已保存结果确认是否可以安排下一次练习。'}),
    req=>{
      assert.ok(wireText(req).includes(published.id));
      return say('变式作答已保存，可以安排下一次练习。');
    },
    req=>{assert.equal(toolReceipt(req,'consult_teacher').teacherId,second.id);return tool('learning_history',{courseId});},
    req=>{
      const records=toolReceipt(req,'learning_history').records;
      assert.equal(records.find(record=>record.id===published.id).revision,published.revision);
      return tool('update_plan',update);
    },
    req=>{applied=toolReceipt(req,'update_plan');return tool('update_plan',update);},
    req=>{
      assert.deepEqual(toolReceipt(req,'update_plan').changedItemIds,[taskId]);
      return say('我已把这条复习安排改期。');
    },
  ]);
  assert.deepEqual(applied.changedItemIds,[taskId]);
  async function showCalendar(day) {
    await page.locator('#plan-nav').click();
    await page.locator('[data-plan-view="calendar"]').click();
    await page.locator('.cal-jump summary').click();
    await page.getByLabel('跳到日期').fill(day);
    await page.getByRole('button',{name:'前往',exact:true}).click();
    await page.locator('.plan-calendar[data-cal-selected="'+day+'"]').waitFor();
  }
  await showCalendar(originalDate);
  const calendarRow=page.locator('.cal-agenda-row').filter({has:page.locator('[data-edit-task="'+taskId+'"]')});
  assert.equal(await calendarRow.count(),0);
  await showCalendar(newDate);
  await calendarRow.getByRole('link',{name:'查看安排依据'}).click();
  await page.locator('[data-record-id="'+published.id+'"]').getByText(student,{exact:true}).waitFor();
  const task=(await get(statePath)).plan.items.filter(item=>item.id===taskId);
  assert.equal(task.length,1);
  assert.equal(task[0].scheduledDate,newDate);
  assert.equal(task[0].learningBasis.revision,published.revision);
  report.learningLoop={originalId:original.id,originalRevision:original.revision,variantId:published.id,
    variantRevision:published.revision,variantTeacherId:second.id,taskId,scheduledDate:newDate,rejectedShare};
  checked('提示、获准共享的变式、原编号的日历改期及安排依据链接');
  report.learningLoop.sequence=await checkExerciseSequence(courseId,second.id);
  checked('同一题面顺序冻结了圈画、提示后原答及公开解析后的复述');
}

try {
  report.build=hash(Buffer.concat(await Promise.all(['package-lock.json','server/app.mjs','public/app.js']
    .map(filename=>fs.readFile(path.join(root,filename))))));
  await fs.chmod(output,0o700);
  await fs.writeFile(keyFile,fixtureKey,{mode:0o600});
  const home=path.join(output,'home'), source=path.join(output,'source');
  await fs.mkdir(home);await fs.mkdir(source);
  for(const course of fixture.courses)await fs.writeFile(path.join(source,course.file.name),course.file.bytes);
  if(provider)await new Promise((resolve,reject)=>provider.once('error',reject).listen(0,'127.0.0.1',resolve));
  else globalThis.fetch=dispatchFetch;
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^(MENTORY|MINDALONG|DSH|DS_BOT|DSBOT)_/.test(name)));
  Object.assign(env,{HOME:home,XDG_CONFIG_HOME:path.join(home,'config'),XDG_DATA_HOME:path.join(home,'data'),
    MENTORY_DATA_DIR:dataDir,MENTORY_API_KEY:'',MENTORY_API_KEY_FILE:keyFile,MENTORY_MOCK:'0',
    MENTORY_BASE_URL:provider?'http://127.0.0.1:'+provider.address().port:fixtureOrigin,MENTORY_MODEL:fixtureModel,MENTORY_OPENMAIC_URL:'',
    MENTORY_PREVIOUS_PORT:'0',MENTORY_DRAFT_RECOVERY_ON_DEMAND:'0',MENTORY_ACTIVATION_TOKEN:'',MENTORY_TIMEOUT_MS:'45000',
    PLAYWRIGHT_BROWSERS_PATH:process.env.PLAYWRIGHT_BROWSERS_PATH||path.join(root,'.tools/browsers')});
  await start(env);
  const initial=await get(statePath);
  assert.equal(Object.hasOwn(initial,'lessonStage'),false);
  const clean=await cleanReport();
  report.workspaceId=initial.workspace.id;
  assert.equal(clean.workspaceId,report.workspaceId);
  assert.equal(clean.ok,true);
  assert.deepEqual((await thread('advisor')).messages,[]);
  assert.deepEqual([initial.courses.length,initial.advisorFiles.length],[0,0]);
  checked('学生首发前 CLI 与应用接口同时证明零态');

  process.env.PLAYWRIGHT_BROWSERS_PATH=env.PLAYWRIGHT_BROWSERS_PATH;
  const browserType=createRequire(import.meta.url)('../.tools/node_modules/playwright')[browserName];
  browser=await browserType.launch();
  report.browserVersion=browser.version();
  page=await newPage();
  await page.getByRole('heading',{name:'开始安排学习',exact:true}).waitFor();
  const savedCourses=[];
  const setup=await send(fixture.intro,[
    ...fixture.courses.map(({name,teacherName},index)=>req=>{
      assert.ok(wireText(req).includes(fixture.intro));
      if(index)savedCourses.push(toolReceipt(req,'create_course'));
      return tool('create_course',{name,teacherName});
    }),
    ...(learningLoop?[req=>{
      savedCourses.push(toolReceipt(req,'create_course'));
      const courseId=savedCourses.find(item=>item.course.name===fixture.target.name).course.id;
      return tool('update_plan',{items:[{title:originalTask,scheduledDate:originalDate,courseId}]});
    }]:[]),
    req=>{
      if(learningLoop)toolReceipt(req,'update_plan');
      else savedCourses.push(toolReceipt(req,'create_course'));
      return say('各门课已经建立。可以发资料，我们按课整理。');
    },
  ]);
  const initialized={courses:savedCourses.map(({course,teacher})=>({courseId:course.id,name:course.name,teacherId:teacher.id}))};
  assert.deepEqual(initialized.courses.map(item=>item.name),fixture.courses.map(item=>item.name));
  assert.deepEqual((await thread('advisor')).messages.map(item=>item.runId),[setup.run.id,setup.run.id]);
  assert.deepEqual((await get(statePath)).courses.map(({id,name,teacherId})=>({courseId:id,name,teacherId})),initialized.courses);
  checked('班主任正常首发触发原生建课工具，回执与持久课程和老师一致');

  await page.locator('#attach-button').click();
  const chooser=page.waitForEvent('filechooser');
  await page.getByText('上传附件',{exact:true}).click();
  await (await chooser).setFiles(fixture.courses.map(course=>path.join(source,course.file.name)));
  await page.waitForFunction(total=>document.querySelectorAll('#attachment-tray .attachment-chip').length===total,fixture.courses.length);
  const afterUpload=await get(statePath);
  assert.equal(afterUpload.advisorFiles.length,fixture.courses.length);
  const expected=fixture.courses.map(course=>({course,binding:initialized.courses.find(item=>item.name===course.name),
    attachment:afterUpload.advisorFiles.find(file=>file.name===course.file.name)}));
  const routed=[];
  const archived=await send(fixture.archive,[
    ...expected.map(({binding,attachment},index)=>req=>{
      if(index>0)routed.push(toolReceipt(req,'route_material'));
      assert.ok(wireText(req).includes(attachment.id),'替身实际收到附件编号');
      assert.ok(wireText(req).includes(fixture.archive.split('\n')[0]));
      return tool('route_material',{courseId:binding.courseId,materialId:attachment.id});
    }),
    req=>{routed.push(toolReceipt(req,'route_material'));return say('讲义已归到对应课程。');},
  ]);
  const originalMessage=page.locator('[data-message-id="'+archived.message.id+'"]');
  report.imports=[];
  for(const [index,{course,binding,attachment}] of expected.entries()){
    const detail=await get('/api/courses/'+binding.courseId);
    assert.equal(detail.materials.length,1);
    const [material]=detail.materials, receipt=routed[index];
    const digest=hash(course.file.bytes);
    assert.equal(receipt.id,material.id);
    assert.equal(material.id,attachment.id);
    assert.equal(material.sha256,digest);
    assert.equal(hash(await getBytes(material.url)),digest);
    const originalLink=originalMessage.getByRole('link',{name:course.file.name,exact:true});
    const attachmentIndex=archived.message.attachments.findIndex(file=>file.id===attachment.id);
    assert.ok(attachmentIndex>=0);
    const originalUrl=await originalLink.getAttribute('href');
    assert.equal(originalUrl,'/api/teachers/advisor/messages/'+encodeURIComponent(archived.message.id)+'/attachments/'+attachmentIndex);
    assert.equal(hash(await getBytes(originalUrl)),digest);
    assert.equal(hash(await fs.readFile(path.join(source,course.file.name))),digest);
    const indexBody=(await getBytes('/files/courses/'+encodeURIComponent(binding.courseId)+'/INDEX.md')).toString();
    assert.ok(indexBody.includes(course.file.name));
    report.imports.push({courseId:binding.courseId,teacherId:binding.teacherId,materialId:material.id,attachmentId:attachment.id,originalUrl,sha256:digest});
  }
  checked('全部资料经原生归课，核对原消息附件、索引及源文件与归档 SHA-256');

  const target=fixture.target, binding=report.imports.at(-1);
  const {courseId,teacherId,materialId}=binding, wantedPage=target.page;
  await openCourseTutor(courseId,teacherId);
  assert.equal((await thread(teacherId)).course.id,courseId);
  await citePage(courseId,materialId,wantedPage);
  let problem;
  const invitation='题面已经写在黑板上。先写你打算做的第一步。';
  const questionTurn=await send(fixture.openProblem,[req=>{
    assert.ok(wireText(req).includes(materialId) && wireText(req).includes('物理第 '+wantedPage+' 页'));
    return readBoundPage(materialId,wantedPage);
  },req=>{
    const read=toolReceipt(req,'read_course_material');
    assert.equal(read.page,wantedPage);
    assert.equal(read.hasText,true);
    assert.ok(read.text.includes(target.question) && !read.text.includes(target.distractor));
    return tool('board_problem',{title:fixture.problemTitle,statement:read.text.trim()});
  },req=>{
    problem=toolReceipt(req,'board_problem');
    return say(invitation);}]);
  assert.equal(questionTurn.message.references[0].materialId,materialId);
  assert.equal(questionTurn.message.references[0].page,wantedPage);
  assert.equal((await thread(teacherId)).board.currentPageId,problem.pageId);
  assert.equal(Object.hasOwn(questionTurn.message,'lessonRef'),false);
  const printed=page.locator('[data-block-id="'+problem.statementBlockId+'"]');
  await printed.getByText(target.question,{exact:true}).waitFor();
  const hint='求平均值时，要结合观测值与观测的次数。';
  if(learningLoop)await send('我想先听一条提示，再自己算。',[()=>say(hint)]);
  const mark=await drawCircle(teacherId,problem.pageId,printed);
  await citePage(courseId,materialId,wantedPage);
  let record;
  const answer=learningLoop?'我算出平均值是 '+(target.values[0]+target.values[1])/2+'。':fixture.firstStep;
  const attempt=await send(answer,[req=>{
    assert.ok(wireText(req).includes(answer),'替身实际收到学生原话');
    return tool('board_read',{source:'submission',view:'marks',pageId:problem.pageId});
  },req=>{
    const frozen=toolReceipt(req,'board_read');
    assert.ok(JSON.stringify(frozen).includes(mark.id),'工具回执中包含实际圈画编号');
    return readBoundPage(materialId,wantedPage);
  },req=>{
    assert.equal(toolReceipt(req,'read_course_material').page,wantedPage);
    return tool('record_learning',{attempt:answer,summary:learningLoop?'学生按提示算出了平均值':'学生写出了两次观测的合计式',
      nextStep:fixture.nextStep,sources:[{fileId:materialId,page:wantedPage}]});
  },req=>{
    record=toolReceipt(req,'record_learning');
    assert.equal(record.attempt,answer);
    return say('原来的第一步已经留好。下次接着用合计值求平均值。');
  }],{retry:learningLoop});
  const historyUrl='/api/teachers/'+teacherId+'/messages/'+attempt.message.id+'/board';
  const frozen=await get(historyUrl);
  const frozenPage=frozen.board.pages.find(page=>page.id===problem.pageId);
  assert.ok(frozenPage.blocks.some(block=>block.id===problem.statementBlockId));
  assert.ok(frozenPage.ink.some(item=>item.id===mark.id));
  const image=await getBytes(frozen.imageUrl);
  assert.equal(image.subarray(1,4).toString(),'PNG');
  assert.equal(hash(image),attempt.run.submission.imageSha256);
  assert.equal(record.messageId,attempt.message.id);
  assert.equal(record.submissionId,attempt.run.submission.id);
  const records=await courseRecords(courseId);
  assert.equal(records.filter(item=>item.messageId===attempt.message.id).length,1);
  const savedRecord=records.find(item=>item.id===record.id);
  assert.equal(savedRecord.attempt,answer);
  assert.equal(savedRecord.nextStep,fixture.nextStep);
  assert.equal(Object.hasOwn(savedRecord,'evidenceLevel'),false);
  report.learning={teacherId,courseId,materialId,physicalPage:wantedPage,pageId:problem.pageId,
    statementBlockId:problem.statementBlockId,markId:mark.id,recordId:record.id,recordRevision:savedRecord.revision,
    messageId:attempt.message.id,submissionId:attempt.run.submission.id,submissionSha256:hash(image)};
  checked('真实页读回执先于板书，学生原答、冻结圈画、出处和待续步骤有同一关联');
  if(learningLoop){
    const task=(await get(statePath)).plan.items.find(item=>item.courseId===courseId && item.title===originalTask);
    assert.ok(task?.id,'班主任实际保存的初始复习安排必须存在');
    await learningCycle({courseId,original:savedRecord,courseRecord:target.name,taskId:task.id,answer});
  }
  const originalTeacher=await teacherBindingOnDisk(teacherId);

  await page.context().close();
  const port=Number(new URL(origin).port);
  await stop();
  await start(env,port);
  if(inProcess){
    assert.deepEqual(report.processes.map(item=>item.instance),[1,2]);
    assert.equal(report.processes[0].closed,true);
  }else assert.notEqual(report.processes[0].pid,report.processes[1].pid);
  assert.equal((await get(statePath)).workspace.id,report.workspaceId);
  page=await newPage();
  await openCourseTutor(courseId,teacherId);
  const resumed=await thread(teacherId), old=await get(historyUrl);
  const resumedRecord=(await courseRecords(courseId)).find(item=>item.id===savedRecord.id);
  assert.equal(resumedRecord.nextStep,fixture.nextStep);
  assert.equal(resumedRecord.revision,savedRecord.revision);
  assert.equal(resumed.board.currentPageId,problem.pageId);
  assert.equal(resumed.teacher.id,teacherId);
  assert.deepEqual(await teacherBindingOnDisk(teacherId),originalTeacher);
  assert.equal(old.imageUrl,frozen.imageUrl);
  assert.equal(hash(await getBytes(old.imageUrl)),report.learning.submissionSha256);
  const existing=resumed.messages.find(message=>message.id===attempt.message.id);
  assert.equal(existing.text,answer);
  assert.equal(existing.submission.id,report.learning.submissionId);
  const original=page.locator('[data-message-id="'+existing.id+'"]');
  await original.getByText(answer,{exact:true}).waitFor();
  await original.locator('[data-read-reference]').first().click();
  await waitForPdfPage(page,{courseId,materialId,physicalPage:wantedPage});
  await returnToBoard();
  assert.equal(await page.locator('#board-page-select').inputValue(),problem.pageId);
  const continuation=await send(fixture.resume,[req=>{
    const context=wireText(req);
    assert.ok(context.includes(answer) && context.includes(fixture.nextStep) && context.includes(problem.pageId));
    return say('上次你先求了合计。我们继续用合计值和观测次数表示平均值。');
  }]);
  report.resume={workspaceId:report.workspaceId,teacherId,pageId:problem.pageId,
    originalMessageId:existing.id,submissionId:existing.submission.id,runId:continuation.run.id,...originalTeacher};
  checked('重开应用后用新浏览器上下文续学，同一空间、原题、圈画和下一步进入模型协议请求');
  if(report.learningLoop) {
    const {variantId,variantRevision,taskId,sequence,rejectedShare}=report.learningLoop;
    const reopenedRecords=await courseRecords(courseId);
    const reopenedOriginal=reopenedRecords.find(item=>item.id===savedRecord.id);
    assert.equal(reopenedOriginal.revision,savedRecord.revision);
    assert.equal(reopenedRecords.find(item=>item.id===variantId).revision,variantRevision);
    for(const item of sequence.records){
      const reopened=reopenedRecords.find(record=>record.id===item.recordId);
      assert.equal(reopened.revision,item.revision);
      assert.equal(reopened.exercise.id,sequence.exerciseId);
    }
    assert.equal((await get(statePath)).plan.items.find(item=>item.id===taskId).learningBasis.recordId,variantId);
    await page.goto(origin+'/#records/'+encodeURIComponent(courseId)+'/'+encodeURIComponent(variantId));
    await page.locator('[data-record-id="'+variantId+'"]').getByRole('link',{name:'查看变式的原题记录'}).click();
    await page.waitForURL('**/#records/'+encodeURIComponent(courseId)+'/'+encodeURIComponent(savedRecord.id));
    await page.locator('[data-record-id="'+savedRecord.id+'"] [data-record-message="'+existing.id+'"]').waitFor();
    report.learningLoop.rejectedShareAfterRestart=await checkRejectedShare(courseId,reopenedOriginal,rejectedShare);
    const retried=await get('/api/runs/'+report.retry.runId);
    assert.equal(retried.retryOf,report.retry.failedRunId);
    assert.equal(retried.submission.id,report.retry.submissionId);
  }
  assert.equal(wireError,undefined);
  report.ok=true;
} catch(error) {
  report.error=error.code || error.name;
  throw error;
} finally {
  try {
    await browser?.close();
    await stop();
  } catch(error) {
    report.ok=false;
    report.error=error.code || error.name;
    throw error;
  } finally {
    globalThis.fetch=nativeFetch;
    if(provider){
      provider.closeAllConnections();
      await new Promise(resolve=>provider.close(resolve));
    }
    report.finishedAt=new Date().toISOString();
    report.durationMs=Date.now()-started;
    report.exitCode=report.ok?0:1;
    await fs.writeFile(path.join(output,'summary.json'),JSON.stringify(report,null,2)+'\n');
    console.log(path.join(output,'summary.json'));
  }
}
