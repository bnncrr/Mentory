import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {createApp} from '../server/app.mjs';
import {configuration, ROOT, safeError} from '../server/config.mjs';
import {atomicWrite} from '../server/store.mjs';
import {advisorOpening, rebuiltLessons, microOracle, probabilityOracle} from '../docs/examples/showcase/rebuilt-lessons.mjs';
import {openCourseTeacher} from '../tests/fixtures/course-space.mjs';

const {values}=parseArgs({options:{workspace:{type:'string'},'key-file':{type:'string'},course:{type:'string',default:'all'},effort:{type:'string',default:'high'}}});
assert.ok(values.workspace,'用 --workspace 指定已校验的独立展示空间。');
const courses=['advisor',...Object.keys(rebuiltLessons)];
assert.ok(values.course==='all'||courses.includes(values.course),'--course 使用 all、advisor、ode、micro、probability 或 accounting。');
assert.ok(['low','high','max'].includes(values.effort),'--effort 使用 low、high 或 max。');
const keyInput=values['key-file']||process.env.MENTORY_API_KEY_FILE;
assert.ok(keyInput,'请用 --key-file 或 MENTORY_API_KEY_FILE 指定已有凭据文件。');
const keyFile=await fs.realpath(path.resolve(keyInput));
assert.ok((await fs.stat(keyFile)).isFile(),'需要本机的凭据文件。');
const dataDir=await fs.realpath(path.resolve(values.workspace));
const formalDir=await fs.realpath(configuration().dataDir).catch(error=>{
  if(error.code!=='ENOENT')throw error;
  return configuration().dataDir;
});
assert.notEqual(dataDir,formalDir,'请在已准备的独立展示空间试教。');
const readJson=async file=>JSON.parse(await fs.readFile(file,'utf8'));
const seed=await readJson(path.join(dataDir,'teaching-showcase-preparation.json'));
const saved=await readJson(path.join(dataDir,'state.json'));
assert.equal(seed.kind,'teaching-showcase');
assert.equal(seed.dataDir,dataDir);
assert.equal(saved.workspaceKind,'teaching-showcase');
assert.equal(saved.workspaceId,seed.workspaceId);
assert.ok(seed.courses.every(course=>saved.courses.some(found=>found.id===course.courseId&&found.teacherId===course.teacherId)));
const originalRuns=Object.values(saved.runs);
assert.ok(originalRuns.every(run=>run.origin==='showcase-trial'),'该空间已有日常会话记录，请选择原始展示副本。');
assert.ok(!saved.config.secretRef&&!saved.config.modelConnections?.some(profile=>profile.secretRef),'候选应通过外部文件读取现有凭据。');

const evidencePath=path.join(dataDir,'teaching-showcase-evidence.json');
const evidence=await readJson(evidencePath).catch(error=>{
  if(error.code!=='ENOENT')throw error;
  return {workspaceId:seed.workspaceId,source:'脚本学生通过日常界面提交，教师由真实模型回复',courses:{}};
});
assert.equal(evidence.workspaceId,seed.workspaceId);
const captureDir=path.join(dataDir,'teaching-showcase-evidence');
await fs.mkdir(captureDir,{recursive:true,mode:0o700});
let writeQueue=Promise.resolve();
const saveEvidence=()=>writeQueue=writeQueue.then(()=>atomicWrite(evidencePath,JSON.stringify(evidence,null,2)+'\n'));
const lessonReport=key=>evidence.courses[key]??={turns:{},checks:{}};

process.env.PLAYWRIGHT_BROWSERS_PATH??=path.join(ROOT,'.tools/browsers');
// The rehearsal must use the chosen file even if the shell has a key set.
delete process.env.MENTORY_API_KEY;
delete process.env.MINDALONG_API_KEY;
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const app=await createApp({dataDir,mock:false,showcaseTrial:true,port:0,previousPort:0,draftRecoveryOnDemand:false,
  activationToken:undefined,openMaic:undefined,keyFile,baseUrl:'https://api.deepseek.com',model:'deepseek-flash',timeoutMs:480_000});
