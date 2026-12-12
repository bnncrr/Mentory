import {drawBoardStroke} from './fixtures/board-stroke.mjs';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {PNG} from 'pngjs';
import {createApp} from '../server/app.mjs';

const project = path.resolve('.');
const results = path.join(project, 'test-results');
await mkdir(results, {recursive:true});
const dir = await mkdtemp(path.join(results, 'studio-layout-'));
process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(project, '.tools/browsers');
const {chromium} = createRequire(import.meta.url)('../.tools/node_modules/playwright');
const app = await createApp({port:0, dataDir:path.join(dir,'data'), mock:true});
let browser;
try {
  const url = await app.listen();
  const {teacher} = await app.store.createCourse({name:'图形研读'});
  const board = app.store.getBoard(teacher.id);
  const sheet = board.pages[0];
  sheet.title = '三角形的平移';
  sheet.blocks = [
    {id:'observations',type:'markdown',markdown:Array.from({length:80},(_,i)=>'第 '+(i+1)+' 次观察：逐一比较对应边。').join('\n\n')},
    {id:'explore',type:'widget',widget:{kind:'steps',title:'观察对应顶点',steps:['记录点 A','平移三角形，记录点 A′']}}
  ];
  await app.store.saveBoard(teacher.id,board);
  browser = await chromium.launch();
  const page = await browser.newPage({viewport:{width:1340,height:850}});
  const errors = [];
  page.on('pageerror', e=>errors.push(e.message));
  await page.goto(url);
  await page.locator('[data-teacher="'+teacher.id+'"]').click();
  const divider = page.locator('#pane-divider');
  const chat = page.locator('#chat-panel');
  const viewport = page.locator('#board-viewport');
  const ready = () => page.waitForFunction(()=>document.querySelector('#workspace').getAttribute('aria-busy')!=='true' && !!document.querySelector('[data-block-id="explore"] .widget-loading[hidden]'));
  await ready();
  const width = async ()=>(await chat.boundingBox()).width;
  const initial = await width();
  const bounds = async selector => page.locator(selector).boundingBox();
  const header = await bounds('.board-pagebar'), expand = await bounds('#board-expand');
  const tools = await bounds('.board-toolbar'), panel = await bounds('#board-panel');
  const view = await viewport.boundingBox();
  assert.equal(header.height,52);
  assert.equal(header.y,panel.y);
  assert.equal(view.x,panel.x);
  assert.equal(view.width,panel.width);
  assert.ok(expand.y>=header.y && expand.y+expand.height<=header.y+header.height);
  assert.ok(Math.abs(header.y+header.height-view.y)<1);
  assert.ok(Math.abs(view.y+view.height-tools.y)<1 && Math.abs(view.width-tools.width)<1);
  assert.ok(Math.abs(panel.y+panel.height-tools.y-tools.height)<1);
  for(const swatch of await page.locator('#pen-colors button').all()){
    await swatch.click();
    const {dot,ring}=await swatch.evaluate(node=>{
      const style=pseudo=>{
        const {backgroundColor,borderTopColor,top,left,transform,width,height}=getComputedStyle(node,pseudo);
        const matrix=new DOMMatrix(transform);
        return {backgroundColor,borderTopColor,center:[
          parseFloat(left)+matrix.e+parseFloat(width)/2,
          parseFloat(top)+matrix.f+parseFloat(height)/2,
        ]};
      };
      return {dot:style('::before'),ring:style('::after')};
    });
    assert.equal(dot.backgroundColor,ring.borderTopColor);
    assert.deepEqual(dot.center,ring.center);
  }
  await divider.press('ArrowRight');
  assert.ok(await width()>initial+20);
  const grip = await divider.boundingBox();
  await page.mouse.move(grip.x+grip.width/2, grip.y+grip.height/2);
  await page.mouse.down();
  await page.mouse.move(grip.x+100, grip.y+grip.height/2,{steps:10});
  await page.mouse.up();
  const adjusted = await width();
  assert.ok(adjusted>initial+70);
  await page.reload();
  await ready();
  assert.ok(Math.abs(adjusted-await width())<2);
  await divider.dblclick();
  assert.ok(Math.abs(initial-await width())<2);
  await page.setViewportSize({width:1920,height:1080});
  await page.locator('#board-expand').click();
  await page.locator('[data-layout=focus-board]').waitFor();
  await page.locator('#zoom-label').click();
  await page.waitForFunction(()=>{
    const viewport=document.querySelector('#board-viewport');
    return viewport.clientWidth>1200 && Math.abs(viewport.clientWidth-document.querySelector('#board-surface').getBoundingClientRect().width)<1;
  });
  const focused=await bounds('#workspace');
  for(const selector of ['#board-viewport','.board-toolbar']){
    const rect=await bounds(selector);
    assert.equal(rect.x,focused.x);
    assert.equal(rect.width,focused.width);
  }
  assert.equal(await page.locator('#board-surface').evaluate(node=>node.offsetWidth),sheet.width);
  await page.locator('#board-expand').click();
  await page.setViewportSize({width:1340,height:850});
  const boardWrites = [];
  page.on('request',req=>{if(req.method()==='POST' && req.url().includes('/api/boards/'))boardWrites.push(req.url());});
  const input = page.locator('#message-input');
  const draft = '这两个点的距离是否相同？';
  await input.fill(draft);
  for(const mobileWidth of [320,390]){
    await page.setViewportSize({width:mobileWidth,height:844});
    await page.locator('#mobile-chat[aria-pressed="true"]').waitFor();
    assert.ok(await input.isVisible());
    assert.equal(await page.locator('#board-panel').evaluate(el=>el.inert),true);
    await page.locator('[data-reader-close]').click();
    assert.ok(await viewport.isVisible());
    assert.equal(await chat.evaluate(el=>el.inert),true);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth && document.documentElement.scrollHeight<=innerHeight+1));
    if(mobileWidth===320)await page.locator('#mobile-chat').click();
  }
  await page.locator('#zoom-label').click();
  await page.locator('#board-page-select').selectOption({label:'观察对应顶点'});
  await page.waitForFunction(()=>document.querySelector('#board-viewport').scrollTop>200);
  assert.equal(await page.locator('#board-page-select').inputValue(),sheet.id);
  assert.ok(await page.locator('[data-block-id="explore"]').evaluate(el=>{
    const view=document.querySelector('#board-viewport').getBoundingClientRect(), block=el.getBoundingClientRect();
    return block.top<view.bottom && block.bottom>view.top;
  }));
  assert.deepEqual(boardWrites,[]);
  await drawBoardStroke(page);
  const screenshot = PNG.sync.read(await viewport.screenshot({path:path.join(dir,'mobile-visible.png'),animations:'disabled'}));
  const scroll = await viewport.evaluate(el=>el.scrollTop);
  await page.locator('#mobile-chat').click();
  assert.equal(await input.inputValue(),draft);
  const sent = page.waitForRequest(req=>req.method()==='POST' && req.url()===url+'/api/messages');
  await page.locator('#send-button').click();
  const submitted = (await sent).postDataJSON().submission;
  assert.equal(submitted.viewport.scrollY,scroll);
  assert.ok(submitted.viewport.width>250 && submitted.viewport.height>400 && submitted.captureScale>0);
  await page.locator('[data-snapshot]').first().waitFor({timeout:20000});
  const student = app.store.getMessages(teacher.id).filter(m=>m.role==='user');
  assert.equal(student.length,1);
  assert.equal(student[0].text,draft);
  const frozen = PNG.sync.read(await readFile(student[0].submission.imagePath));
  assert.equal(frozen.width,screenshot.width);
  assert.equal(frozen.height,screenshot.height);
  let changed = 0;
  for(let i=0;i<frozen.data.length;i+=4){
    if([0,1,2].some(c=>Math.abs(frozen.data[i+c]-screenshot.data[i+c])>4))changed++;
  }
  const fraction = changed/(frozen.width*frozen.height);
  assert.ok(fraction<.002,'手机上可见黑板与提交截图的差异为 '+fraction);

  const sourceText = '比较对应顶点。原式是 \\(A^{\\prime}=A+(2,1)\\)。';
  await app.store.addMessage(teacher.id,{id:'first-discussion',role:'assistant',text:sourceText});
  for(let i=1;i<=14;i++){
    await app.store.addMessage(teacher.id,{id:'discussion-'+i,role:i%2?'user':'assistant',text:'第 '+i+' 次比较。'+sourceText.repeat(5)});
  }
  const linkedPage=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  await linkedPage.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:url});
  linkedPage.on('pageerror', error=>errors.push(error.message));
  await linkedPage.goto(url+'/#chat/'+teacher.id+'/first-discussion');
  const discussion=linkedPage.locator('[data-message-id="first-discussion"]');
  await linkedPage.waitForFunction(()=>document.activeElement?.dataset.messageId==='first-discussion');
  const actions=discussion.getByRole('button',{name:'消息操作'});
  await actions.press('Enter');
  const menu=linkedPage.getByRole('group',{name:'消息操作'});
  assert.equal(await actions.getAttribute('aria-expanded'),'true');
  await menu.getByRole('button',{name:'复制原文'}).click();
  assert.equal(await linkedPage.evaluate(()=>navigator.clipboard.readText()),sourceText);
  assert.equal(await actions.evaluate(el=>document.activeElement===el),true);
  await actions.click();
  await menu.getByRole('button',{name:'复制本地链接'}).click();
  const copied=await linkedPage.evaluate(()=>navigator.clipboard.readText());
  assert.equal(copied,url+'/#chat/'+encodeURIComponent(teacher.id)+'/first-discussion');
  const recent=linkedPage.getByRole('button',{name:'最新消息'});
  await recent.waitFor();
  await recent.click();
  assert.equal(await linkedPage.locator('#message-input').evaluate(el=>document.activeElement===el),true);
  await recent.waitFor({state:'hidden'});
  await linkedPage.goto(copied);
  await linkedPage.waitForFunction(()=>document.activeElement?.dataset.messageId==='first-discussion');
  await actions.click();
  await linkedPage.keyboard.press('Escape');
  await menu.waitFor({state:'hidden'});
  assert.equal(await actions.getAttribute('aria-expanded'),'false');

  assert.deepEqual(errors,[]);
  console.log('桌面分栏、窄屏板书、消息原文与链接、长对话定位；手机提交像素差异', fraction, dir);
} finally {
  await browser?.close();
  await app.close();
}
