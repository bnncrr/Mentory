import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createApp } from '../server/app.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve('.tools/browsers');
const {chromium} = createRequire(import.meta.url)('../.tools/node_modules/playwright');
const output = await fs.mkdtemp(path.resolve('test-results/board-drafts-'));
const app = await createApp({port:0, previousPort:0, mock:true, keyFile:'', dataDir:path.join(output,'data')});
const browser = await chromium.launch();
const report = {};
const colors = {red:'#d65c56',blue:'#357cb1',green:'#2d8768',purple:'#775fa7',yellow:'#ab7f30'};
const ink = board => board.pages.flatMap(page=>page.ink).map(stroke=>stroke.color);
const deferred = () => Promise.withResolvers();
try {
  const base = await app.listen();
  const context = await browser.newContext({viewport:{width:1440,height:900},acceptDownloads:true});
  const a = await context.newPage(), b = await context.newPage();
  await a.goto(base);
  await a.locator('#add-course').click(); await a.getByRole('button',{name:'手动创建课程',exact:true}).click();
  await a.locator('#course-form [name=name]').fill('合成白板冲突课');
  await a.getByRole('button',{name:'创建课程与私教'}).click();
  await a.locator('#board-surface .board-empty').waitFor();
  const url = a.url(), {teacherId} = app.store.getState().courses[0];
  const boardRoute = base + '/api/boards/' + encodeURIComponent(teacherId);
  const board = page => page.evaluate(()=>window.MindAlongBoard.board);
  const serverBoard = () => app.store.getBoard(teacherId);
  const saveStatus = (page,text) => page.waitForFunction(expected=>document.querySelector('#board-saved')?.textContent===expected,text);
  const saved = page => saveStatus(page,'已保存');
  const retained = page => saveStatus(page,'暂存本机');
  const drafts = page => page.locator('#board-drafts');
  const preview = page => page.getByRole('dialog',{name:'找回未保存的笔迹'});
  const unwatch = page => page.route(base+'/api/events',route=>route.abort());
  const load = async page => {
    await page.goto(url);
    await page.locator('#board-surface').waitFor();
    await page.waitForFunction(()=>!!window.MindAlongBoard?.board);
  };

  async function stroke(page, name, fraction) {
    await page.getByRole('button',{name:name+'画笔',exact:true}).click();
    const rect = await page.locator('#board-surface').boundingBox();
    const y = Math.round(rect.height*fraction);
    assert.ok(y+21<rect.height,'test stroke should be on the scaled canvas');
    await page.mouse.move(rect.x+160,rect.y+y);
    await page.mouse.down();
    await page.mouse.move(rect.x+240,rect.y+y+21,{steps:8});
    await page.mouse.up();
  }
  async function postStroke(page,name,y,status) {
    const response = page.waitForResponse(result=>result.url()===boardRoute&&result.request().method()==='POST');
    response.catch(()=>{});
    await stroke(page,name,y);
    assert.equal((await response).status(),status);
  }
  const readDialog = page => page.locator('.board-draft-dialog .ink-layer path').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('stroke')));
  async function goToDraft(page) {
    await drafts(page).click();
    await preview(page).waitFor();
  }
  async function download(page) {
    const ready = page.waitForEvent('download');
    await preview(page).getByRole('link',{name:'下载笔迹副本'}).click();
    return JSON.parse(await fs.readFile(await (await ready).path(),'utf8'));
  }
  async function resetTab(page) {
    await page.reload();
    await page.locator('#board-surface').waitFor();
  }

  await unwatch(b);
  await load(b);
  assert.deepEqual(ink(await board(b)),[]);
  await postStroke(a,'红色',0.35,200);
  await saved(a);
  await postStroke(b,'蓝色',0.43,409);
  await retained(b);
  await drafts(b).waitFor();
  assert.deepEqual(ink(await board(b)),[colors.red]);
  await resetTab(b);
  await drafts(b).waitFor();
  await postStroke(b,'绿色',0.52,200);
  await saved(b);
  assert.deepEqual(ink(await board(b)),[colors.red,colors.green]);
  await goToDraft(b);
  assert.deepEqual(await readDialog(b),[colors.blue]);
  assert.deepEqual(ink((await download(b)).board),[colors.blue]);
  await b.screenshot({path:path.join(output,'compatible-after-reload.png'),animations:'disabled'});
  await preview(b).getByRole('button',{name:'合并到原页',exact:true}).click();
  await preview(b).waitFor({state:'hidden'});
  await drafts(b).waitFor({state:'hidden'});
  assert.deepEqual(ink(serverBoard()),[colors.red,colors.green,colors.blue]);
  await resetTab(b);
  assert.deepEqual(ink(await board(b)),ink(serverBoard()));
  report.twoTabReload = {serverStatus:[200,409,200], colors:ink(serverBoard()), afterReload:ink(await board(b))};

  // A received save stays held in transit while this tab adds a newer edit.
  // The other tab also holds its own in-flight save and keeps a recovery copy.
  const firstA=deferred(), releaseA=deferred(), secondA=deferred(), releaseSecondA=deferred();
  const firstB=deferred(), releaseB=deferred();
  let countA=0;
  await a.route(boardRoute,async route=>{
    if(++countA===1){
      const response=await route.fetch();
      firstA.resolve(response.status());
      await releaseA.promise;
      await route.fulfill({response});
    }else{
      secondA.resolve();
      await releaseSecondA.promise;
      await route.continue();
    }
  });
  await b.route(boardRoute,async route=>{
    firstB.resolve();
    await releaseB.promise;
    await route.abort('internetdisconnected');
  });
  await resetTab(a);
  await stroke(a,'紫色',0.6);
  assert.equal(await firstA.promise,200);
  await stroke(a,'黄色',0.69);
  await stroke(b,'蓝色',0.78);
  await firstB.promise;
  releaseA.resolve();
  await secondA.promise;
  await b.waitForFunction(()=>document.getElementById('board-drafts').textContent==='找回未保存的笔迹'&&!document.getElementById('board-drafts').hidden);
  await goToDraft(b);
  const duplicate = await download(b);
  assert.ok(ink(duplicate.board).includes(colors.yellow));
  await preview(b).getByRole('button',{name:'复制到新黑板页'}).click();
  await preview(b).getByText(/另一标签页还在编辑这份笔迹/).waitFor();
  await preview(b).getByRole('button',{name:'关闭笔迹预览'}).click();
  releaseSecondA.resolve();
  await saved(a);
  releaseB.resolve();
  await retained(b);
  await drafts(a).waitFor();
  await a.unroute(boardRoute);
  await b.unroute(boardRoute);
  await goToDraft(a);
  assert.equal(ink((await download(a)).board).filter(color=>color===colors.blue).length,2);
  await preview(a).getByRole('button',{name:'关闭笔迹预览'}).click();
  await resetTab(b);
  await goToDraft(b);
  await preview(b).getByRole('button',{name:'合并到原页',exact:true}).click();
  await preview(b).waitFor({state:'hidden'});
  assert.deepEqual(ink(serverBoard()),[colors.red,colors.green,colors.blue,colors.purple,colors.yellow,colors.blue]);
  report.slowAcknowledgement = {preservedOtherTab:true, colors:ink(serverBoard())};

  const samePage=serverBoard().pages[0].id;
  let previous=serverBoard(), teacherBoard=structuredClone(previous);
  teacherBoard.pages[0].title='老师的新题';
  teacherBoard.pages[0].blocks.push({id:'question',type:'markdown',markdown:'课堂新题：$x^2=1$'});
  await app.store.saveBoard(teacherId,teacherBoard,{expectedVersion:previous.version});
  await postStroke(b,'紫色',0.87,409);
  await retained(b);
  await resetTab(b);
  await goToDraft(b);
  assert.equal(await preview(b).getByRole('button',{name:'合并到原页',exact:true}).isDisabled(),true);
  assert.ok((await readDialog(b)).includes(colors.purple));
  await b.screenshot({path:path.join(output,'teacher-replaced-preview.png'),animations:'disabled'});
  await preview(b).getByRole('button',{name:'复制到新黑板页'}).click();
  await preview(b).waitFor({state:'hidden'});
  const withCopy=serverBoard();
  assert.equal(withCopy.pages[0].id,samePage);
  assert.equal(withCopy.pages[0].title,'老师的新题');
  assert.equal(withCopy.pages[0].blocks[0].markdown,'课堂新题：$x^2=1$');
  assert.match(withCopy.pages[1].title,/^本机草稿/);
  assert.equal(withCopy.pages[1].ink.at(-1).color,colors.purple);
  report.teacherReplacement={teacherPage:withCopy.pages[0].title,copiedPage:withCopy.pages[1].title};

  const pageSelection = b.waitForResponse(result=>result.url()===boardRoute&&result.request().method()==='POST');
  await b.locator('#board-page-select').selectOption(samePage);
  assert.equal((await pageSelection).status(),200);
  await saved(b);
  assert.equal((await board(b)).currentPageId,samePage);
  previous=serverBoard();
  teacherBoard=structuredClone(previous);
  teacherBoard.pages.shift();
  teacherBoard.currentPageId=teacherBoard.pages[0].id;
  await app.store.saveBoard(teacherId,teacherBoard,{expectedVersion:previous.version});
  await postStroke(b,'黄色',0.83,409);
  await retained(b);
  await resetTab(b);
  await goToDraft(b);
  assert.equal(await preview(b).getByRole('button',{name:'合并到原页',exact:true}).isDisabled(),true);
  const deletedSource=await download(b);
  assert.equal(deletedSource.board.pages[0].title,'老师的新题');
  assert.equal(deletedSource.board.pages[0].ink.at(-1).color,colors.yellow);
  for(const viewport of [{width:1440,height:1000},{width:780,height:437},{width:390,height:844}]){
    await b.setViewportSize(viewport);
    const aria=await preview(b).ariaSnapshot();
    assert.doesNotMatch(aria,/草稿|MindAlong/);
    await fs.writeFile(path.join(output,'board-recovery-'+viewport.width+'.txt'),aria);
    await b.screenshot({path:path.join(output,'board-recovery-'+viewport.width+'.png')});
  }
  await preview(b).getByRole('button',{name:'复制到新黑板页'}).click();
  await preview(b).waitFor({state:'hidden'});
  assert.ok(!serverBoard().pages.some(page=>page.id===samePage));
  assert.equal(serverBoard().pages.at(-1).blocks[0].markdown,'课堂新题：$x^2=1$');
  assert.notEqual(serverBoard().pages.at(-1).blocks[0].id,'question');
  report.teacherDeletedPage={oldIdRemoved:true,copiedTitle:serverBoard().pages.at(-1).title};

  await fs.writeFile(path.join(output,'verified.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({output,...report}));
} finally {
  await browser.close();
  await app.close();
}
