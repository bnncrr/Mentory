import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile, mkdir, mkdtemp, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {createApp} from '../server/app.mjs';
import {openCourseTeacher} from './fixtures/course-space.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';
import {ode,micro,checkOdeReference,microReference} from './fixtures/teaching-harness.mjs';

const {values}=parseArgs({options:{
  real:{type:'boolean'}, baseline:{type:'boolean'}, 'key-file':{type:'string'},
  effort:{type:'string',default:'high'}, course:{type:'string',default:'both'},
}});
const {real,baseline,course:courseMode,effort}=values;
assert.ok(['both','ode','micro'].includes(courseMode),'请选择 --course=both、ode 或 micro。');
assert.ok(['low','high','max'].includes(effort));
assert.ok(!real||!baseline,'基线探测采用隔离协议替身。');
const lessons=courseMode==='both'?[ode,micro]:[courseMode==='ode'?ode:micro];
const root=path.resolve('test-results');
await mkdir(root,{recursive:true});
const directory=await mkdtemp(path.join(root,'teaching-harness-'));
const dataDir=path.join(directory,'workspace');
const keyFile=real ? values['key-file']||process.env.MENTORY_API_KEY_FILE : path.join(directory,'fixture-model-key');
assert.ok(keyFile,'真实模型试课请指定 --key-file 或 MENTORY_API_KEY_FILE。');
if(!real)await writeFile(keyFile,'teaching-harness-local-fixture',{mode:0o600});
else assert.ok((await stat(path.resolve(keyFile))).isFile(),'需要已配置服务的凭据文件。');
process.env.PLAYWRIGHT_BROWSERS_PATH||=path.resolve('.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const report={evidenceType:real?'scripted student, actual model':'scripted student and local wire fixture',
  directory,turns:[],checks:[]};

const say=text=>({text});
const call=(tool,input)=>({tool,input});
const chunks=request=>request.messages.flatMap(message=>Array.isArray(message.content)?message.content:[{type:'text',text:message.content}]);
function receipt(request,name) {
  const sent=chunks(request).findLast(block=>block.type==='tool_use'&&block.name===name);
  assert.ok(sent,'缺少运行时工具调用 '+name);
  const result=chunks(request).find(block=>block.type==='tool_result'&&block.tool_use_id===sent.id);
  assert.ok(result&&!result.is_error,JSON.stringify(result));
  return JSON.parse(typeof result.content==='string'?result.content:result.content.map(block=>block.text??'').join(''));
}

const queued=[], wire=[], errors=[];
let fault;
async function fixture(req,res) {
  try {
    if(!req.url.endsWith('/messages')){
      res.writeHead(200,{'content-type':'application/json'});
      return res.end('{"data":[{"id":"deepseek-flash"}]}');
    }
    const request=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const system=JSON.stringify(request.system);
    const tail=chunks(request).at(-1)?.text??'';
    if(/You are now writing a (?:checkpoint|handoff note)/.test(tail)) {
      return respond(res,say(['Goals','Constraints and preferences','Progress','Decisions','Facts to keep','Open threads','Next step','Where to look']
        .map(heading=>'## '+heading+'\n从已核对的课堂原答和题面继续。').join('\n')));
    }
    if(system.includes('独立的课堂事实核对员'))return respond(res,call('structured_output',{
      verdict:'pass',location:'原题与本轮反馈',claim:'本轮步骤与指定教学请求一致',basis:'按本轮输入、板书以及独立参考解核对。',
    }));
    if(!request.tools?.some(tool=>['board_solve','create_course'].includes(tool.name)))return respond(res,say('本地课堂测试。'));
    const action=queued.shift();
    assert.ok(action,'教师收到意外请求');
    wire.push(request);
    respond(res,typeof action==='function'?action(request):action);
  } catch(error) {
    fault=error;
    res.writeHead(500,{'content-type':'application/json'});
    res.end('{"error":{"type":"api_error","message":"Local teaching fixture failed"}}');
  }
}

