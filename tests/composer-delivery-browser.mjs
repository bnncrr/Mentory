import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {createApp} from '../server/app.mjs';

const dir = path.resolve('test-results', 'composer-delivery-' + Date.now());
await fs.mkdir(dir,{recursive:true});
process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve('.tools/browsers');
const {chromium} = createRequire(import.meta.url)('../.tools/node_modules/playwright');
let failCapture = false;
const app = await createApp({port:0,dataDir:dir,mock:true,snapshotService:{
  async capture(draft,{id}) {
    if (failCapture) {failCapture=false; throw new Error('练习截图暂时不可用');}
    return {id,pageId:draft.pageId,board:draft.board};
  },
}});
let browser;
try {
  const {course,teacher} = await app.store.createCourse({name:'推导课'});
  const reviewer = await app.store.addCourseTeacher(course.id,{name:'核对老师'});
  const board = app.store.getBoard(teacher.id);
  board.pages[0].blocks.push({id:'demo-range',type:'widget',title:'变化率',widget:{title:'变化率',html:'<label>速度 <input id="speed" type="range" min="1" max="10" value="3"></label>'}});
  await app.store.saveBoard(teacher.id,board,{expectedVersion:board.version});
  const base = await app.listen();
  browser = await chromium.launch();
  const page = await browser.newPage({viewport:{width:1360,height:860}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const sent = [];
  const input = page.locator('#message-input');
  const send = async () => {
    const request = page.waitForRequest(req => req.url()===base+'/api/messages' && req.method()==='POST');
    await page.getByRole('button',{name:'发送消息',exact:true}).click();
    return (await request).postDataJSON();
  };
  let intercept = 'lose-receipt';
  await page.route('**/api/messages', async route => {
    sent.push(route.request().postDataJSON());
    if (intercept === 'lose-receipt') {
      intercept='normal';
      const receipt = await route.fetch();
      assert.equal(receipt.status(),200);
      await route.abort('connectionreset');
    } else if (intercept === 'before-delivery') {
      intercept='normal';
      await route.abort('connectionreset');
    } else {
      await route.continue();
    }
  });
  await page.goto(base+'/#chat/'+teacher.id);
  await page.locator('#board-surface').waitFor();
  await page.locator('#file-input').setInputFiles({name:'作业.txt',mimeType:'text/plain',buffer:Buffer.from('求导')});
  await page.getByRole('button',{name:'移除附件'}).waitFor();
  const question = '请核对链式法则这一步';
  await input.fill(question);
  const original = await send();
  await page.locator('#toast').getByText(/尚未收到发送回执/).waitFor();
  await page.locator('.message.assistant .message-model').waitFor();
  await page.locator('#pinned-advisor button').click();
  await page.locator('#pinned-advisor [aria-current=page]').waitFor();
  await input.fill('另一间课堂的草稿');
  await page.locator('#active-tutors [data-teacher="'+teacher.id+'"]').click();
  await page.getByRole('heading',{name:teacher.name,exact:true}).waitFor();
  await page.frameLocator('iframe.widget-frame').first().locator('input').first().waitFor();
  await page.reload();
  await page.getByRole('heading',{name:teacher.name,exact:true}).waitFor();
  await page.locator('#message-input:enabled').waitFor();
  assert.equal(await input.inputValue(),question);
  await page.getByRole('button',{name:'移除附件'}).waitFor();
  await send();
  await page.waitForFunction(() => !document.querySelector('#message-input').value);
  assert.equal(sent.length,2);
  assert.deepEqual(sent[1],original);
  assert.equal(app.store.getMessages(teacher.id).filter(message=>message.role==='user' && message.text===question).length,1);
  assert.equal(Object.values(app.store.getSnapshot().runs).filter(run=>run.teacherId===teacher.id).length,1);

  const reconnect = async text => {
    await input.fill(text);
    intercept='before-delivery';
    const failed = await send();
    await page.waitForFunction(() => !document.querySelector('#message-input').disabled);
    return failed;
  };
  const first = await reconnect('需要改的问题');
  await input.fill('改成检查公式');
  const changed = await reconnect('改成检查公式');
  assert.notEqual(first.requestId,changed.requestId);
  await page.getByRole('button',{name:'红色画笔',exact:true}).click();
  const surface = await page.locator('#board-surface').boundingBox();
  await page.mouse.move(surface.x+70,surface.y+70);
  await page.mouse.down();
  await page.mouse.move(surface.x+115,surface.y+72,{steps:5});
  await page.mouse.up();
  const drawn = await reconnect('改成检查公式');
  assert.notEqual(drawn.requestId,changed.requestId);
  assert.equal(changed.submission,undefined,'纯文字重发不附板书');
  assert.equal(drawn.submission.board.pages[0].ink.length,1,'新增笔迹后必须随本条重发');
  const parameter=page.frameLocator('iframe.widget-frame').first().locator('input[type=range]').first();
  await parameter.focus();
  await parameter.press('ArrowRight');
  const adjusted = await reconnect('改成检查公式');
  assert.notEqual(adjusted.requestId,drawn.requestId);
  await page.locator('#composer-model-button').click();
  const patch = page.waitForResponse(response => response.request().method()==='PATCH' && response.url().endsWith('/model'));
  await page.locator('#composer-model-efforts input[value="high"] + span').click();
  await patch;
  await input.click();
  const switched = await reconnect('改成检查公式');
  assert.notEqual(switched.requestId,adjusted.requestId);
  assert.equal(switched.modelSelection.effort,'high');

  failCapture=true;
  const failedBody = await send();
  assert.deepEqual(failedBody,switched);
  await page.getByRole('button',{name:'继续这次辅导',exact:true}).waitFor();
  assert.equal(await input.inputValue(),'');
  const before = app.store.getMessages(teacher.id).filter(m=>m.role==='user').length;
  await page.getByRole('button',{name:'继续这次辅导',exact:true}).click();
  await page.waitForFunction(() => document.querySelectorAll('.message.assistant .message-model').length===2);
  assert.equal(app.store.getMessages(teacher.id).filter(m=>m.role==='user').length,before);
  // Boards with many blocks can exceed Web Storage's per-origin limit.
  await page.evaluate(async () => {
    const {rememberDelivery} = await import('/composer-delivery.js');
    await rememberDelivery({teacherId:'large-board-test',requestId:'large-board-request',submission:{html:'x'.repeat(7*1024*1024)}});
  });
  await page.reload();
  await page.locator('#board-surface').waitFor();
  assert.equal(await page.evaluate(async () => {
    const {pendingDelivery,forgetDelivery} = await import('/composer-delivery.js');
    const saved = await pendingDelivery('large-board-test');
    forgetDelivery('large-board-test');
    return saved.submission.html.length;
  }),7*1024*1024);
  const currentDraft='保存黑板期间保留这间课的草稿';
  await input.fill(currentDraft);
  const inkBefore=app.store.getBoard(teacher.id).pages[0].ink.length;
  const boardGate=async error=>{
    const release=Promise.withResolvers();
    const routePath='/api/boards/'+encodeURIComponent(teacher.id);
    const started=page.waitForRequest(req=>new URL(req.url()).pathname===routePath&&req.method()==='POST',{timeout:8000});
    await page.route('**'+routePath,async route=>{
      await release.promise;
      if(error)await route.fulfill({status:500,json:{error}});
      else await route.continue();
    },{times:1});
    return {started,release:release.resolve};
  };
  const advisor=page.locator('#pinned-advisor button');
  const failure=await boardGate('测试保存暂时失败');
  await page.getByRole('button',{name:'红色画笔',exact:true}).click();
  const rect=await page.locator('#board-surface').boundingBox();
  await page.mouse.move(rect.x+70,rect.y+70);
  await page.mouse.down();
  await page.mouse.move(rect.x+120,rect.y+70,{steps:4});
  await page.mouse.up();
  await advisor.click();
  await failure.started;
  try{
    await page.getByText('正在保存当前黑板…',{exact:true}).waitFor();
    assert.equal(await input.isDisabled(),true);
    assert.equal(await page.locator('#send-button').isDisabled(),true);
    await page.keyboard.insertText('切换期间的输入');
    assert.equal(await input.inputValue(),currentDraft);
  }finally{failure.release();}
  await page.locator('#toast').getByText('测试保存暂时失败',{exact:true}).waitFor();
  await page.locator('#message-input:enabled').waitFor();
  assert.equal(await input.inputValue(),currentDraft);
  assert.equal(app.store.getBoard(teacher.id).pages[0].ink.length,inkBefore);
  const retry=await boardGate();
  await advisor.click();
  await retry.started;
  try{
    await page.locator('#active-tutors [data-teacher="'+reviewer.id+'"]').click();
    assert.equal(await input.isDisabled(),true);
  }finally{retry.release();}
  await page.getByRole('heading',{name:reviewer.name,exact:true}).waitFor();
  await page.locator('#message-input:enabled').waitFor();
  assert.equal(await input.inputValue(),'');
  assert.equal(app.store.getBoard(teacher.id).pages[0].ink.length,inkBefore+1);
  await page.locator('#active-tutors [data-teacher="'+teacher.id+'"]').click();
  await page.locator('#message-input:enabled').waitFor();
  assert.equal(await input.inputValue(),currentDraft);
  await page.locator('#pinned-advisor button').click();
  await page.locator('#pinned-advisor [aria-current=page]').waitFor();
  assert.equal(await input.inputValue(),'另一间课堂的草稿');
  assert.deepEqual(errors,[]);
  console.log(dir);
} finally {
  await browser?.close();
  await app.close();
}
