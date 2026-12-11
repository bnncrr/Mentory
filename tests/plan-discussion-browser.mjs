import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createApp } from '../server/app.mjs';

const base=path.resolve('test-results');
await fs.mkdir(base,{recursive:true});
const dataDir=await fs.mkdtemp(path.join(base,'plan-discussion-'));
process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const app=await createApp({dataDir,port:0,mock:true});
let browser;
try{
  const url=await app.listen();
  await app.store.updatePlan({items:[
    {id:'goal',title:'读懂现金流量表'},
    {id:'one',title:'对账题'},
    {id:'two',parentId:'goal',title:'对账题'},
  ]});
  browser=await chromium.launch();
  const page=await browser.newPage();
  const input=page.getByLabel('给老师发消息');
  await page.goto(url);
  await input.fill('我还有一段想问老师的话。');
  await page.locator('#plan-nav').click();
  const row=page.locator('[data-outline-id="two"]');
  await row.locator('summary').click();
  await row.getByRole('button',{name:'和班主任商量这条'}).click();
  await page.locator('.plan-reference-chip').waitFor();
  assert.equal(await input.inputValue(),'我还有一段想问老师的话。');
  await page.reload();
  await page.locator('.plan-reference-chip').waitFor();
  assert.equal(await input.inputValue(),'我还有一段想问老师的话。');
  const sent=page.waitForResponse(r=>r.request().method()==='POST'&&r.url()===url+'/api/messages');
  await page.getByRole('button',{name:'发送消息'}).click();
  const res=await sent;assert.ok(res.ok());const receipt=await res.json();
  assert.equal(receipt.message.planReference.id,'two');
  await page.locator('[data-plan-reference="two"]').waitFor();
  assert.equal(await page.locator('.plan-reference-chip').count(),0);
  // The link should find the original nested item even when its parent is folded.
  await page.locator('#plan-nav').click();
  await page.locator('[data-plan-fold="goal"]').click();
  await page.locator('[data-discuss-plan=""]').click();
  await page.locator('[data-plan-reference="two"]').click();
  await row.getByRole('button',{name:'对账题',exact:true}).waitFor();
  assert.ok(await row.getByRole('button',{name:'对账题',exact:true}).evaluate(el=>el===document.activeElement));
  console.log('班主任对话保留已有草稿，发送正确的同名条目；点击历史引用能展开原条目。');
}finally{await browser?.close();await app.close();}