const provider=real?null:createServer(fixture);
if(provider)await new Promise(done=>provider.listen(0,'127.0.0.1',done));
let app,base,browser,page;
async function start(port=0) {
  app=await createApp({
    port,dataDir,mock:false,previousPort:0,draftRecoveryOnDemand:false,openMaic:undefined,timeoutMs:240_000,
    keyFile:path.resolve(keyFile),baseUrl:real?'https://api.deepseek.com':'http://127.0.0.1:'+provider.address().port,
    model:'deepseek-flash',
  });
  assert.ok(app.config.configured);
  base=await app.listen();
}

async function restart() {
  const port=new URL(base).port;
  await app.close();
  app=undefined;
  await start(Number(port));
  await page.reload();
  await page.locator('#message-input:enabled').waitFor();
}

async function send(label,text,replies=[]) {
  const expected=wire.length+replies.length;
  if(!real)queued.push(...replies);
  const input=page.locator('#workspace:not([aria-busy]) #message-input:enabled');
  await input.fill(text);
  await page.waitForFunction(()=>window.lessonEvents?.ready);
  await page.evaluate(()=>{window.lessonEvents.start=performance.now();window.lessonEvents.rows=[];});
  const started=performance.now();
  const [response]=await Promise.all([
    page.waitForResponse(response=>response.url()===base+'/api/messages'&&response.request().method()==='POST',{timeout:60_000}),
    page.getByRole('button',{name:'发送消息'}).click(),
  ]);
  const payload=await response.json();
  assert.ok(response.ok(),payload.error);
  let run;
  const until=Date.now()+250_000;
  while(Date.now()<until){
    if(fault)throw fault;
    run=app.store.getRun(payload.runId);
    if(['complete','error','cancelled','interrupted'].includes(run.status))break;
    await delay(real?150:30);
  }
  const answer=app.store.getMessage(run.teacherId,run.assistantMessageId)?.text;
  const completed=run.evidence?.filter(event=>event.type==='tool'&&event.status==='completed').map(event=>event.name)??[];
  const reviewed=run.evidence?.filter(event=>event.type==='status'&&/review/i.test(String(event.status)))??[];
  const timing=await page.evaluate(id=>{
    const rows=window.lessonEvents.rows.filter(event=>event.runId===id);
    const first=predicate=>rows.find(predicate)?.elapsedMs;
    return {
      firstProvisionalBoardEventMs:first(event=>event.type==='board'),
      firstTextDeliveryMs:first(event=>event.type==='delta'&&event.chars),
      reviewStartedMs:first(event=>event.phase==='checking'),
      reviewAcceptedMs:first(event=>event.phase==='passed'),
      terminalEventMs:first(event=>event.type==='run'&&event.status==='complete'),
    };
  },run.id);
  const entry={label,text,answer,completed,reviewed,timing,status:run.status,runId:run.id,
    userMessageId:run.userMessageId,storedReplyMs:Math.round(performance.now()-started),error:run.error};
  report.turns.push(entry);
  assert.equal(run.status,'complete',run.error||'课堂轮次未在限时内完成。');
  assert.ok(answer, '老师没有发表正式回复。');
  if(!real){
    assert.equal(wire.length,expected);
    assert.equal(queued.length,0);
  }
  await page.locator('#message-input:enabled').waitFor({timeout:10_000});
  entry.canSendAgainMs=Math.round(performance.now()-started);
  await writeFile(path.join(directory,'evidence.json'),JSON.stringify(report,null,2)+'\n');
  console.log(label,completed.join('、'));
  return {run,answer,completed};
}

async function selectEffort(teacherId) {
  const url=base+'/api/teachers/'+encodeURIComponent(teacherId)+'/model';
  const {connectionId,modelRevision}=await (await fetch(url)).json();
  assert.ok((await fetch(url,{method:'PATCH',headers:{'content-type':'application/json'},
    body:JSON.stringify({model:'deepseek-flash',effort,connectionId,modelRevision})})).ok);
}

