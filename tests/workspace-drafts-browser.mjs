import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createStore } from '../server/store.mjs';
import { createApp } from '../server/app.mjs';

const root=path.resolve('.'), dir=path.join(root,'test-results','workspace-drafts-'+Date.now());
const personal=path.join(dir,'personal'), demo=path.join(dir,'showcase');
const old=await createStore({dataDir:personal}).init();
const {teacher}=await old.createCourse({name:'草稿迁移课程'});
const board=old.getBoard(teacher.id); board.pages[0].title='升级前的个人板书';
const stateFile=path.join(personal,'state.json'), data=JSON.parse(await fs.readFile(stateFile,'utf8'));
delete data.workspaceId;delete data.legacyBrowserDrafts;
await fs.writeFile(stateFile,JSON.stringify(data));
const example=await createStore({dataDir:demo}).init();
await example.addMessage('advisor',{role:'user',text:'示范问题',source:{kind:'showcase-student'}});
process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(root,'.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');

let app,browser,port=0;
async function open(space) {
  if(app)await app.close();
  app=await createApp({port,dataDir:space,mock:true});
  const url=await app.listen();
  port=+new URL(url).port;
  return url;
}
try {
  const url=await open(demo);
  browser=await chromium.launch();
  const context=await browser.newContext();
  await context.addInitScript(({board,teacherId})=>{
    if(localStorage.getItem('fixture-installed'))return;
    localStorage.setItem('fixture-installed','1');
    localStorage.setItem('mindalong.teacher','advisor');
    localStorage.setItem('mindalong.draft.advisor','上一个版本的个人草稿');
    localStorage.setItem('mindalong.board-draft.'+teacherId,JSON.stringify({baseVersion:board.version,board}));
    localStorage.setItem('mindalong.reading-quotes.old-course',JSON.stringify([{quote:'个人批注'}]));
  },{board,teacherId:teacher.id});
  const page=await context.newPage();
  await page.goto(url);await page.locator('#messages').getByText('示范问题',{exact:true}).waitFor();
  const {config}=await (await page.request.get(url+'/api/state')).json();
  assert.equal(await page.locator('#connection-label').textContent(),config.configured?'模型连接已配置':'待设置模型连接');
  assert.equal(await page.locator('#message-input').inputValue(),'');
  assert.notEqual(app.store.getBoard('advisor').pages[0].title,board.pages[0].title);
  await page.locator('#message-input').fill('只属于展示空间的提问');
  // Keep a second tab on the previous document after the service restarts, then submit from it.
  const stale=await context.newPage();
  await stale.route('**/api/events',r=>r.abort());
  await stale.goto(url);await stale.locator('#add-course').click(); await stale.getByRole('button',{name:'手动创建课程',exact:true}).click();
  await stale.locator('#course-form [name=name]').fill('旧页误建的课');
  const demoId=app.store.getWorkspace().id;
  await open(personal);
  const personalId=app.store.getWorkspace().id;
  assert.notEqual(personalId,demoId);
  const response=stale.waitForResponse(r=>r.url().endsWith('/api/courses') && r.request().method()==='POST');
  await stale.locator('#course-form button[type=submit]').click();
  assert.equal((await response).status(),409);
  assert.deepEqual(app.store.getState().courses.map(c=>c.name),['草稿迁移课程']);
  for(const tab of [stale,page])await tab.waitForFunction(()=>document.querySelector('#message-input').value==='上一个版本的个人草稿',{},{timeout:12000});
  const savedBoard=page.waitForResponse(r=>r.url().endsWith('/api/boards/'+encodeURIComponent(teacher.id))&&r.request().method()==='POST');
  await page.goto(url+'/#chat/'+teacher.id);
  assert.ok((await savedBoard).ok());
  await page.goto(url+'/#chat/advisor');
  await page.waitForFunction(()=>document.querySelector('#message-input').value==='上一个版本的个人草稿');
  const persisted=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.includes('.reading-quotes.')));
  assert.deepEqual(persisted,['mindalong.space.'+personalId+'.reading-quotes.old-course']);
  assert.equal(app.store.getBoard(teacher.id).pages[0].title,board.pages[0].title);
  await stale.close();
  await page.locator('#message-input').fill('新写的个人问题');
  await open(demo);
  await page.locator('#messages').getByText('示范问题',{exact:true}).waitFor({timeout:12000});
  assert.equal(await page.locator('#message-input').inputValue(),'只属于展示空间的提问');
  assert.notEqual(app.store.getBoard('advisor').pages[0].title,board.pages[0].title);
  const declined=await page.evaluate(async()=>{
    const response=await fetch('/api/plan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({notes:'旧版浏览器误写'})});
    return [response.status,(await response.json()).code];
  });
  assert.deepEqual(declined,[409,'WORKSPACE_RELOAD']);
  assert.ok(!app.store.getPlan().items.some(row=>/旧版浏览器误写|本机 CLI 写入/.test(row.title)));
  const cli=await fetch(url+'/api/plan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({notes:'本机 CLI 写入'})});
  assert.ok(cli.ok);
  await open(personal);
  await page.waitForFunction(()=>document.querySelector('#message-input').value==='新写的个人问题',{},{timeout:12000});
  assert.equal(app.store.getWorkspace().id,personalId);
  assert.ok(!app.store.getPlan().items.some(row=>/旧版浏览器误写|本机 CLI 写入/.test(row.title)));
  console.log('同端口 B→A→B→A，个人旧草稿、板书、引用、两页重连和旧标签写入防护通过。',dir);
} finally {await browser?.close();await app?.close();}
