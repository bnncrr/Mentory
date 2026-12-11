import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createApp} from '../server/app.mjs';

const root=path.resolve('.');
process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(root,'.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const dir=await fs.mkdtemp(path.join(root,'test-results','board-links-'));
const app=await createApp({port:0,dataDir:path.join(dir,'data'),mock:true});
let browser;
try {
  const url=await app.listen();
  const {teacher}=await app.store.createCourse({name:'测量课'});
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1320,height:900}});
  await page.goto(url);await page.locator('[data-teacher="'+teacher.id+'"]').click();
  await page.locator('#message-input').fill('请在图上让我拖动两点测量距离。');
  await page.locator('#send-button').click();
  const link=page.locator('[data-board-location]').first();await link.waitFor();
  const href=await link.getAttribute('href');
  const ref=app.store.getTeacherView(teacher.id).messages.at(-1).boardLinks[0];
  const orig=app.store.getBoard(teacher.id), pageId=orig.currentPageId;
  assert.equal(ref.pageId,pageId);assert.equal(ref.blockId,'measurement');
  await page.setViewportSize({width:390,height:844});
  await link.click();
  const widget=page.locator('[data-block-id="measurement"]');
  await widget.waitFor();await page.waitForFunction(()=>document.activeElement?.dataset.blockId==='measurement');
  assert.equal(await page.locator('[data-reader-close]').getAttribute('aria-pressed'),'true');
  // Start in another course/page, like opening a saved direct link on a new device.
  const another={...orig.pages[0],id:'another',title:'另一节课',blocks:[],notes:[],ink:[]};
  const latest=app.store.getBoard(teacher.id);
  latest.pages.push(another);latest.currentPageId=another.id;
  await app.store.saveBoard(teacher.id,latest);
  const fresh=await browser.newPage({viewport:{width:390,height:844}});
  await fresh.goto(url+'/'+href);
  await fresh.locator('[data-block-id="measurement"]').waitFor();
  await fresh.waitForFunction(()=>document.activeElement?.dataset.blockId==='measurement');
  assert.equal(await fresh.locator('#board-page-select').inputValue(),pageId);
  assert.equal(app.store.getBoard(teacher.id).currentPageId,'another');
  const edited=app.store.getBoard(teacher.id);
  edited.pages.find(p=>p.id===pageId).blocks=edited.pages.find(p=>p.id===pageId).blocks.filter(b=>b.id!=='measurement');
  await app.store.saveBoard(teacher.id,edited);
  assert.ok(!app.store.getTeacherView(teacher.id).messages.at(-1).boardLinks);
  await fresh.reload();await fresh.getByText('这张教具已从本课黑板移除。').waitFor();
  console.log('真实工具提交后回复直达本图，手机定位、跨页深链、删除旧卡后的链接均核对通过。');
}finally{await browser?.close();await app.close();}
