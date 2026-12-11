import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import http from 'node:http';
import {createRequire} from 'node:module';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';
import {openCourseTeacher} from './fixtures/course-space.mjs';

const results = path.resolve('test-results');
await mkdir(results, {recursive:true});
const directory = await mkdtemp(path.join(results, 'openmaic-classroom-'));
const keyFile = path.join(directory, 'provider-key');
await writeFile(keyFile, 'local-openmaic-model-fixture', {mode:0o600});
process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve('.tools/browsers');
const {chromium} = createRequire(import.meta.url)('../.tools/node_modules/playwright');

const privateQuestion = '请在黑板做一张圆面积互动卡。私下留个标记，下次讨论青铜量杯。';
const title = '圆的面积';
const card = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>圆的面积</title>
<style>body { font: 20px/1.6 system-ui; padding: 16px; } input { display: block; width: 240px; }</style></head>
<body><p>$$A=\\pi r^2$$</p><label for="radius">半径</label>
<input id="radius" type="range" min="1" max="5" step="1" value="2">
<p>面积 <output id="area" data-readout="面积" for="radius">4π</output></p>
<script>
const radius = document.querySelector('#radius');
const area = document.querySelector('#area');
radius.addEventListener('input', () => { area.value = String(Number(radius.value) ** 2) + 'π'; });
</script></body></html>`;

const queue = [], wire = [], errors = [], externalRequests = [];
const report = {checks:[]};
const model = 'deepseek-flash';
const provider = http.createServer(async (req, res) => {
  try {
    if (!req.url.endsWith('/messages')) {
      res.writeHead(200, {'content-type':'application/json'});
      res.end(JSON.stringify({data:[{id:model}]}));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks));
    if (!request.tools?.length) {
      respond(res, {text:'已读取本次课堂。'});
      return;
    }
    wire.push(request);
    respond(res, queue.shift() ?? {text:'测试模型收到额外的调用。'});
  } catch (error) {
    errors.push(error.message);
    res.destroy(error);
  }
});

const toolNames = request => request.tools.map(tool => tool.name);
const messageParts = request => request.messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
function toolResultFor(request, tool) {
  const parts = messageParts(request);
  const call = parts.findLast(part => part.type === 'tool_use' && part.name === tool);
  assert.ok(call, '模型实际历史中缺少 ' + tool + ' 调用');
  const result = parts.find(part => part.type === 'tool_result' && part.tool_use_id === call.id);
  assert.ok(result, '模型实际历史中缺少 ' + tool + ' 回执');
  return result;
}

function receiptFor(request, tool) {
  const result = toolResultFor(request, tool);
  assert.equal(!!result.is_error, false, JSON.stringify(result));
  const text = typeof result.content === 'string' ? result.content : result.content.map(part => part.text ?? '').join('');
  return JSON.parse(text);
}

function assertAuthoringContract(request) {
  const context = JSON.stringify([request.system, ...request.messages]);
  assert.ok(/黑板支持 openmaic-widget/.test(context), '模型没有收到板书能力说明');
  assert.ok(/稳定的页、块、控件标识/.test(context), '模型没有收到可操作和读取的控件要求');
  const tool = request.tools.find(tool => tool.name === 'openmaic_widget');
  assert.ok(tool?.input_schema?.properties.html);
  assert.ok(tool.input_schema.properties.pageId);
  assert.ok(tool.input_schema.properties.blockId);
  assert.equal(Object.hasOwn(tool.input_schema.properties,'checkpoints'),false);
}

let app, browser, page, base;
async function openApp(port) {
  app = await createApp({
    port, dataDir:path.join(directory, 'data'), model, keyFile,
    baseUrl:'http://127.0.0.1:' + provider.address().port, lessonReview:false,
  });
  return app.listen();
}

async function send(text, replies) {
  const start = wire.length;
  queue.push(...replies);
  await page.getByLabel('给老师发消息').fill(text);
  const posted = page.waitForResponse(response => response.url() === base + '/api/messages' && response.request().method() === 'POST');
  await page.getByRole('button', {name:'发送消息'}).click();
  const response = await posted.catch(async error=>{
    const notices = await page.evaluate(()=>window.testSendNotices);
    throw new Error(error.message+' '+notices.join(' | '),{cause:error});
  });
  const sent = await response.json();
  assert.ok(response.ok(), sent.error);
  let run;
  for (let i = 0; i < 500; i++) {
    run = app.store.getRun(sent.runId);
    if (!['capturing','pending','queued','running'].includes(run.status)) break;
    await delay(50);
  }
  assert.equal(run.status, 'complete', run.error);
  assert.equal(wire.length - start, replies.length);
  assert.equal(queue.length, 0);
  await page.locator('#message-input:enabled').waitFor();
  return {run, requests:wire.slice(start)};
}

try {
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  base = await openApp(0);
  browser = await chromium.launch();
  page = await browser.newPage({viewport:{width:1440,height:900}});
  await page.addInitScript(()=>{
    window.testSendNotices=[];
    window.addEventListener('DOMContentLoaded',()=>{
      const element=document.querySelector('#toast');
      if(element)new MutationObserver(()=>{
        if(!element.hidden && element.classList.contains('error'))window.testSendNotices.push(element.textContent);
      }).observe(element,{childList:true,attributes:true});
    });
  });
  page.on('pageerror', error => errors.push(error.message));
  await page.route(/^https?:/, route => {
    if (new URL(route.request().url()).origin === base) return route.continue();
    externalRequests.push(route.request().url());
    return route.abort();
  });
  await page.goto(base);
  await page.locator('#add-course').click(); await page.getByRole('button',{name:'手动创建课程',exact:true}).click();
  await page.getByLabel('课程名称').fill('平面几何');
  await page.getByRole('button', {name:'创建课程与私教'}).click();
  await page.locator('.classroom-course').getByText('平面几何', {exact:true}).waitFor();
  const course = app.store.getState().courses.find(item => item.name === '平面几何');
  const teacherId = course.teacherId;

  await page.locator('#file-input').setInputFiles({
    name:'习题.md', mimeType:'text/markdown',
    buffer:Buffer.from('# 圆面积练习\n\n半径从 2 增大至 5，试比较圆面积。'),
  });
  await page.locator('.attachment-chip').getByText('习题.md', {exact:true}).waitFor();
  const creation = await send(privateQuestion, [
    {tool:'openmaic_widget', input:{title, widgetType:'simulation', html:card}},
    {text:'圆面积教具已经放上黑板。请先把半径调到 5。'},
  ]);
  const tools = toolNames(creation.requests[0]);
  assert.ok(tools.includes('openmaic_widget') && tools.includes('openmaic_render') && tools.includes('board_read'));
  assert.equal(tools.includes('openmaic_generate'), false);
  assertAuthoringContract(creation.requests[0]);
  const receipt = receiptFor(creation.requests[1], 'openmaic_widget');
  assert.equal(receipt.ok, true);
  assert.equal(receipt.kind, 'html');
  assert.ok(receipt.pageId && receipt.blockId);
  assert.equal(receipt.preview.observations['面积'], '4π');
  assert.ok(receipt.preview.interactions.find(row=>row.control==='radius').samples.some(sample=>sample.at==='5'&&sample.readouts['面积']==='25π'));
  const board = () => app.store.getBoard(teacherId);
  const widget = (value = board()) => value.pages.find(item => item.id === receipt.pageId)?.blocks.find(item => item.id === receipt.blockId);
  assert.match(widget().widget.html, /data-openmaic-katex/);
  assert.equal(widget().title, title);
  const widgetFrame = () => page.frameLocator('#board-panel [data-block-id="'+receipt.blockId+'"] iframe.widget-frame');
  const area = () => widgetFrame().locator('#area');
  const radius = () => widgetFrame().getByLabel('半径', {exact:true});
  await page.locator('#board-panel [data-block-id="'+receipt.blockId+'"] .widget-loading[hidden]').waitFor({state:'attached'});
  assert.equal(await area().textContent(), '4π');
  assert.equal(await widgetFrame().locator('.katex').count(), 1);
  assert.equal(await page.locator('[data-board-location]').count(), 1);
  const toolActivity = page.locator('[data-message-id="'+creation.run.assistantMessageId+'"] .message-activity');
  await toolActivity.locator('summary').click();
  await toolActivity.getByText('制作互动教具',{exact:true}).waitFor();
  report.checks.push('同一模型请求同时包含上游 OpenMAIC 与课堂板书工具，回执中的页和卡在黑板可打开');

  await page.locator('#open-reader').click();
  await page.locator('[data-reader-open]').filter({hasText:'习题.md'}).click();
  const fileTab = page.getByRole('tab', {name:'习题.md'});
  await page.getByRole('tabpanel', {name:'习题.md'}).getByRole('heading', {name:'圆面积练习'}).waitFor();
  await page.locator('[data-reader-close]').click();
  for (const width of [320,390]) {
    await page.setViewportSize({width, height:844});
    await page.locator('[data-reader-close]').click();
    const opener=page.locator('#board-widget-open');
    await opener.waitFor();
    assert.ok(await page.locator('#board-viewport').evaluate(view=>{
      const visible=view.getBoundingClientRect();
      const card=view.querySelector('.widget-frame').getBoundingClientRect();
      return card.left>=visible.left && card.right<=visible.right && view.scrollWidth<=view.clientWidth+1;
    }), '窄屏黑板初始应显示完整教具宽度');
    await opener.click();
    const expanded=page.getByRole('dialog',{name:title});
    await expanded.getByRole('button',{name:'回到黑板'}).waitFor();
    const visibleWidth=await widgetFrame().locator('body').evaluate(body=>({width:document.documentElement.clientWidth,scrollWidth:body.scrollWidth}));
    assert.ok(visibleWidth.width>=width-30 && visibleWidth.scrollWidth<=visibleWidth.width);
    await radius().press(width===320?'Home':'End');
    assert.equal(await area().textContent(),width===320?'1π':'25π');
    if(width===390)await page.screenshot({path:path.join(directory,'mobile-widget.png')});
    await expanded.getByRole('button',{name:'回到黑板'}).click();
    await page.locator('.widget-wrap[popover]').waitFor({state:'detached'});
  }
  await page.setViewportSize({width:1440,height:900});
  assert.equal(await area().textContent(), '25π');
  await page.waitForFunction(()=>document.querySelector('#board-saved').textContent==='已保存');
  report.checks.push('在 320px 和 390px 窗口查看完整教具，通过页栏进入全屏并操作，收起后同一教具保留改动');
  const observed = await send('我刚拖过半径。请读这一刻的板书，核对我看到的面积。', [
    {tool:'board_read', input:{source:'submission', view:'blocks', pageId:receipt.pageId}},
    {text:'你提交的半径是 5，屏幕上的面积是 25π。'},
  ]);
  const readout = receiptFor(observed.requests[1], 'board_read');
  const actual = readout.entries.find(entry => entry.id === receipt.blockId).observation;
  assert.equal(readout.source, 'submission');
  assert.equal(readout.messageId, observed.run.userMessageId);
  assert.equal(actual.controls.radius, '5');
  assert.equal(actual.readouts['面积'], '25π');
  assert.ok(messageParts(observed.requests[0]).some(part => part.type === 'image'));
  assert.equal(widget(observed.run.submission.board).widget.state.observation.readouts['面积'], '25π');
  assert.ok((await readFile(observed.run.submission.imagePath)).length > 100);
  const identity = app.store.getTeacher(teacherId);
  assert.ok(identity.runtimeBotId && identity.upstreamSessionId);
  await page.locator('#board-panel [data-block-id="'+receipt.blockId+'"] .widget-loading').waitFor({state:'hidden'});
  assert.equal(await area().textContent(), '25π');
  await page.screenshot({path:path.join(directory, 'classroom.png')});
  report.checks.push('学生在黑板亲自调整滑块，冻结画面和 board_read 的模型回执均保留 5 与 25π');

  const port = app.config.port;
  await app.close();
  app = undefined;
  assert.equal(await openApp(port), base);
  await page.reload();
  await page.locator('#board-panel [data-block-id="'+receipt.blockId+'"] .widget-loading[hidden]').waitFor({state:'attached'});
  assert.equal(await radius().inputValue(), '5');
  assert.equal(await area().textContent(), '25π');
  await fileTab.click();
  await page.getByRole('tabpanel', {name:'习题.md'}).getByRole('heading', {name:'圆面积练习'}).waitFor();
  await page.locator('[data-reader-close]').click();
  await radius().press('ArrowLeft');
  assert.equal(await area().textContent(), '16π');
  const continued = await send('现在显示了新值。请回读上次冻结的黑板，再对照这次提交。', [
    {tool:'board_read', input:{source:'submission', messageId:observed.run.userMessageId, view:'blocks', pageId:receipt.pageId}},
    {text:'上次保存的是半径 5、面积 25π。'},
  ]);
  assert.match(JSON.stringify(continued.requests[0].messages), /青铜量杯/);
  const saved = receiptFor(continued.requests[1], 'board_read');
  assert.equal(saved.messageId, observed.run.userMessageId);
  assert.equal(saved.entries.find(entry => entry.id === receipt.blockId).observation.readouts['面积'], '25π');
  assert.equal(widget(continued.run.submission.board).widget.state.observation.readouts['面积'], '16π');
  const restored = app.store.getTeacher(teacherId);
  assert.equal(restored.runtimeBotId, identity.runtimeBotId);
  assert.equal(restored.upstreamSessionId, identity.upstreamSessionId);
  await page.locator('[data-message-id="'+observed.run.userMessageId+'"]').getByRole('button', {name:'查看当时板书'}).click();
  const history = page.getByRole('dialog', {name:'当时的板书'});
  const historicalFrame = history.frameLocator('iframe.widget-frame');
  await history.locator('.widget-loading[hidden]').waitFor({state:'attached'});
  assert.equal(await historicalFrame.locator('#area').textContent(), '25π');
  await history.getByRole('button', {name:'关闭历史板书'}).click();
  report.checks.push('重启后同一原生 Bot 与会话继续，资料标签、现场值和历史冻结值分别可复验');

  const slide = await send('请把关系另做一张幻灯片，放在本课黑板。',[
    {tool:'openmaic_slide',input:{title:'几何复习幻灯片',slide:{elements:[{
      type:'text', id:'slide-text', left:60, top:80, width:880, height:76,
      content:'<p style="font-size:28px">面积随半径的平方变化</p>', defaultColor:'#333333', defaultFontName:'',
    }]}}},
    {text:'幻灯片已经放到黑板。'},
  ]);
  const slideReceipt = receiptFor(slide.requests[1],'openmaic_slide');
  const slideFrame = page.frameLocator('#board-panel [data-block-id="'+slideReceipt.blockId+'"] iframe.widget-frame');
  await slideFrame.getByText('面积随半径的平方变化',{exact:true}).waitFor();
  assert.ok(widget()?.widget.state.observation);
  report.checks.push('上游 openmaic_slide 回执持久化，原生客户端渲染器在离线黑板中实际画出幻灯片');

  const second = await app.store.addCourseTeacher(course.id, {name:'作业老师'});
  const group = await app.store.createGroup(course.id, {name:'公开讨论',teacherIds:[teacherId,second.id]});
  const groupBoardWrites=[];
  page.on('request',request=>{
    if(request.method()==='POST' && request.url()===base+'/api/boards/'+group.id)groupBoardWrites.push(true);
  });
  await page.reload();
  await page.locator('#board-panel [data-block-id="'+receipt.blockId+'"] .widget-loading[hidden]').waitFor({state:'attached'});
  await area().evaluate(()=>setTimeout(()=>window.MindAlong.setState({latePrivateWidgetUpdate:true}),200));
  await openCourseTeacher(page, course, group.id);
  await page.getByRole('heading', {name:'公开讨论',exact:true}).waitFor();
  await page.locator('#board-host .widget-frame').waitFor({state:'detached'});
  const groupTurn = await send('等课后我们可以公开讨论圆的面积吗？', [{text:'可以，先从半径与面积的关系讨论。'}]);
  assert.deepEqual(groupBoardWrites,[]);
  assert.ok(!toolNames(groupTurn.requests[0]).some(name => ['openmaic_widget','openmaic_render','openmaic_slide','board_read'].includes(name)));
  assert.doesNotMatch(JSON.stringify(groupTurn.requests[0].messages), /青铜量杯|25π|16π/);
  assert.equal(await page.locator('#board-panel').isVisible(), false);
  const groupReply = app.store.getMessages(group.id).find(message => message.role === 'assistant');
  assert.equal(groupReply.authorTeacherId, teacherId);
  assert.doesNotMatch(JSON.stringify([groupTurn.requests[0].system,...groupTurn.requests[0].messages]), /黑板教具创作规范/);
  report.checks.push('同一老师在原生课程群答复时，私聊板书、专用工具和私下原话均未进入群的模型请求');

  const {course:historyCourse} = await app.store.createCourse({name:'史料研读'});
  await page.reload();
  await openCourseTeacher(page, historyCourse);
  const editionCard = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>辨认同源史料</title></head><body>
<h2>两份报道能互证吗？</h2><div>报刊样本 A 和 B</div><div hidden>草稿里的备用说明</div>
<label for="source">两份报道的来源</label>
<select id="source"><option value="unknown">来源还没查清</option><option value="shared">同一封电报的转载</option>
<option value="independent">两地记者独立采访</option></select>
<p><output aria-label="证据关系" for="source" id="evidence"></output></p>
<svg viewBox="0 0 300 40" aria-label="图中来源"><text id="diagram-source" x="5" y="20"></text></svg>
<script>
const source = document.querySelector('#source');
const evidence = document.querySelector('#evidence');
const readings = {unknown:'先查来源', shared:'只有一条证据', independent:'可以交叉核对'};
const labels = {unknown:'比对两份报道', shared:'中央电报局', independent:'两地记者'};
const diagramSource = document.querySelector('#diagram-source');
const render = () => { evidence.value = readings[source.value]; diagramSource.textContent = labels[source.value]; };
source.addEventListener('change', render);
render();
</script></body></html>`;
  const editionInput = {title:'辨认同源史料', widgetType:'simulation', blockId:'compare-sources', html:editionCard};
  const edition = await send('手头两家报纸都说了同一件事。老师说还得看它们的消息来源。我想在黑板上试试：如果它们是转同一封电报，跟两家各自采访，结论差在哪？', [
    {tool:'openmaic_widget', input:editionInput},
    {text:'先选「同一封电报的转载」，看看有几条独立证据。'},
  ]);
  assertAuthoringContract(edition.requests[0]);
  const editionReceipt = receiptFor(edition.requests[1], 'openmaic_widget');
  assert.equal(editionReceipt.blockId, editionInput.blockId);
  assert.equal(editionReceipt.preview.observations['证据关系'], '先查来源');
  assert.ok(editionReceipt.preview.captions.includes('报刊样本 A 和 B'));
  assert.ok(!editionReceipt.preview.captions.includes('草稿里的备用说明'));
  assert.ok(!editionReceipt.preview.captions.includes('中央电报局'));
  assert.deepEqual(editionReceipt.preview.trial.samples.map(({at, diagramLabelsAdded})=>[at,diagramLabelsAdded]), [
    ['shared',['中央电报局']], ['independent',['两地记者']],
  ]);
  assert.deepEqual(editionReceipt.preview.trial.samples.map(sample => [sample.at, sample.readouts['证据关系']]), [
    ['shared', '只有一条证据'], ['independent', '可以交叉核对'],
  ]);
  const editionBoard = () => app.store.getBoard(historyCourse.teacherId);
  const editionBlock = (value = editionBoard()) => value.pages.find(item => item.id === editionReceipt.pageId)?.blocks.find(item => item.id === editionReceipt.blockId);
  const editionLocator = page.locator('#board-panel [data-block-id="'+editionReceipt.blockId+'"]');
  const editionFrame = editionLocator.frameLocator('iframe.widget-frame');
  const editionReadout = editionFrame.locator('#evidence');
  const editionControl = editionFrame.locator('#source');
  await editionLocator.locator('.widget-loading[hidden]').waitFor({state:'attached'});
  assert.equal(await editionReadout.textContent(), '先查来源');
  await page.getByRole('button', {name:'操作教具',exact:true}).click();
  await editionControl.selectOption('shared');
  assert.equal(await editionReadout.textContent(), '只有一条证据');
  const revisionHtml = editionCard.replace('两份报道能互证吗？', '先核对有没有独立来源');
  const revision = await send('我选了转载。能在原卡上把标题换成你说的判断步骤吗？保留我选的那项。', [
    {tool:'openmaic_widget', input:{...editionInput, pageId:editionReceipt.pageId, html:revisionHtml}},
    {text:'先核对有没有独立来源。转载选项保留了。'},
  ]);
  const revisionReceipt = receiptFor(revision.requests[1], 'openmaic_widget');
  assert.equal(revisionReceipt.pageId, editionReceipt.pageId);
  assert.equal(revisionReceipt.blockId, editionReceipt.blockId);
  assert.equal(revisionReceipt.preview.observations['证据关系'], '只有一条证据');
  assert.equal(editionBlock(revision.run.submission.board).widget.state.observation.controls.source, 'shared');
  assert.equal(editionBlock(revision.run.submission.board).widget.state.observation.readouts['证据关系'], '只有一条证据');
  assert.match(editionBlock(revision.run.submission.board).widget.html, /两份报道能互证吗/);
  await editionFrame.getByRole('heading', {name:'先核对有没有独立来源'}).waitFor();
  await editionLocator.locator('.widget-loading[hidden]').waitFor({state:'attached'});
  assert.equal(await editionControl.inputValue(), 'shared');
  assert.equal(await editionReadout.textContent(), '只有一条证据');
  const published = editionBlock().widget.html;
  const invalid = await send('要是我把两份转载算两条独立证据，会不会有问题？', [
    {tool:'openmaic_widget', input:{...editionInput, pageId:editionReceipt.pageId,
      html:revisionHtml.replace('</body>', '<script>const =;</script></body>')}},
    {text:'两家转载同一封电报，只能算一条独立证据。'},
  ]);
  const rejected = toolResultFor(invalid.requests[1], 'openmaic_widget');
  assert.equal(rejected.is_error, true);
  assert.match(JSON.stringify(rejected.content), /教具预览失败|Unexpected token|语法/);
  assert.equal(editionBlock().widget.html, published);
  assert.equal(await editionReadout.textContent(), '只有一条证据');
  assert.equal(editionBoard().pages.flatMap(item => item.blocks).filter(item => item.id === editionReceipt.blockId).length, 1);
  report.checks.push('几何和史料研读收到同一作者规范，原生工具写入模型提交的 HTML。史料卡初值、两个文本试读、同块修订、学生操作冻结及坏稿保留已发布版本均通过');

  assert.deepEqual(errors, []);
  assert.deepEqual(externalRequests, []);
  for (const request of wire) {
    assert.equal(request.model, model);
    assert.equal(request.output_config?.effort, 'max');
  }
  Object.assign(report, {
    passed:true, teacherId, botId:identity.runtimeBotId, sessionId:identity.upstreamSessionId,
    widget:{title, blockId:receipt.blockId, pageId:receipt.pageId, initial:'4π', submitted:'25π', continued:'16π'},
    requests:wire.map(request => ({model:request.model, effort:request.output_config?.effort, tools:toolNames(request)})),
  });
  console.log(directory);
} catch (error) {
  Object.assign(report, {passed:false, failure:error.message});
  await page?.screenshot({path:path.join(directory, 'failure.png')}).catch(()=>{});
  throw error;
} finally {
  await writeFile(path.join(directory, 'evidence.json'), JSON.stringify({...report,errors,externalRequests},null,2) + '\n');
  await browser?.close();
  await app?.close();
  provider.closeAllConnections();
  await new Promise(resolve => provider.close(resolve));
}