const store=app.store;
let browser,base;
const terminal=new Set(['complete','error','cancelled','interrupted']);
const input=page=>page.locator('#message-input:enabled');
const marked=(value,pattern)=>pattern.test(value.normalize('NFKC'));
const blockMarkup=block=>block.markdown??block.html??'';
const visibleMath=work=>work.normalize('NFKC').replace(/[−–]/g,'-').replace(/\\(?:left|right|quad|,|!)/g,'').replace(/\s/g,'');

async function settle(runId) {
  const end=Date.now()+500_000;
  while(Date.now()<end){
    const run=store.getRun(runId);
    if(run&&terminal.has(run.status))return run;
    await delay(350);
  }
  throw Error('课堂轮次等待超时，可按原消息恢复。');
}

async function send(page,key,teacherId,label,text,attachment) {
  const log=lessonReport(key);
  const previous=store.getMessages(teacherId).find(message=>message.role==='user'&&message.source?.kind==='showcase-student'&&message.text===text);
  const stage=log.turns[label]??={attempts:[]};
  assert.ok(previous||!stage.userMessageId,'候选中的历史消息与证据报告不一致。');
  let runId=previous&&Object.values(store.getSnapshot().runs).findLast(run=>run.userMessageId===previous.id)?.id;
  let starting=Date.now();
  if(!runId){
    await input(page).waitFor({timeout:20_000});
    if(attachment){
      const filename=attachment.title+'.md';
      await page.locator('#file-input').setInputFiles({name:filename,mimeType:'text/markdown',
        buffer:Buffer.from('# '+attachment.title+'\n\n'+attachment.statement+'\n')});
      await page.getByRole('button',{name:'移除附件 '+filename}).waitFor();
    }
    await input(page).fill(text);
    const [response]=await Promise.all([
      page.waitForResponse(resp=>resp.url()===base+'/api/messages'&&resp.request().method()==='POST',{timeout:60_000}),
      page.getByRole('button',{name:'发送消息'}).click(),
    ]);
    const accepted=await response.json();
    assert.ok(response.ok()&&accepted.runId,accepted.error||'未收到课堂提交回执。');
    runId=accepted.runId;
  }
  stage.runId=runId;
  await saveEvidence();
  let run=await settle(runId);
  if(run.status!=='complete'){
    if(!stage.attempts.some(attempt=>attempt.id===run.id))stage.attempts.push({id:run.id,status:run.status,error:run.error&&safeError(run.error)});
    const retry=page.locator('[data-retry="'+run.id+'"]').first();
    await retry.waitFor({timeout:10_000});
    const [response]=await Promise.all([page.waitForResponse(resp=>resp.url()===base+'/api/runs/'+encodeURIComponent(run.id)+'/retry',{timeout:60_000}),retry.click()]);
    const accepted=await response.json();
    assert.ok(response.ok()&&accepted.runId,accepted.error||'无法恢复原轮次。');
    stage.runId=accepted.runId;
    await saveEvidence();
    starting=Date.now();
    run=await settle(accepted.runId);
  }
  const answer=store.getMessage(teacherId,run.assistantMessageId);
  assert.equal(run.origin,'showcase-trial');
  const user=store.getMessage(teacherId,run.userMessageId);
  assert.equal(user.source?.kind,'showcase-student');
  assert.equal(user.text,text);
  const tools=(run.evidence??[]).filter(event=>event.type==='tool'&&event.status==='completed').map(event=>event.name);
  Object.assign(stage,{status:run.status,runId:run.id,userMessageId:user.id,answerId:answer?.id,
    durationMs:run.finishedAt&&run.startedAt?Date.parse(run.finishedAt)-Date.parse(run.startedAt):Date.now()-starting,tools,
    error:run.error&&safeError(run.error)});
  await saveEvidence();
  assert.equal(run.status,'complete',run.error||'轮次未完成。');
  assert.ok(answer?.text,'老师未发表正式回复。');
  assert.equal(answer.source?.kind,'model-trial');
  await input(page).waitFor({timeout:20_000});
  const studentHeader=page.locator('[data-message-id="'+user.id+'"] .message-top');
  assert.equal(await studentHeader.locator(':scope > span').nth(1).innerText(),'我');
  const teacherHeader=page.locator('[data-message-id="'+answer.id+'"] .message-top');
  assert.match(await teacherHeader.locator('.message-model').innerText(),/DeepSeek Flash/);
  assert.doesNotMatch(await teacherHeader.innerText(),/模型实测|示范对话/);
  console.log(key, label, Math.round(stage.durationMs/1000)+'秒',tools.join('、'));
  return {run,answer,tools};
}

