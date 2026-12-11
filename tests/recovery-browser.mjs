// Browser recovery QA against an isolated explicit mock app. No external API calls.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createApp} from '../server/app.mjs';
import {taxWidgetFixture} from './fixtures/mock-teachware.mjs';
const root=path.resolve('.');process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(root,'.tools/browsers');
const require=createRequire(import.meta.url),{chromium}=require('../.tools/node_modules/playwright');
const dir=path.join(root,'test-results/recovery-browser',String(Date.now()));await fs.mkdir(dir,{recursive:true});
const app=await createApp({port:0,dataDir:path.join(dir,'data'),mock:true});let browser,page;
const evidence={startedAt:new Date().toISOString(),mode:'isolated-mock',checks:[],findings:[],pageErrors:[],screenshots:[]};
const record=(name,passed=true,details={})=>{evidence.checks.push({name,passed,...details});if(!passed)evidence.findings.push({name,...details});console.log(`${passed?'✓':'FINDING'} ${name}${!passed?' '+JSON.stringify(details):''}`);};
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(predicate,label,timeout=20000)=>{const end=Date.now()+timeout;for(;;){const value=await predicate();if(value)return value;if(Date.now()>end)throw new Error('等待超时：'+label);await delay(40);}};
const sseResponses=new Set();let sseOpened=0;app.server.on('request',(req,res)=>{if(req.url==='/api/events'){sseResponses.add(res);sseOpened++;res.on('close',()=>sseResponses.delete(res));}});
try{
  const url=await app.listen();evidence.url=url;
  browser=await chromium.launch({headless:true});page=await browser.newPage({viewport:{width:1440,height:1000}});page.on('pageerror',error=>evidence.pageErrors.push(error.message));
  const screenshot=async name=>{const file=path.join(dir,name+'.png');await page.screenshot({path:file});evidence.screenshots.push(file);};
  const waitRun=async(id,terminal=['complete','error','cancelled','interrupted'])=>until(()=>{const run=app.store.getRun(id);return terminal.includes(run?.status)?run:false;},'运行结束 '+id);
  const startUI=async text=>{await page.getByLabel('给老师发消息').fill(text);const responsePending=page.waitForResponse(r=>r.url()===url+'/api/messages'&&r.request().method()==='POST',{timeout:45000});await page.getByRole('button',{name:'发送消息',exact:true}).click();const response=await responsePending,body=await response.json();assert.ok(response.ok(),body.error);return body.runId;};
  const waitStudent=()=>page.locator('#message-input:enabled').waitFor();
  await page.goto(url);await page.locator('#add-course').click(); await page.getByRole('button',{name:'手动创建课程',exact:true}).click();await page.getByLabel('课程名称').fill('恢复验收');await page.getByRole('button',{name:'创建课程与私教'}).click();await page.locator('#header-title .classroom-course').getByText('恢复验收',{exact:true}).waitFor();
  const course=app.store.getState().courses.find(c=>c.name==='恢复验收'),teacherId=course.teacherId;evidence.teacherId=teacherId;
  const startingBoard=app.store.getBoard(teacherId);
  startingBoard.pages[0].blocks.push(taxWidgetFixture());
  const seededBoard=await app.store.saveBoard(teacherId,startingBoard,{expectedVersion:startingBoard.version});
  await page.reload();
  await page.waitForFunction(version=>window.MindAlongBoard.board?.version===version,seededBoard.version);
  const seeded=await startUI('请从这个教具开始。');assert.equal((await waitRun(seeded)).status,'complete');await waitStudent();await page.locator('iframe.widget-frame').first().waitFor();
  await page.getByRole('button',{name:'红色画笔',exact:true}).click();const surface=page.locator('#board-surface');const box=await surface.boundingBox();await page.mouse.move(box.x+95,box.y+150);await page.mouse.down();await page.mouse.move(box.x+145,box.y+165,{steps:8});await page.mouse.up();await page.waitForFunction(()=>document.querySelector('#board-saved').textContent==='已保存');const inkBefore=app.store.getBoard(teacherId).pages[0].ink.length;assert.equal(inkBefore,1);
  const failed=await startUI('这份原答要保留 [[fail]]');assert.equal((await waitRun(failed)).status,'error');await page.locator(`button[data-retry="${failed}"]`).waitFor();await page.getByText(/暂时连不上模型服务/).first().waitFor();await screenshot('01-error-visible');
  const retryUrl=url+`/api/runs/${failed}/retry`;
  const retryPreview=page.waitForResponse(r=>r.url()===retryUrl&&r.request().method()==='GET');
  const retryResponse=page.waitForResponse(r=>r.url()===retryUrl&&r.request().method()==='POST');
  void retryResponse.catch(()=>{});
  await page.locator(`button[data-retry="${failed}"]`).click();
  const preview=await retryPreview;
  const previewBody=await preview.json();
  assert.equal(preview.status(),200,previewBody.error);
  assert.equal(previewBody.mode,'retry');
  const retriedId=(await(await retryResponse).json()).runId;
  assert.equal((await waitRun(retriedId)).status,'error');
  await page.locator(`button[data-retry="${retriedId}"]`).waitFor();
  assert.equal(app.store.getMessages(teacherId).filter(m=>m.role==='user'&&m.text.includes('[[fail]]')).length,1);assert.equal(app.store.getBoard(teacherId).pages[0].ink.length,inkBefore);
  await waitStudent();const recovered=await startUI('连接恢复后，请接着我的原答继续。');assert.equal((await waitRun(recovered)).status,'complete');await waitStudent();record('实际UI显示模型错误、重试保留唯一原答与笔迹，随后可以正常继续',true,{failedRun:failed,retryRun:retriedId,recoveredRun:recovered});

  // A fresh failure lets the simultaneous retry requests exercise admission,
  // rather than merely querying a retry created earlier by the UI.
  const concurrentFailure=await startUI('并发重试的同一份原答 [[fail]]');assert.equal((await waitRun(concurrentFailure)).status,'error');await page.locator(`button[data-retry="${concurrentFailure}"]`).waitFor();
  const attempts=await page.evaluate(async runId=>Promise.all([0,1].map(async()=>{const response=await fetch(`/api/runs/${runId}/retry`,{method:'POST',headers:{'Content-Type':'application/json','X-Mentory-Workspace':(await (await fetch('/api/state?summary=1')).json()).workspace.id},body:'{}'});return {status:response.status,body:await response.json()};})),concurrentFailure);
  assert.deepEqual(attempts.map(a=>a.status),[200,200]);const retryIds=[...new Set(attempts.map(a=>a.body.runId))];assert.equal(retryIds.length,1);await waitRun(retryIds[0]);assert.equal(Object.values(app.store.getSnapshot().runs).filter(run=>run.retryOf===concurrentFailure).length,1);record('两个并发retry请求只建立一个子轮次，原答不重复',true,{originalRun:concurrentFailure,replies:attempts});await waitStudent();

  await page.getByRole('button',{name:'操作教具',exact:true}).click();const frame=page.frameLocator('iframe.widget-frame').first();const parameter=frame.locator('#demand');const valueBefore=await parameter.inputValue();
  const slow=await startUI('保留当前教具和红笔，我在等待 [[slow]]');await until(()=>app.store.getRun(slow)?.status==='running','慢请求运行');await page.getByRole('button',{name:'停止本轮',exact:true}).waitFor();
  const busyControls=await page.evaluate(()=>({input:document.querySelector('#message-input').disabled,send:document.querySelector('#send-button').disabled,pen:document.querySelector('[data-color="#d65c56"]').disabled,readOnly:document.querySelector('#board-surface').classList.contains('board-locked'),pointer:getComputedStyle(document.querySelector('iframe.widget-frame')).pointerEvents}));
  assert.equal(busyControls.input,true);assert.equal(busyControls.send,true);assert.equal(busyControls.pen,true);assert.equal(busyControls.readOnly,true);assert.equal(busyControls.pointer,'none');
  // Focus mirrors reaching the iframe with keyboard navigation; pointer-events
  // alone does not make an embedded control immutable.
  await parameter.focus();await page.keyboard.press('ArrowRight');await delay(650);const valueDuring=await parameter.inputValue();const keyboardLock={iframeInert:await page.locator('iframe.widget-frame').first().evaluate(frame=>frame.inert),parameterDisabled:await parameter.isDisabled()};
  record('老师期间输入、发送、彩笔按钮和iframe鼠标锁定',true,{runId:slow,...busyControls});record('老师期间iframe键盘参数不能改变',valueDuring===valueBefore&&(keyboardLock.iframeInert||keyboardLock.parameterDisabled),{before:valueBefore,after:valueDuring,...keyboardLock});await screenshot('02-teacher-turn-lock');
  const countBeforeStop=app.store.getMessages(teacherId).length;await page.getByRole('button',{name:'停止本轮',exact:true}).click();assert.equal((await waitRun(slow)).status,'cancelled');await waitStudent();assert.equal(app.store.getMessages(teacherId).length,countBeforeStop);assert.equal(app.store.getBoard(teacherId).pages[0].ink.length,inkBefore);await screenshot('03-stopped-preserves-work');
  const afterStop=await startUI('停止后继续，从我原来的红笔开始。');assert.equal((await waitRun(afterStop)).status,'complete');await waitStudent();record('停止慢请求保留消息、黑板与笔迹，停止后可再次辅导',true,{cancelledRun:slow,recoveredRun:afterStop});

  const pending=await startUI('刷新和重连时仍在处理的原答 [[slow]]');await until(()=>app.store.getRun(pending)?.status==='running','刷新前待处理run');await page.reload();await page.locator('#header-title .classroom-course').getByText('恢复验收',{exact:true}).waitFor();await page.getByRole('button',{name:'停止本轮',exact:true}).waitFor();assert.equal(await page.getByLabel('给老师发消息').isDisabled(),true);assert.equal(app.store.getBoard(teacherId).pages[0].ink.length,inkBefore);
  record('刷新后同一老师的待处理轮次可见且继续锁定，红笔恢复',true,{runId:pending});
  await until(()=>sseResponses.size && !page.isClosed(),'当前页已重新接上消息流');
  app.emit({type:'delta',teacherId,runId:pending,text:'正在核对单位。'});
  await page.waitForFunction(()=>document.querySelector('[data-stream-message]')?.textContent.includes('正在核对单位。'));
  app.emit({type:'delta',teacherId,runId:pending,replace:true,text:''});
  await page.waitForFunction(()=>!document.querySelector('[data-stream-message]'));
  app.emit({type:'delta',teacherId,runId:pending,text:'系数要保留单位。'});
  await page.waitForFunction(()=>document.querySelector('[data-stream-message] .message-content')?.textContent.trim()==='系数要保留单位。');
  record('工具草稿撤回后，浏览器从空白继续显示同一轮的口头讲解');
  const openedBefore=sseOpened;for(const response of [...sseResponses])response.destroy();await page.locator('.status-dot.offline').waitFor({timeout:5000});await until(()=>sseOpened>openedBefore,'EventSource自动重连',10000);await page.waitForFunction(()=>!document.querySelector('.status-dot').classList.contains('offline'));assert.equal(app.store.getRun(pending).status,'running');assert.equal(await page.getByLabel('给老师发消息').isDisabled(),true);await screenshot('04-sse-reconnected-pending');record('SSE真实断流后自动重连，待处理轮次不丢失也不重复',true,{runId:pending,connectionsBefore:openedBefore,connectionsAfter:sseOpened});

  const historyProbe=await page.locator('#messages [data-message-id]').first().evaluate(el=>{
    const container=el.querySelector('.message-content'),walker=document.createTreeWalker(container,NodeFilter.SHOW_TEXT);
    let node;
    while((node=walker.nextNode())&&!node.textContent.trim()){}
    const range=document.createRange();range.selectNodeContents(node);
    getSelection().removeAllRanges();getSelection().addRange(range);
    window.__readingHistoryNode=el;window.__readingHistoryTextNode=node;
    return getSelection().toString();
  });
  for(const chunk of ['回归检查：','只更新这一条流式回复。']){
    const payload={type:'delta',teacherId,runId:pending,text:chunk};
    app.emit(payload);
    await page.waitForFunction(text=>document.querySelector('[data-stream-message] .message-content')?.textContent.includes(text),chunk);
  }
  const refreshed=page.waitForResponse(r=>r.url().includes('/api/teachers/'+encodeURIComponent(teacherId)+'?summary=1'));
  app.emit({type:'state'});
  await refreshed;await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await page.evaluate(()=>window.__readingHistoryNode===document.querySelector('#messages [data-message-id]')&&getSelection().anchorNode===window.__readingHistoryTextNode&&getSelection().toString()),historyProbe);
  await page.evaluate(()=>getSelection().removeAllRanges());
  const priorBoard=page.locator('#messages [data-snapshot]').first();
  await priorBoard.focus();
  app.emit({type:'delta',teacherId,runId:pending,text:'焦点检查。'});
  await page.waitForFunction(()=>document.querySelector('[data-stream-message]')?.textContent.includes('焦点检查。'));
  assert.equal(await priorBoard.evaluate(el=>document.activeElement===el),true);
  record('逐字回复与后台刷新保留原历史节点、阅读选区及键盘焦点');
  const tutorAnswer='先说说你在这一步的想法。黑板保留了当前内容';await page.locator('[data-teacher="advisor"]').click();await page.getByRole('heading',{name:'班主任',exact:true}).waitFor();await until(()=>page.getByLabel('给老师发消息').isEnabled(),'切换班主任可独立发言');
  const advisor=await startUI('班主任，我在等另一位老师时，请帮我整理目标。');assert.equal((await waitRun(advisor)).status,'complete');await until(()=>page.locator('#messages').innerText().then(text=>text.includes('我们先确定目标与时间')),'班主任自己的答复');
  assert.equal((await page.locator('#messages').innerText()).includes(tutorAnswer),false);assert.equal((await waitRun(pending)).status,'complete');await delay(400);assert.equal((await page.locator('#messages').innerText()).includes(tutorAnswer),false);assert.equal(await page.getByRole('heading',{name:'班主任',exact:true}).isVisible(),true);record('跨老师切换与同时辅导不混流：后台私教结束不污染班主任聊天',true,{tutorRun:pending,advisorRun:advisor});
  await page.locator(`[data-teacher="${teacherId}"]`).click();await page.locator('#header-title .classroom-course').getByText('恢复验收',{exact:true}).waitFor();await until(()=>page.locator('#messages').innerText().then(text=>text.includes(tutorAnswer)),'回到原私教的回复');await waitStudent();assert.equal(app.store.getMessages(teacherId).filter(m=>m.runId===pending&&m.role==='assistant').length,1);await screenshot('05-returned-to-same-tutor');record('后台结束后回原私教看到唯一回复，原答与黑板继续可用',true,{teacherId,runId:pending});
  record('浏览器没有未捕获脚本异常',evidence.pageErrors.length===0,{errors:evidence.pageErrors});evidence.passed=evidence.findings.length===0;
}catch(error){evidence.failure=error.stack;evidence.passed=false;console.error(error);if(page)await page.screenshot({path:path.join(dir,'failure.png')}).catch(()=>{});}finally{
  evidence.finishedAt=new Date().toISOString();evidence.dir=dir;await fs.writeFile(path.join(dir,'evidence.json'),JSON.stringify(evidence,null,2));await fs.writeFile(path.join(root,'test-results/recovery-browser-latest.json'),JSON.stringify(evidence,null,2));await browser?.close();await app.close();
}
if(!evidence.passed)process.exitCode=1;