async function open(lesson) {
  const course=app.store.getState().courses.find(item=>item.name===lesson.course);
  assert.ok(course,lesson.course+'未建课。');
  const teacher=app.store.getTeacher(course.teacherId);
  assert.ok(teacher.teachingGuidance?.trim(),lesson.course+'的长期老师指引未实际保存。');
  await selectEffort(teacher.id);
  await openCourseTeacher(page,course);
  await page.waitForURL(url=>decodeURIComponent(url.hash)==='#chat/'+teacher.id);
  return {course,teacher};
}

function assertGuidance(request,lesson) {
  const profile=JSON.stringify([request.system,...chunks(request).filter(block=>block.type==='text').map(block=>block.text)]);
  assert.ok(profile.includes(lesson.guidance),'新老师的具体指引没有到达实际模型。');
  const other=lesson===ode?micro:ode;
  assert.ok(!profile.includes(other.guidance),'另一门课的老师指引进入了当前私聊。');
}

async function attach(lesson) {
  const name=lesson.title+'.md';
  await page.locator('#file-input').setInputFiles({name,mimeType:'text/markdown',
    buffer:Buffer.from('# '+lesson.title+'\n\n'+lesson.statement)});
  await page.getByRole('button',{name:'移除附件 '+name}).waitFor();
}

async function captureLesson(name,run) {
  const latest=page.getByRole('button',{name:'最新消息',exact:true});
  if(await latest.isVisible())await latest.click();
  await page.locator('[data-message-id="'+run.assistantMessageId+'"]').waitFor();
  await page.waitForFunction(()=>document.querySelector('#board-saved')?.textContent==='已保存');
  await page.screenshot({path:path.join(directory,name+'.png')});
}

async function pointAt(blockId) {
  const target=page.locator('#board-surface [data-block-id="'+blockId+'"] .katex')
    .filter({hasText:/y.*3.*4/}).first().locator('.katex-html > .base').first();
  await target.waitFor();
  const box=await target.boundingBox();
  assert.ok(box);
  const x=box.x+box.width/2,y=box.y+box.height/2;
  await page.locator('[data-tool=arrow]').click();
  await page.mouse.move(x-18,y-17);
  await page.mouse.down();
  await page.mouse.move(x,y,{steps:6});
  await page.mouse.up();
}

