import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, readFile, writeFile} from 'node:fs/promises';
import http from 'node:http';
import {createRequire} from 'node:module';
import path from 'node:path';
import {PNG} from 'pngjs';
import {createApp} from '../server/app.mjs';
import {teachingTools} from '../server/teaching-tools.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';
import {openCourseTeacher} from './fixtures/course-space.mjs';

// Direct runs must also use the synthetic credential even when the shell has a key.
delete process.env.MENTORY_API_KEY;
delete process.env.MINDALONG_API_KEY;

const root = path.resolve('.');
const output = await mkdtemp(path.join(root, 'test-results', 'desktop-continuity-'));
process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(root, '.tools/browsers');
const {chromium} = createRequire(import.meta.url)('../.tools/node_modules/playwright');
const fakeKey = path.join(output, 'loopback-key');
await writeFile(fakeKey, 'offline-desktop-continuity', {mode:0o600});

const question = '这个 u 从哪来的？';
const followUp = '为什么这里要乘以 2？';
const original = String.raw`\det\frac{\partial(x,y)}{\partial(u,v)}=-u`;
const replacement = String.raw`\det\frac{\partial(y,x)}{\partial(u,v)}=u`;
const costFunction = "C(q)=q^2+2q+8";
const derivative = "C'(q)=2q+2";
const sourceSentence = 'Set u equal to x plus y on the unit square.';
const costsPrivate = 'COST-PRIVATE-7c19';
const probabilityPrivate = 'PROBABILITY-PRIVATE-2db1';
const visionModel = 'deepseek-flash';
const textModel = 'deepseek-v4-pro';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const paper = (id, title, blocks, height = 2400) => ({id,title,blocks,height,width:1000,ink:[],notes:[]});
const prose = (id,title,markdown) => ({id,type:'markdown',title,markdown});
const formula = (id,title,latex) => prose(id,title,'$$\n'+latex+'\n$$');
const stretch = (id, title) => ({id,type:'html',html:'<p style="min-height:270px">'+title+'</p>'});
const steps = (prefix,count) => Array.from({length:count}, (_,n) => stretch(prefix+(n+1),'草纸练习 '+(n+1)+'：先写出范围，再核对边界。'));
const jacobian = formula('jacobian','雅可比行列式',original);
const costStep = formula('derivative','成本函数的导数',derivative);
const widget = {id:'area-widget',type:'widget',title:'支撑域小教具',widget:{kind:'steps',title:'支撑域小教具',steps:['画出单位正方形','依照 u 的范围分情况'],height:340}};
const view = '#board-viewport';
const surface = '#board-surface';
const block = id => view+' [data-block-id="'+id+'"]';
const input = '#message-input';
const chips = '#attachment-tray [data-board-reference-chip]';
const article = id => '#messages [data-message-id="'+id+'"]';
const errorLog = [];
const summary = {checks:[],errors:errorLog};
const wire = [];

function evidence(label, details = {}) {
  summary.checks.push({label,...details});
  console.log('✓',label,JSON.stringify(details));
}

const provider = http.createServer(async (req,res) => {
  try {
    if (req.method==='GET'&&req.url==='/models') {
      res.writeHead(200,{'content-type':'application/json'});
      return res.end(JSON.stringify({data:[{id:visionModel},{id:textModel}]}));
    }
    if (req.method !== 'POST' || !req.url.endsWith('/messages')) return res.writeHead(404).end();
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    wire.push(body);
    const last = body.messages.findLast(m=>m.role==='user');
    const text = JSON.stringify(last);
    respond(res, {model:body.model,text:text.includes(question) ? '回环协议替身：已收到雅可比问题。' : '回环协议替身：已收到成本问题。'});
  } catch(error) {
    errorLog.push(error.message);
    res.writeHead(500).end();
  }
});
await new Promise((resolve,reject) => provider.once('error',reject).listen(0,'127.0.0.1',resolve));
const providerPort = provider.address().port;
assert.notEqual(providerPort,3210);
summary.providerPort = providerPort;

