import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {createApp} from '../server/app.mjs';
import {openCourseTeacher} from './fixtures/course-space.mjs';

delete process.env.MENTORY_API_KEY;
delete process.env.MINDALONG_API_KEY;
const root = path.resolve('.');
const output = await mkdtemp(path.join(root, 'test-results', 'board-page-reading-'));
process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(root, '.tools/browsers');
const {chromium} = createRequire(import.meta.url)('../.tools/node_modules/playwright');
const app = await createApp({host:'127.0.0.1',port:0,previousPort:0,dataDir:output,mock:true});
let browser;

const exercise = (id,title) => ({id,title,width:1000,height:3600,ink:[],notes:[],blocks:
  Array.from({length:16},(_,index)=>({id:`${id}-${index}`,type:'html',html:`<p style="min-height:220px">${title}第 ${index+1} 步</p>`}))});
const bookA=exercise('problem','换元推导');
const bookB=exercise('review','检查积分范围');
bookB.blocks.splice(12,0,{id:'range-aid',type:'widget',title:'积分范围教具',widget:{kind:'steps',steps:['标出原区域','核对上下界']}});
const draft='这两页的积分上限为什么不一样？';

try {
  const base=await app.listen();
  assert.equal(new URL(base).hostname,'127.0.0.1');
  assert.notEqual(new URL(base).port,'3210');
  const {course,teacher}=await app.store.createCourse({name:'换元比较（合成题）',teacherName:'概率老师'});
  const original=app.store.getBoard(teacher.id);
  await app.store.saveBoard(teacher.id,{...original,currentPageId:bookA.id,pages:[bookA,bookB]},{expectedVersion:original.version});
  await app.store.addMessage(teacher.id,{id:'range-link',role:'assistant',text:'点开教具核对这一步的上下界。',
    boardLinks:[{pageId:bookB.id,blockId:'range-aid',label:'积分范围教具'}]});
  browser=await chromium.launch();
  const context=await browser.newContext({viewport:{width:1440,height:960}});
  await context.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
  const page=await context.newPage();
  await page.goto(base);
  await openCourseTeacher(page,course,teacher.id);
  const input=page.locator('#message-input');
  const viewport=page.locator('#board-viewport');
  const menu=page.locator('#board-page-select');
  const surface=id=>page.locator(`#board-viewport [data-page-id="${id}"]`);
  const saved=()=>page.waitForFunction(()=>document.querySelector('#board-saved')?.textContent==='已保存');
  async function visit(id) {
    await menu.selectOption(id);
    await surface(id).waitFor();
    await saved();
  }
  function view(id) {
    return viewport.evaluate((node,blockId)=>{
      const area=node.getBoundingClientRect();
      const block=node.querySelector(`[data-block-id="${blockId}"]`);
      const sheet=node.querySelector('#board-surface');
      return {x:node.scrollLeft,y:node.scrollTop,top:block?.getBoundingClientRect().top-area.top,
        scale:sheet.getBoundingClientRect().width/sheet.offsetWidth};
    },id);
  }
  async function at(id,expected) {
    await page.waitForFunction(({id,expected})=>{
      const area=document.querySelector('#board-viewport');
      const block=area.querySelector(`[data-block-id="${id}"]`);
      const top=block?.getBoundingClientRect().top-area.getBoundingClientRect().top;
      return Math.abs(area.scrollLeft-expected.x)<3&&Math.abs(top-expected.top)<3;
    },{id,expected});
    const actual=await view(id);
    assert.ok(Math.abs(actual.scale-expected.scale)<.005,JSON.stringify({id,actual,expected}));
  }
  async function read(id,x,top) {
    const before=await view(id);
    await viewport.hover({position:{x:150,y:250}});
    await page.mouse.wheel(x-before.x,before.top-top);
    await at(id,{x,top,scale:before.scale});
    return view(id);
  }
  await surface(bookA.id).waitFor();
  await page.locator('#zoom-in').click();
  await page.locator('#zoom-in').click();
  await input.fill(draft);
  const originalA=await read('problem-6',54,-18);

  // Seed the exact shape saved by 0.4.2 before exercising the first page switch.
  const suffix=`.board-reading.${teacher.id}`;
  await page.waitForFunction(suffix=>Object.keys(localStorage).some(key=>key.endsWith(suffix)&&JSON.parse(localStorage[key]).y>400),suffix);
  await page.evaluate(suffix=>{
    const key=Object.keys(localStorage).find(key=>key.endsWith(suffix));
    const {bookmarks,...legacy}=JSON.parse(localStorage[key]);
    localStorage.setItem(key,JSON.stringify(legacy));
  },suffix);
  await visit(bookB.id);
  assert.ok(Math.abs((await view('review-7')).scale-originalA.scale)<.005);
  await page.locator('#zoom-label').click();
  const originalB=await read('review-7',0,-22);
  assert.ok(originalB.scale<originalA.scale-.1);
  await visit(bookA.id);
  await at('problem-6',originalA);
  await visit(bookB.id);
  await at('review-7',originalB);
  await page.reload();
  await surface(bookB.id).waitFor();
  await at('review-7',originalB);
  assert.equal(await input.inputValue(),draft);

  await visit(bookA.id);
  await page.locator('[data-message-id="range-link"] [data-board-location]').click();
  await surface(bookB.id).waitFor();
  await page.waitForFunction(()=>document.activeElement?.dataset.blockId==='range-aid');
  const widgetY=(await view('range-aid')).y;
  assert.ok(Math.abs(widgetY-originalB.y)>300);
  await viewport.hover({position:{x:150,y:250}});
  await page.mouse.wheel(0,-240);
  await page.waitForFunction(y=>document.querySelector('#board-viewport').scrollTop<y-100,widgetY);
  await page.goBack();
  await surface(bookA.id).waitFor();
  await at('problem-6',originalA);
  await page.goForward();
  await surface(bookB.id).waitFor();
  await page.waitForFunction(()=>document.activeElement?.dataset.blockId==='range-aid');
  await openCourseTeacher(page,course,teacher.id);
  await surface(bookA.id).waitFor();
  await at('problem-6',originalA);
  const laterA=await read('problem-5',originalA.x,-14);
  await visit(bookB.id);
  await at('review-7',originalB);

  await visit(bookA.id);
  await at('problem-5',laterA);
  const changed=app.store.getBoard(teacher.id);
  changed.pages.find(p=>p.id===bookB.id).blocks.find(b=>b.id==='review-7').html='<p style="min-height:220px">此前的推导已改写。</p>';
  const updated=await app.store.saveBoard(teacher.id,changed,{expectedVersion:changed.version});
  app.emit({type:'board',teacherId:teacher.id,version:updated.version});
  await page.reload();
  await surface(bookA.id).waitFor();
  await at('problem-5',laterA);
  await visit(bookB.id);
  assert.equal((await view('review-7')).y,0);
  await page.locator('#toast').getByText(/上次看到的板书内容已更新/).waitFor();
  assert.equal(await input.inputValue(),draft);

  const fresh=await browser.newPage({viewport:{width:1440,height:960}});
  await fresh.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
  const classroom=base+'/#chat/'+encodeURIComponent(teacher.id);
  await fresh.goto(base+'/#board/'+encodeURIComponent(teacher.id)+'/'+bookA.id+'/removed-widget');
  await fresh.waitForURL(classroom);
  assert.equal(await fresh.locator('#toast').textContent(),'这张教具已从本课黑板移除。');
  await openCourseTeacher(fresh,course,teacher.id);
  await fresh.locator('#board-viewport').hover({position:{x:150,y:250}});
  await fresh.mouse.wheel(0,680);
  await fresh.waitForFunction(()=>document.querySelector('#board-viewport').scrollTop>=670);
  await fresh.reload();
  await fresh.waitForFunction(()=>document.querySelector('#board-viewport').scrollTop>=670);
  console.log('同课独立页位置与缩放、旧版本记录、刷新后恢复、教具优先及过期链接和书签回退通过。',JSON.stringify({originalA,originalB,widgetY}));
} finally {
  await browser?.close();
  await app.close();
}