function boardFor(teacherId) {
  return store.getBoard(teacherId);
}

function worked(teacherId,run) {
  const board=boardFor(teacherId);
  const written=store.getLessonBoardWrites(teacherId,run.id);
  const sheet=board.pages.find(page=>page.blocks.some(block=>block.boardRole==='work'&&
    written.some(ref=>ref.pageId===page.id&&ref.blockId===block.id)));
  assert.ok(sheet?.blocks.some(block=>block.boardRole==='statement'),'缺少包含题面与书面作答的同一题页。');
  return sheet;
}

async function capture(page,key,label) {
  const filename=key+'-'+label+'.png';
  await page.screenshot({path:path.join(captureDir,filename)});
  return filename;
}

async function odeLesson(page,key,teacherId,lesson) {
  const opening=await send(page,key,teacherId,'open',lesson.open,lesson);
  const guided=store.getLessonBoardWrites(teacherId,opening.run.id).find(ref=>boardFor(teacherId).pages.find(sheet=>sheet.id===ref.pageId)?.blocks.some(block=>block.id===ref.blockId&&block.boardRole==='statement'));
  assert.ok(guided&&opening.tools.includes('board_problem'),'引导阶段未实际写入完整题面。');
  assert.ok(!opening.tools.includes('board_solve'),'引导阶段提前写了全解。');
  const {pageId,blockId}=guided;
  const log=lessonReport(key);
  if(!log.turns.follow){
    const target=page.locator('#board-surface [data-block-id="'+blockId+'"] .katex').filter({hasText:/y.*3.*4/}).first();
    await target.scrollIntoViewIfNeeded();
    const box=await target.boundingBox();
    assert.ok(box);
    const x=box.x+box.width*.15,y=box.y+box.height/2;
    await page.locator('[data-tool=arrow]').click();
    await page.mouse.move(x-18,y-18);await page.mouse.down();await page.mouse.move(x,y,{steps:6});await page.mouse.up();
    log.checks.hintScreen=await capture(page,key,'hint');
  }
  const follow=await send(page,key,teacherId,'follow',lesson.follow);
  const savedPage=follow.run.submission?.board.pages.find(sheet=>sheet.id===pageId);
  assert.ok(savedPage?.ink.some(mark=>mark.anchor?.targets?.some(target=>target.blockId===blockId)),'学生在浏览器画出的箭头未在原提交指向题块。');
  assert.ok(!savedPage.blocks.some(block=>block.boardRole==='work'),'发出请求前已经出现整份解答。');
  const sheet=worked(teacherId,follow.run);
  assert.equal(sheet.id,pageId,'切换到完整讲解时重复开了题页。');
  assert.equal(sheet.blocks.filter(block=>block.boardRole==='statement').length,1);
  const work=visibleMath(sheet.blocks.filter(block=>block.boardRole==='work').map(blockMarkup).join(''));
  assert.ok(marked(work,/(?:ln|log)x/)&&/\^\{?3\}?/.test(work)&&/6/.test(work),'书面解缺少参考解的三次对数项。');
  log.checks.fullScreen=await capture(page,key,'full');
  const close=await send(page,key,teacherId,'close',lesson.close);
  assert.ok(marked(close.answer.text,/t[²2]|t\^\{?2\}?|ln.*(?:平方|\^2)/),'变式回复未回到把 u 求二阶导的核对。');
  log.checks.frozenInk=savedPage.ink.map(mark=>mark.id);
  log.checks.sameProblemPage=pageId;
}

const numberPattern=/-?\s*\d+(?:,\d{3})*(?:\.\d+)?/g;
function containsNumber(text,expected,tolerance=.11){
  const numbers=text.normalize('NFKC').replace(/[−–—]/g,'-').match(numberPattern)??[];
  return numbers.some(token=>Math.abs(Number(token.replace(/[\s,]/g,''))-expected)<=tolerance);
}

