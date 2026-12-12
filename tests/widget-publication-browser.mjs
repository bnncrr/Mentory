import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {respond} from './fixtures/anthropic-wire.mjs';

const here = name => fileURLToPath(new URL(name,import.meta.url));
const dir = process.env.WIDGET_EVIDENCE_DIR || here('../test-results/widget-publication');
await mkdir(dir,{recursive:true,mode:0o700});
async function save(name,data){
  await writeFile(path.join(dir,`${name}.json`),JSON.stringify(data,null,2)+'\n',{mode:0o600});
}
const fixtureDir=await mkdtemp(path.join(tmpdir(),'mentory-widget-publication-'));
const keyFile=`${fixtureDir}/fixture-key`;
await writeFile(keyFile,'local-mentory-functional-fixture',{mode:0o600});
for(const name of Object.keys(process.env)){
  if(/^(?:MENTORY|MINDALONG)_/.test(name))delete process.env[name];
}
process.env.PLAYWRIGHT_BROWSERS_PATH=here('../.tools/browsers');
const {createApp}=await import('../server/app.mjs');
const {chromium}=createRequire(import.meta.url)(here('../.tools/node_modules/playwright'));
const report={provider:'controlled local Anthropic Messages fixture',checks:[]};
const queue=[], matching=[], errors=[];
let attempt;
const textOf=blocks=>typeof blocks==='string'?blocks:blocks?.map(block=>block.text||'').join('')??'';
const provider=createServer(async(req,res)=>{
  try {
    if(!req.url.endsWith('/messages')){
      res.writeHead(200,{'content-type':'application/json'});
      res.end('{"data":[{"id":"deepseek-flash"}]}');return;
    }
    const input=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const system=textOf(input.system);
    assert.doesNotMatch(system,/独立的课堂事实核对员/);
    if(system.includes('You are the context steward'))
      return respond(res,{text:'{"action":"stay","reason":"继续隔离功能对照。"}'});
    const tail=JSON.stringify(input.messages.at(-1));
    if(/You are now writing a (?:checkpoint|handoff note)/.test(tail))
      return respond(res,{text:['Goals','Constraints and preferences','Progress','Decisions','Facts to keep','Open threads','Next step','Where to look'].map(section=>'## '+section+'\n继续验证同一块教具。').join('\n')});
    if(!input.tools?.some(tool=>tool.name==='board_widget')){
      return respond(res,{text:'{"action":"stay","reason":"继续隔离功能对照。"}'});
    }
    const parts=input.messages.flatMap(msg=>Array.isArray(msg.content)?msg.content:[]);
    const expected=queue.shift();
    assert.ok(expected,'Unexpected teacher request');
    if(expected.resultFor){
      const call=parts.findLast(block=>block.type==='tool_use'&&block.name===expected.resultFor);
      const result=parts.find(block=>block.type==='tool_result'&&block.tool_use_id===call?.id);
      assert.ok(result,'No matching actual tool result');
      const atReceipt=app.store.getBoard(expected.teacherId);
      matching.push({stage:attempt,kind:'tool',who:call.name,input:call.input,error:!!result.is_error,
        text:textOf(result.content),model:input.model,effort:input.output_config?.effort,
        publicBoard:{version:atReceipt.version,widget:widgets(atReceipt)}});
    }
    respond(res,expected.reply);
  } catch(error) {errors.push(error.message);res.writeHead(500).end();}
});
let app,browser,page,base;
const document=(script, initial='4')=>`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>main{font:16px system-ui}output{font-weight:700}</style></head><body><main><h2>每组两张票</h2><label for="groups">组数</label><input id="groups" type="range" min="1" max="5" step="1" value="2"><p>合计 <output id="tickets" for="groups">${initial}</output> 张</p></main><script>${script}</script></body></html>`;
const working=document(`const slider=document.getElementById('groups');const tickets=document.getElementById('tickets');const update=()=>{tickets.value=String(2*Number(slider.value));};slider.addEventListener('input',update);update();`);
const failedScript=document('const update = ;');
const unresponsive=document(`const slider=document.getElementById('groups');const tickets=document.getElementById('tickets');function update(){tickets.value='4';}slider.addEventListener('input',update);update();`);
const card='ticket-card';
const prompt='每组两张票。请做一张板书互动卡，调节组数后实际显示票数。用一句话提示我怎么用。';
const widgets=board=>board.pages.flatMap(page=>page.blocks.filter(block=>block.type==='widget').map(block=>({pageId:page.id,id:block.id,
  htmlSha256:createHash('sha256').update(block.widget.html).digest('hex')})));

