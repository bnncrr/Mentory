import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir,mkdtemp} from 'node:fs/promises';
import path from 'node:path';
import {createApp} from '../server/app.mjs';

const proof=path.resolve('test-results/agy-fix-2026-12-01');
await mkdir(proof,{recursive:true});
const output=await mkdtemp(path.join(proof,'batch1-browser-'));
process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const playwright=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const app=await createApp({port:0,dataDir:path.join(output,'workspace'),mock:false,keyFile:'',previousPort:0});
const engines=process.argv.slice(2);
if(!engines.length)engines.push('chromium','firefox');

async function composerFits(page) {
  const metrics=await page.locator('.composer-tools').evaluate(toolbar=>{
    const area=toolbar.closest('form').getBoundingClientRect();
    const controls=[...toolbar.querySelectorAll('button')].flatMap(node=>{
      const rect=node.getBoundingClientRect();
      return rect.width && rect.height ? [{id:node.id,rect}] : [];
    });
    const collisions=controls.flatMap(({id,rect},i)=>controls.slice(i+1).filter(({rect:b})=>
      Math.min(rect.right,b.right)-Math.max(rect.left,b.left)>.5 &&
      Math.min(rect.bottom,b.bottom)-Math.max(rect.top,b.top)>.5).map(b=>[id,b.id]));
    const outside=controls.filter(({rect})=>rect.left<area.left-.5||rect.right>area.right+.5).map(({id})=>id);
    const model=toolbar.querySelector('[data-model-name]');
    return {collisions,outside,modelWidth:model.parentElement.getBoundingClientRect().width,modelClipped:model.scrollWidth>model.clientWidth+1};
  });
  assert.deepEqual(metrics.collisions,[]);
  assert.deepEqual(metrics.outside,[]);
  assert.ok(metrics.modelWidth>=108&&!metrics.modelClipped,JSON.stringify(metrics));
}
try{
  const base=await app.listen();
  assert.notEqual(new URL(base).port,'3211');
  const {teacher}=await app.store.createCourse({name:'界面验收课程'});
  for(const engine of engines){
    const browser=await playwright[engine].launch();
    try{
      for(const [width,height] of [[1440,900],[780,844],[390,844]]){
        const page=await browser.newPage({viewport:{width,height},timezoneId:'Asia/Shanghai',hasTouch:width===390});
        try{
          page.setDefaultTimeout(10000);
          const errors=[];
          page.on('pageerror',error=>errors.push(error.message));
          await page.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
          await page.route(base+'/api/settings/test',route=>route.fulfill({
            status:400,json:{error:'请填写模型服务的 API Key。'},
          }));
          await page.clock.setFixedTime(new Date('2026-12-01T12:00:00+08:00'));
          const shot=name=>page.screenshot({path:path.join(output,engine+'-'+width+'-'+name+'.png'),animations:'disabled'});
          await page.goto(base+'/#chat/advisor');
          const model=page.locator('#composer-model-button');
          await model.locator('[data-model-name]').getByText('待配置模型',{exact:true}).waitFor();
          assert.equal(await model.locator('[data-model-effort]').isVisible(),false);
          assert.equal(await page.locator('#connection-label').textContent(),'待设置模型连接');
          await composerFits(page);
          const access=page.locator('#composer-access-button');
          assert.equal(await access.getAttribute('data-access-elevated'),'true');
          await access.click();
          const elevatedNote=page.locator('[data-access-elevated-note]');
          assert.match(await elevatedNote.textContent(),/读写本机文件/);
          assert.equal(await elevatedNote.evaluate(node=>getComputedStyle(node).clipPath),'inset(50%)');
          await page.locator('#composer-access-panel').getByRole('button',{name:/仅课程目录可读写/}).waitFor();
          await shot('本机权限');
          await page.keyboard.press('Escape');

          const plus=page.locator('#attach-button'), menu=page.locator('#composer-picker');
          await plus.click();
          assert.equal(await menu.getByRole('option',{name:/视频课堂/}).count(),0);
          assert.ok((await menu.locator('kbd').allTextContents()).every(text=>/^\/[\p{Script=Han}]+$/u.test(text)));
          const input=page.locator('#message-input');
          await input.fill('/video');
          await menu.getByText(/只用于课程老师的私聊/).waitFor();
          await input.press('Enter');
          await page.locator('#toast').getByText(/只用于课程老师的私聊/).waitFor();
          const toast=await page.locator('#toast').boundingBox(), send=await page.locator('#send-button').boundingBox();
          assert.ok(toast.y+toast.height<send.y);

          const footprint=page.locator('.heat-scroll');
          if(!await footprint.isVisible())await page.locator('#advisor-overview-tab:visible, #mobile-jump:visible').click();
          await footprint.waitFor();
          const heat = await footprint.evaluate(node => {
            const grid=node.querySelector('.heat-grid'), style=getComputedStyle(grid);
            return {
              width:node.clientWidth, scrollWidth:node.scrollWidth,
              containerWidth:node.parentElement.querySelector('.activity-stat').getBoundingClientRect().width,
              coarse:matchMedia('(pointer: coarse)').matches,
              pageWidth:document.documentElement.clientWidth, pageScrollWidth:document.documentElement.scrollWidth,
              columns:style.gridTemplateColumns.split(' '), rows:style.gridTemplateRows.split(' '),
              columnGap:parseFloat(style.columnGap), rowGap:parseFloat(style.rowGap),
            };
          });
          const large=heat.coarse||heat.containerWidth<430, columnGap=!large&&heat.containerWidth<654?1:2;
          const size=large?24:Math.max(8,(heat.containerWidth-30-52*columnGap)/53);
          assert.equal(heat.columns.length,53);
          assert.equal(heat.rows.length,7);
          assert.ok([...heat.columns,...heat.rows].every(value=>Math.abs(parseFloat(value)-size)<.05));
          assert.equal(await page.locator('.heat-grid > *').count(),371);
          assert.equal(await page.locator('.heat-future[aria-hidden=true]').count(),5);
          assert.equal(heat.columnGap,columnGap);
          assert.equal(heat.rowGap,columnGap);
          assert.equal(heat.pageScrollWidth,heat.pageWidth);
          if(heat.width<53*size+52*columnGap+29)assert.ok(heat.scrollWidth>heat.width);
          else assert.ok(heat.scrollWidth<=heat.width+1);
          await page.waitForFunction(()=>{const x=document.querySelector('.heat-scroll');return Math.abs(x.scrollWidth-x.clientWidth-x.scrollLeft)<=2;});
          assert.equal(await page.locator('.heat-months span').count(),12);
          assert.equal(await page.locator('.heat-legend [data-level]').count(),5);
          await page.locator('.heat-months').getByText('12月',{exact:true}).last().waitFor();
          await page.locator('[data-day="2026-12-01"]').click();
          assert.match(await page.locator('footer .heat-detail').textContent(),/12月1日 周二/);
          await shot('学习足迹');
          await page.locator('[data-day="2026-12-01"]').press('ArrowLeft');
          assert.equal(await page.locator('.heat-cell[aria-pressed=true]').getAttribute('data-day'),'2026-11-24');
          assert.match(await page.locator('footer .heat-detail').textContent(),/这天没有学习记录/);

          if(!await model.isVisible())await page.locator('#mobile-chat').click();
          await model.click();
          const dialog=page.locator('#modal');
          await dialog.getByRole('heading',{name:'学习空间设置'}).waitFor();
          const tabs=dialog.locator('.settings-tabs button');
          assert.equal(await tabs.count(),7);
          assert.equal(new Set(await tabs.evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().top))).size,1);
          await dialog.locator('[name=baseUrl]').fill('https://model-fixture.invalid/v1');
          await dialog.locator('#test-connection').click();
          await dialog.getByText('请填写模型服务的 API Key。').waitFor();
          const bounds=await dialog.evaluate(node=>{
            const read=selector=>node.querySelector(selector).getBoundingClientRect();
            return {header:read('.modal-header').top,outer:node.getBoundingClientRect().top,status:read('#connection-list-status').bottom,
              actions:read('.modal-actions').top,save:read('#settings-form [type=submit], #settings-form .primary-button').bottom,
              bottom:node.getBoundingClientRect().bottom};
          });
          assert.ok(bounds.header>=bounds.outer&&bounds.status<=bounds.actions&&bounds.save<=bounds.bottom,JSON.stringify(bounds));
          await shot('设置报错');
          await tabs.getByText('模型用量',{exact:true}).click();
          const usage=dialog.locator('.model-usage');
          await usage.getByText('还没有模型用量记录。',{exact:false}).waitFor();
          assert.doesNotMatch(await usage.textContent(),/回执|核对|核准|复核|审校|草稿|证据链/);
          await dialog.getByRole('button',{name:'关闭窗口'}).click();

          await page.goto(base+'/#chat/'+encodeURIComponent(teacher.id));
          await page.locator('#prepare-course-video').waitFor();
          await composerFits(page);
          await plus.click();
          await menu.getByRole('option',{name:/视频课堂/}).waitFor();
          await shot('私教工具栏');
          assert.deepEqual(errors,[]);
        }finally{await page.close();}
      }
      console.log(engine,browser.version(),output);
    }finally{await browser.close();}
  }
}finally{await app.close();}