let app, base, context, page;
async function start(name, port = 0) {
  app = await createApp({
    host:'127.0.0.1',port,previousPort:0,dataDir:path.join(output,name),
    keyFile:fakeKey,model:visionModel,baseUrl:'http://127.0.0.1:'+providerPort,
    mock:false,lessonReview:false,timeoutMs:40000,openMaic:undefined,activationToken:undefined,
  });
  base = await app.listen();
  assert.notEqual(new URL(base).port,'3210');
  assert.equal(new URL(base).hostname,'127.0.0.1');
}

async function launch() {
  context = await chromium.launchPersistentContext(path.join(output,'browser-profile'),{
    headless:true,viewport:{width:1480,height:960},
  });
  page = context.pages()[0] || await context.newPage();
  page.on('pageerror',error=>errorLog.push(error.message));
  page.setDefaultTimeout(10000);
}

async function seed(fixture, pages) {
  const {teacher} = fixture;
  const board = app.store.getBoard(teacher.id);
  board.pages = pages;
  board.currentPageId = pages[0].id;
  await app.store.saveBoard(teacher.id,board,{expectedVersion:board.version});
}

async function visit({course,teacher}) {
  await openCourseTeacher(page,course,teacher.id);
  await page.locator('#header-title .classroom-course').getByText(course.name,{exact:true}).waitFor();
  await page.locator(surface).waitFor();
}

async function boardPage(id) {
  await page.locator(surface+'[data-page-id="'+id+'"]').waitFor();
  assert.equal(await page.locator('#board-page-select').inputValue(),id);
}

const selectPaper = id => page.locator('#board-page-select').selectOption(id);
const browserDate = () => page.evaluate(()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(Date.now()));
const saveFinished = () => page.waitForFunction(() => document.querySelector('#board-saved')?.textContent==='已保存');
const snap = name => page.screenshot({path:path.join(output,name+'.png'),animations:'disabled'});
const rendered = id => page.locator(block(id));
const quoteButton = id => rendered(id).getByRole('button',{name:'引用这一步',exact:true});

async function viewport(id) {
  return page.locator(view).evaluate((el, blockId) => {
    const item = Array.from(el.querySelectorAll('[data-block-id]')).find(node=>node.dataset.blockId===blockId);
    const area = el.getBoundingClientRect();
    return {x:el.scrollLeft,y:el.scrollTop,relativeY:item?.getBoundingClientRect().top-area.top,
      scale:document.querySelector('#board-surface').getBoundingClientRect().width/document.querySelector('#board-surface').offsetWidth};
  },id);
}

async function wheelTo(id, y = 115) {
  await rendered(id).waitFor();
  await page.locator(view).hover({position:{x:250,y:300}});
  const before = await viewport(id);
  await page.mouse.wheel(0,before.relativeY-y);
  await page.waitForFunction(({id,target})=>{
    const area=document.querySelector('#board-viewport');
    const node=[...area.querySelectorAll('[data-block-id]')].find(el=>el.dataset.blockId===id);
    return Math.abs(node.getBoundingClientRect().top-area.getBoundingClientRect().top-target)<3;
  },{id,target:y});
  return viewport(id);
}

async function atBookmark(id, {x,y,scale,relativeY}) {
  await page.waitForFunction(({id,x,relativeY})=>{
    const area=document.querySelector('#board-viewport');
    const node=[...area.querySelectorAll('[data-block-id]')].find(el=>el.dataset.blockId===id);
    return node&&Math.abs(area.scrollLeft-x)<4&&Math.abs(node.getBoundingClientRect().top-area.getBoundingClientRect().top-relativeY)<9;
  },{id,x,relativeY}).catch(async error=>{
    throw new Error('阅读位置未恢复 '+JSON.stringify({expected:{x,y,scale,relativeY},actual:await viewport(id)}),{cause:error});
  });
  const restored = await viewport(id);
  assert.ok(Math.abs(restored.y-y)<9,JSON.stringify({y,restored}));
  assert.ok(Math.abs(restored.scale-scale)<.01,JSON.stringify({scale,restored}));
  return restored;
}