async function send(course,label,widget,answer,teacherTool='openmaic_widget'){
  attempt=label;
  const previous=app.store.getBoard(course.teacherId);
  const pageId=previous.currentPageId;
  const target={title:'互动反馈',html:widget,pageId,blockId:card};
  const input=teacherTool==='board_widget' ? {kind:'html',...target}: {widgetType:'simulation',...target};
  queue.push({reply:{tool:teacherTool,input}}, {resultFor:teacherTool,teacherId:course.teacherId,reply:{text:answer}});
  await page.getByLabel('给老师发消息').fill(prompt);
  const [res]=await Promise.all([
    page.waitForResponse(res=>res.url()===base+'/api/messages'&&res.request().method()==='POST'),
    page.getByRole('button',{name:'发送消息'}).click(),
  ]);
  const {runId}=await res.json();
  assert.ok(res.ok());
  return {runId,previous};
}

async function finish(course,label,{runId,previous}){
  let run;
  for(let i=0;i<400;i++){
    if(errors.length)throw Error(errors.join('\n'));
    run=app.store.getRun(runId);
    if(['complete','error','interrupted','cancelled'].includes(run?.status))break;
    await delay(80);
  }
  await page.locator('#message-input:enabled').waitFor({timeout:12000});
  const receipt=matching.findLast(item=>item.stage===label && item.kind==='tool');
  assert.ok(receipt);
  assert.equal(queue.length,0);
  const after=app.store.getBoard(course.teacherId);
  const captured=app.store.getMessage(course.teacherId,run.userMessageId)?.submission?.board;
  const row={label,runId,status:run?.status,before:{version:previous.version,widget:widgets(previous)},
    ...(captured?{captured:{version:captured.version,widget:widgets(captured)}}:{}),
    after:{version:after.version,widget:widgets(after)},receipt:{error:receipt.error,text:receipt.text,
      publicBoard:receipt.publicBoard},
    visibleFrames:await page.locator('#board-surface iframe.widget-frame').count()};
  report.checks.push(row);
  await save('report',report);
  assert.equal(run?.status,'complete',run?.error);
  return row;
}

