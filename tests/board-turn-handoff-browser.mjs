import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import path from 'node:path';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve('.tools/browsers');
const {chromium} = createRequire(import.meta.url)('../.tools/node_modules/playwright');
const output = await fs.mkdtemp(path.resolve('test-results/board-handoff-'));
const dataDir = path.join(output,'data'), keyFile = path.join(output,'synthetic-key');
await fs.writeFile(keyFile,'synthetic-board-handoff-key');
const steps = [], requests = [], errors = [], releases = [];
const wire = createServer(async (request,response) => {
  if(!request.url.endsWith('/messages'))return response.end('{}');
  let body='';
  for await(const chunk of request)body+=chunk;
  requests.push(JSON.parse(body));
  const step=steps.shift();
  if(step?.gate)await step.gate.promise;
  respond(response,step?.reply||{text:'不应出现额外的推理请求'});
});
await new Promise(resolve=>wire.listen(0,'127.0.0.1',resolve));
const app=await createApp({port:0,previousPort:0,dataDir,keyFile,lessonReview:false,baseUrl:'http://127.0.0.1:'+wire.address().port});
const browser=await chromium.launch();
const report={browser:browser.version(),node:process.version};

try {
  const base=await app.listen();
  assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(new URL(base).port,'3210');
  const context=await browser.newContext({viewport:{width:1440,height:900},hasTouch:true,acceptDownloads:true});
  const a=await context.newPage(), b=await context.newPage();
  for(const page of [a,b])page.on('pageerror',e=>errors.push(e.message));
  await a.goto(base);
  await a.locator('#add-course').click(); await a.getByRole('button',{name:'手动创建课程',exact:true}).click();
  await a.locator('#course-form [name=name]').fill('合成课堂 · 师生轮流写板');
  await a.getByRole('button',{name:'创建课程与私教'}).click();
  await a.locator('#board-surface').waitFor();
  const {teacherId}=app.store.getState().courses[0];
  const route=base+'/api/boards/'+encodeURIComponent(teacherId);
  const serverBoard=()=>app.store.getBoard(teacherId);
  const live=page=>page.evaluate(()=>window.MindAlongBoard.board);
  const readStroke=(board,color)=>board.pages.flatMap(page=>page.ink).filter(stroke=>stroke.color===color);
  const draftButton=page=>page.locator('#board-drafts');
  const dialog=page=>page.getByRole('dialog',{name:'找回未保存的笔迹'});
  const merge=page=>dialog(page).getByRole('button',{name:'合并到原页',exact:true});
  const ready=page=>page.locator('#turn-label').getByText('可以书写',{exact:true}).waitFor();
  const occupied=page=>page.locator('#turn-label').getByText('老师在回复',{exact:true}).waitFor();
  const screenshot=(page,name)=>page.screenshot({path:path.join(output,name+'.png'),animations:'disabled'});
  const showDraft=async page=>{await draftButton(page).click();await dialog(page).waitFor();};
  const download=async page=>{
    const arrival=page.waitForEvent('download');
    await dialog(page).getByRole('link',{name:'下载笔迹副本'}).click();
    return JSON.parse(await fs.readFile(await (await arrival).path(),'utf8'));
  };
  const load=async page=>{await page.goto(a.url());await ready(page);await page.locator('#board-surface').waitFor();};
  const post=page=>{
    const result=page.waitForResponse(response=>response.url()===route&&response.request().method()==='POST');
    void result.catch(()=>{});
    return result;
  };
  const saved=page=>page.waitForFunction(()=>document.querySelector('#board-saved')?.textContent==='已保存');
  const blue='#357cb1', green='#2d8768', purple='#775fa7';
  const {id:originalPage}=serverBoard().pages[0];
  let bPosts=0;
  b.on('request',request=>{if(request.url()===route&&request.method()==='POST')bPosts++;});
  await load(b);
  const installPointerLog=()=>b.evaluate(()=>{
    const alreadyInstalled=!!window.boardTestPointerEvents;
    window.boardTestPointerEvents=[];
    if(alreadyInstalled)return;
    for(const kind of ['pointerup','pointercancel'])document.addEventListener(kind,event=>{
      if(event.target.closest('#board-viewport'))window.boardTestPointerEvents.push({kind,pointer:event.pointerType,turn:document.querySelector('#turn-label').textContent});
    },{capture:true});
  });
  const pointerLog=()=>b.evaluate(()=>window.boardTestPointerEvents);
  await installPointerLog();

  async function teacherTurn(question,reply,followup){
    await a.waitForFunction(version=>window.MindAlongBoard?.board?.version===version,serverBoard().version);
    const gate=Promise.withResolvers();
    releases.push(gate.resolve);
    steps.push({gate,reply});
    if(followup)steps.push({reply:followup});
    await a.locator('#message-input').fill(question);
    await a.locator('#message-input').press('Enter');
    await occupied(b);
    return async()=>{
      gate.resolve();
      const final=followup||reply;
      if(final.text)await b.locator('.message.assistant').getByText(final.text,{exact:true}).waitFor();
      await ready(b);
      await a.locator('#message-input:enabled').waitFor();
    };
  }

  const paper=()=>b.locator('#board-surface').boundingBox();
  async function mouseStroke(y,{draw=true}={}){
    const box=await paper();
    await b.mouse.move(box.x+118,box.y+y);
    await b.mouse.down();
    if(draw)await b.mouse.move(box.x+226,box.y+y+18,{steps:7});
    return box;
  }
  const cdp=await context.newCDPSession(b);
  const touch=(type,x,y)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:x===undefined?[]:[{x,y,radiusX:2,radiusY:2,force:1}]});
  async function touchStroke(y){
    const box=await paper();
    await touch('touchStart',box.x+120,box.y+y);
    for(let i=1;i<=8;i++)await touch('touchMove',box.x+120+i*10,box.y+y+i*2);
    return box;
  }

  await b.getByRole('button',{name:'蓝色画笔',exact:true}).click();
  const mouseBox=await mouseStroke(168);
  const [mouseStrokeBefore]=readStroke(await live(b),blue);
  assert.ok(mouseStrokeBefore.points.length>4);
  const scale=mouseBox.width/serverBoard().pages[0].width;
  assert.ok(Math.abs(mouseStrokeBefore.points.at(-1)[0]*scale-226)<1.5);
  assert.ok(Math.abs(mouseStrokeBefore.points.at(-1)[1]*scale-186)<1.5);
  let finish=await teacherTurn('请口头讲解这道合成题',{text:'合成课堂第一轮口头答复'});
  // A late release following an additional pointer move cannot add samples.
  await b.mouse.move(mouseBox.x+300,mouseBox.y+216,{steps:4});
  await b.mouse.up();
  assert.deepEqual(await pointerLog(),[{kind:'pointerup',pointer:'mouse',turn:'老师在回复'}]);
  await draftButton(b).waitFor();
  assert.equal(bPosts,0);
  assert.equal(readStroke(serverBoard(),blue).length,0);
  await screenshot(b,'mouse-handoff-during-teacher');
  await b.reload();
  await occupied(b);
  await draftButton(b).waitFor();
  await finish();
  await showDraft(b);
  const mouseDraft=await download(b), [savedMouse]=readStroke(mouseDraft.board,blue);
  assert.equal(mouseDraft.board.currentPageId,originalPage);
  assert.equal(savedMouse.author,'student');
  assert.deepEqual(savedMouse.points,mouseStrokeBefore.points);
  assert.equal(savedMouse.id,mouseStrokeBefore.id);
  await screenshot(b,'mouse-handoff-preview-after-reload');
  const teacherLatest=serverBoard();
  await b.route(route,async interception=>{
    const ack=await interception.fetch();
    assert.equal(ack.status(),200);
    await interception.abort('connectionreset');
  },{times:1});
  await merge(b).click();
  await dialog(b).getByText(/fetch|network|连接/i).waitFor();
  assert.deepEqual(readStroke(serverBoard(),blue),[savedMouse]);
  await merge(b).click();
  await dialog(b).waitFor({state:'hidden'});
  await draftButton(b).waitFor({state:'hidden'});
  assert.deepEqual(readStroke(serverBoard(),blue),[savedMouse]);
  assert.deepEqual(serverBoard().pages[0].blocks,teacherLatest.pages[0].blocks);
  const fresh=await context.newPage();
  await load(fresh);
  assert.deepEqual(readStroke(await live(fresh),blue),[savedMouse]);
  await fresh.close();
  // The merged stroke protects its page from replacement. Run the replacement
  // race on fresh paper, and verify that the original survives both operations.
  const freshPaper=post(b);
  await b.locator('#new-page').click();
  await b.getByLabel('这一页的主题').fill('准备下一题');
  await b.getByLabel('这一页的主题').press('Enter');
  assert.equal((await freshPaper).status(),200);
  await saved(b);
  const replacementPage=serverBoard().pages[1].id;
  report.mouse={stroke:savedMouse,pageId:originalPage,zeroPostsDuringLock:true,refreshedDuringLock:true,lostRecoveryAckRetried:true};

  await installPointerLog();
  await b.getByRole('button',{name:'绿色画笔',exact:true}).click();
  const touchBox=await touchStroke(213), [touchStrokeBefore]=readStroke(await live(b),green);
  assert.ok(touchStrokeBefore.points.length>4);
  finish=await teacherTurn('请在板上换成一道新合成题',{tool:'board_write',input:{title:'老师的新题',blockId:'teacher-replacement',markdown:'求 $x^2=4$ 的实根。'}},{text:'合成课堂第二轮写板完成'});
  const beforeTouchRelease=bPosts;
  await touch('touchMove',touchBox.x+252,touchBox.y+247);
  await touch('touchEnd');
  assert.deepEqual(await pointerLog(),[{kind:'pointerup',pointer:'touch',turn:'老师在回复'}]);
  await draftButton(b).waitFor();
  assert.equal(bPosts,beforeTouchRelease);
  await finish();
  await b.locator('#board-surface').getByText('老师的新题',{exact:true}).first().waitFor();
  const replaced=serverBoard();
  assert.deepEqual(readStroke(replaced,blue),[{...savedMouse,anchor:{...savedMouse.anchor,observedAt:'last-view'}}]);
  assert.equal(replaced.pages[1].blocks[0].id,'teacher-replacement');
  assert.equal(readStroke(replaced,green).length,0);
  await showDraft(b);
  await screenshot(b,'touch-handoff-teacher-replacement');
  assert.ok(await merge(b).isDisabled());
  const [savedTouch]=readStroke((await download(b)).board,green);
  assert.deepEqual(savedTouch.points,touchStrokeBefore.points);
  assert.equal(savedTouch.id,touchStrokeBefore.id);
  const copying=post(b);
  await dialog(b).getByRole('button',{name:'复制到新黑板页',exact:true}).click();
  assert.equal((await copying).status(),200);
  await dialog(b).waitFor({state:'hidden'});
  assert.deepEqual(serverBoard().pages.slice(0,2),replaced.pages);
  assert.deepEqual(readStroke(serverBoard(),green),[savedTouch]);
  report.touch={stroke:savedTouch,replacedPageId:replacementPage,copiedPageId:serverBoard().pages[2].id,teacherContentIntact:true};

  // An actual Chromium touchcancel retains the last move while the board is idle.
  await draftButton(b).waitFor({state:'hidden'});
  await installPointerLog();
  await b.getByRole('button',{name:'紫色画笔',exact:true}).click();
  await touchStroke(275);
  const [beforeCancellation]=readStroke(await live(b),purple);
  const cancelledSave=post(b);
  await touch('touchCancel');
  assert.equal((await cancelledSave).status(),200);
  await saved(b);
  assert.deepEqual(await pointerLog(),[{kind:'pointercancel',pointer:'touch',turn:'可以书写'}]);
  const [afterCancellation]=readStroke(serverBoard(),purple);
  assert.deepEqual(afterCancellation.points,beforeCancellation.points);
  assert.equal(afterCancellation.id,beforeCancellation.id);

  // Taking over a stationary pen, or starting an input while locked, leaves no marks.
  await b.getByRole('button',{name:'黄色画笔',exact:true}).click();
  await mouseStroke(318,{draw:false});
  finish=await teacherTurn('请再口头说明一下',{text:'合成课堂第三轮口头答复'});
  await b.mouse.up();
  const afterPoint=bPosts;
  const lockedBox=await touchStroke(352);
  await finish();
  await touch('touchMove',lockedBox.x+246,lockedBox.y+383);
  await touch('touchEnd');
  assert.equal(bPosts,afterPoint);
  await draftButton(b).waitFor({state:'hidden'});
  assert.equal(readStroke(serverBoard(),'#ab7f30').length,0);

  // Undo, redo, arrow, text and eraser continue to use the live page.
  const purpleAfterSubmission=readStroke(serverBoard(),purple);
  const undo=post(b);
  await b.getByRole('button',{name:'撤销最后一次笔迹或文字',exact:true}).click();
  assert.equal((await undo).status(),200);
  await saved(b);
  assert.equal(readStroke(serverBoard(),purple).length,0);
  const redo=post(b);
  await b.locator('#redo-ink').click();
  assert.equal((await redo).status(),200);
  await saved(b);
  assert.deepEqual(readStroke(serverBoard(),purple),purpleAfterSubmission);
  await b.locator('[data-tool="arrow"]').click();
  const arrow=post(b);
  await mouseStroke(402);
  await b.mouse.up();
  assert.equal((await arrow).status(),200);
  await saved(b);
  assert.equal(readStroke(serverBoard(),'#ab7f30')[0].kind,'arrow');
  await b.locator('[data-tool="text"]').click();
  await b.locator('#board-surface').click({position:{x:118,y:330}});
  await b.getByLabel('黑板文字').fill('这一步要移项');
  const note=post(b);
  await b.getByRole('button',{name:'放到黑板上',exact:true}).click();
  assert.equal((await note).status(),200);
  await saved(b);
  assert.ok(serverBoard().pages.flatMap(page=>page.notes).some(item=>item.text==='这一步要移项'));
  await b.getByRole('button',{name:'橡皮擦'}).click();
  const eraseBox=await paper();
  const erased=post(b);
  await b.mouse.click(eraseBox.x+118,eraseBox.y+402);
  assert.equal((await erased).status(),200);
  await saved(b);
  assert.equal(readStroke(serverBoard(),'#ab7f30').length,0);
  report.idle={cancelledTouch:afterCancellation,discardedInterruptedPoint:true,discardedLockedStart:true,undoRedo:true,arrow:true,text:true,eraser:true};

  // A previous save can still be in flight when the next gesture is cut short.
  await b.locator('#new-page').click();
  await b.getByLabel('这一页的主题').fill('并发保存的合成空页');
  const createdPage=post(b);
  await b.locator('#new-page-form').getByRole('button',{name:'新建黑板页',exact:true}).click();
  assert.equal((await createdPage).status(),200);
  await saved(b);
  const red='#d65c56', pendingSave=Promise.withResolvers(), sendPrevious=Promise.withResolvers();
  releases.push(sendPrevious.resolve);
  await b.route(route,async interception=>{
    pendingSave.resolve();
    await sendPrevious.promise;
    await interception.continue();
  },{times:1});
  const rejectedSave=post(b);
  await b.getByRole('button',{name:'红色画笔',exact:true}).click();
  await mouseStroke(110);
  const [firstStroke]=readStroke(await live(b),red);
  await b.mouse.up();
  await pendingSave.promise;
  await mouseStroke(150);
  const secondStroke=readStroke(await live(b),red).at(-1);
  assert.notEqual(firstStroke.id,secondStroke.id);
  finish=await teacherTurn('请讲解保存中的合成题',{text:'合成课堂第四轮口头答复'});
  await b.mouse.up();
  sendPrevious.resolve();
  const rejected=await rejectedSave;
  assert.equal(rejected.status(),409);
  assert.equal((await rejected.json()).code,'TURN_BUSY');
  await draftButton(b).getByText('找回未保存的笔迹 (2)',{exact:true}).waitFor();
  await finish();
  const restored=[];
  for(const expected of [secondStroke,firstStroke]){
    await showDraft(b);
    const marks=readStroke((await download(b)).board,red);
    assert.equal(marks.length,1);
    const [exported]=marks;
    assert.equal(exported.id,expected.id);
    assert.deepEqual(exported.points,expected.points);
    const recovery=post(b);
    await merge(b).click();
    assert.equal((await recovery).status(),200);
    await dialog(b).waitFor({state:'hidden'});
    restored.push(exported);
  }
  await draftButton(b).waitFor({state:'hidden'});
  assert.deepEqual(readStroke(serverBoard(),red),restored);
  report.overlappingSave={rejectedStatus:409,recoveredStrokeIds:restored.map(stroke=>stroke.id)};

  // The mock provider gates the turn while the fixture removes the student's source page.
  const selectedPage=post(b);
  await b.locator('#board-page-select').selectOption(originalPage);
  assert.equal((await selectedPage).status(),200);
  await saved(b);
  await b.getByRole('button',{name:'黄色画笔',exact:true}).click();
  await touchStroke(235);
  const pageBeforeDelete=(await live(b)).pages.find(page=>page.id===originalPage);
  const deletionStroke=pageBeforeDelete.ink.at(-1);
  finish=await teacherTurn('请继续这堂合成课',{text:'合成课堂第五轮答复'});
  const boardToDelete=serverBoard();
  boardToDelete.pages=boardToDelete.pages.filter(page=>page.id!==originalPage);
  boardToDelete.currentPageId=boardToDelete.pages[0].id;
  await app.store.saveBoard(teacherId,boardToDelete,{expectedVersion:boardToDelete.version});
  await touch('touchCancel');
  await finish();
  await b.waitForFunction(id=>!window.MindAlongBoard.board.pages.some(page=>page.id===id),originalPage);
  await showDraft(b);
  assert.ok(await merge(b).isDisabled());
  const deletedSource=(await download(b)).board.pages.find(page=>page.id===originalPage);
  assert.deepEqual(deletedSource.ink.at(-1).points,deletionStroke.points);
  assert.equal(deletedSource.ink.at(-1).id,deletionStroke.id);
  const copyDeleted=post(b);
  await dialog(b).getByRole('button',{name:'复制到新黑板页',exact:true}).click();
  assert.equal((await copyDeleted).status(),200);
  await dialog(b).waitFor({state:'hidden'});
  const recoveredPage=serverBoard().pages.at(-1);
  assert.deepEqual(serverBoard().pages.slice(0,-1),boardToDelete.pages);
  assert.equal(recoveredPage.ink.at(-1).id,deletionStroke.id);
  assert.ok(!serverBoard().pages.some(page=>page.id===originalPage));
  report.deletedPage={originalPage,recoveredPage:recoveredPage.id,strokeId:deletionStroke.id};

  assert.deepEqual(errors,[]);
  assert.equal(requests.length,6);
  assert.equal(steps.length,0);
  report.teacherRequests=requests.length;
  await fs.writeFile(path.join(output,'verified.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({output,...report}));
} finally {
  for(const release of releases)release();
  await browser.close();
  wire.closeAllConnections();
  await Promise.all([app.close(),new Promise(resolve=>wire.close(resolve))]);
}
