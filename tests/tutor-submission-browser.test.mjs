import assert from 'node:assert/strict';
import {glob, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {createApp} from '../server/app.mjs';
import {SnapshotService} from '../server/snapshots.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

test('普通私教从本课资料引用原页，无需黑板快照也进入原生轮次', {timeout:60000}, async t => {
  const root = await mkdtemp(join(tmpdir(),'mentory-tutor-submission-'));
  const dataDir = join(root,'learning');
  const keyFile = join(root,'synthetic-key');
  await writeFile(keyFile,'offline-tutor-submission',{mode:0o600});

  let reply = {text:'先列出每个可能的结果。'};
  const requests = [];
  const provider = createServer(async (req,res) => {
    if(!req.url.endsWith('/messages'))return res.end('{}');
    const chunks = [];
    for await (const part of req) chunks.push(part);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    respond(res,reply);
  });
  await new Promise(done=>provider.listen(0,'127.0.0.1',done));
  let app,browser;
  t.after(async ()=>{
    await browser?.close();
    await app?.close();
    provider.closeAllConnections();
    await new Promise(done=>provider.close(done));
    await rm(root,{recursive:true,force:true});
  });

  const prepareCapture = SnapshotService.prototype.prepareCapture;
  let allowCapture = false;
  const captures = t.mock.method(SnapshotService.prototype,'prepareCapture',function(...args){
    if(!allowCapture)throw Error('Synthetic blackboard renderer unavailable');
    return prepareCapture.apply(this,args);
  });
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.tools/browsers');
  const {chromium} = createRequire(import.meta.url)('../.tools/node_modules/playwright');
  browser = await chromium.launch();
  app = await createApp({port:0,previousPort:0,dataDir,keyFile,baseUrl:'http://127.0.0.1:'+provider.address().port,mock:false});
  const base = await app.listen();
  const {course,teacher} = await app.store.createCourse({name:'离线练习'});
  const print = await browser.newPage();
  await print.setContent('<section style="break-after:page">First page</section><section>Sample space practice on page two</section>');
  const pdf = await print.pdf();
  await print.close();
  const material = await app.store.uploadMaterial({courseId:course.id,name:'练习.pdf',data:pdf.toString('base64')});

  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(10000);
  const post = path=>page.waitForResponse(r=>r.url()===base+path&&r.request().method()==='POST');
  async function send(text) {
    await page.locator('#message-input').fill(text);
    const receipt = post('/api/messages');
    await page.getByRole('button',{name:'发送消息'}).click();
    const response = await receipt;
    return {status:response.status(),payload:response.request().postDataJSON(),body:await response.json()};
  }
  async function finished(runId){
    for(let attempt=0;attempt<350;attempt++){
      const run = app.store.getRun(runId);
      if(['complete','error','cancelled','interrupted'].includes(run?.status))return run;
      await delay(25);
    }
    assert.fail('原生轮次一直未结算 '+runId);
  }
  function expectSent(sent) {
    assert.equal(sent.status,200,JSON.stringify({error:sent.body.error,code:sent.body.code,
      runStatus:app.store.getRun(sent.body.runId)?.status,captures:captures.mock.callCount(),providerRequests:requests.length,
      references:app.store.getMessages(teacher.id).filter(m=>m.role==='user').at(-1)?.references?.map(ref=>ref.page)}));
    assert.equal(sent.payload.submission,undefined);
  }

  await page.goto(base+'/#chat/advisor');
  await page.locator('#message-input').fill('我已经写了一段');
  await page.locator('[data-prompt]').first().click();
  assert.equal(await page.locator('#message-input').inputValue(),'我已经写了一段');
  await page.goto(base+'/#chat/'+teacher.id);
  await page.waitForFunction(()=>document.querySelector('#composer-context').textContent.includes('本条不附板书'));
  await page.locator('#open-reader').click();
  await page.getByRole('searchbox',{name:'搜索本课资料'}).fill('练习');
  await page.locator('[data-reader-open="'+material.id+'"]').first().click();
  await page.getByRole('button',{name:'下一页'}).click();
  await page.waitForFunction(()=>document.querySelector('[data-reader-page]')?.value==='2');
  await page.locator('[data-reader-drawer]').click();
  await page.getByRole('button',{name:'引用本页',exact:true}).click();

  const question = '这一页的样本空间怎么写？';
  const cited = await send(question);
  expectSent(cited);
  assert.equal(cited.body.message.references[0].page,2);
  assert.equal(cited.body.message.references[0].materialId,material.id);
  assert.equal((await finished(cited.body.runId)).status,'complete');
  await page.locator('.message.assistant').getByText(reply.text,{exact:true}).waitFor();
  assert.ok(requests.some(body=>JSON.stringify(body.messages).includes(question) &&
    JSON.stringify(body.messages).includes('Sample space practice on page two')));
  assert.equal(captures.mock.callCount(),0);
  const eventFiles = await Array.fromAsync(glob('**/*.jsonl',{cwd:join(dataDir,'harness','sessions')}));
  const sessions = await Promise.all(eventFiles.map(file=>readFile(join(dataDir,'harness','sessions',file),'utf8')));
  const session = sessions.find(log=>log.includes(question) && log.includes(reply.text));
  assert.ok(session,'应在同一原生会话记录学生原话和助手答复');
  for(const event of ['user/message','assistant/message','turn/end'])assert.ok(session.includes(event),event);
  console.log('PDF 第 2 页在同一原生会话留下学生消息、助手消息和终态，浏览器可见正文，黑板请求为 0');

  reply = {text:'',error:'Synthetic provider failure'};
  const plain = await send('再问一个普通文字问题。');
  expectSent(plain);
  const failed = await finished(plain.body.runId);
  assert.equal(failed.status,'error');
  assert.match(failed.error,/Synthetic provider failure/);
  reply = {text:'继续回答原来的问题。'};
  const retry = post('/api/runs/'+plain.body.runId+'/retry');
  await page.locator('[data-retry="'+plain.body.runId+'"]').click();
  const response = await retry;
  const retried = await response.json();
  assert.equal(response.status(),200,retried.error);
  const resumed = await finished(retried.runId);
  assert.equal(resumed.status,'complete',resumed.error);
  assert.equal(resumed.userMessageId,failed.userMessageId);
  await page.locator('.message.assistant').getByText(reply.text,{exact:true}).waitFor();
  assert.equal(captures.mock.callCount(),0);
  console.log('无板书文字轮保留原生错误，续答复用同一条学生原消息并显示正文');

  await page.getByRole('button',{name:'学习黑板'}).click();
  await page.getByRole('button',{name:'彩色画笔'}).click();
  const board = await page.locator('#board-surface').boundingBox();
  await page.mouse.move(board.x+65,board.y+70);
  await page.mouse.down();
  await page.mouse.move(board.x+135,board.y+110,{steps:5});
  await page.mouse.up();
  await page.waitForFunction(()=>document.querySelector('#board-saved')?.textContent==='已保存');
  await page.reload();
  await page.locator('#composer-context').getByText('随消息附上当前板书').waitFor();
  const marked = await send('请看我刚才画的线。');
  assert.equal(marked.status,500);
  await page.waitForFunction(()=>!document.querySelector('#composer-hint').hasAttribute('data-board-attached'));
  assert.equal(marked.body.code,'CAPTURE_FAILED');
  const markedRun = app.store.getRun(marked.body.runId);
  assert.equal(markedRun.status,'error');
  assert.equal(markedRun.submissionDraft.board.pages[0].ink.length,1);
  assert.equal(captures.mock.callCount(),1);
  assert.ok(!requests.some(body=>JSON.stringify(body.messages).includes('请看我刚才画的线。')));
  allowCapture = true;
  reply = {text:'我看到了这笔板书。'};
  const markedRetry = post('/api/runs/'+markedRun.id+'/retry');
  await page.locator('[data-retry="'+markedRun.id+'"]').click();
  const markedResponse = await markedRetry;
  const markedResult = await markedResponse.json();
  assert.equal(markedResponse.status(),200,markedResult.error);
  const saved = await finished(markedResult.runId);
  assert.equal(saved.status,'complete',saved.error);
  assert.equal(saved.userMessageId,markedRun.userMessageId);
  assert.equal(captures.mock.callCount(),2);
  const bytes = await readFile(saved.submission.imagePath);
  assert.equal(bytes.subarray(1,4).toString(),'PNG');
  await page.locator('.message.assistant').getByText(reply.text,{exact:true}).waitFor();
  console.log('实际画一笔仍保留真实快照失败，续答保留同一原消息并写出 PNG');

  reply = {text:'这次只回答新的文字问题。'};
  const next = await send('这次不交板书。');
  expectSent(next);
  assert.equal((await finished(next.body.runId)).status,'complete');
  await page.locator('.message.assistant').getByText(reply.text,{exact:true}).waitFor();
  assert.equal(captures.mock.callCount(),2);
  assert.equal(app.store.getBoard(teacher.id).pages[0].ink.length,1);
  console.log('已有笔迹保留，下一条普通消息无需重复提交黑板');
});
