import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';
import {openCourseTeacher} from './fixtures/course-space.mjs';

const results = resolve('test-results');
await mkdir(results,{recursive:true});
const root = await mkdtemp(join(results,'group-work-'));
const roomA = '甲组复核';
const roomB = '乙组讨论';
const userA = '请安排本群的两步审题工作，添加一个待办，然后暂停群目标。';
const userB = '乙组讨论登记。';
const totalSteps = 6;
const captured = [];
const faults = [];
let group, otherGroup, cursor = 0;
const model = createServer(async (req,res) => {
  try {
    if (!req.url.endsWith('/messages')) return res.end('{"data":[{"id":"deepseek-flash"}]}');
    const request = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const serialized = JSON.stringify(request.messages);
    if (!serialized.includes(userA) || !request.tools?.some(tool => tool.name === 'group_task')) {
      return respond(res,{text:serialized.includes(userB)?'乙组登记完成。':'准备好了。'});
    }
    assert.ok(serialized.includes(group.id) || JSON.stringify(request.system).includes(group.id), 'model knows the stable product room ID');
    const mention = /@课程成员-[a-f0-9]{24}/.exec(serialized + JSON.stringify(request.system))?.[0]?.slice(1);
    assert.ok(mention,'native member mention is in this group context');
    const offered = Map.groupBy(request.tools, tool => tool.name);
    assert.ok(!offered.get('group_todo')[0].input_schema.required.includes('group'));
    if (cursor > 0) {
      const receipt = request.messages.flatMap(message => message.content ?? []).findLast(block => block?.type==='tool_result');
      const text = typeof receipt?.content === 'string' ? receipt.content : receipt?.content?.map(block => block.text).join('\n');
      assert.ok(text,'native tool returned a receipt');
      captured.push(text);
    }
    const task = (tool, input) => ({tool, input});
    const steps = [
      task('group_task',{action:'open',goal:'核对分段条件'}),
      task('group_todo',{action:'add',text:'复读 <题干>'}),
      task('group_todo',{group:group.id,action:'list'}),
      task('group_goal',{group:roomA,action:'start',title:'两步审题',objective:'整理分段条件并验算',
        acceptance:'学生能按原题复验两项条件',
        stages:[{title:'核验分段',acceptance:'两项条件都可定位',tasks:[{bot:mention,task:'逐条核对条件与出处'}]}]}),
      task('group_goal',{action:'pause'}),
      task('group_todo',{group:otherGroup.id,action:'add',text:'不应出现在乙组'}),
    ];
    const next = steps[cursor++];
    if (next) assert.ok(offered.has(next.tool), 'model received '+next.tool);
    respond(res,next ?? {text:'本群分工和待办已经登记，目标已暂停。'});
  } catch (error) {
    faults.push(error.message);
    res.writeHead(500,{'content-type':'application/json'});
    res.end('{"error":{"type":"api_error","message":"Group work fixture failed"}}');
  }
});
await new Promise(done => model.listen(0,'127.0.0.1',done));
const config = {port:0,dataDir:join(root,'data'),lessonReview:false,
  baseUrl:'http://127.0.0.1:'+model.address().port,model:'deepseek-flash'};
let app, browser, origin;
async function api(route, input) {
  const res = await fetch(origin + route, input && {method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify(input)});
  const value=await res.json();
  assert.equal(res.ok,true,value.error ?? route);
  return value;
}
async function send(teacherId,text) {
  const {runId}=await api('/api/messages',{teacherId,text});
  const deadline=Date.now()+25_000;
  for(;;) {
    assert.deepEqual(faults,[]);
    const run=await api('/api/runs/'+runId);
    if (['complete','error','cancelled','interrupted'].includes(run.status)) {
      assert.equal(run.status,'complete',run.error);
      return;
    }
    assert.ok(Date.now()<deadline,'等待群工具响应超时');
    await delay(70);
  }
}