async function runOde() {
  const {course,teacher}=await open(ode);
  const board=()=>app.store.getBoard(teacher.id);
  await attach(ode);
  const guided=await send('微分方程先留一步',ode.open,[
    request=>{
      assertGuidance(request,ode);
      assert.ok(JSON.stringify(request.messages).includes(ode.title));
      return call('board_problem',{title:ode.title,statement:ode.statement});
    },
    request=>{
      assert.ok(receipt(request,'board_problem').statementBlockId);
      return say('先停在换元这一步。把 dy/dx 写成 Y′/x 后，你再对它关于 x 求导，会有几项？');
    },
  ]);
  assert.ok(guided.completed.includes('board_problem'),'引导轮没有通过增量题面工具写原题。');
  assert.ok(!guided.completed.includes('board_solve'),'提示阶段发布了完整解。');
  const sheet=board().pages.find(item=>item.id===board().currentPageId);
  const statement=sheet.blocks.find(block=>block.boardRole==='statement');
  assert.ok(statement&&statement.markdown.includes("y'(1)"),'黑板缺完整题面及第二个初值。');
  assert.ok(!sheet.blocks.some(block=>block.boardRole==='work'));
  await pointAt(statement.id);
  const marked=await send('微分方程圈画问漏项',ode.marked,[
    request=>{
      assert.ok(JSON.stringify(request.messages).includes(statement.id));
      return call('board_read',{source:'submission',view:'blocks',pageId:sheet.id});
    },
    request=>{
      const data=receipt(request,'board_read');
      assert.equal(data.source,'submission');
      assert.ok(JSON.stringify(data).includes(statement.id));
      return say('你指到了二阶导对应的那一项。想想 Y′/x 是两个因子的乘积，1/x 求导后，留下的那一项是什么？');
    },
  ]);
  const frozen=marked.run.submission.board.pages.find(p=>p.id===sheet.id);
  assert.ok(frozen.ink.length>0,'没有随着正常发送冻结学生的圈画。');
  assert.ok(frozen.ink.some(mark=>mark.anchor?.targets?.some(target=>target.blockId===statement.id)),
    '笔迹实际指向与老师讲解不是同一个题块。');
  assert.ok(!board().pages.find(p=>p.id===sheet.id).blocks.some(block=>block.boardRole==='work'));
  await page.locator('#board-surface [data-block-id="'+statement.id+'"]').waitFor();
  await captureLesson('ode-guided',marked.run);
  await restart();
  assert.equal(app.store.getTeacher(teacher.id).teachingGuidance,teacher.teachingGuidance);
  const solved=await send('微分方程改要完整解',ode.solve,[
    request=>{
      assertGuidance(request,ode);
      return call('board_solve',{title:ode.title,pageId:sheet.id,statement:ode.statement,lines:ode.lines});
    },
    request=>{
      assert.equal(receipt(request,'board_solve').statementBlockId,statement.id);
      return say('你找到漏项了。重复根是 2，所以把 e^{2t} 提出去以后，(D−2) 每用一次就只对剩下的 u 求一次导。原方程于是变成 u″=t。黑板上最后一行拿它代回了原式，也核对了两项初值。');
    },
  ]);
  assert.ok(solved.completed.includes('board_solve'));
  const completed=board().pages.find(item=>item.id===sheet.id);
  assert.equal(completed.blocks.filter(block=>block.boardRole==='statement').length,1,'复讲重复写了题干。');
  assert.equal(completed.blocks.find(block=>block.boardRole==='statement').id,statement.id);
  const work=completed.blocks.find(block=>block.boardRole==='work');
  assert.ok(work&&/ln|u''/.test(work.markdown));
  assert.equal(completed.ink[0].id,frozen.ink[0].id,'题面续写没有留住学生笔迹。');
  await page.locator('#board-surface [data-block-id="'+work.id+'"] .katex').last().waitFor();
  await captureLesson('ode-complete',solved.run);
  await send('学生独立尝试变式前等待',ode.variant,[say('可以。把右边换成 x²(ln x)²，保留两个初值。你先算，我等你的做法。')]);
  const attempt=await send('微分方程独立变式原答',ode.ownAnswer,[
    call('record_learning',{summary:'学生在本变式首次提交即写出正确结果，下一次可从代回验证开始。',attempt:ode.ownAnswer,
      nextStep:'把 x²u″ 代回原方程并核对仍满足两项初值。'}),
    say('四次幂和 12 都对。你已经核对了两项初值。如果还想验原式，只需补一句：两边除掉 x² 之后，左边就是 u″，而你的 u″ 恰好是 t²。'),
  ]);
  const original=app.store.getMessage(teacher.id,attempt.run.userMessageId);
  assert.equal(original.text,ode.ownAnswer);
  const record=app.store.getLearningRecords(course.id).find(item=>item.messageId===original.id);
  assert.ok(record,'独立原答缺学习进展记录。');
  const excerpt=record.attempt;
  assert.ok(excerpt&&ode.ownAnswer.includes(excerpt),'学习进展没有使用学生原答中的证据。');
  assert.equal(Object.hasOwn(record,'evidenceLevel'),false);
  await restart();
  await send('微分方程从原答续学',ode.resume,[
    request=>{
      assert.ok(JSON.stringify(request.messages).includes('四次幂'));
      assert.ok(JSON.stringify(request.messages).includes(original.id));
      return say('接你自己的四次幂那一题：对 u=ln x+(ln x)^4/12 里的 t 部分求两次导，得到 t²。因为换元以后原左边等于 x²u″，乘回 x² 就是原来的右边。');
    },
  ]);
  report.checks.push('题面先行、等待后仍能输入、学生箭头冻结、保留原页与笔迹、独立变式原答及重启续学');
}

