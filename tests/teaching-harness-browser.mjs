import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rename,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

const results=path.resolve('test-results');
await mkdir(results,{recursive:true});
const output=await mkdtemp(path.join(results,'teaching-harness-round1-'));
const dataDir=path.join(output,'data'),keyFile=path.join(output,'fixture-key');
await writeFile(keyFile,'loopback-only',{mode:0o600});
process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');

const steps=[],checks=[],requests=[],reviewPackets=[],browserErrors=[];
let wireError,app,browser,page,base;
const text=text=>({text});
const tool=(tool,input)=>({tool,input});
const review=(verdict,location,claim,basis,extra={})=>tool('structured_output',{verdict,location,claim,basis,...extra});
const includes=(body,re)=>assert.match(JSON.stringify(body.messages),re);
const report={checks:[]};
const wire=createServer(async(req,res)=>{
  if(!req.url.endsWith('/messages'))return res.end(JSON.stringify({data:[{id:'deepseek-flash'}]}));
  try{
    const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const system=JSON.stringify(body.system),tail=JSON.stringify(body.messages.at(-1));
    if(system.includes('You are the context steward'))return respond(res,text(JSON.stringify({action:'compact',reason:'继续同题'})));
    if(tail.includes('You are now writing a checkpoint'))return respond(res,text('按原题和当前板书继续。'));
    if(tail.includes('You are now writing a handoff note'))
      return respond(res,text(['Goals','Constraints and preferences','Progress','Decisions','Facts to keep','Open threads','Next step','Where to look']
        .map(part=>'## '+part+'\n以最新的学生问题和板书继续。').join('\n')));
    if(!body.tools?.length)return respond(res,text('继续。'));
    const reviewer=system.includes('独立的课堂事实核对员');
    const packet=reviewer?JSON.parse(body.messages[0].content.find(b=>b.type==='text').text):undefined;
    (reviewer?reviewPackets:requests).push(reviewer?packet:body);
    const next=(reviewer?checks:steps).shift();
    assert.ok(next,'出现额外的'+(reviewer?'核对':'主讲')+'请求');
    respond(res,typeof next==='function'?await next(body,packet):next);
  }catch(error){wireError??=error;if(!res.destroyed)res.writeHead(500).end();}
});
const listen=async(port=0,timeoutMs=25000)=>{
  app=await createApp({port,previousPort:0,mock:false,dataDir,keyFile,model:'deepseek-flash',timeoutMs,
    baseUrl:'http://127.0.0.1:'+wire.address().port});
  return app.listen();
};
const post=route=>page.waitForResponse(response=>response.url()===base+route && response.request().method()==='POST');
const composer=()=>page.getByLabel('给老师发消息');
const article=id=>page.locator('[data-message-id="'+id+'"]');
const board=()=>page.locator('#board-surface');
// Opening/submitting can refresh a mark's observation timestamp. Compare
// the saved student marks and authored content independently of that metadata.
const boardContent=({currentPageId,pages})=>({currentPageId,pages:pages.map(({ink,notes,...paper})=>({
  ...paper,ink:ink.map(({anchor,...stroke})=>stroke),notes:notes.map(({anchor,...note})=>note),
}))});
const screenshot=name=>page.screenshot({path:path.join(output,name+'.png'),animations:'disabled'});
async function finish(response,status='complete',expected){
  const sent=await response.json();
  assert.ok(response.ok(),sent.error);
  let run;
  for(let i=0;i<800;i++){
    if(wireError)throw wireError;
    run=app.store.getRun(sent.runId);
    if(run && !['capturing','queued','running'].includes(run.status))break;
    await delay(30);
  }
  assert.equal(run?.status,status,run?.error);
  if(expected)await article(run.assistantMessageId).getByText(expected,{exact:true}).waitFor();
  await page.locator('#message-input:enabled').waitFor();
  return run;
}
async function submit(question){
  await composer().fill(question);
  const response=post('/api/messages');
  await page.getByRole('button',{name:'发送消息',exact:true}).click();
  return response;
}
const openTeacher=async teacher=>{
  await page.goto(base+'/#chat/'+teacher.id);
  await page.locator('#message-input:enabled').waitFor();
};