async function cite(id, ordinal) {
  const ref = ordinal ? rendered(id).locator('[data-board-quote-formula="'+ordinal+'"]') : quoteButton(id);
  await ref.focus();
  await page.keyboard.press('Shift+Tab');
  assert.equal(await ref.evaluate(el=>el===document.activeElement),false);
  await page.keyboard.press('Tab');
  assert.equal(await ref.evaluate(el=>el.tabIndex>=0&&el===document.activeElement),true);
  await page.keyboard.press('Enter');
  await page.locator(chips).waitFor();
}

async function openPdf(material) {
  await page.locator('#open-reader').click();
  await page.getByRole('searchbox',{name:'搜索本课资料'}).fill('合成题面');
  await page.locator('[data-reader-open="'+material.id+'"]').first().click();
  await page.getByRole('button',{name:'下一页',exact:true}).click();
  const layer=page.locator('.reader-text-layer');
  await layer.getByText('square.',{exact:true}).waitFor();
  await layer.evaluate(node=>{
    const words = Array.from(node.querySelectorAll('span'));
    const range = document.createRange();
    range.setStart(words[0].firstChild,0);
    const end = words.at(-1).firstChild;
    range.setEnd(end,end.length);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    node.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
  });
  await page.locator('[data-reader-drawer]').click();
  await page.getByRole('button',{name:'引用选文',exact:true}).click();
  await page.locator('#attachment-tray [data-draft-ref]').waitFor();
  assert.match(await page.locator('#attachment-tray').innerText(),/第 2 页/);
  await page.locator('[data-reader-close]').click();
}

function nextSend() {
  return page.waitForResponse(r=>r.url()===base+'/api/messages'&&r.request().method()==='POST');
}

async function complete(id) {
  for (let i=0;i<600;i++) {
    const run=app.store.getRun(id);
    if (['complete','error','cancelled','interrupted'].includes(run?.status)) {
      assert.equal(run.status,'complete',JSON.stringify({error:run.error,status:run.status}));
      return run;
    }
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.fail('未完成轮次 '+id);
}

async function send() {
  const pending = nextSend();
  await page.locator(input).press('Enter');
  const res = await pending;
  const result = await res.json();
  assert.ok(res.ok(),JSON.stringify(result));
  return {run:await complete(result.runId),request:res.request().postDataJSON()};
}

const nativeParts = body => body.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]);
const images = body => nativeParts(body).filter(part=>part.type==='image').map(p=>Buffer.from(p.source.data,'base64'));
const wireText = body => nativeParts(body).filter(part=>part.type==='text').map(part=>part.text).join('\n');

function assertReferenceWire(body,{pageId,blockId,source,ownQuestion,foreign}) {
  const text = wireText(body);
  assert.ok(text.includes('学生明确引用的原板书步骤'),text);
  for (const value of [pageId,blockId,source,ownQuestion]) assert.ok(text.includes(value),value);
  assert.ok(!text.includes(foreign),foreign);
}

function redPixels(bytes) {
  const {data:pixels} = PNG.sync.read(bytes);
  let count = 0;
  for(let i=0;i<pixels.length;i+=4)
    count += Number(pixels[i]>145 && pixels[i]>pixels[i+1]+40 && pixels[i]>pixels[i+2]+40);
  return count;
}