function closeTo(actual,expected,label,tolerance=.01) {
  assert.ok(Math.abs(actual-expected)<=tolerance,label+' 实测 '+actual+'，预期 '+expected);
}

async function runMicro() {
  const {teacher}=await open(micro);
  const board=()=>app.store.getBoard(teacher.id);
  await attach(micro);
  const built=await send('微观老师直讲并创作可拖动图',micro.open,[
    request=>{
      assertGuidance(request,micro);
      return call('board_widget',{kind:'html',title:'本机协议读数替身',html:`<label for="px">价格</label>
        <input type="range" id="px" min="1" max="3" step="0.5" value="1">
        <p>替代效应 <output id="substitution"></output>，收入效应 <output id="income"></output>，总效应 <output id="total"></output></p>
        <script>
          const px=document.getElementById('px');
          function update(){
            const x=Number(px.value);
            const b=(40*x+80)/(3*x);
            const c=40/x;
            for(const [id,value] of Object.entries({substitution:b-40,income:c-b,total:c-40})){
              document.getElementById(id).value=value.toFixed(4);
            }
          }
          px.addEventListener('input',update);
          update();
        </script>`});
    },
    request=>{
      assert.ok(receipt(request,'board_widget').preview?.rendered);
      return say('预算线仍然经过 A。价格比变了，消费束的最优条件也跟着变。先拖动滑块看两段变化。');
    },
  ]);
  assert.ok(built.completed.some(tool=>['board_widget','openmaic_widget','openmaic_render'].includes(tool)));
  const sheet=board().pages.find(item=>item.id===board().currentPageId);
  const widget=sheet.blocks.findLast(block=>block.type==='widget');
  assert.ok(widget,'老师没有写入可操作图。');
  report.widget={id:widget.id,testedPrices:[]};
  const card=page.frameLocator('#board-panel [data-block-id="'+widget.id+'"] iframe.widget-frame');
  const slider=card.locator('input[type=range]').first();
  await slider.waitFor();
  const initial=await slider.evaluate(element=>({min:Number(element.min),max:Number(element.max),step:Number(element.step)}));
  assert.deepEqual(initial,{min:1,max:3,step:.5});
  async function confirmPrice(price){
    assert.equal(Number(await slider.inputValue()),price);
    const expected=microReference(price);
    if(real){
      const text=await card.locator('body').innerText();
      const numbers=text.replaceAll('−','-').match(/-?\d+(?:\.\d+)?/g)?.map(Number)??[];
      for(const key of ['substitution','income','total']) {
        assert.ok(numbers.some(n=>Math.abs(n-expected[key])<=.1),key+' 与实际图卡读数不一致。');
      }
    }else{
      for(const key of ['substitution','income','total']){
        closeTo(Number(await card.locator('#'+key).textContent()),expected[key],key);
      }
    }
    if(!report.widget.testedPrices.includes(price))report.widget.testedPrices.push(price);
    return expected;
  }
  await slider.press('Home');
  await confirmPrice(1);
  await slider.press('ArrowRight');
  await slider.press('ArrowRight');
  await confirmPrice(2);
  await slider.press('ArrowRight');
  await confirmPrice(2.5);
  const readback=await send('读学生实际拖到 2.5 的交互卡',micro.observed,[
    call('board_read',{source:'submission',view:'blocks',pageId:sheet.id}),
    request=>{
      const data=receipt(request,'board_read');
      assert.equal(data.entries.find(item=>item.id===widget.id).observation.controls.px,'2.5');
      return say('这次实际停在 2.5。B 减 A 是 −16，C 减 B 是 −8，总共 −24。斯洛茨基补偿线经过 A，此时不同商品的相对价格已经变了。');
    },
  ]);
  assert.match(readback.answer,/2[.．]5/);
  assert.match(readback.answer,/(?:[−–-]|负)\s*16/);
  assert.match(readback.answer,/(?:[−–-]|负)\s*8/);
  const observation=readback.run.submission.board.pages.find(item=>item.id===sheet.id)
    .blocks.find(item=>item.id===widget.id).widget.state.observation;
  assert.ok(Object.values(observation.controls).map(Number).includes(2.5));
  report.widget.frozenReadouts=observation.readouts;
  await page.locator('#board-panel [data-block-id="'+widget.id+'"] .widget-loading').waitFor({state:'hidden'});
  await confirmPrice(2.5);
  await captureLesson('microeconomics',readback.run);
  await restart();
  await slider.waitFor();
  await confirmPrice(2.5);
  await slider.press('ArrowLeft');
  await confirmPrice(2);
  const history=await fetch(base+'/api/teachers/'+encodeURIComponent(teacher.id)+'/messages/'+encodeURIComponent(readback.run.userMessageId)+'/board');
  assert.ok(history.ok);
  const saved=await history.json();
  const prior=saved.board.pages.find(p=>p.id===sheet.id).blocks.find(block=>block.id===widget.id);
  assert.deepEqual(prior.widget.state.observation,observation);
  await page.locator('[data-message-id="'+readback.run.userMessageId+'"]')
    .getByRole('button',{name:'查看当时板书'}).click();
  const historyDialog=page.locator('dialog.board-history');
  await historyDialog.waitFor();
  const historicalSlider=historyDialog.frameLocator('iframe.widget-frame').locator('input[type=range]').first();
  await historicalSlider.waitFor();
  assert.equal(Number(await historicalSlider.inputValue()),2.5);
  await historyDialog.getByRole('button',{name:'关闭历史板书'}).click();
  await send('重启后比较原提交与现值',micro.resume,[
    call('board_read',{source:'submission',view:'blocks',pageId:sheet.id}),
    request=>{
      assert.equal(receipt(request,'board_read').entries.find(item=>item.id===widget.id).observation.controls.px,'2');
      return say('原消息是你发出当时的 2.5；现在是你新拨到的 2。按现在的价格，两段是 −13.3333 和 −6.6667。');
    },
  ]);
  report.checks.push('实际教具操作的变化量按独立参考解复查，非题面取值冻结回读，重启后能区分历史状态与当前状态');
}