async function inspectMicroCard(page,teacherId,run) {
  const board=boardFor(teacherId);
  const target=run.widgetTargets?.at(-1);
  const sheet=board.pages.find(p=>p.id===target?.pageId);
  const widget=sheet?.blocks.find(block=>block.id===target.blockId&&block.widget);
  assert.ok(widget,'没有可核对的交互卡。');
  const card=page.frameLocator('#board-panel [data-block-id="'+widget.id+'"] iframe.widget-frame');
  const slider=card.locator('input[type=range][min="1"][max="3"]').first();
  await slider.waitFor({timeout:20_000});
  const step=Number(await slider.getAttribute('step'));
  assert.equal(step,.5,'图中横轴价格每格应相差 0.5。');
  const checkpoints=[];
  let labels;
  await slider.press('Home');
  for(const price of [1,2,2.5]){
    const moves=Math.round((price-Number(await slider.inputValue()))/step);
    assert.ok(moves>=0&&moves<=4,'价格滑块位置不在预期区间。');
    for(let i=0;i<moves;i++)await slider.press('ArrowRight');
    assert.equal(Number(await slider.inputValue()),price);
    const expected=microOracle(price);
    const visible=await card.locator('body').innerText();
    assert.match(visible,/替代/);assert.match(visible,/收入/);
    labels=visible;
    for(const value of [expected.substitution,expected.income,expected.total]){
      assert.ok(containsNumber(visible,value),'交互卡在价格 '+price+' 时缺少参考读数 '+value+'。');
    }
    checkpoints.push(expected);
  }
  return {sheet,widget,checkpoints,labels};
}

async function microLesson(page,key,teacherId,lesson) {
  const opening=await send(page,key,teacherId,'open',lesson.open,lesson);
  let checked;
  if(!lessonReport(key).turns.follow)checked=await inspectMicroCard(page,teacherId,opening.run);
  const follow=await send(page,key,teacherId,'follow',lesson.follow);
  checked??=await inspectMicroCard(page,teacherId,opening.run);
  const {sheet,widget,checkpoints,labels}=checked;
  assert.match(labels,/替代效应\s*[：:]?\s*B\s*[−-]\s*A/);
  const frozen=follow.run.submission?.board.pages.find(p=>p.id===sheet.id)?.blocks.find(block=>block.id===widget.id)?.widget.state?.observation;
  assert.ok(frozen&&Object.values(frozen.controls).some(value=>Number(value)===2.5),'原提交未冻结实操的 2.5。');
  const expected=checkpoints.at(-1);
  for(const value of [expected.price,expected.substitution,expected.income]){
    assert.ok(containsNumber(follow.answer.text,value),'老师回复与冻结控件的 '+value+' 不一致。');
  }
  const log=lessonReport(key);
  log.checks={...log.checks,checkpoints,frozenControls:frozen.controls,frozenReadouts:frozen.readouts,
    cardScreen:await capture(page,key,'card')};
  const article=page.locator('[data-message-id="'+follow.run.userMessageId+'"]');
  await article.getByRole('button',{name:'查看当时的板书'}).click();
  const history=page.getByRole('dialog',{name:'当时的板书'});
  await history.locator('.widget-loading[hidden]').waitFor({state:'attached'});
  const historical=history.frameLocator('[data-block-id="'+widget.id+'"] iframe.widget-frame')
    .locator('input[type=range][min="1"][max="3"]').first();
  assert.equal(Number(await historical.inputValue()),2.5);
  log.checks.historyScreen=await capture(page,key,'history');
  await history.getByRole('button',{name:'关闭历史板书'}).click();
}

function containsFraction(text,n,d){
  const value=visibleMath(text);
  const percentages=Array.from(value.matchAll(/(\d+(?:\.\d+)?)\\?%/g),match=>Number(match[1])/100);
  const fraction=new RegExp('(?:\\b'+n+'/'+d+'\\b|\\\\(?:d|t)?frac(?:\\{'+n+'\\}|'+n+')(?:\\{'+d+'\\}|'+d+')(?!\\d))');
  return fraction.test(value)||containsNumber(text,n/d,.011)||percentages.some(percent=>Math.abs(percent-n/d)<.002);
}

