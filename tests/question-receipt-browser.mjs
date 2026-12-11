import assert from 'node:assert/strict';
import {mkdir, mkdtemp} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {createApp} from '../server/app.mjs';

await mkdir('test-results', {recursive:true});
const dataDir=await mkdtemp(path.resolve('test-results/question-receipt-'));
process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const app=await createApp({port:0,dataDir,mock:true,snapshotService:{
  async capture(draft,{id}) { return {id,pageId:draft.pageId,board:draft.board}; },
}});
let browser;

try {
  const {teacher}=await app.store.createCourse({name:'概率论接续'});
  for(let index=0;index<32;index++){
    await app.store.addMessage(teacher.id,{
      id:`earlier-${index}`, role:index%2===0?'user':'assistant',
      text:`第 ${index+1} 条讨论。`+'换元之后需要同时满足原支撑域的每一个限制，边界由对应的等式决定。'.repeat(32),
    });
  }
  const url=await app.listen();
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(12000);
  const errors=[];
  page.on('pageerror',error=>{errors.push(error.message);console.error(error);});
  const classroom=`${url}/#chat/${encodeURIComponent(teacher.id)}`;
  await page.goto(`${classroom}/earlier-7`);

  const input=page.locator('#message-input');
  const receipt=page.locator('#question-receipt');
  const scroller=page.locator('#chat-scroll');
  await page.locator('[data-message-id="earlier-7"]:focus').waitFor();
  const scrollTop=()=>scroller.evaluate(element=>element.scrollTop);
  const previousTop=await scrollTop();

  const question='为什么这个边界也会取到？';
  let loseReceipt=true;
  await page.route('**/api/messages',async route=>{
    if(!loseReceipt)return route.continue();
    loseReceipt=false;
    const sent=await route.fetch();
    assert.equal(sent.status(),200);
    await route.abort('connectionreset');
  });
  await input.fill(question);
  await input.press('Enter');
  await page.getByText(/尚未收到发送回执/).waitFor();
  assert.equal(await input.inputValue(),question);
  assert.equal(await receipt.isVisible(),false);

  const saved=page.locator('article.message.user').filter({hasText:question});
  await saved.waitFor();
  await page.locator('#message-input:enabled').waitFor();
  await page.getByRole('button',{name:'发送消息',exact:true}).click();
  await receipt.getByText('已发送',{exact:true}).waitFor();
  assert.equal(await page.getByText(/尚未收到发送回执/).isVisible(),false);
  assert.equal(await input.inputValue(),'');
  assert.ok(Math.abs(await scrollTop()-previousTop)<40);
  assert.equal(await saved.count(),1);
  await receipt.screenshot({path:path.join(dataDir,'receipt.png')});

  const id=await saved.getAttribute('data-message-id');
  await receipt.getByRole('button',{name:'查看这条提问'}).click();
  await page.locator(`[data-message-id="${id}"]:focus`).waitFor();
  assert.equal(new URL(page.url()).hash,new URL(`${classroom}/${id}`).hash);
  assert.equal(await receipt.isVisible(),false);

  await scroller.evaluate(element=>{element.scrollTop=element.scrollHeight;});
  await page.locator('#message-input:enabled').waitFor();
  const next='接下来怎么算这个积分？';
  await input.fill(next);
  await input.press('Enter');
  await page.locator('article.message.user').filter({hasText:next}).waitFor();
  await page.locator('#message-input:enabled').waitFor();
  assert.equal(await receipt.isVisible(),false);

  const almostLatest='上一个解释里最后用的边界条件是什么？';
  await scroller.evaluate(element=>{element.scrollTop=element.scrollHeight-element.clientHeight-90;});
  await input.fill(almostLatest);
  await input.press('Enter');
  await receipt.getByRole('button',{name:'查看这条提问'}).click();
  await page.locator('article.message.user:focus').filter({hasText:almostLatest}).waitFor();
  assert.deepEqual(errors,[]);
  console.log('Question receipt preserves earlier reading, recovers a duplicate acknowledgement, and jumps to the exact saved question.');
} finally {
  await browser?.close();
  await app.close();
}