async function checkTutorCanAddTeacher() {
  const {course,teacher}=await open(micro);
  const name='考前批题严老师';
  const guidance='先指出我漏了哪条适用条件，细节等我追问再展开。';
  const added=await send('本课老师代建不同分工的同课老师',
    '我想加一位专门批考前练习的老师，就叫'+name+'吧。以后他看我的原答，'+guidance+'请帮我加上。',[
      call('course_teachers',{action:'add',name,description:'批改考前练习',teachingGuidance:guidance}),
      request=>{
        assert.equal(receipt(request,'course_teachers').teacher.teachingGuidance,guidance);
        return say('严老师已经在本课名单里，给他保留了你刚说的批题方法。');
      },
    ]);
  assert.ok(added.completed.includes('course_teachers'));
  const extra=app.store.getCourseTeachers(course.id).find(member=>member.name===name);
  assert.ok(extra&&extra.id!==teacher.id);
  await openCourseTeacher(page,course,extra.id);
  await page.waitForURL(url=>decodeURIComponent(url.hash)==='#chat/'+extra.id);
  await send('同课新老师使用自己的指引','我把 x=0 的点也用内点条件算了，被扣了半分，怎么一眼看出错在哪？',[
    request=>{
      const context=JSON.stringify([request.system,request.messages]);
      assert.ok(context.includes(guidance));
      assert.ok(!context.includes(micro.guidance));
      return say('先看是不是内点。x 到了 0 的边界，恰好不满足内点条件，先把角点单独列出来。');
    },
  ]);
  report.checks.push('现有私教可按学生要求代建同课老师，两位老师在各自会话里采用自己的自由文字指引');
}