async function documentLesson(page,key,teacherId,lesson) {
  const opening=await send(page,key,teacherId,'open',lesson.open,lesson);
  const sheet=worked(teacherId,opening.run);
  const work=sheet.blocks.map(blockMarkup).join('\n');
  const log=lessonReport(key);
  log.checks.boardScreen=await capture(page,key,'worked');
  let follow=await send(page,key,teacherId,'follow',lesson.follow);
  if(key==='probability'){
    const confusing=follow.answer.text.match(/(?:旧|原)分母[^。\n]*10[^。\n]*/g)??[];
    if(confusing.some(line=>containsFraction(line,3,5)))follow=await send(page,key,teacherId,'verify',lesson.verify);
    const checks=[probabilityOracle(.5),probabilityOracle(1/3)];
    assert.ok(Math.abs(checks[0].selectedA-3/5)<1e-9&&Math.abs(checks[0].doubleRed-1/5)<1e-9);
    assert.ok(Math.abs(checks[1].selectedA-3/7)<1e-9&&Math.abs(checks[1].doubleRed-1/7)<1e-9);
    assert.ok(containsFraction(work,3,5)&&containsFraction(work,1,5),'原题板书未得到两项条件概率。');
    assert.ok(containsFraction(follow.answer.text,3,7)&&containsFraction(follow.answer.text,1,7),'先验变化后的口述未得出两项条件概率。');
    log.checks.oracle=checks;
  }else{
    const expected={profit:12000-5000,cashMarch:3000,dueMarch:12000-3000,dueApril:12000-3000-8000};
    assert.ok([expected.profit,expected.cashMarch,expected.dueMarch].every(value=>containsNumber(work,value)),'板书未对齐 3 月利润、收款和期末应收。');
    assert.ok(containsNumber(follow.answer.text,expected.dueApril)&&containsNumber(follow.answer.text,8000),'实际回款变式未对齐期末应收。');
    log.checks.oracle=expected;
  }
}

async function runCourse(key) {
  const log=lessonReport(key);
  log.status='running';
  delete log.failure;
  const lesson=rebuiltLessons[key];
  const course=lesson&&seed.courses.find(item=>item.name===lesson.name);
  const teacherId=lesson?course?.teacherId:'advisor';
  assert.ok(teacherId,key+' 的试教老师不在准备清单中。');
  const page=await browser.newPage({viewport:{width:1440,height:940}});
  page.setDefaultTimeout(15_000);
  const errors=[];
  page.on('pageerror',error=>errors.push(safeError(error)));
  try {
    await page.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
    if(!Object.keys(log.turns).length){
      const url=base+'/api/teachers/'+encodeURIComponent(teacherId)+'/model';
      const {connectionId,modelRevision}=await (await fetch(url)).json();
      const response=await fetch(url,{method:'PATCH',headers:{'content-type':'application/json'},
        body:JSON.stringify({connectionId,modelRevision,model:'deepseek-flash',effort:values.effort})});
      assert.ok(response.ok,'试教模型档位未保存。');
    }
    await page.goto(base+'/#chat/advisor');
    if(course)await openCourseTeacher(page,{id:course.courseId,teacherId});
    if(key==='advisor'){
      await send(page,key,teacherId,'open',advisorOpening);
      assert.ok(store.getPlan().items.length,'班主任未实际保存学习安排。');
      log.checks.advisorScreen=await capture(page,key,'plan');
    }else if(key==='ode')await odeLesson(page,key,teacherId,lesson);
    else if(key==='micro')await microLesson(page,key,teacherId,lesson);
    else await documentLesson(page,key,teacherId,lesson);
    assert.deepEqual(errors,[]);
    log.status='passed';
    delete log.failure;
    delete log.checks.failureScreen;
  }catch(error){
    log.status='failed';
    log.failure=safeError(error);
    log.checks.failureScreen=await capture(page,key,'failure').catch(()=>undefined);
    console.error(key,log.failure);
    throw error;
  }finally{
    await saveEvidence();
    await page.close();
  }
}

try {
  assert.ok(app.config.configured,'指定的模型凭据无法加载。');
  base=await app.listen();
  browser=await chromium.launch();
  const chosen=values.course==='all'?courses:[values.course];
  if(chosen.includes('advisor'))await runCourse('advisor').catch(()=>{process.exitCode=1;});
  const results=await Promise.allSettled(chosen.filter(key=>key!=='advisor').map(runCourse));
  if(results.some(result=>result.status==='rejected'))process.exitCode=1;
}finally{
  evidence.updatedAt=new Date().toISOString();
  await saveEvidence();
  console.log('试教回执',evidencePath);
  try{await browser?.close();}finally{await app.close();}
}
