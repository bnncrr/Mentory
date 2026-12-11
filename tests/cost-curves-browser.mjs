import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {PNG} from 'pngjs';
import {createApp} from '../server/app.mjs';
import {teachingTools} from '../server/teaching-tools.mjs';
import {SnapshotService} from '../server/snapshots.mjs';
import {costCurves} from './fixtures/cost-curves.mjs';

const root=path.resolve('.');
process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(root,'.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-cost-curves-'));
const app=await createApp({mock:true,dataDir:dir,port:0});
let browser,preview;
async function until(check,label){
  const start=Date.now();
  while(Date.now()-start<12000){
    const result=await check();if(result)return result;
    await new Promise(resolve=>setTimeout(resolve,60));
  }
  throw Error('未收到 '+label);
}
async function state(frame){return frame.locator('#graph').evaluate(()=>MindAlong.getState());}
async function paths(frame){return frame.locator('#graph').evaluate(()=>{
  const board=Object.values(JXG.boards)[0];
  return ['MC 边际成本','AC 平均成本','AVC 平均可变成本'].map(name=>board.select(name).rendNode.getAttribute('d'));
});}
async function drag(page,frame,id,ratio){
  const input=frame.locator('#graph-param-'+id);await input.scrollIntoViewIfNeeded();
  const range=await input.evaluate(el=>({min:+el.min,max:+el.max,value:el.valueAsNumber}));
  const before=range.value,rect=await input.boundingBox();
  const x=p=>rect.x+8+(rect.width-16)*p,y=rect.y+rect.height/2;
  await page.mouse.move(x((before-range.min)/(range.max-range.min)),y);await page.mouse.down();
  await page.mouse.move(x(ratio),y,{steps:12});await page.mouse.up();await page.mouse.move(2,2);
  await until(async()=>(await state(frame)).elements[id]!==before,'滑块拖动 '+id);
}
function verifyNumbers(value){
  const {fixed:F,curvature:k,quantity:q}=value.elements,read=value.readouts;
  const total=x=>F+10*x+k*x*(x-4)**2;
  const mc=(total(q+.00001)-total(q-.00001))/.00002;
  assert.ok(Math.abs(mc-Number(read.MC))<=.00501);
  assert.ok(Math.abs(total(q)/q-Number(read.AC))<=.00501);
  assert.ok(Math.abs((total(q)-F)/q-Number(read.AVC))<=.00501);
  const qMin=parseFloat(read['AC 最低点产量']),diff=x=>10+k*(x-4)*(3*x-4)-total(x)/x;
  assert.ok(diff(qMin-.006)<0&&diff(qMin+.006)>0,'AC 在标示的交点由降转升');
}
try{
  const base=await app.listen();browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base);await page.locator('#add-course').click(); await page.getByRole('button',{name:'手动创建课程',exact:true}).click();
  await page.getByLabel('课程名称').fill('供给与成本');
  await page.locator('#course-form button[type=submit]').click();
  await page.locator('#header-title .classroom-course').getByText('供给与成本',{exact:true}).waitFor();
  const course=app.store.getState().courses[0];
  const teacher=app.store.getState().teachers.find(t=>t.id===course.teacherId);
  const board=()=>app.store.getBoard(teacher.id);
  const initial=structuredClone(board().pages[0]);
  assert.equal(await page.getByRole('button',{name:'教具示例'}).count(),0);
  assert.equal((await page.request.get(base+'/api/widget-examples')).status(),404);
  assert.equal(await page.locator('#board-host iframe').count(),0);
  const invitation=page.locator('#board-host .board-empty');
  await invitation.waitFor();
  await page.getByRole('button',{name:'彩色画笔',exact:true}).click();
  const paper=await page.locator('#board-surface').boundingBox();
  await page.mouse.move(paper.x+40,paper.y+100);await page.mouse.down();
  await page.mouse.move(paper.x+90,paper.y+125,{steps:4});await page.mouse.up();
  assert.equal(await invitation.isVisible(),false);
  await page.getByRole('button',{name:'撤销最后一次笔迹或文字'}).click();
  await invitation.waitFor();
  await page.waitForFunction(()=>document.querySelector('#board-saved').textContent==='已保存');
  await page.getByRole('button',{name:'操作教具',exact:true}).click();

  // A tutor authors the scene on its current topic page through its normal tool.
  preview=new SnapshotService({root,dataDir:dir,baseUrl:base});
  const tools=teachingTools({store:app.store,teacher,course,run:{id:'cost-lesson'},emit:app.emit,verifyWidget:(widget,signal)=>preview.verifyWidget(widget,signal)});
  const widget=tools.find(tool=>tool.name==='board_widget');
  const result=await widget.execute({...costCurves,blockId:'cost-curves',pageId:initial.id});
  assert.equal(result.preview.rendered,true);
  const frame=page.frameLocator('[data-block-id="cost-curves"] iframe');
  await frame.locator('#graph[data-ready="true"]').waitFor();
  await frame.locator('.graph-formula .katex').waitFor();
  const start=await state(frame);verifyNumbers(start);
  assert.deepEqual([start.readouts.MC,start.readouts.AC,start.readouts.AVC],['12.75','13.45','10.25']);
  assert.equal(await frame.locator('#graph-legend .series').count(),3);
  assert.equal(await frame.locator('input[type=range]').count(),3);
  const before=await paths(frame);
  await drag(page,frame,'fixed',.87);
  const changedF=await paths(frame);
  assert.deepEqual([before[0],before[2]],[changedF[0],changedF[2]]);assert.notEqual(before[1],changedF[1]);
  await drag(page,frame,'curvature',.77);
  const changedK=await paths(frame);for(let i=0;i<3;i++)assert.notEqual(changedF[i],changedK[i]);
  await drag(page,frame,'quantity',.8);
  const captured=await state(frame);verifyNumbers(captured);
  await until(()=>board().pages[0].blocks[0].widget.state?.app?.elements.quantity===captured.elements.quantity,'学生的观察值存入当前板书');
  assert.equal(board().pages.length,1);
  assert.equal(board().currentPageId,initial.id);
  await page.reload();await frame.locator('#graph[data-ready="true"]').waitFor();
  assert.deepEqual(await state(frame),captured);
  const rendered=await frame.locator('#graph').evaluate(()=>Object.values(JXG.boards)[0].select('AC 最低点').X());
  assert.ok(Math.abs(rendered-parseFloat(captured.readouts['AC 最低点产量']))<=.00501);
  await page.setViewportSize({width:1440,height:1080});
  await page.locator('#board-expand').click();
  await page.locator('#zoom-label').click();
  await page.locator('#board-viewport').evaluate(el=>el.scrollTop=55);
  const expanded=path.join(root,'test-results/cost-curves-board.png');
  await page.locator('#board-panel').screenshot({path:expanded,animations:'disabled'});
  await page.locator('#board-expand').click();
  await page.setViewportSize({width:1440,height:1000});
  const quantity=frame.locator('#graph-param-quantity');
  await quantity.press('ArrowLeft');
  await quantity.press('ArrowRight');
  await until(async()=>(await state(frame)).elements.quantity===captured.elements.quantity,'在当前浏览器会话复现要提交的读数');
  await page.getByLabel('给老师发消息').fill('请核对我现在的三项成本。');
  const live=PNG.sync.read(await page.locator('#board-viewport').screenshot({animations:'disabled'}));
  const started=page.waitForResponse(r=>r.request().method()==='POST'&&r.url()===base+'/api/messages');
  await page.getByRole('button',{name:'发送消息',exact:true}).click();
  const body=await (await started).json();await until(()=>app.store.getRun(body.runId)?.status==='complete','完成消息');
  const submission=app.store.getMessages(teacher.id).find(m=>m.role==='user'&&m.runId===body.runId).submission;
  assert.deepEqual(submission.board.pages.find(p=>p.id===submission.pageId).blocks[0].widget.state.app,captured);
  const frozen=PNG.sync.read(await fs.readFile(submission.imagePath));
  assert.equal(live.width,frozen.width);assert.equal(live.height,frozen.height);
  let different=0;for(let i=0;i<live.data.length;i+=4)if([0,1,2].some(c=>Math.abs(live.data[i+c]-frozen.data[i+c])>4))different++;
  const fraction=different/(live.width*live.height);
  if(fraction>=.002){
    const output=path.join(root,'test-results');
    await fs.writeFile(path.join(output,'cost-comparison-live.png'),PNG.sync.write(live));
    await fs.writeFile(path.join(output,'cost-comparison-frozen.png'),PNG.sync.write(frozen));
    console.log('capture',JSON.stringify([submission.viewport,submission.captureOffset,submission.captureScale]));
  }
  assert.ok(fraction<.002,'学生画面与历史保存图的像素差异 '+fraction);
  await page.waitForFunction(()=>!document.querySelector('#message-input').disabled);
  await frame.locator('#graph[data-ready="true"]').waitFor();
  await frame.locator('#graph-reset').click();
  await until(async()=>(await state(frame)).elements.fixed===16,'板书恢复初值');
  await page.getByRole('button',{name:'查看当时板书',exact:true}).click();
  const replay=page.frameLocator('.board-history [data-block-id="cost-curves"] iframe');
  await replay.locator('#graph[data-ready="true"]').waitFor();
  await until(async()=>JSON.stringify(await state(replay))===JSON.stringify(captured),'历史教具保留提交时的参数');
  assert.equal(await page.locator('.board-history iframe').evaluate(el=>el.inert),true);
  assert.deepEqual(JSON.parse(await fs.readFile(submission.imagePath.replace(/\.png$/,'.json'),'utf8')).board.pages.find(p=>p.id===submission.pageId).blocks[0].widget.state.app,captured);
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:390,height:844});
  const jump=page.locator('[data-reader-close]');
  await jump.waitFor();await jump.click();
  await page.locator('#zoom-label').click();
  const mobile=frame;
  await mobile.locator('#graph[data-ready="true"]').waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
  assert.ok(await mobile.locator('html').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await page.screenshot({path:path.join(root,'test-results/cost-curves-mobile.png')});
  if(process.env.MINDALONG_WIDGET_EVIDENCE==='1'){
    await fs.copyFile(expanded,path.join(root,'test-results/08-cost-curves.png'));
    await fs.copyFile(path.join(root,'test-results/cost-curves-mobile.png'),path.join(root,'test-results/09-cost-curves-mobile.png'));
  }
  await mobile.locator('#graph-param-fixed').focus();
  await mobile.locator('#graph-param-fixed').press('Home');
  await until(async()=>(await state(mobile)).elements.fixed===0,'零固定成本');
  const noFixed=await state(mobile);verifyNumbers(noFixed);
  assert.equal(noFixed.readouts.AC,noFixed.readouts.AVC);
  assert.match(noFixed.readouts['观察'],/重合/);
  assert.deepEqual(errors,[]);
  console.log('通过：空白黑板、课堂工具试画与发布、三项拖动、三条 SVG 曲线与独立数值核对、刷新恢复、学生提交、历史快照和窄屏操作。',JSON.stringify({captured,pixelDifference:fraction,expanded}));
}finally{await browser?.close();await preview?.close();await app.close();await fs.rm(dir,{recursive:true,force:true});}