try {
  await new Promise((resolve,reject)=>provider.once('error',reject).listen(0,'127.0.0.1',resolve));
  app=await createApp({port:0,dataDir:`${fixtureDir}/data`,mock:false,keyFile,model:'deepseek-flash',baseUrl:'http://127.0.0.1:'+provider.address().port,previousPort:0,timeoutMs:60_000});
  base=await app.listen();
  browser=await chromium.launch({args:['--disable-dev-shm-usage']});
  page=await browser.newPage({viewport:{width:1500,height:920}});
  await page.goto(base);
  await page.locator('#add-course').click(); await page.getByRole('button',{name:'手动创建课程',exact:true}).click();
  await page.getByLabel('课程名称').fill('票数换算·预览对照');
  const [created]=await Promise.all([page.waitForResponse(res=>res.url()===base+'/api/courses' && res.request().method()==='POST'),page.getByRole('button',{name:'创建课程与私教'}).click()]);
  assert.ok(created.ok());
  const course=app.store.getState().courses.find(item=>item.name==='票数换算·预览对照');
  assert.ok(course);
  await page.waitForURL(url=>decodeURIComponent(url.hash)===`#chat/${course.teacherId}`);
  await page.locator('#composer-model-button').click();
  await Promise.all([page.waitForResponse(res=>res.request().method()==='PATCH'&&/\/model$/.test(res.url())),page.locator('#composer-model-efforts [value="high"]').check()]);
  await page.keyboard.press('Escape');

  const bad=await finish(course,'bad-js',await send(course,'bad-js',failedScript,'这次教具预览失败，板书上没有新卡。'));
  assert.ok(bad.receipt.error);
  assert.match(bad.receipt.text,/教具预览失败|SyntaxError|Unexpected token/);
  assert.deepEqual(bad.before.widget,bad.after.widget);
  assert.deepEqual(bad.receipt.publicBoard,bad.after);
  assert.equal(bad.captured,undefined,'首次纯文字提问不附空白板书');
  assert.deepEqual(bad.before,bad.after,'预览失败后版本与教具列表均保持不变');
  assert.equal(bad.visibleFrames,0);

  const labelled=working.replace('id="tickets" for=', 'id="tickets" aria-label="票数" data-readout="ticket-total" for=');
  const valid=await send(course,'valid',labelled,'拖动组数，看看合计票数怎样变化。');
  const published=await finish(course,'valid',valid);
  assert.equal(published.receipt.error,false);
  const validReceipt=JSON.parse(published.receipt.text);
  assert.ok(validReceipt.preview.trial.samples.some(sample=>sample.readouts['票数']==='10'));
  assert.equal(published.before.widget.length,0);
  assert.deepEqual(published.receipt.publicBoard,published.after);
  assert.deepEqual(published.after.widget.map(item=>item.id),[validReceipt.blockId]);
  assert.ok(published.after.version>published.before.version);
  const frame=page.frameLocator('#board-surface iframe.widget-frame');
  await frame.locator('#tickets').waitFor();
  assert.equal(await frame.locator('#tickets').innerText(),'4');
  await frame.locator('#groups').press('ArrowRight');
  assert.equal(await frame.locator('#tickets').innerText(),'6');
  await page.waitForFunction(()=>document.querySelector('#board-saved')?.textContent==='已保存');
  await page.reload();
  await page.waitForFunction(()=>document.querySelector('.widget-loading[hidden]'));
  assert.equal(await frame.locator('#tickets').innerText(),'6');
  await page.screenshot({path:path.join(dir,'valid-published.png')});

  const noop=await finish(course,'no-op',await send(course,'no-op',unresponsive,'试调时没有观察到变化。'));
  assert.equal(noop.receipt.error,false);
  assert.match(JSON.parse(noop.receipt.text).preview.trial.note,/未观察到/);
  assert.deepEqual(noop.captured.widget,published.after.widget);
  assert.equal(noop.visibleFrames,1);

  const staged=`<h2>温度换算</h2><label for="celsius">摄氏度</label>
    <select id="celsius" aria-label="温度选项"><option value="0">0</option><option value="10">10</option></select>
    <button id="next">下一步</button><button hidden id="apply">换算</button>
    <output id="fahrenheit" aria-label="华氏温度" data-readout="华氏读值" for="celsius">32</output>
    <output id="freezing" for="celsius" data-fixed-readout>32</output>
    <script>
    document.querySelector('#next').onclick=()=>document.querySelector('#apply').hidden=false;
    document.querySelector('#apply').onclick=()=>{
      document.querySelector('#fahrenheit').value=String(32+1.8*Number(document.querySelector('#celsius').value));
      document.querySelector('#apply').hidden=true;
    };
    </script>`;
  const submitted=await finish(course,'workflow',await send(course,'workflow',staged,'先选温度，再点下一步和换算。','board_widget'));
  assert.equal(submitted.receipt.error,false,submitted.receipt.text);
  assert.deepEqual(JSON.parse(submitted.receipt.text).preview.interactions.filter(row=>row.action).map(row=>row.action),['next','apply']);
  await frame.locator('#celsius').selectOption('10');
  assert.equal(await frame.locator('#fahrenheit').innerText(),'32');
  await frame.locator('#next').click();
  await frame.locator('#apply').click();
  assert.equal(await frame.locator('#fahrenheit').innerText(),'50');
  assert.equal(await frame.locator('#freezing').innerText(),'32');
  report.workflowDom={at:'10',beforeSubmit:'32',afterSubmit:'50',fixed:'32'};

  const exploration=`<label>深度<input type="range" min="0" max="8" value="1" id="depth"></label>
    <p>到达深度 7 会看到提示</p><p id="hint"></p><script>
    document.querySelector('#depth').oninput=event=>{
      document.querySelector('#hint').textContent=event.target.value==='7'?'发现标记':'';
    };
    </script>`;
  const unsampled=await finish(course,'unsampled',await send(course,'unsampled',exploration,'搜索深度 7。','board_widget'));
  assert.equal(unsampled.receipt.error,false,unsampled.receipt.text);
  assert.match(JSON.parse(unsampled.receipt.text).preview.trial.note,/未观察到/);
  await frame.locator('#depth').press('Home');
  for(let step=0;step<7;step++)await frame.locator('#depth').press('ArrowRight');
  assert.equal(await frame.locator('#hint').innerText(),'发现标记');
  report.unsampledDom={at:'7',reading:'发现标记'};
  const oldRun=app.store.getRun(noop.runId);
  const frozen=app.store.getMessage(course.teacherId,oldRun.userMessageId).submission.board;
  assert.deepEqual(widgets(frozen),published.after.widget);
  const historical=frozen.pages.flatMap(sheet=>sheet.blocks).find(block=>block.id===card).widget;
  assert.equal(historical.state.observation.readouts['票数'],'6');
  report.historical={widgets:widgets(frozen),reading:'6'};
  console.log('Widget publication regression passed.',dir);
} finally {
  await save('report',report);
  await save('wire-selected',matching);
  await browser?.close();await app?.close();
  await new Promise(resolve=>provider.close(resolve));
  await rm(fixtureDir,{recursive:true,force:true});
}