try {
  checkOdeReference();
  await start();
  browser=await chromium.launch();
  page=await browser.newPage({viewport:{width:1440,height:940}});
  page.setDefaultTimeout(12_000);
  await page.addInitScript(()=>{
    if(window!==window.top)return;
    const probe=window.lessonEvents={ready:false,rows:[],start:0};
    const source=new EventSource('/api/events');
    source.addEventListener('workspace',()=>{probe.ready=true;});
    source.onerror=()=>{probe.ready=false;};
    source.onmessage=({data})=>{
      const {type,runId,status,phase,text,delta}=JSON.parse(data);
      if(runId&&probe.start)probe.rows.push({type,runId,status,phase,chars:(text??delta??'').length,
        elapsedMs:Math.round(performance.now()-probe.start)});
    };
  });
  page.on('pageerror',error=>errors.push(error.message));
  await page.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
  await selectEffort('advisor');
  await page.goto(base+'/#chat/advisor');
  await page.locator('#message-input:enabled').waitFor();
  if(baseline) {
    await send('现有班主任调用契约','先给我建一门微分方程课。我想从一道二阶方程开始。',[
      request=>{
        report.baseline={
          optionalCreatorGuidance:request.tools.some(tool=>tool.name==='create_course'&&Object.hasOwn(tool.input_schema.properties,'teachingGuidance')),
        };
        return call('create_course',{name:ode.course});
      },
      say('微分方程课建好了。带上你正在算的题就能开始。'),
    ]);
    await openCourseTeacher(page,app.store.getState().courses.find(course=>course.name===ode.course));
    await attach(ode);
    await send('现有私教黑板契约',ode.open,[request=>{
      report.baseline.stagedBoard=request.tools.some(tool=>tool.name==='board_problem');
      return say('先考虑链式法则里的 dy/dx 如何改写。');
    }]);
  }else{
    const wants=lessons.map(lesson=>lesson.course+'配'+lesson.teacher+'。'+lesson.guidance).join('\n');
    await send('班主任按自然语言建课和写个别老师指引','麻烦现在把下面的课和老师建好。我平时想这样上课：\n'+wants,[
      ...lessons.map(lesson=>request=>{
        const create=request.tools.find(tool=>tool.name==='create_course');
        const guidance=create.input_schema.properties.teachingGuidance;
        assert.equal(guidance?.type,'string');
        assert.equal(guidance.enum,undefined,'自由指引不能限制为教师类型。');
        return call('create_course',{name:lesson.course,teacherName:lesson.teacher,teachingGuidance:lesson.guidance});
      }),
      request=>{
        assert.equal(receipt(request,'create_course').course.name,lessons.at(-1).course);
        return say('我建好了课程，也分别把合适的讲法交给各科老师。打开任一门课从手头那道题开始就行。');
      },
    ]);
    if(lessons.includes(ode))await runOde();
    if(lessons.includes(micro))await runMicro();
    if(!real&&lessons.includes(micro))await checkTutorCanAddTeacher();
  }
  assert.deepEqual(errors,[]);
  report.passed=true;
} catch(error) {
  report.passed=false;
  report.failure=(fault??error).stack;
  await page?.screenshot({path:path.join(directory,'failure.png')}).catch(()=>{});
  throw fault??error;
} finally {
  await writeFile(path.join(directory,'evidence.json'),JSON.stringify(report,null,2)+'\n');
  console.log(directory);
  await browser?.close();
  await app?.close();
  if(provider){
    provider.closeAllConnections();
    await new Promise(done=>provider.close(done));
  }
}
