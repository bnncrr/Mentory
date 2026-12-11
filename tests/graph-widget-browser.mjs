import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {PNG} from 'pngjs';
import {createApp} from '../server/app.mjs';
import {teachingBoardEvidence} from '../server/board-history.mjs';
import {SnapshotService} from '../server/snapshots.mjs';
import {teachingWidget} from '../server/widgets.mjs';
import {teachingTools} from '../server/teaching-tools.mjs';

const root=path.resolve('.');
process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(root,'.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-test-graph-'));
const app=await createApp({mock:true,dataDir,port:0});
let browser,preview;
async function until(check,label){
  const end=Date.now()+15000;
  while(Date.now()<end){
    const value=await check();
    if(value)return value;
    await new Promise(resolve=>setTimeout(resolve,80));
  }
  throw Error('等待超时 '+label);
}
try{
  const url=await app.listen();
  browser=await chromium.launch();
  preview=new SnapshotService({root,dataDir,baseUrl:url});
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  const errors=[],external=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>{
    if(new URL(route.request().url()).origin===url)return route.continue();
    external.push(route.request().url());return route.abort();
  });
  await page.goto(url);
  await page.locator('#add-course').click(); await page.getByRole('button',{name:'手动创建课程',exact:true}).click();
  await page.getByLabel('课程名称').fill('测量练习');
  await page.locator('#course-form button[type=submit]').click();
  await page.locator('#header-title .classroom-course').getByText('测量练习',{exact:true}).waitFor();
  const course=app.store.getState().courses.find(c=>c.name==='测量练习');
  const teacher=app.store.getState().teachers.find(t=>t.id===course.teacherId);
  async function send(message){
    await page.getByLabel('给老师发消息').fill(message);
    const response=page.waitForResponse(r=>r.request().method()==='POST'&&r.url()===url+'/api/messages');
    await page.getByRole('button',{name:'发送消息',exact:true}).click();
    const result=await response,body=await result.json();
    assert.ok(result.ok(),body.error);
    return until(()=>{
      const run=app.store.getRun(body.runId);
      if(run?.status==='error')throw Error(run.error);
      return run?.status==='complete'&&run;
    },'私教生成');
  }
  await send('画一个教具，允许我拖动两点测量距离。');
  await page.locator('#message-input:enabled').waitFor();
  assert.equal(await page.locator('[data-block-id="measurement"] iframe').count(),0);
  const tools=teachingTools({store:app.store,teacher,course,run:{id:'revise-widget'},emit:app.emit,
    verifyWidget:preview.verifyWidget.bind(preview)});
  const call=(name,args)=>tools.find(t=>t.name===name).execute(args);
  const choices=await call('widget_capabilities',{});
  assert.ok(choices.available.find(c=>c.kind==='html')&&choices.available.find(c=>c.kind==='jsxgraph'));
  const graphKit=await call('widget_capabilities',{kind:'jsxgraph'});
  assert.doesNotMatch(JSON.stringify([choices,graphKit]),/税负|成本曲线|short-run-cost/);
  assert.ok(graphKit.patterns.linkedCurves && !graphKit.example);
  const axisLabels={xLabel:'横轴位移',yLabel:'纵轴时间',instruction:'沿轨迹拖动 P。'};
  const sample=teachingWidget({kind:'jsxgraph',...axisLabels,scene:graphKit.patterns.pointOnCurve+"\nremember('free', board.create('point',[2,3],{name:'B'}));"});
  const measured=await preview.verifyWidget(sample);
  for(const label of Object.values(axisLabels))assert.ok(measured.captions.includes(label));
  assert.ok(measured.draggablePoints.some(p=>p.point==='P' && p.path==='轨迹'));
  assert.ok(measured.draggablePoints.some(p=>p.point==='B' && p.path==='自由点'));
  const {from,to}=measured.pointTrial;
  assert.notEqual(from.xy[0],to.xy[0]);
  assert.ok(Math.abs(to.xy[1]-(2*to.xy[0]+1))<.002);
  assert.ok(Math.abs(Number(to.readings['点的纵坐标'])-to.xy[1])<.002);
  const {example}=await call('widget_capabilities',{kind:'jsxgraph',example:'measurement'});
  const created=await call('board_widget',{...example,blockId:'measurement'});
  assert.equal(created.preview.observations['距离'],'5.00');
  const frame=page.frameLocator('[data-block-id="measurement"] iframe');
  await frame.locator('#graph[data-ready="true"] svg').waitFor();
  assert.equal(await frame.locator('#readouts dd').innerText(),'5.00');
  const state=()=>app.store.getBoard(teacher.id).pages.flatMap(p=>p.blocks).find(b=>b.id==='measurement').widget.state.app;
  await page.getByRole('button',{name:'操作教具',exact:true}).click();
  // Get the actual DOM identity chosen by the graph library, then exercise pointer input.
  const pointId=await frame.locator('#graph').evaluate(()=>Object.values(JXG.boards)[0].select('B').rendNode.id);
  const point=frame.locator('[id="'+pointId+'"]');
  await point.scrollIntoViewIfNeeded();
  const rect=await point.boundingBox();
  await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);
  await page.mouse.down();
  await page.mouse.move(rect.x+rect.width/2+42,rect.y+rect.height/2+27,{steps:8});
  await page.mouse.up();
  await page.mouse.move(20,20);
  const moved=await until(()=>state()?.readouts?.['距离']!=='5.00'&&state()?.elements?.B&&structuredClone(state()),'拖动点和距离存盘');
  await page.reload();
  await frame.getByText(moved.readouts['距离'],{exact:true}).waitFor();
  assert.deepEqual(await frame.locator('#graph').evaluate(()=>Mentory.getState().elements.B),moved.elements.B);
  const updated={...example,instruction:'拖动 B 或滑块，比较距离与比例后的测量值。',scene:example.scene+
    "\nconst scale=remember('scale',board.create('slider',[[0,5],[2,5],[1,2,4]],{name:'比例'}));"+
    "\nreadout('换算距离',()=> (A.Dist(B)*scale.Value()).toFixed(2));"};
  await call('board_widget',updated);
  await page.reload();
  await frame.getByText('换算距离',{exact:true}).waitFor();
  const newState=await frame.locator('#graph').evaluate(()=>Mentory.getState());
  assert.deepEqual(newState.elements.B,moved.elements.B);
  assert.equal(newState.elements.scale,2);
  assert.equal(Number(newState.readouts['换算距离']),Number((Math.hypot(...moved.elements.B)*2).toFixed(2)));
  await page.getByRole('button',{name:'操作教具',exact:true}).click();
  const sliderId=await frame.locator('#graph').evaluate(()=>Object.values(JXG.boards)[0].select('比例').rendNode.id);
  const slider=frame.locator('[id="'+sliderId+'"]');
  await slider.scrollIntoViewIfNeeded();
  const handle=await slider.boundingBox(),cx=handle.x+handle.width/2,cy=handle.y+handle.height/2;
  await page.mouse.move(cx,cy);await page.mouse.down();
  await page.mouse.move(cx+24,cy,{steps:6});await page.mouse.up();await page.mouse.move(10,10);
  const revisionState=await until(()=>{
    const value=state();
    return value?.elements?.scale>2 && structuredClone(value);
  },'滑块拖动与换算读数保存');
  const teacherBoard=await call('board_read',{});
  assert.deepEqual(teacherBoard.pages[0].blocks.find(b=>b.id==='measurement').widget.state.app,revisionState);
  const graphTop=await frame.locator('#graph').boundingBox();
  await page.locator('#board-viewport').evaluate((el,delta)=>el.scrollBy(0,delta),Math.round(graphTop.y)-160);
  await page.mouse.move(10,10);
  const visible=PNG.sync.read(await page.locator('#board-viewport').screenshot({animations:'disabled'}));
  const sent=await send('我现在这个距离与换算值分别是什么？');
  const submission=app.store.getMessages(teacher.id).find(m=>m.role==='user'&&m.runId===sent.id).submission;
  assert.deepEqual(submission.board.pages[0].blocks.find(b=>b.id==='measurement').widget.state.app,revisionState);
  const frozen=PNG.sync.read(await fs.readFile(submission.imagePath));
  assert.equal(frozen.width,visible.width);assert.equal(frozen.height,visible.height);
  let changed=0;
  for(let p=0;p<frozen.data.length;p+=4){
    if([0,1,2].some(k=>Math.abs(frozen.data[p+k]-visible.data[p+k])>4))changed++;
  }
  const difference=changed/(frozen.width*frozen.height);
  if(difference>=.002){
    const debug=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-synthetic-png-'));
    await fs.writeFile(path.join(debug,'live.png'),PNG.sync.write(visible));
    await fs.writeFile(path.join(debug,'frozen.png'),PNG.sync.write(frozen));
    console.log('Synthetic screenshot diagnostics',debug,submission.viewport);
  }
  assert.ok(difference<.002,'截图像素差异 '+difference);
  console.log('✓ 使用教具工具创建本地教具，拖动、自动保存、重新打开、同卡增量修订、教师读数、实际发送与 PNG 还原；像素差异 '+difference);
  await page.getByRole('button',{name:'操作教具',exact:true}).click();
  await frame.getByRole('button',{name:'恢复初始位置'}).click();
  await until(()=>state()?.elements?.scale===2&&state()?.readouts?.['距离']==='5.00','学生复位');
  const stable=app.store.getBoard(teacher.id).version;
  await assert.rejects(call('board_widget',{...updated,scene:"board.create('undefined-shape',[]);"}),/教具预览失败/);
  await assert.rejects(call('board_widget',{...updated,scene:'const = 2;'}),/语法有误/);
  await assert.rejects(call('board_widget',{kind:'html',html:'<p>示例</p><script src="https://example.invalid/teaching.js"></script>'}),/受限/);
  assert.equal(app.store.getBoard(teacher.id).version,stable);
  await assert.rejects(call('board_widget',{kind:'html',html:`<button id="broken">试运行</button>
    <script>broken.onclick=()=>{throw Error('click-probe-failed')}</script>`}),/教具预览失败.*click-probe-failed/);
  const blankExperiment='<svg><path id="edge"/></svg><label>输入量<input type="range" id="x" min="0" max="10" value="2"></label><output id="measure">4</output>';
  const feedback=await call('board_widget',{kind:'html',blockId:'idle-measurement',html:blankExperiment});
  assert.match(feedback.preview.trial.note,/未观察到/);

  await preview.verifyWidget({kind:'html',html:'<script src="https://cdn.jsdelivr.net/npm/jsxgraph@1.14.3/distrib/jsxgraphcore.js"></script><p id="legacy"></p><script>document.querySelector("#legacy").textContent=JXG.JSXGraph ? "本地兼容库已加载" : "";</script>'});
  assert.equal(app.store.getBoard(teacher.id).version,stable+1);
  await call('board_widget',{...updated,resetState:true});
  await page.reload();
  await frame.getByText('5.00',{exact:true}).waitFor();
  const resetDisplay=await frame.locator('#graph').evaluate(()=>Mentory.getState());
  assert.deepEqual(resetDisplay.elements.B,[3,4]);
  assert.equal(resetDisplay.elements.scale,2);
  assert.equal(resetDisplay.readouts['距离'],'5.00');
  // Opening the reset card shows its defaults without creating a student observation.
  const resetCard=app.store.getBoard(teacher.id).pages.flatMap(p=>p.blocks).find(b=>b.id==='measurement');
  assert.deepEqual(resetCard.widget.state,{});
  await page.waitForFunction(()=>document.querySelector('#board-saved').textContent==='已保存');
  const rental={
    kind:'jsxgraph',blockId:'rental-check',title:'按时长比较两种租车费用',equalUnits:false,boundingBox:[-1,32,11,-3],
    instruction:'拖动时长，比较甲店和乙店的费用。两条线相交时，两家收费相同。',
    scene:`const a=t=>9+1.5*t, b=t=>3+2.5*t;
const first=board.create('line',[[0,a(0)],[10,a(10)]],{strokeColor:'#5367af'});
const second=board.create('line',[[0,b(0)],[10,b(10)]],{strokeColor:'#ba6539'});
const eq=board.create('intersection',[first,second,0],{name:'相同费用'});
const hours=remember('t',board.create('slider',[[0,29],[8,29],[0,4,10]],{name:'时长',snapWidth:1}));
readout('甲店',()=>a(hours.Value()));
readout('乙店',()=>b(hours.Value()));
readout('交点',()=>eq.X().toFixed(0)+' 小时 / '+eq.Y().toFixed(0)+' 元');`,
  };
  const receipt=await call('board_widget',rental);
  assert.deepEqual(receipt.preview,{rendered:true,captions:[rental.instruction],captionsAreExcerpts:true,observations:{'甲店':'15','乙店':'13','交点':'6 小时 / 18 元'}});
  const storedCard=teachingBoardEvidence(app.store.getBoard(teacher.id)).widgets.find(card=>card.id===rental.blockId);
  assert.equal(storedCard.title,rental.title);
  assert.equal(storedCard.previewCaptions,rental.instruction);
  const cardRef={pageId:receipt.pageId,blockId:rental.blockId};
  const getLabels=()=>call('board_read',{...cardRef,view:'labels'});
  const beforeLabels=await getLabels();
  assert.deepEqual(beforeLabels.editableLabels,{title:rental.title,instruction:rental.instruction,yLabel:''});
  assert.equal(beforeLabels.content,undefined,'读取卡片标注不需要回传整个程序');
  const readCard=async()=>(await call('board_read',cardRef)).block;
  const initialCard=await readCard();
  const patch={...cardRef,labelEdits:[{field:'title',to:'比较两家租车费用'},
    {field:'yLabel',to:'费用（元）'},{field:'instruction',to:'比较 4 < t < 6 时两家的费用。'}]};
  const updatedLabels=await call('board_widget',patch);
  assert.deepEqual(updatedLabels.preview.observations,receipt.preview.observations);
  assert.ok(updatedLabels.preview.captions.includes('比较 4 < t < 6 时两家的费用。'));
  assert.ok(updatedLabels.preview.captions.includes('费用（元）'));
  assert.equal((await getLabels()).editableLabels.title,'比较两家租车费用');
  const revisedCard=await readCard();
  assert.deepEqual(revisedCard.widget.state,initialCard.widget.state);
  assert.equal(revisedCard.widget.html.slice(revisedCard.widget.html.indexOf('MentoryGraph.mount(')),
    initialCard.widget.html.slice(initialCard.widget.html.indexOf('MentoryGraph.mount(')));
  assert.equal((await call('board_widget',patch)).replayed,true);
  await assert.rejects(call('board_widget',{...patch,labelEdits:[
    {field:'title',to:'不应写入'}, {field:'title',to:'重复的修改'}]}),/标注不存在或重复/);
  assert.equal((await readCard()).title,'比较两家租车费用');
  const workingHtml=blankExperiment+'<script>function draw(){measure.value=2*x.value;edge.setAttribute("d","M0 0L"+x.value+" 10")}x.oninput=draw;draw()</script>';
  const probe=await call('board_widget',{kind:'html',blockId:'scale-observation',html:workingHtml});
  assert.equal(probe.preview.observations.measure,'4');
  assert.equal(probe.preview.trial.to,'10');
  assert.deepEqual(probe.preview.trial.changedReadouts.measure,{from:'4',to:'20'});
  assert.equal(probe.preview.trial.graphicChanged,true);
  await page.reload();
  const price=page.frameLocator('[data-block-id="rental-check"] iframe');
  const rentalGraph=price.locator('#graph[data-ready="true"]');
  await rentalGraph.waitFor();
  await page.getByRole('button',{name:'操作教具',exact:true}).click();
  const sliderNode=await rentalGraph.evaluate(()=>Object.values(JXG.boards)[0].select('时长').rendNode.id);
  const rentalHandle=price.locator('[id="'+sliderNode+'"]');
  await rentalHandle.scrollIntoViewIfNeeded();
  for(const [hours,expected] of [[6,[18,18]],[8,[21,23]]]){
    const config=await rentalGraph.evaluate(()=>{
      const board=Object.values(JXG.boards)[0],slider=board.select('时长');
      return {current:slider.Value(),span:slider.point2.coords.scrCoords[1]-slider.point1.coords.scrCoords[1],canvasWidth:Number(board.canvasWidth)};
    });
    const graphBounds=await rentalGraph.boundingBox();
    const handleBounds=await rentalHandle.boundingBox();
    const cx=handleBounds.x+handleBounds.width/2,cy=handleBounds.y+handleBounds.height/2;
    const distance=(hours-config.current)/10*config.span*graphBounds.width/config.canvasWidth;
    await page.mouse.move(cx,cy);
    await page.mouse.down();
    await page.mouse.move(cx+distance,cy,{steps:8});
    await page.mouse.up();
    await page.mouse.move(10,10);
    await until(()=>rentalGraph.evaluate((_,value)=>Mentory.getState().elements.t===value,hours),'时长联动');
    const readings=await rentalGraph.evaluate(()=>Mentory.getState().readouts);
    assert.deepEqual([readings['甲店'],readings['乙店']],expected);
  }
  if(process.env.MINDALONG_WIDGET_EVIDENCE==='1'){
    await page.locator('[data-block-id="rental-check"]').screenshot({path:path.join(root,'test-results/jsxgraph-fixed-rental.png')});
  }
  console.log('✓ 独立租车固定算例。4 小时甲乙为 15/13 元，6 小时交点均为 18 元，8 小时为 21/23 元；真实试画回执带有初值读数');
  // Legacy authored HTML commonly writes results to spans and never calls setState.
  await until(()=>app.store.getBoard(teacher.id).pages.flatMap(p=>p.blocks).find(b=>b.id==='rental-check')?.widget.state?.app?.elements.t===8,'租车操作已保存，再开始下一次黑板写入');
  const probabilityHtml=`<label>u <input type="range" id="u" min="0" max="1" step=".25" value=".25"></label>
    <p>区间长度 <span id="len"></span></p><output aria-label="概率"></output><span hidden id="oldAnswer">999</span>
    <script>function draw(){len.textContent=Math.sqrt(+u.value).toFixed(2);document.querySelector('output').value=len.textContent;}u.oninput=draw;draw();</script>`;
  const probability=await call('board_widget',{kind:'html',blockId:'probability',title:'取样区间',html:probabilityHtml});
  assert.deepEqual(probability.preview.observations,{len:'0.50',概率:'0.50'});
  assert.deepEqual(probability.preview.trial.changedReadouts.len,{from:'0.50',to:'1.00'});
  assert.equal(probability.preview.trial.samples.find(sample=>sample.at==='0.5').readouts.len,'0.71');
  assert.ok(app.store.getBoard(teacher.id).pages.flatMap(p=>p.blocks).find(b=>b.id==='probability').widget.html.includes('Math.sqrt(+u.value).toFixed(2)'));
  await call('board_widget',{kind:'html',blockId:'volatile',title:'颗粒数',html:`<button id="add">增加一粒</button><output aria-label="颗粒">2</output>
     <script>let n=2;add.onclick=()=>{document.querySelector('output').value=String(++n)};</script>`});
  const noReply=await call('board_widget',{kind:'html',blockId:'unresponsive',html:`<output aria-label="数值">7</output>
    <script>addEventListener('message',event=>{if(event.data?.type==='mindalong:capture')event.stopImmediatePropagation();});</script>`});
  assert.equal(noReply.preview.observations.数值,'7');
  await page.reload();
  const card=page.frameLocator('[data-block-id="probability"] iframe');
  const control=card.locator('#u');
  await card.locator('#len').getByText('0.50',{exact:true}).waitFor();
  await page.getByRole('button',{name:'操作教具',exact:true}).click();
  await page.frameLocator('[data-block-id="volatile"] iframe').getByRole('button',{name:'增加一粒'}).click();
  await control.press('ArrowRight');
  await card.locator('#len').getByText('0.71',{exact:true}).waitFor();
  const observationOf=board=>board.pages.flatMap(p=>p.blocks).find(b=>b.id==='probability').widget.state.observation;
  await until(()=>observationOf(app.store.getBoard(teacher.id))?.previous?.readouts.len==='0.50','操作前后的读数存盘');
  const run=await send('我刚才拖动后，u 和区间长度各增加了多少？');
  const observed=observationOf(run.submission.board);
  assert.deepEqual(run.submission.snapshotWidgetMismatches,[{pageId:run.submission.pageId,blockId:'volatile',reason:'different'}]);
  const source=run.submission.board.pages.flatMap(p=>p.blocks).find(b=>b.id==='volatile').widget.state.observation;
  assert.equal(source.readouts['颗粒'],'3');
  await page.evaluate(async saved=>{
    const {openBoardHistory}=await import('/board-history.js');openBoardHistory({submission:saved});
  },run.submission);
  const replay=page.getByRole('dialog',{name:'当时的板书'});
  await replay.getByText('有几处教具的读数与提交时不同，以你当时提交的为准。').waitFor();
  await replay.getByRole('button',{name:'发送时的画面'}).click();
  await replay.getByText('有几处教具的读数与提交时不同，以你当时提交的为准。').waitFor();
  await replay.getByRole('button',{name:'关闭历史板书'}).click();
  assert.deepEqual(observed,{status:'captured',version:2,controls:{u:'0.5'},readouts:{len:'0.71',概率:'0.71'},
    previous:{controls:{u:'0.25'},readouts:{len:'0.50',概率:'0.50'}}});
  const unconfirmed=run.submission.board.pages.flatMap(p=>p.blocks).find(b=>b.id==='unresponsive').widget.state.observation;
  assert.deepEqual(unconfirmed,{version:2,status:'unconfirmed'});
  await page.reload();
  await card.locator('#len').getByText('0.71',{exact:true}).waitFor();
  assert.equal(await control.inputValue(),'0.5');
  const reopened=await page.evaluate(async()=>{const {board}=await window.MindAlongBoard.captureSubmission();return board.pages.flatMap(p=>p.blocks).find(b=>b.id==='probability').widget.state.observation;});
  assert.deepEqual(reopened,observed);
  console.log('✓ 自订 HTML 的区间从 0.50 变为 0.71，实际提交和刷新恢复保留两个观测点。未回应的教具明确标为未确认。');
  const textOnly=await fetch(url+'/api/messages',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({teacherId:teacher.id,text:'继续复习。'})});
  const {runId:textOnlyId,submission:serverCopy}=await textOnly.json();
  assert.ok(textOnly.ok && textOnlyId);
  assert.equal(serverCopy,undefined,'纯文字请求没有附带板书或引用，不生成提交截图');
  await until(()=>app.store.getRun(textOnlyId)?.status==='complete','无客户端板书的提问已结束');
  const recoveryBoard=app.store.getBoard(teacher.id);
  const recoveryPage=recoveryBoard.pages.find(p=>p.id===recoveryBoard.currentPageId);
  recoveryPage.blocks.push({id:'legacy-card',type:'widget',title:'早期教具',
    widget:{kind:'old-format',state:{inputs:{刻度:2.5},observation:{readouts:{记录值:'已保留'}}}}});
  await app.store.saveBoard(teacher.id,recoveryBoard);
  await page.reload();
  const recovered=page.locator('[data-block-id="legacy-card"]');
  await recovered.getByText('这张教具保存于较早的课堂。',{exact:true}).waitFor();
  assert.deepEqual(await recovered.locator('dl > *').allTextContents(),['刻度','2.5','记录值','已保留']);
  assert.equal(await recovered.locator('iframe').count(),0);
  assert.equal(await recovered.getByText(/单位税|供需与税负/).count(),0);
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
  console.log('✓ 语法、无效图形和外部脚本在发布前被拦截，保留原卡；显式重置可用；浏览器全程仅访问本机');
}finally{
  await browser?.close();await preview?.close();await app.close();await fs.rm(dataDir,{recursive:true,force:true});
}