try {
  await start('workspace');
  async function configure(route) {
    const response = await fetch(base+route,{method:'POST',headers:{'content-type':'application/json'},body:'{"id":"default"}'});
    const value = await response.json();
    assert.ok(response.ok,JSON.stringify(value));
    return value;
  }
  assert.deepEqual((await configure('/api/settings/test')).models,[visionModel,textModel]);
  assert.equal((await configure('/api/settings')).configured,true);
  await launch();
  await page.setContent('<h1>Synthetic classroom handout</h1><section style="break-before:page"><p>'+sourceSentence+'</p></section>');
  const pdf = await page.pdf();
  await writeFile(path.join(output,'合成题面.pdf'),pdf);
  const a = await app.store.createCourse({name:'概率变换（合成题）',teacherName:'概率老师'});
  const b = await app.store.createCourse({name:'成本微分（合成题）',teacherName:'微分老师'});
  await seed(a,[
    paper('prob-start','概率课题页目录',[prose('directory','题页目录',probabilityPrivate)]),
    paper('change-variables','单位正方形的换元推导',[
      prose('givens','合成题题干','已知 $X,Y$ 独立且均匀分布于 $(0,1)$，求 $U=X+Y$ 的密度。'),
      ...steps('prob-upper-',6),
      prose('coordinates','反变换',String.raw`令 $u=x+y$、$v=x/u$，得到 $x=uv$、$y=u(1-v)$。`),
      jacobian,
      ...steps('prob-lower-',6),
      formula('density','联合密度',String.raw`f_{U,V}(u,v)=u\quad\text{在变换后的范围内}`),
    ]),
    paper('domain-aid','变量范围演示',[...steps('aid-upper-',4),widget]),
  ]);
  await seed(b,[
    paper('cost-start','成本课题页目录',[prose('cost-directory','成本课目录',costsPrivate)]),
    paper('cost-proof','成本与边际成本',[prose('cost-exercise','成本题干',costsPrivate+'　设 $C(q)=q^2+2q+8$。'),
      ...steps('cost-upper-',5),costStep,...steps('cost-lower-',5)]),
  ]);
  const solveCost = teachingTools({store:app.store,...b,run:{id:'authored-cost-fixture',requestId:'authored-cost-fixture'}})
    .find(tool=>tool.name==='board_solve');
  const costReceipt = await solveCost.execute({
    pageId:'cost-proof',statement:'设 $C(q)=q^2+2q+8$，求边际成本。',lines:[costFunction,derivative],
  });
  const historyId = 'aid-and-history';
  await app.store.addMessage(a.teacher.id,{id:historyId,role:'assistant',text:'从这里可以查看范围教具。',
    boardLinks:[{pageId:'domain-aid',blockId:widget.id,label:widget.title}]});
  const material = await app.store.uploadMaterial({courseId:a.course.id,name:'合成题面.pdf',data:pdf.toString('base64')});
  summary.fixture = {pdfSha256:sha256(pdf),original,sourceSentence,appPort:Number(new URL(base).port)};
  await page.goto(base);
  await visit(a);
  await selectPaper('change-variables');
  await boardPage('change-variables');
  await page.locator('#zoom-in').click();
  await page.locator('#zoom-in').click();
  await page.locator(input).fill(question);
  await wheelTo('jacobian');
  await page.mouse.wheel(54,0);
  await page.waitForFunction(()=>document.querySelector('#board-viewport').scrollLeft>=40);
  const aAt = await viewport('jacobian');
  await visit(b);
  await selectPaper('cost-proof');
  await boardPage('cost-proof');
  await page.locator(input).fill(followUp);
  const bAt = await wheelTo('derivative',160);
  await visit(a);
  await boardPage('change-variables');
  await atBookmark('jacobian',aAt);
  assert.equal(await page.locator(input).inputValue(),question);
  await visit(b);
  await boardPage('cost-proof');
  await atBookmark('derivative',bAt);
  assert.equal(await page.locator(input).inputValue(),followUp);
  await visit(a);
  await page.reload();
  await boardPage('change-variables');
  await atBookmark('jacobian',aAt);
  assert.equal(await page.locator(input).inputValue(),question);
  const beforeClose = await browserDate();
  await context.close();
  await launch();
  await page.clock.setFixedTime(Date.now()+86_400_000);
  await page.goto(base);
  await boardPage('change-variables');
  const afterReopen = await browserDate();
  assert.equal(Date.parse(afterReopen)-Date.parse(beforeClose),86_400_000);
  const reopened = await atBookmark('jacobian',aAt);
  assert.equal(await page.locator(input).inputValue(),question);
  const lower = await wheelTo('prob-lower-2');
  assert.ok(lower.y>reopened.y+100);
  await wheelTo('jacobian',aAt.relativeY);
  evidence('两门课分别恢复题页、阅读横纵位置、缩放和原草稿，刷新和次日复开仍能继续向下读',{aAt,bAt,reopened,lower,beforeClose,afterReopen});
  await snap('01-resumed-desktop');

  await saveFinished();
  const beforeLink = app.store.getBoard(a.teacher.id);
  const tool = page.locator(article(historyId)+' [data-board-location]');
  await tool.click();
  await boardPage('domain-aid');
  await page.waitForFunction(()=>document.activeElement?.dataset.blockId==='area-widget');
  const link = page.url();
  assert.ok(link.endsWith('/domain-aid/area-widget'));
  await page.reload();
  await boardPage('domain-aid');
  await page.waitForFunction(()=>document.activeElement?.dataset.blockId==='area-widget');
  // Exercise actual back/forward with prior chat and the same explicit tool link.
  await page.goBack();
  assert.ok(page.url().includes('/#chat/'));
  await boardPage('change-variables');
  await atBookmark('jacobian',aAt);
  await page.goForward();
  await boardPage('domain-aid');
  await page.waitForFunction(()=>document.activeElement?.dataset.blockId==='area-widget');
  await page.goto(base+'/#chat/'+encodeURIComponent(a.teacher.id)+'/'+historyId);
  await page.waitForFunction(id=>document.activeElement?.dataset.messageId===id,historyId);
  assert.deepEqual(app.store.getBoard(a.teacher.id),beforeLink);
  await selectPaper('change-variables');
  await boardPage('change-variables');
  await wheelTo('jacobian');
  evidence('教具深链支持刷新和前进／后退，返回恢复原阅读位置，显式消息能聚焦原消息，查看过程保持服务端板书');

  await cite('jacobian');
  assert.match(await page.locator(chips).innerText(),/雅可比行列式/);
  assert.equal(await page.locator(input).inputValue(),question);
  await page.locator('[data-remove-board-reference]').click();
  assert.equal(await page.locator(chips).count(),0);
  assert.equal(await page.locator(input).inputValue(),question);
  await rendered('jacobian').hover();
  await quoteButton('jacobian').click();
  await page.locator(chips).waitFor();
  await visit(b);
  assert.equal(await page.locator(chips).count(),0);
  await visit(a);
  await page.reload();
  await page.locator(chips).waitFor();
  assert.equal(await page.locator(input).inputValue(),question);

  await openPdf(material);
  await wheelTo('jacobian');
  await page.getByRole('button',{name:'红色画笔',exact:true}).click();
  const anchor = await rendered('jacobian').locator('.katex-html > .base').evaluateAll(nodes=>{
    const bounds=nodes.map(node=>node.getBoundingClientRect());
    return {left:Math.min(...bounds.map(r=>r.left)),right:Math.max(...bounds.map(r=>r.right)),
      top:Math.min(...bounds.map(r=>r.top)),bottom:Math.max(...bounds.map(r=>r.bottom))};
  });
  assert.ok(anchor.right>anchor.left && anchor.bottom>anchor.top);
  const x = (anchor.left+anchor.right)/2, y = (anchor.top+anchor.bottom)/2;
  for(let i=0;i<=28;i++){
    const angle=2*Math.PI*i/28;
    await page.mouse.move(x+((anchor.right-anchor.left)/2+8)*Math.cos(angle),y+((anchor.bottom-anchor.top)/2+8)*Math.sin(angle));
    if(i===0)await page.mouse.down();
  }
  await page.mouse.up();
  await saveFinished();
  await snap('02-formula-and-pdf-draft');

  // Discard the HTTP receipt after the real app accepts the first request.
  // The next keyboard send must use the same envelope and receive the existing run.
  let firstRequest, accepted;
  await page.route(base+'/api/messages',async route=>{
    firstRequest = route.request().postDataJSON();
    const received = await route.fetch();
    assert.ok(received.ok(),await received.text());
    accepted = await received.json();
    await route.abort('failed');
  },{times:1});
  const requestCount = wire.length;
  await page.locator(input).press('Enter');
  await page.locator('#toast').getByText(/尚未收到发送回执/).waitFor();
  assert.equal(await page.locator(input).inputValue(),question);
  await complete(accepted.runId);
  await page.locator(input+':enabled').waitFor();
  const {run,request} = await send();
  assert.equal(run.id,accepted.runId);
  assert.deepEqual(request,firstRequest);
  const user = app.store.getMessage(a.teacher.id,run.userMessageId);
  const answer = app.store.getMessage(a.teacher.id,run.assistantMessageId);
  assert.equal(app.store.getMessages(a.teacher.id).filter(msg=>msg.text===question).length,1);
  assert.deepEqual([user.boardReference.pageId,user.boardReference.blockId,user.boardReference.blockTitle],['change-variables','jacobian','雅可比行列式']);
  assert.equal(answer.boardReferenceMessageId,user.id);
  assert.equal(user.references[0].page,2);
  assert.equal(user.references[0].quote,sourceSentence);
  const frozen = user.submission.board.pages.find(p=>p.id==='change-variables');
  assert.equal(frozen.blocks.find(block=>block.id==='jacobian').markdown,jacobian.markdown);
  assert.equal(frozen.ink.length,1);
  assert.equal(frozen.ink[0].anchor.targets[0].blockId,'jacobian');
  const sentWire = wire.slice(requestCount).filter(body=>body.model===visionModel&&wireText(body).includes(question));
  assert.equal(sentWire.length,1);
  const visualWire = sentWire[0];
  assertReferenceWire(visualWire,{pageId:'change-variables',blockId:'jacobian',source:original,ownQuestion:question,foreign:costsPrivate});
  assert.ok(wireText(visualWire).includes(sourceSentence));
  const screenshot=await readFile(user.submission.imagePath), pdfPage=await readFile(user.references[0].imagePath);
  const imageSignatures = images(visualWire).map(sha256);
  assert.ok(imageSignatures.includes(sha256(screenshot))&&imageSignatures.includes(sha256(pdfPage)));
  assert.ok(redPixels(screenshot)>15);
  await writeFile(path.join(output,'03-frozen-screenshot.png'),screenshot);
  evidence('键盘引用、移除保留文字、课程草稿隔离；真实视觉请求携带原式与两个定位 ID、PDF 原句与两张已校验图片；丢失回执只送出一次',
    {runId:run.id,requestId:request.requestId,boardReference:user.boardReference,imageSignatures,redPixels:redPixels(screenshot)});

  const reply = page.locator(article(answer.id)+' [data-board-reference-link]');
  await reply.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog',{name:'提问时引用的板书'});
  const historical = dialog.locator('[data-block-id="jacobian"].board-reference-target');
  await historical.waitFor();
  assert.equal((await historical.locator('.katex annotation').textContent()).trim(),original);
  await page.goBack();
  await dialog.waitFor({state:'hidden'});
  await page.goForward();
  await historical.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});

  // Leave a fresh unsent reference, then substitute content under the same ID.
  await wheelTo('jacobian',-12);
  await cite('jacobian');
  const staleDraft = '还没发的追问，教师订正后先核对出处。';
  await page.locator(input).fill(staleDraft);
  const changed = app.store.getBoard(a.teacher.id);
  changed.pages.find(p=>p.id==='change-variables').blocks.find(b=>b.id==='jacobian').markdown = formula('jacobian','雅可比行列式',replacement).markdown;
  const changedResult = await app.store.saveBoard(a.teacher.id,changed,{expectedVersion:changed.version});
  app.emit({type:'board',teacherId:a.teacher.id,version:changedResult.version});
  await page.locator('[data-board-reference-status]').getByText(/已更新/).waitFor();
  await page.locator('#toast').getByText(/上次看到的板书内容已更新/).waitFor();
  assert.equal((await viewport('jacobian')).y,0);
  assert.equal(await page.locator(input).inputValue(),staleDraft);
  const replay = async code=>{
    const response = await page.request.post(base+'/api/messages',{data:{...request,requestId:randomUUID()}});
    assert.equal(response.status(),409);
    assert.equal((await response.json()).code,code);
  };
  const beforeInvalid = wire.length;
  await replay('BOARD_REFERENCE_CHANGED');
  await reply.click();
  await historical.waitFor();
  assert.equal((await historical.locator('.katex annotation').textContent()).trim(),original);
  await page.keyboard.press('Escape');

  // Set a reading position on the updated page before removing it.
  await wheelTo('jacobian',-12);
  await visit(b);
  const deleted = app.store.getBoard(a.teacher.id);
  deleted.pages=deleted.pages.filter(p=>p.id!=='change-variables');
  deleted.currentPageId='prob-start';
  await app.store.saveBoard(a.teacher.id,deleted,{expectedVersion:deleted.version});
  await replay('BOARD_REFERENCE_GONE');
  assert.equal(wire.length,beforeInvalid);
  await visit(a);
  await boardPage('prob-start');
  await page.locator('#toast').getByText(/阅读的板书页已移除/).waitFor();
  await page.locator('[data-board-reference-status]').getByText(/板书页已移除/).waitFor();
  assert.equal(await page.locator(input).inputValue(),staleDraft);
  await page.locator('[data-remove-board-reference]').click();
  assert.equal(await page.locator(input).inputValue(),staleDraft);
  assert.equal(await rendered('jacobian').count(),0);
  await reply.click();
  await historical.waitFor();
  assert.equal((await historical.locator('.katex annotation').textContent()).trim(),original);
  await snap('04-reply-frozen-after-deletion');
  await page.keyboard.press('Escape');
  const record = await app.store.addLearningRecord(a.course.id,{id:'continue-jacobian',teacherId:a.teacher.id,
    messageId:user.id,submissionUrl:user.submission.imageUrl,title:'下次先检查绝对值',nextStep:'从原雅可比推导继续。'});
  await app.store.addLearningRecord(a.course.id,{id:'continue-without-origin',title:'泛读下一节',nextStep:'复习变量范围。'});
  await page.locator('#files-nav').click();
  await page.locator('.lib-courses').locator('[data-lib-scope="'+a.course.id+'"]').click();
  await page.getByRole('button',{name:'查看学习记录与原答'}).click();
  const entry = page.locator('[data-record-id="'+record.id+'"]');
  await entry.getByText('下次从这里继续',{exact:true}).waitFor();
  const unsourced = page.locator('[data-record-id="continue-without-origin"]');
  await unsourced.getByText('下次从这里继续',{exact:true}).waitFor();
  assert.equal(await unsourced.locator('[data-record-message]').count(),0);
  await entry.locator('[data-record-message]').click();
  await page.waitForFunction(id=>document.activeElement?.dataset.messageId===id,user.id);
  assert.ok(page.url().endsWith('/'+user.id));
  evidence('回复和学习记录能回到来源，浏览历史可用，教师替换同 ID 或删页后始终回到当时原式；陈旧重发得到明确拒绝且无推理');

  await visit(b);
  await boardPage('cost-proof');
  await page.locator('#composer-model-button').click();
  await page.getByRole('combobox',{name:'模型',exact:true}).selectOption(textModel);
  await page.getByRole('button',{name:'关闭模型选择'}).click();
  await page.locator('#composer-context').getByText(/文字模型将读取板书文字/).waitFor();
  await wheelTo(costReceipt.workBlockId);
  const renderedWork = rendered(costReceipt.workBlockId);
  const formulaChoices = renderedWork.getByRole('button',{name:'引用这条公式',exact:true});
  assert.equal(await formulaChoices.count(),2);
  assert.deepEqual(await renderedWork.locator('.katex annotation').allTextContents().then(lines=>lines.map(line=>line.trim())),[costFunction,derivative]);
  await cite(costReceipt.workBlockId,2);
  await wheelTo('cost-lower-1');
  assert.equal(await page.locator(input).inputValue(),followUp);
  const count = wire.length;
  const textTurn = await send();
  const secondUser = app.store.getMessage(b.teacher.id,textTurn.run.userMessageId);
  const selectedFormula = {ordinal:2,tex:derivative};
  assert.equal(secondUser.boardReference.blockId,costReceipt.workBlockId);
  assert.deepEqual(secondUser.boardReference.formula,selectedFormula);
  const textWire = wire.slice(count).find(body=>body.model===textModel&&wireText(body).includes(followUp));
  assert.ok(textWire);
  assertReferenceWire(textWire,{pageId:'cost-proof',blockId:costReceipt.workBlockId,source:derivative,ownQuestion:followUp,foreign:probabilityPrivate});
  const citedPart = nativeParts(textWire).find(part=>part.type==='text'&&part.text.startsWith('学生明确引用的原板书步骤'));
  const metadata = citedPart.text.split('\n块原文\n')[0].split('\n').slice(1).join('\n');
  assert.deepEqual(JSON.parse(metadata).formula,selectedFormula);
  assert.ok(!wireText(textWire).includes(original));
  assert.equal(images(textWire).length,0);
  const secondReply = page.locator(article(textTurn.run.assistantMessageId)+' [data-board-reference-link]');
  await secondReply.click();
  const selected = dialog.locator('.board-reference-formula-target');
  await selected.waitFor();
  assert.equal((await selected.locator('.katex annotation').textContent()).trim(),derivative);
  assert.equal(await selected.count(),1);
  assert.deepEqual(await dialog.locator('[data-block-id="'+costReceipt.workBlockId+'"] .katex annotation').allTextContents().then(lines=>lines.map(line=>line.trim())),[costFunction,derivative]);
  await snap('05-second-formula-frozen');
  await page.keyboard.press('Escape');
  evidence('文字请求实际选中同一 board_solve 作答的第二条精确原式，回复焦点也在第二式，另一式保留且未获选，课程相互隔离',
    {model:textWire.model,boardReference:secondUser.boardReference});

  const workspaceId = app.store.getWorkspace().id;
  const port = Number(new URL(base).port);
  // Persist a second-course bookmark in the original browser origin.
  await page.locator(input+':enabled').fill('留在原工作区的草稿');
  await wheelTo('cost-lower-2');
  const savedCostBoard = app.store.getBoard(b.teacher.id);
  await app.close();
  app = null;
  await start('empty-workspace',port);
  assert.notEqual(app.store.getWorkspace().id,workspaceId);
  await page.goto(base);
  await page.locator('#pinned-advisor [aria-current="page"]').waitFor();
  assert.equal(await page.locator(input).inputValue(),'');
  assert.equal(await page.locator(chips).count(),0);
  assert.equal(await page.locator('#active-tutors [data-teacher]').count(),0);
  assert.equal(await page.locator(view).isVisible(),false);
  // Restore matching fixture IDs inside the second workspace; local viewport
  // state must still be keyed by workspace, not just by the tutor ID.
  await app.store.mutate(state=>{
    state.courses.push({...b.course,workDir:path.join(app.store.dataDir,'courses',b.course.id)});
    state.teachers.push(b.teacher);
    state.messages[b.teacher.id]=[];
    state.learningRecords[b.course.id]=[];
    state.boards[b.teacher.id]={...savedCostBoard,currentPageId:'cost-start'};
  });
  await page.reload();
  await visit(b);
  await boardPage('cost-start');
  assert.equal((await viewport('cost-directory')).y,0);
  assert.equal(await page.locator(input).inputValue(),'');
  assert.equal(await page.locator(chips).count(),0);
  assert.deepEqual(errorLog,[]);
  evidence('同地址新空间进入空白班主任；即使新空间有相同课程与老师 ID，原课页面、草稿与引用也未跨空间');
  summary.passed = true;
} catch(error) {
  summary.failure = error.stack;
  if(page&&!page.isClosed())await snap('failure').catch(()=>{});
  throw error;
} finally {
  await writeFile(path.join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n');
  await writeFile(path.join(output,'loopback-wire.json'),JSON.stringify(wire,null,2)+'\n');
  console.log('Evidence:',output);
  await context?.close();
  await app?.close();
  provider.closeAllConnections();
  await new Promise(resolve=>provider.close(resolve));
}