try {
  app=await createApp(config);
  origin=await app.listen();
  const {course,teacher}=await api('/api/courses',{name:'逻辑审题验收'});
  const {teacher:second}=await api('/api/courses/'+course.id+'/teachers',{name:'复核老师'});
  const groupPath='/api/courses/'+course.id+'/groups';
  const teacherIds=[teacher.id,second.id];
  group=(await api(groupPath,{name:roomA,teacherIds})).group;
  otherGroup=(await api(groupPath,{name:roomB,teacherIds})).group;
  await send(otherGroup.id,userB);
  const roomBefore=(await api('/api/teachers/'+otherGroup.id)).groupWork;
  await send(group.id,userA);
  assert.equal(captured.length,totalSteps);
  assert.match(captured[0],/Opened .*核对分段条件/);
  assert.match(captured[1],/复读 <题干>/);
  assert.match(captured[2],/甲组复核/);
  assert.ok(!captured[2].includes('课堂群-'));
  assert.match(captured[3],/两步审题/);
  assert.match(captured[4],/Paused/);
  assert.match(captured[5],/当前对话只能处理本群/);

  const detail=await api('/api/teachers/'+group.id);
  assert.equal(detail.groupWork.tasks[0].owner,teacher.name);
  assert.equal(detail.groupWork.tasks[0].title,'核对分段条件');
  assert.equal(detail.groupWork.todos[0].text,'复读 <题干>');
  const goal=detail.groupWork.goal;
  assert.equal(goal.title,'两步审题');
  assert.equal(goal.status,'paused');
  assert.equal(goal.acceptance,'学生能按原题复验两项条件');
  assert.equal(goal.stages[0].tasks[0].title,'逐条核对条件与出处');
  assert.ok(!/workDir|botId|runtimeRoomId|credential/.test(JSON.stringify(detail.groupWork)));
  assert.deepEqual((await api('/api/teachers/'+otherGroup.id)).groupWork,roomBefore);

  await app.close();
  app=await createApp(config);
  origin=await app.listen();
  assert.deepEqual((await api('/api/teachers/'+group.id)).groupWork,detail.groupWork);

  process.env.PLAYWRIGHT_BROWSERS_PATH=resolve('.tools/browsers');
  const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1150,height:850}});
  const pageErrors=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  await page.goto(origin);
  await openCourseTeacher(page,course,group.id);
  await page.locator('#conversation-details').click();
  const modal=page.getByRole('dialog',{name:'群聊详情'});
  await modal.getByRole('heading',{name:'群成员'}).waitFor();
  await modal.getByRole('heading',{name:'群目标'}).waitFor();
  await modal.getByText('学生能按原题复验两项条件',{exact:true}).waitFor();
  await modal.getByText('复读 <题干>',{exact:false}).last().waitFor();
  assert.match(await modal.innerText(),/核对分段条件/);
  assert.match(await modal.innerText(),/已暂停/);
  assert.deepEqual(pageErrors,[]);
  await page.screenshot({path:join(root,'group-work.png')});
  await page.setViewportSize({width:360,height:680});
  await modal.getByText('复读 <题干>',{exact:false}).last().scrollIntoViewIfNeeded();
  assert.ok(await modal.evaluate(dialog => {
    const box=dialog.getBoundingClientRect();
    return box.left>=0 && box.right<=innerWidth && dialog.scrollWidth<=dialog.clientWidth+1;
  }));
  await page.screenshot({path:join(root,'group-work-mobile.png')});
  const report={passed:true,nativeCalls:totalSteps,sharedMembership:true,scopeRejected:true,
    exactRestart:true,goalAcceptance:goal.acceptance,artifacts:['group-work.png','group-work-mobile.png']};
  await writeFile(join(root,'result.json'),JSON.stringify(report,null,2)+'\n');
  console.log(join(root,'result.json'));
} finally {
  await browser?.close();
  await app?.close();
  model.closeAllConnections();
  await new Promise(done => model.close(done));
}
