import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile} from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createApp} from '../server/app.mjs';

const root=path.resolve('.');
await mkdir(path.join(root,'test-results'),{recursive:true});
const dir=await mkdtemp(path.join(root,'test-results','board-anchors-'));
process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(root,'.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const app=await createApp({port:0,dataDir:dir,mock:true});
let browser;
try{
  const base=await app.listen(),{teacher}=await app.store.createCourse({name:'标记验收'});
  const board=app.store.getBoard(teacher.id),first=board.pages[0];
  first.blocks=[
    {id:'written',type:'markdown',markdown:'$$\na=7\n$$\n\n$$\nb=3a\n$$'},
    {id:'answer',type:'html',html:'<p>这里读第一个数值。</p><p>这里核算两次读数的增量。</p>'},
    {id:'spacer',type:'html',html:'<p>'+'每行都讨论不同的现象。'.repeat(90)+'末段比较读数。</p><p style="height:1800px">下方还有练习。</p>'},
  ];
  board.pages.push({id:'another',title:'另一页',width:1000,height:720,ink:[],notes:[],blocks:[{id:'other',type:'html',html:'<p>这一页留给独立练习。</p>'}]});
  await app.store.saveBoard(teacher.id,board,{expectedVersion:board.version});
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1440,height:960}});
  page.setDefaultTimeout(7000);
  await page.goto(base+'/#chat/'+encodeURIComponent(teacher.id));
  const surface=page.locator('#board-surface'),view=page.locator('#board-viewport');
  const equations=surface.locator('[data-block-id=written] .katex-html > .base');
  await equations.last().waitFor();
  await page.evaluate(async()=>{await document.fonts.ready;});
  const box=async node=>{const b=await node.boundingBox();assert.ok(b);return b;};
  const center=b=>[b.x+b.width/2,b.y+b.height/2];
  async function drawArrow(x,y) {
    await page.locator('[data-tool=arrow]').click();
    await page.mouse.move(x-18,y-15);await page.mouse.down();await page.mouse.move(x,y,{steps:4});await page.mouse.up();
  }
  async function circle(left,top,right,bottom){
    await page.locator('[data-tool=pen]').click();
    const x=(left+right)/2,y=(top+bottom)/2;
    for(let i=0;i<=32;i++){const a=2*Math.PI*i/32;await page.mouse.move(x+(right-left)/2*Math.cos(a),y+(bottom-top)/2*Math.sin(a));if(i===0)await page.mouse.down();}
    await page.mouse.up();
  }
  const firstEq=await box(equations.first()),lastEq=await box(equations.last());
  await drawArrow(...center(lastEq));
  await circle(firstEq.x-9,firstEq.y-7,firstEq.x+firstEq.width+9,firstEq.y+firstEq.height+7);
  await circle(Math.min(firstEq.x,lastEq.x)-10,firstEq.y-12,Math.max(firstEq.x+firstEq.width,lastEq.x+lastEq.width)+10,lastEq.y+lastEq.height+12);
  // An arrow landing in the left margin supplies no semantic target.
  await drawArrow((await box(surface)).x+26,firstEq.y);
  await page.locator('[data-tool=text]').click();
  const paragraph=surface.locator('[data-block-id=answer] p').last();
  const point=await paragraph.evaluate(el=>{const range=document.createRange();range.selectNodeContents(el);const box=range.getBoundingClientRect();return [box.left+3,box.top+box.height/2];});
  await page.mouse.click(...point);
  assert.equal(await page.locator('dialog[open]').count(),0);
  await page.locator('#note-form textarea').fill('为什么比较增量？');await page.locator('#note-form .ui-control--primary').click();
  const longText=surface.locator('[data-block-id=spacer] p').first();
  const lastLine=await longText.evaluate(el=>{
    el.scrollIntoView({block:'end'});
    const text=el.firstChild, range=document.createRange();
    range.setStart(text,text.length-4);range.setEnd(text,text.length-2);
    const rect=range.getBoundingClientRect();return [rect.x+rect.width/2,rect.y+rect.height/2];
  });
  await drawArrow(...lastLine);
  await page.locator('#board-page-select').selectOption('another');await surface.locator('[data-block-id=other]').waitFor();
  const otherPoint=await surface.locator('[data-block-id=other] p').evaluate(el=>{const range=document.createRange();range.selectNodeContents(el);const box=range.getBoundingClientRect();return [box.left+8,box.top+box.height/2];});
  await drawArrow(...otherPoint);
  await page.locator('#board-page-select').selectOption(first.id);await equations.last().waitFor();
  await page.locator('#zoom-in').click();
  await view.evaluate(el=>el.scrollTop=el.scrollHeight);
  assert.ok((await box(equations.last())).y<(await box(view)).y);
  await page.locator('#message-input').fill('我圈的是哪一步，箭头又落在哪里？');
  const response=page.waitForResponse(r=>r.url().endsWith('/api/messages')&&r.request().method()==='POST');
  await page.locator('#send-button').click();
  const sent=await (await response).json();assert.ok(sent.runId,sent.error);
  const submission=app.store.getRun(sent.runId).submission;
  assert.ok(submission.viewport.scrollY>0);
  const [one,two]=submission.board.pages;
  const [arrow,loop,mixed,margin]=one.ink.map(mark=>mark.anchor);
  assert.equal(arrow.status,'matched');assert.equal(arrow.basis,'tip');
  assert.deepEqual(arrow.targets,[{blockId:'written',kind:'formula',ordinal:2,excerpt:'b=3a'}]);
  assert.deepEqual(loop.targets,[{blockId:'written',kind:'formula',ordinal:1,excerpt:'a=7'}]);
  assert.equal(mixed.status,'ambiguous');assert.deepEqual(mixed.targets.map(t=>t.excerpt),['a=7','b=3a']);
  assert.ok(one.ink[4].anchor.targets[0].excerpt.includes('比较读数'));
  assert.equal(margin.status,'unlocated');assert.equal(one.notes[0].anchor.targets[0].excerpt,'这里核算两次读数的增量。');
  assert.ok([...one.ink,...one.notes].every(mark=>mark.anchor.observedAt==='submission'));
  assert.equal(two.ink[0].anchor.observedAt,'last-view');assert.equal(two.ink[0].anchor.targets[0].blockId,'other');
  const sidecar=JSON.parse(await readFile(path.join(dir,'submissions',sent.runId+'.json')));
  assert.deepEqual(sidecar.board,submission.board);
  // Replaying a pre-anchor or headless submission recovers only the current
  // paper's measurable geometry. Existing captured matches remain authoritative.
  const replay=await page.evaluate(async draft=>{
    const tab=document.createElement('iframe');tab.src='/snapshot.html';tab.style.cssText='width:1100px;height:700px';document.body.append(tab);await new Promise(r=>tab.onload=r);
    const anchors=await tab.contentWindow.renderMindAlongSnapshot(draft);
    tab.remove();return anchors.anchors;
  },{...submission, board:{...submission.board,pages:[{...one,ink:one.ink.map(({anchor,...mark})=>mark)},two]}});
  assert.equal(replay.ink[0].anchor.observedAt,'replay');
  assert.deepEqual(replay.ink[0].anchor.targets,arrow.targets);
  assert.deepEqual(replay.notes,[]);
  await page.waitForFunction(()=>!document.querySelector('#message-input').disabled);
  const changed=app.store.getBoard(teacher.id);
  changed.pages[0].blocks[0].markdown=changed.pages[0].blocks[0].markdown.replace('b=3a','b=4a');
  await app.store.saveBoard(teacher.id,changed,{expectedVersion:changed.version});
  await page.setViewportSize({width:390,height:844});
  await page.reload();await page.locator('[data-reader-close]').click();
  await equations.last().waitFor();
  await page.setViewportSize({width:720,height:390});
  await view.evaluate(el=>el.scrollTop=el.scrollHeight);
  // A fresh mark asks this turn to capture the current board in landscape.
  await drawArrow(...center(await box(view)));
  await page.locator('#mobile-chat').click();
  await page.locator('#message-input').fill('换个方向看以后，原箭头的位置还是原式吗？');
  const phoneResponse=page.waitForResponse(r=>r.url().endsWith('/api/messages')&&r.request().method()==='POST');
  await page.locator('#send-button').click();
  const phone=await (await phoneResponse).json();assert.ok(phone.runId,phone.error);
  const later=app.store.getRun(phone.runId).submission;
  assert.ok(later.viewport.scrollY>0);
  const changedArrow=later.board.pages[0].ink[0].anchor;
  assert.equal(changedArrow.observedAt,'submission');
  assert.equal(changedArrow.targets[0].excerpt,'b=4a');
  assert.deepEqual(changedArrow.drawnTargets,arrow.targets);
  const frozen=await (await fetch(base+'/api/teachers/'+teacher.id+'/messages/'+encodeURIComponent(sent.message.id)+'/board')).json();
  assert.deepEqual(frozen.board.pages[0].ink[0].anchor,arrow);
  await page.locator('[data-reader-close]').click();
  await page.locator('#new-page').click();
  assert.equal(await page.locator('dialog[open]').count(),0);
  await page.getByLabel('这一页的主题').fill('独立练习');
  await page.getByLabel('这一页的主题').press('Enter');
  await page.waitForFunction(()=>document.querySelector('#board-page-select').selectedOptions[0]?.label.endsWith('独立练习'));
  console.log('板书圈画：跨式候选、箭尖、注记、视口外与非当前页、手机转屏、改板后的原指向及历史回看均已核对。',dir);
} finally {await browser?.close();await app.close();}
