import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, realpath, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {configuration} from '../server/config.mjs';
import {openCourseTeacher} from './fixtures/course-space.mjs';

const root = path.resolve('test-results');
await mkdir(root,{recursive:true});
const previous = process.argv[2] && await realpath(process.argv[2]);
if (previous && (path.dirname(previous)!==root || !path.basename(previous).startsWith('mentory-teaching-live-'))) {
  throw new Error('只能续跑本项目 test-results 里的合成试教目录。');
}
const directory = previous || await mkdtemp(path.join(root,'mentory-teaching-live-'));
process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve('.tools/browsers');
const {chromium} = createRequire(import.meta.url)('../.tools/node_modules/playwright');
const report = previous ? JSON.parse(await readFile(path.join(directory,'evidence.json'),'utf8')) : {directory, turns:[]};
const settings = configuration();
const app = await createApp({port:0, dataDir:path.join(directory,'workspace'), mock:false, timeoutMs:240000});
const base = await app.listen();
let browser, page;

async function finish(runId, stage) {
  let result;
  const until = Date.now() + 245000;
  while (Date.now() < until) {
    result = app.store.getRun(runId);
    if (['complete','error','cancelled','interrupted'].includes(result?.status)) break;
    await delay(500);
  }
  const answer = app.store.getMessages(result.teacherId).find(message=>message.id===result.assistantMessageId);
  const calls = result.evidence?.filter(event=>event.type==='tool' && ['completed','failed'].includes(event.status));
  const requests = result.evidence?.filter(event=>event.status==='request').map(({model,reasoningEffort,nativeImages})=>({model,reasoningEffort,nativeImages}));
  report.turns.push({stage,status:result.status,error:result.error,answer:answer?.text,calls,requests,usage:result.usage});
  console.log(stage,result.status,calls?.map(({name,status})=>name+'='+status).join(', '));
  assert.equal(result.status,'complete',result.error);
  assert.ok(answer?.text);
  return result;
}

async function sendAdvisor(text) {
  const response = await fetch(base+'/api/messages', {method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({teacherId:'advisor',requestId:randomUUID(),text,modelSelection:{model:settings.model,effort:'high'}})});
  const data = await response.json();
  assert.ok(response.ok,data.error);
  return finish(data.runId,'班主任对话式建课');
}

async function sendTeacher(text, stage) {
  await page.getByLabel('给老师发消息').fill(text);
  const pending = page.waitForResponse(response=>response.url()===base+'/api/messages' && response.request().method()==='POST');
  await page.getByRole('button',{name:'发送消息'}).click();
  const response = await pending;
  const data = await response.json();
  assert.ok(response.ok(),data.error);
  const result = await finish(data.runId,stage);
  await page.locator('#message-input:enabled').waitFor();
  return result;
}

try {
  assert.equal(app.config.configured,true,'在 MENTORY_API_KEY_FILE 指定自己的模型凭据。');
  if (!previous) {
    assert.equal(app.store.getState().teachers.length,1);
    assert.equal(app.store.getState().courses.length,0);
    await sendAdvisor('我想开始复习平面几何。请为我建一门叫“平面几何”的课，配一位长期私教，每个周末学习 45 分钟。近期目标是会用圆的面积关系解释比例变化。讲题要有算式和能操作的例子。我确认这些信息，请现在保存课程和学习安排。');
  }
  const course = app.store.getState().courses.find(item=>item.name==='平面几何');
  assert.ok(course,'班主任没有建立平面几何课。');
  const teacherId = course.teacherId;
  const modelUrl = base+'/api/teachers/'+teacherId+'/model';
  const {connectionId,modelRevision} = await (await fetch(modelUrl)).json();
  const selected = await fetch(modelUrl,{method:'PATCH',headers:{'content-type':'application/json'},
    body:JSON.stringify({model:settings.model,effort:'high',connectionId,modelRevision})});
  assert.ok(selected.ok,(await selected.json()).error);
  browser = await chromium.launch();
  page = await browser.newPage({viewport:{width:1440,height:900}});
  await page.goto(base);
  await openCourseTeacher(page,course,teacherId);
  const expected = /radius,radius_squared\r?\n2,4\r?\n3,9\r?\n5,25/;
  let attachment = app.store.getMessages(teacherId).flatMap(message=>message.attachments??[]).find(file=>file.name==='area_factors.csv');
  if (!attachment) {
    await writeFile(path.join(course.workDir,'radii.csv'),'radius\n2\n3\n5\n');
    const files = await sendTeacher('本课目录里的 radii.csv 是我准备的合成练习数据。请用真实文件工具读它，用 bash 调用本机 python3 计算 radius_squared，保存结果 area_factors.csv，再用 deliver_file 把结果交给我。这个任务只需要表格，不用板书。','私教执行 Python 并交付 CSV');
    assert.ok(report.turns.at(-1).calls.some(call=>call.name==='bash' && call.status==='completed'));
    attachment = files.deliveries?.find(file=>file.name==='area_factors.csv');
  }
  assert.ok(attachment?.url,'私教没有实际交付 CSV。');
  const download = await fetch(base+attachment.url);
  assert.ok(download.ok);
  assert.match(await download.text(),expected);
  await page.getByRole('link',{name:'area_factors.csv',exact:true}).last().click();
  await page.getByRole('tab',{name:'area_factors.csv'}).waitFor();
  await page.getByRole('button',{name:'学习黑板',exact:true}).click();

  const created = await sendTeacher('请用 OpenMAIC 的 openmaic_widget 工具制作一张圆面积互动卡，放在常驻黑板上。半径用 id="radius" 的滑块 1 到 5，初始为 2，给滑块加可见标签“半径”。用 id="area" 的 output 显示面积（如 4π）。写出 A=πr²，但先不要把半径调到 5，我想亲自试。','OpenMAIC 私教写入互动教具');
  const target = created.widgetTargets?.at(-1);
  assert.ok(target && report.turns.at(-1).calls.some(call=>call.name==='openmaic_widget' && call.status==='completed'));
  const card = page.frameLocator('#board-panel [data-block-id="'+target.blockId+'"] iframe.widget-frame');
  await card.locator('#area').waitFor();
  assert.match(await card.locator('#area').textContent(),/4\s*π/u);
  await card.locator('#radius').press('End');
  assert.match(await card.locator('#area').textContent(),/25\s*π/u);
  const followup = await sendTeacher('我刚操作了滑块。请先用 board_read 读取这一条提交里的教具实际读数，再说半径和面积是多少，以及和初始面积的倍数关系。','私教读实际操作后的板书');
  assert.ok(report.turns.at(-1).calls.some(call=>call.name==='board_read' && call.status==='completed'));
  assert.match(report.turns.at(-1).answer,/25\s*π|25\\pi/);
  assert.match(report.turns.at(-1).answer,/6\.25|\\frac\{25\}\{4\}/);
  assert.ok(followup.submission?.imagePath);
  const latest=page.getByRole('button',{name:'最新消息',exact:true});
  if(await latest.isVisible())await latest.click();
  await page.waitForFunction(()=>document.querySelector('#board-saved').textContent==='已保存');
  await page.screenshot({path:path.join(directory,'classroom.png')});
  report.passed = true;
  delete report.failure;
} catch (error) {
  report.passed = false;
  report.failure = error.message;
  await page?.screenshot({path:path.join(directory,'failure.png')}).catch(()=>{});
  throw error;
} finally {
  await writeFile(path.join(directory,'evidence.json'),JSON.stringify(report,null,2)+'\n');
  console.log(directory);
  await browser?.close();
  await app.close();
}