try{
  await new Promise(resolve=>wire.listen(0,'127.0.0.1',resolve));
  base=await listen();
  const {teacher,course}=await app.store.createCourse({name:'会计 · 原题回放'});
  const second=await app.store.addCourseTeacher(course.id,{name:'同课核对老师'});
  const original='3 月完成并验收，确认收入 9,000 元，成本 2,000 元。4 月收回款项 8,000 元，剩余 1,000 元，未计提坏账。计算各月利润、本月收款和期末应收。';
  const changed='如果 4 月只收到 8000，月底仍欠 1000，也没有计提坏账，我写借银行存款 8000、贷应收账款 8000。三月和四月利润变吗？';
  const main='你的收款分录正确。三月验收确认利润 7000 元，四月收款只改变资产，这笔业务四月利润影响为 0 元。四月到账 8000 元，期末仍有应收 1000 元。';
  const source=await app.store.uploadMaterial({courseId:course.id,name:'跨月练习.txt',data:Buffer.from(original).toString('base64')});
  await app.store.updatePlan({items:[{title:'下次练习请先让学生自己试',courseId:course.id}]},{mergeItems:true});
  browser=await chromium.launch();
  page=await browser.newPage({viewport:{width:1440,height:940}});
  page.on('pageerror',error=>browserErrors.push(error.message));
  await openTeacher(teacher);
  const modelChange=page.waitForResponse(response=>response.request().method()==='PATCH'&&response.url().endsWith('/teachers/'+encodeURIComponent(teacher.id)+'/model'));
  await page.locator('#composer-model-button').click();
  await page.getByRole('dialog',{name:'对话模型'}).locator('input[value="high"] + span').click();
  assert.ok((await modelChange).ok());
  await page.keyboard.press('Escape');

  steps.push(tool('read_course_material',{fileId:source.id}),body=>{
    includes(body,/3 月完成并验收/);
    return text(main);
  });
  const short=await finish(await submit(changed),'complete',main);
  assert.equal(short.reviewOutcome,'native');
  assert.equal(short.modelSelection.effort,'high');
  assert.ok(requests.every(request=>request.output_config?.effort==='high'));
  assert.equal(reviewPackets.length,0);
  assert.equal(app.store.getBoard(teacher.id).pages[0].blocks.length,0);
  await screenshot('accounting-short');
  report.checks.push('会计原情形：读材料、验算，直接回答 7000／0／8000／1000');

  const counter='若四月另计提坏账准备 300 元，四月仍只到账 8000 元，但这项信用减值损失使四月利润减少 300 元。三月利润仍是 7000 元，应收账款余额 1000 元，扣除准备后的净额是 700 元。';
  steps.push(text(counter));
  await finish(await submit('如果剩余那 1000 仍欠着，但四月确实计提了 300 元坏账准备呢？'),'complete',counter);
  assert.equal(reviewPackets.length,0);
  report.checks.push('实际计提 300 元的反例：分清利润、回款、应收余额和净额');

  const hint='收款那天只会动哪两个资产账户？先写这一条分录。';
  steps.push(tool('board_problem',{statement:original}),text(hint));
  checks.push(review('pass','题干与提示','只留当次一个步骤','题干保留全部条件，提示未揭示利润和应收结论'));
  await finish(await submit('先把原题完整放到右边，让我自己写分录。只提示一步。'),'complete',hint);
  await board().getByText(original,{exact:true}).waitFor();
  assert.doesNotMatch(await board().innerText(),/7000|信用减值损失/);
  const pageId=app.store.getBoard(teacher.id).currentPageId;
  const attempt='借银行存款 8000、贷应收账款 8000';
  const work='三月验收，确认收入 9000 元、成本 2000 元，利润为 9000 − 2000 = 7000 元。\n\n四月借银行存款 8000 元，贷应收账款 8000 元，利润影响为 0 元。期末应收 9000 − 8000 = 1000 元。';
  const fullIntro='到账日的分录写对了。完整题干和逐步解答在右边。';
  steps.push(tool('board_solve',{pageId,statement:original,work}),tool('record_learning',{attempt,summary:'学生写出收款分录。'}),text(fullIntro));
  checks.push((_body,packet)=>{
    assert.match(packet.studentLearningRecord,/借银行存款 8000/);
    assert.equal(app.store.getLearningRecords(course.id).length,0);
    assert.ok(packet.teacherWrittenBlocks.some(b=>b.pageId===pageId&&b.excerpt.includes('7000')));
    return review('pass','原题页和收款原答','完整解可复做，原答仅证明收款分录',work);
  });
  await finish(await submit('我写的是'+attempt+'。现在想看完整解，右边写出每期推导。'),'complete',fullIntro);
  await board().getByText(/利润为 9000/).waitFor();
  const accepted=app.store.getBoard(teacher.id);
  const solution=accepted.pages.find(p=>p.id===pageId).blocks.find(b=>b.boardRole==='work');
  const records=app.store.getLearningRecords(course.id);
  assert.equal(records[0].attempt,attempt);
  await screenshot('accounting-full');
  report.checks.push('只留一步以后，同一题页补全推导，实际原答随通过轮次入库');

  const reading='收款只是把已有的债权变成现金，所以应收减少的同时银行存款增加。';
  const target=await board().getByText(/四月借银行存款 8000 元/).boundingBox();
  assert.ok(target);
  await page.locator('[data-tool="pen"]').click();
  const x=target.x+target.width*.38,y=target.y+target.height/2;
  for(let i=0;i<=32;i++){
    const angle=2*Math.PI*i/32;
    await page.mouse.move(x+(target.width*.3)*Math.cos(angle),y+(target.height/2+5)*Math.sin(angle));
    if(i===0)await page.mouse.down();
  }
  await page.mouse.up();
  steps.push(body=>{
    includes(body,/我圈的这一行/);
    const submission=app.store.getMessages(teacher.id).findLast(message=>message.role==='user').submission;
    const mark=submission.board.pages.find(p=>p.id===pageId).ink.at(-1);
    assert.ok(mark?.id);
    return tool('board_read',{source:'submission',pageId,focusMarkId:mark.id});
  },body=>{
    includes(body,/按原提交的题页内容和笔迹重绘的局部/);
    return text(reading);
  });
  await finish(await submit('我圈的这一行，为什么一个增另一个减？'),'complete',reading);
  assert.equal(reviewPackets.length,2);
  report.checks.push('从真实圈画及局部重绘接续短问，直接讲原理');

  const faulty='期末应收 0 元（待审错误）';
  const local=review('conflict',pageId+'/'+solution.id,'期末应收 0 元','原应收 9000 元，本次只收到 8000 元。',{supportedReply:main});
  steps.push(tool('board_write',{pageId,blockId:solution.id,markdown:faulty}),
    tool('record_learning',{summary:'将待审数字误记为课堂结论。'}),text(main+'另按板书的数字处理。'),text(main+'其余按新板。'));
  checks.push(local,local,(_body,packet)=>{
    assert.equal(packet.draft,main);
    assert.ok(!Object.hasOwn(packet,'teacherWrittenBlocks') && !Object.hasOwn(packet,'studentLearningRecord'));
    return review('pass','聊天核心结论','收款分录与被验收期间的利润相符','验收月 9000−2000，收款月只转资产');
  });
  const partial=await finish(await submit(changed+' 把右边这一行也检查一下。'),'needs_review',main);
  assert.equal(partial.reviewOutcome,'partial');
  await article(partial.userMessageId).getByRole('button',{name:'继续这次辅导'}).waitFor();
  assert.deepEqual(app.store.getBoard(teacher.id),partial.submission.board);
  assert.deepEqual(app.store.getLearningRecords(course.id),records);
  assert.doesNotMatch(await readFile(path.join(course.workDir,'LEARNING.md'),'utf8'),/将待审数字/);
  await screenshot('accounting-trusted-partial');
  report.checks.push('同块错稿被隔离，独立复核的正确短答可见，原提问可继续');

  // Make an imported old-style placeholder in this synthetic space.
  const {imageSha256:originalDigest,...oldSubmission}=structuredClone(partial.submission);
  assert.match(originalDigest,/^[a-f0-9]{64}$/);
  const withInk=structuredClone(oldSubmission);
  oldSubmission.board.pages.find(page=>page.id===oldSubmission.pageId).ink=[];
  const legacyMessage=app.store.getMessage(teacher.id,partial.userMessageId);
  await app.store.updateRun(partial.id,{status:'complete',submission:oldSubmission,reviewOutcome:undefined,evidence:[
    {type:'status',status:'lesson_review',phase:'unresolved'},
  ]});
  await app.store.updateMessage(teacher.id,partial.userMessageId,{submission:oldSubmission});
  await app.store.updateMessage(teacher.id,partial.assistantMessageId,{text:'旧版待核对占位',status:'complete'});
  const later='这是后续私聊，记号只在这间私聊可见。';
  steps.push(text('我会从这次原题继续。'));
  await finish(await submit(later),'complete','我会从这次原题继续。');
  const port=app.config.port;
  await app.close();app=undefined;
  assert.equal(await listen(port),base);
  await openTeacher(second);
  assert.equal(await board().getByText(/利润为 9000/).count(),0);
  assert.deepEqual(app.store.getLearningRecords(course.id),records);
  await openTeacher(teacher);
  assert.equal(await page.getByText('旧版待核对占位',{exact:true}).count(),0);
  await board().getByText(/利润为 9000/).waitFor();
  const beforeContinuation=app.store.getBoard(teacher.id);
  const laterSession=app.store.getTeacher(teacher.id).upstreamSessionId;
  const recoveryRoute='/api/runs/'+partial.id+'/retry';
  const preview=()=>fetch(base+recoveryRoute).then(r=>r.json());
  const sidecar=path.join(dataDir,'submissions',partial.id+'.json');
  const savedCapture=JSON.parse(await readFile(sidecar,'utf8'));
  assert.equal((await preview()).scope.screenshot,true);
  await writeFile(sidecar,JSON.stringify({...savedCapture,imageSha256:'0'.repeat(64)}));
  assert.match((await preview()).blocked,/板书截图.*已变更/);
  delete savedCapture.imageSha256;
  await writeFile(sidecar,JSON.stringify(savedCapture));
  const checkExcludedEvidence=async (fields,expected)=>{
    await app.store.updateMessage(teacher.id,partial.userMessageId,fields);
    assert.match((await preview()).blocked,expected);
    await app.store.updateMessage(teacher.id,partial.userMessageId,{attachments:legacyMessage.attachments,references:legacyMessage.references});
  };
  await checkExcludedEvidence({attachments:[{name:'独立原附件.png',mime:'image/png'}]},/原附件.*校验/);
  await checkExcludedEvidence({references:[{name:'显式框选',kind:'image',region:{x:0,y:0,width:1,height:1},
    imagePath:oldSubmission.imagePath,imageMime:'image/png'}]},/原资料引用.*校验/);
  const saveLegacySubmission=async submission=>{
    await app.store.updateMessage(teacher.id,partial.userMessageId,{submission});
    await app.store.updateRun(partial.id,{submission});
  };
  await rename(sidecar,sidecar+'.saved');
  try {
    await saveLegacySubmission({...oldSubmission,board:undefined});
    assert.match((await preview()).blocked,/板书截图.*校验/);
  } finally {await rename(sidecar+'.saved',sidecar);}
  await saveLegacySubmission(withInk);
  assert.match((await preview()).blocked,/板书截图.*校验/);
  const withChangedDigest={...oldSubmission,imageSha256:'0'.repeat(64)};
  await saveLegacySubmission(withChangedDigest);
  assert.match((await preview()).blocked,/板书截图.*已变更/);
  await saveLegacySubmission(oldSubmission);
  await article(partial.userMessageId).getByRole('button',{name:'继续这次辅导'}).click();
  const dialog=page.getByRole('dialog',{name:'独立续答原问题'});
  await dialog.getByText(/发给该连接的内容包括学生的原问题、提交时冻结的板书内容/).waitFor();
  await dialog.getByText(/旧板书截图缺少原件校验记录/).waitFor();
  assert.doesNotMatch(await dialog.innerText(),/、提交时的板书截图/);
  const pending=post(recoveryRoute);
  steps.push(body=>{
    includes(body,/把右边这一行也检查一下/);
    assert.match(JSON.stringify(body.system),/原提交时的冻结板书摘要/);
    assert.match(JSON.stringify(body.system),/9000/);
    assert.equal(body.messages.flatMap(message=>message.content).filter(block=>block.type==='image').length,0);
    assert.doesNotMatch(JSON.stringify(body),/后续私聊|待审错误|旧版待核对占位/);
    assert.deepEqual((body.tools??[]).map(tool=>tool.name),['board_read']);
    return text('在原题条件下，四月收款只减少应收 8000 元，所以还剩 1000 元。');
  });
  await dialog.getByRole('button',{name:'确认并独立续答'}).click();
  const confirmed=await pending,confirmation=confirmed.request().postDataJSON();
  const recovered=await finish(confirmed,'complete','在原题条件下，四月收款只减少应收 8000 元，所以还剩 1000 元。');
  const repeated=await fetch(base+recoveryRoute,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(confirmation)});
  assert.equal((await repeated.json()).runId,recovered.id);
  assert.equal(recovered.continuation.sourceMessageId,partial.userMessageId);
  assert.equal(app.store.getTeacher(teacher.id).upstreamSessionId,laterSession);
  assert.equal(app.store.getMessage(teacher.id,partial.userMessageId).submission.imageSha256,undefined);
  assert.equal((await fetch(base+oldSubmission.imageUrl)).ok,true);
  assert.deepEqual(app.store.getBoard(teacher.id),beforeContinuation);
  report.checks.push('旧 complete＋unresolved 在重启后从 UI 独立续答，实收原问题和冻结板书，私聊、错稿、写工具保持隔离');

  const circuits=(await app.store.createCourse({name:'电路 · RC 交互读数'})).teacher;
  await openTeacher(circuits);
  const cardId='rc-frozen-response';
  const time=2.5;
  const card={kind:'html',blockId:cardId,title:'RC 阶跃响应',html:`
    <label for="tau">经过的时间常数倍数 <output id="time"></output></label>
    <input id="tau" type="range" min="0" max="3" step="0.5" value="1">
    <p>已充电比例 <output id="charge"></output>，剩余比例 <output id="remaining"></output></p>
    <script>
      const tau=document.getElementById('tau');
      const time=document.getElementById('time');
      const charge=document.getElementById('charge');
      const remaining=document.getElementById('remaining');
      function update(){
        const rest=Math.exp(-Number(tau.value));
        time.value=tau.value;
        charge.value=(1-rest).toFixed(4);
        remaining.value=rest.toFixed(4);
      }
      tau.addEventListener('input',update);
      update();
    </script>`};
  steps.push(body=>{
    const declared=body.tools.find(tool=>tool.name==='board_widget').input_schema.properties;
    assert.ok(declared.kind.enum.includes('html'));
    assert.ok(!declared.kind.enum.includes('slutsky'));
    return tool('board_widget',card);
  },body=>{
    includes(body,/interactions/);
    return text('把时间往右拖，比较已充电的比例和还差多少。');
  });
  checks.push((_body,packet)=>{
    assert.match(JSON.stringify(packet.receipts),/rc-frozen-response/);
    assert.match(JSON.stringify(packet.teacherWrittenBlocks),/已充电比例/);
    return review('pass','RC 教具','充电量和剩余量相加为 1','按初值和 2.5 个时间常数时的实际读数核对');
  });
  await finish(await submit('能画个可拖动的 RC 阶跃响应教具吗？我想知道每多等一点，还差多少才能到最终电压。'));
  const slider=page.locator('[data-block-id="'+cardId+'"]').frameLocator('iframe').locator('#tau');
  await slider.waitFor();
  for(let i=0;i<3;i++)await slider.press('ArrowRight');
  const readout='经过 2.5 个时间常数，已充到最终电压的约 91.79%，还差约 8.21%。';
  const reviewsBeforeRead=reviewPackets.length;
  steps.push(tool('board_read',{source:'submission',blockId:cardId}),body=>{
    includes(body,/2\.5/);
    includes(body,/interactions/);
    return text(readout);
  });
  const graph=await finish(await submit('我把滑块停在 2.5 了。现在已经充到多少，还差多少？'),'complete',readout);
  assert.equal(reviewPackets.length,reviewsBeforeRead,'读自编卡的简短正常答复无需额外审校');
  const message=app.store.getMessage(circuits.id,graph.userMessageId);
  const frozen=message.submission.board.pages.flatMap(p=>p.blocks).find(b=>b.id===cardId).widget.state.observation;
  assert.equal(+frozen.controls.tau,time);
  assert.equal(+frozen.readouts.charge,.9179);
  assert.equal(+frozen.readouts.remaining,.0821);
  const priorRecords=app.store.getLearningRecords(circuits.courseId);
  const wrongState='你发这条消息时，时间是 8.21 个时间常数，剩余 2.5%。';
  const correctState='你发这条消息时，卡片停在 2.5 个时间常数，剩余约 8.21%。';
  steps.push(body=>{
    assert.ok(!body.tools.some(tool=>tool.name==='openmaic_widget'));
    return tool('board_write',{blockId:'unsolicited-help',markdown:'这段未经学生请求的板书不可发布。'});
  },body=>{
    includes(body,/学生本轮要求仅作讲解/);
    return tool('record_learning',{summary:'不能把一次控件操作记录为作答。'});
  },body=>{
    includes(body,/学生本轮只需要讲解/);
    assert.ok(body.tools.find(tool=>tool.name==='board_read').input_schema.properties.view.enum.includes('state'));
    return tool('board_read',{view:'state',blockId:cardId});
  },body=>{
    includes(body,/"view":"state"/);
    return text(wrongState);
  },text(correctState));
  checks.push(async (_body,packet)=>{
    assert.equal(packet.widgetReadback,true);
    assert.equal(packet.draft,wrongState);
    const [receipt]=packet.widgetStateReads;
    assert.equal(receipt.source,'submission');
    assert.equal(receipt.messageId,packet.submitted.messageId);
    assert.equal(receipt.pageId,packet.submitted.pageId);
    assert.equal(receipt.blockId,cardId);
    assert.equal(receipt.version,packet.submitted.version);
    assert.ok(Number.isFinite(Date.parse(receipt.submittedAt??receipt.recordedAt)));
    assert.deepEqual(receipt.widget.observation.controls,{tau:'2.5'});
    assert.equal(receipt.widget.observation.readouts.remaining,'0.0821');
    assert.equal(await page.getByText(wrongState,{exact:true}).count(),0);
    return review('conflict','聊天读数','时间和剩余比例说反了','冻结卡片显示 2.5 个时间常数和 0.0821 的剩余比例');
  },(_body,packet)=>{
    assert.equal(packet.draft,correctState);
    assert.equal(packet.widgetStateReads[0].widget.observation.controls.tau,'2.5');
    return review('pass','聊天读数','明确了时点和实际读数','按学生本条消息的冻结状态回答');
  });
  const verifiedState=await finish(await submit('请按我这次实际提交的卡片读数告诉我停在哪、剩余比例是多少。'),'complete',correctState);
  assert.equal(await article(verifiedState.assistantMessageId).getByText(wrongState,{exact:true}).count(),0);
  assert.ok(!app.store.getBoard(circuits.id).pages.some(p=>p.blocks.some(b=>b.id==='unsolicited-help')));
  assert.deepEqual(app.store.getLearningRecords(circuits.courseId),priorRecords);
  assert.equal(reviewPackets.length,reviewsBeforeRead+2);
  await page.reload();
  await slider.press('ArrowLeft');
  assert.equal(+await slider.inputValue(),2);
  await article(verifiedState.userMessageId).getByRole('button',{name:'查看当时板书'}).click();
  const history=page.getByRole('dialog',{name:'当时的板书'});
  const originalCard=history.locator('[data-block-id="'+cardId+'"]');
  await originalCard.locator('.widget-loading[hidden]').waitFor({state:'attached'});
  const originalSlider=originalCard.frameLocator('iframe').locator('#tau');
  await originalSlider.waitFor();
  assert.equal(+await originalSlider.inputValue(),time);
  await screenshot('card-frozen-history');
  await history.getByRole('button',{name:'关闭历史板书'}).click();
  report.checks.push('老师自编教具冻结读数，状态回执保留时点，错报读数先订正后发布，重载并改动后仍能打开原值');

  const ask='你想先看哪一个量是怎么随时间变化的？';
  steps.push({tool:'ask_user',intro:'我们可以逐个看。',input:{question:ask,options:[{label:'已充电比例'},{label:'剩余比例'}]}});
  checks.push(review('pass','原生卡','只问下一个要理解的量','两个选项都可从已发布的教具上找到。'));
  await finish(await submit('先问我想看哪个量。'),'needs_input','我们可以逐个看。');
  const question=page.getByRole('form',{name:ask});
  await question.getByRole('radio',{name:'剩余比例'}).check();
  const answered=post('/api/messages');
  const followup='剩余的电压差每过一个时间常数都变成之前的约 37%。';
  steps.push(body=>{includes(body,/answer_to_pending_question/);return text(followup);});
  await question.getByRole('button',{name:'发送回答'}).click();
  await finish(await answered,'complete',followup);
  report.checks.push('原生 ask_user 卡片与正常输入框共存，选项进入原生下一步');

  const ode=(await app.store.createCourse({name:'微分方程 · 原生等待'})).teacher;
  const odeBoard=app.store.getBoard(ode.id);
  const paper=odeBoard.pages[0];
  paper.blocks.push({id:'approved-work',type:'markdown',placedBy:'teacher',markdown:'此前已核准的作答。'},
    {id:'student-work',type:'markdown',placedBy:'student',markdown:'学生自己的作品。'});
  paper.notes.push({id:'student-note',author:'student',text:'我的课上笔记',x:70,y:160});
  paper.ink.push({id:'student-line',author:'student',color:'#305080',width:4,points:[[75,195],[110,205]]});
  await app.store.saveBoard(ode.id,odeBoard,{expectedVersion:odeBoard.version});
  await openTeacher(ode);
  const statement=String.raw`解 $y'=2y$，$y(0)=3$。`;
  const firstStep='先把微分方程与初值条件分开看。';
  const firstQuestion='第一步应该从哪条方程开始？';
  const firstCard={tool:'ask_user',intro:'先试第一步。',input:{question:firstQuestion,
    options:[{label:'分离变量'},{label:'代回初值'}]}};
  const firstPair={calls:[tool('board_problem',{statement,step:firstStep}),firstCard],intro:'先试第一步。'};
  steps.push(firstPair,body=>{
    const priorCalls=body.messages.flatMap(message=>message.content).filter(block=>block.type==='tool_use');
    assert.deepEqual(priorCalls.slice(-1).map(block=>block.name),['board_problem']);
    includes(body,/原题已写入待核对的板书/);
    includes(body,/statementBlockId/);
    return firstCard;
  });
  checks.push(async (_body,packet)=>{
    assert.equal(packet.waitingCard.question,firstQuestion);
    assert.deepEqual(packet.waitingBoard.map(block=>block.markdown),[statement,firstStep]);
    const [current]=app.store.getBoard(ode.id).pages;
    assert.deepEqual(current.blocks,paper.blocks);
    assert.deepEqual(current.ink[0].points,paper.ink[0].points);
    assert.equal(current.notes[0].text,paper.notes[0].text);
    assert.equal((await fetch(base+'/api/teachers/'+ode.id).then(r=>r.json())).pendingQuestion,undefined);
    return review('pass','题页和卡片','原题含初值，只提示第一步','由原微分方程判断从分离变量开始。');
  });
  const waiting=await finish(await submit("先把完整题目放到黑板，再用卡片只问第一步。题目：解 y'=2y，y(0)=3。"),'needs_input','先试第一步。');
  const waitingBoard=app.store.getBoard(ode.id);
  assert.deepEqual(waitingBoard.pages[0],waiting.submission.board.pages[0]);
  assert.deepEqual(waitingBoard.pages[1].blocks.map(block=>block.boardRole),['statement','step']);
  const session=app.store.getTeacher(ode.id).upstreamSessionId;
  const odeCard=()=>page.getByRole('form',{name:firstQuestion});
  await odeCard().waitFor();
  await board().getByText(firstStep,{exact:true}).waitFor();
  await screenshot('native-waiting-with-problem');
  await page.reload();
  await board().getByText(firstStep,{exact:true}).waitFor();
  const selection=odeCard().getByRole('radio',{name:'分离变量'});
  await selection.check();
  const answerResponse=post('/api/messages');
  steps.push(body=>{
    includes(body,/answer_to_pending_question/);
    includes(body,/分离变量/);
    includes(body,/先把微分方程与初值条件分开看/);
    return text('对，先从微分方程分离变量。');
  });
  await odeCard().getByRole('button',{name:'发送回答'}).click();
  const response=await answerResponse,input=response.request().postDataJSON();
  const choice=await finish(response,'complete','对，先从微分方程分离变量。');
  assert.equal(app.store.getMessage(ode.id,choice.userMessageId).questionId,
    app.store.getMessage(ode.id,waiting.assistantMessageId).question.id);
  const sendChoice=async payload=>fetch(base+'/api/messages',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
  assert.equal((await (await sendChoice(input)).json()).runId,choice.id);
  await page.reload();
  await article(choice.assistantMessageId).getByText('对，先从微分方程分离变量。').waitFor();
  const alteredReplay=await sendChoice({...input,requestId:'new-answer-id',
    questionAnswer:{...input.questionAnswer,selected:['代回初值']}});
  assert.deepEqual(await alteredReplay.json().then(({runId,duplicate})=>({runId,duplicate})),{runId:choice.id,duplicate:true});
  assert.equal(app.store.getTeacher(ode.id).upstreamSessionId,session);
  assert.deepEqual(boardContent(app.store.getBoard(ode.id)),boardContent(waitingBoard));
  assert.equal(await odeCard().getByRole('button',{name:'发送回答'}).count(),0);
  report.checks.push('同批原生工具在题面回执后核对并一起发布，刷新后正常作答，重放仅一次，旧板和会话保留');

  const leaking={...firstCard,intro:'完整解为 y=3e^(2x)。'};
  steps.push(tool('board_solve',{statement,work:'完整解为 y=3e^(2x)。'}),leaking,leaking);
  const blocked=await finish(await submit('我还想自己做。只问我第一步，整题解法先留着。'),'needs_review');
  assert.ok(!blocked.evidence.some(event=>event.type==='tool'&&event.name==='ask_user'));
  assert.deepEqual(boardContent(app.store.getBoard(ode.id)),boardContent(waitingBoard));
  assert.equal((await fetch(base+'/api/teachers/'+ode.id).then(r=>r.json())).pendingQuestion,undefined);
  const wrong={...firstCard,input:{...firstCard.input,question:'从 y(0)=2 可以得出什么？'}};
  steps.push(wrong,wrong);
  checks.push(review('conflict','提问卡','初值写成 2','原题初值是 3。'));
  const rejected=await finish(await submit("只问一步。仍用 y'=2y，y(0)=3。"),'needs_review');
  assert.ok(!rejected.evidence.some(event=>event.type==='tool'&&event.name==='ask_user'));
  assert.equal(await page.getByRole('form',{name:wrong.input.question}).count(),0);
  assert.equal((await fetch(base+'/api/teachers/'+ode.id).then(r=>r.json())).pendingQuestion,undefined);
  report.checks.push('完整解草稿、含错误初值的卡片均被扣住，原生工具没有创建 pending id');

  const secondStatement=String.raw`解 $y'=4y$，$y(0)=1$。`;
  const secondPair={calls:[tool('board_problem',{statement:secondStatement}),firstCard]};
  const middleOfBatch=()=>fetch(base+'/api/teachers/'+ode.id).then(r=>r.json());
  const prematurelyAnswered=text('完整解为 y=e^(4x)。');
  steps.push(secondPair,prematurelyAnswered,prematurelyAnswered);
  const skippedCard=await finish(await submit("把新题 y'=4y、y(0)=1 写到黑板，再用卡片只问下一步。"),'needs_review');
  assert.ok(skippedCard.evidence.some(event=>event.type==='tool'&&event.name==='board_problem'&&event.status==='completed'));
  assert.ok(!skippedCard.evidence.some(event=>event.type==='tool'&&event.name==='ask_user'));
  assert.deepEqual(boardContent(app.store.getBoard(ode.id)),boardContent(waitingBoard));
  assert.equal((await middleOfBatch()).pendingQuestion,undefined);
  assert.equal(await page.getByText(/完整解为 y=e/).count(),0);

  const atPairedCheck=Promise.withResolvers();
  steps.push(secondPair,firstCard);
  checks.push((_body,packet)=>{
    assert.equal(packet.waitingBoard[0].markdown,secondStatement);
    atPairedCheck.resolve();
    return new Promise(()=>{});
  });
  const waitingToCancel=await submit("把新题 y'=4y、y(0)=1 写到黑板，再用卡片只问第一步。");
  const {runId:pairCancelId}=await waitingToCancel.json();
  await atPairedCheck.promise;
  assert.deepEqual(boardContent(app.store.getBoard(ode.id)),boardContent(waitingBoard));
  assert.equal((await middleOfBatch()).pendingQuestion,undefined);
  const cancelPair=post('/api/runs/'+pairCancelId+'/cancel');
  await page.getByRole('button',{name:'停止本轮'}).click();
  assert.ok((await cancelPair).ok());
  await finish(waitingToCancel,'cancelled');
  assert.equal((await middleOfBatch()).pendingQuestion,undefined);
  assert.deepEqual(boardContent(app.store.getBoard(ode.id)),boardContent(waitingBoard));
  report.checks.push('同批题目漏卡、提前给解或审校中取消均不发布题面、答案或原生卡');

  const racingCard={...firstCard,input:{...firstCard.input,question:'下一步要分离哪一项？'}};
  steps.push(racingCard);
  let newerBoard;
  checks.push(async ()=>{
    const current=app.store.getBoard(ode.id);
    current.pages[0].title='学生在另一入口保存的新标题';
    newerBoard=await app.store.saveBoard(ode.id,current,{expectedVersion:current.version});
    return review('pass','原生卡','提问可作答','只问下一步。');
  });
  const publicationRace=await finish(await submit('继续问我应该分离哪一项。'),'error');
  assert.match(publicationRace.error,/黑板已有较新的版本/);
  const nativeCall=publicationRace.evidence.find(event=>event.type==='tool'&&event.name==='ask_user'&&event.status==='completed');
  assert.ok(nativeCall);
  const nativeRoster=JSON.parse(await readFile(path.join(dataDir,'harness','bot','state.json'),'utf8'));
  assert.ok(!Object.values(nativeRoster.questions??{}).some(card=>card.question===racingCard.input.question));
  assert.ok(Object.values(nativeRoster.closedCards??{}).some(cards=>cards[nativeCall.callId]==='dismissed'));
  assert.equal((await fetch(base+'/api/teachers/'+ode.id).then(r=>r.json())).pendingQuestion,undefined);
  assert.deepEqual(app.store.getBoard(ode.id),newerBoard);
  report.checks.push('等待卡发布遇到较新黑板时回滚，已由原生工具创建的卡也被关闭');

  const inkOnly=(await app.store.createCourse({name:'微分方程 · 学生的纸笔'})).teacher;
  const inkBoard=app.store.getBoard(inkOnly.id);
  const inkPage=inkBoard.pages[0];
  inkPage.ink=paper.ink;
  inkPage.notes=paper.notes;
  await app.store.saveBoard(inkOnly.id,inkBoard,{expectedVersion:inkBoard.version});
  await openTeacher(inkOnly);
  const clear=tool('board_erase',{clearPage:true});
  const clearReviewCount=reviewPackets.length;
  steps.push(clear,text('齐次方程的右端是零。'));
  const inkPreserved=await finish(await submit('我写的板书先保留。我只问为什么这一项叫齐次项。'),'complete','齐次方程的右端是零。');
  assert.equal(reviewPackets.length,clearReviewCount);
  assert.deepEqual(boardContent(app.store.getBoard(inkOnly.id)),boardContent(inkPreserved.submission.board));
  assert.deepEqual(inkPreserved.submission.board.pages[0].ink[0].points,paper.ink[0].points);
  assert.equal(inkPreserved.submission.board.pages[0].notes[0].text,paper.notes[0].text);
  await board().getByText('我的课上笔记').waitFor();
  await screenshot('student-annotations-preserved');
  const withWork=app.store.getBoard(inkOnly.id);
  withWork.pages[0].blocks=paper.blocks;
  await app.store.saveBoard(inkOnly.id,withWork,{expectedVersion:withWork.version});
  await page.reload();
  await board().getByText('此前已核准的作答。').waitFor();
  const claim='已清掉旧的教学作答。';
  const refuse=review('conflict','清页','擅自删除教学作答','学生明确要求原板保留。');
  steps.push(clear,text(claim),text('旧教师作答已删除。'));
  checks.push((_body,packet)=>{
    assert.deepEqual(packet.boardRemovals[0].previousBlocks.map(block=>block.id),['approved-work']);
    return refuse;
  },refuse);
  const notCleared=await finish(await submit('这轮先保留全部原板，我想再看一下。'),'needs_review');
  const beforeClear=notCleared.submission.board;
  assert.deepEqual(boardContent(app.store.getBoard(inkOnly.id)),boardContent(beforeClear));

  await app.close();app=undefined;
  base=await listen(port,6500);
  await openTeacher(inkOnly);
  const holdClearReview=()=>new Promise(ready=>{
    steps.push(clear,text(claim));
    checks.push((_body,packet)=>{
      assert.deepEqual(packet.boardRemovals[0].blockIds,['approved-work']);
      ready();
      return new Promise(()=>{});
    });
  });
  const newClear='把之前老师的作答清掉，保留我的笔迹、便签和作品。';
  const atTimeout=holdClearReview();
  const pendingTimeout=await submit(newClear);
  await atTimeout;
  const timedOut=await finish(pendingTimeout,'error');
  assert.equal(timedOut.errorCode,'TURN_TIMEOUT');
  assert.deepEqual(boardContent(app.store.getBoard(inkOnly.id)),boardContent(beforeClear));
  const atCancel=holdClearReview();
  const pendingCancel=await submit(newClear);
  const {runId:cancelId}=await pendingCancel.json();
  await atCancel;
  const cancel=post('/api/runs/'+cancelId+'/cancel');
  await page.getByRole('button',{name:'停止本轮'}).click();
  assert.ok((await cancel).ok());
  const cancelled=await finish(pendingCancel,'cancelled');
  assert.deepEqual(boardContent(app.store.getBoard(inkOnly.id)),boardContent(beforeClear));
  steps.push(text(claim));
  checks.push((_body,packet)=>{
    assert.deepEqual(packet.boardRemovals[0].previousBlocks.map(block=>block.id),['approved-work']);
    return review('pass','原题页','仅清掉学生要求移除的老师作答','原问题指定教学作答，笔迹、便签和学生作品仍在。');
  });
  const retry=post('/api/runs/'+cancelled.id+'/retry');
  await article(cancelled.userMessageId).getByRole('button',{name:'继续这次辅导'}).click();
  const cleared=await finish(await retry,'complete',claim);
  const afterClear=app.store.getBoard(inkOnly.id);
  assert.deepEqual(boardContent(afterClear),boardContent({...beforeClear,pages:[{...beforeClear.pages[0],blocks:[paper.blocks[1]]}]}));
  assert.deepEqual(app.store.getMessage(inkOnly.id,cleared.userMessageId).submission.board,cancelled.submission.board);
  await article(cleared.userMessageId).getByRole('button',{name:'查看当时板书'}).click();
  await page.getByRole('dialog',{name:'当时的板书'}).getByText('此前已核准的作答。').waitFor();
  await screenshot('cleared-teaching-history-retained');
  report.checks.push('学生笔迹便签和作品在清页、错稿、超时、停止与重试后保全，核准的教学删除仍可发布，原提交可回看');

  assert.deepEqual(browserErrors,[]);
  assert.deepEqual([steps.length,checks.length],[0,0]);
  report.requests={teacher:requests.length,review:reviewPackets.length};
  report.browser=browser.version();
  await writeFile(path.join(output,'result.json'),JSON.stringify(report,null,2)+'\n');
  console.log(output,JSON.stringify(report));
}catch(error){
  if(page)await screenshot('failure').catch(()=>{});
  await writeFile(path.join(output,'failure.txt'),String(wireError?.stack??error.stack)+'\n');
  console.log(output);
  throw wireError??error;
}finally{
  await browser?.close();
  await app?.close();
  wire.closeAllConnections();
  await new Promise(resolve=>wire.close(resolve));
}
