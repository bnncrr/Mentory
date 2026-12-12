import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import http from 'node:http';
import {createRequire} from 'node:module';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';
import {materialPdf} from './fixtures/material-pdf.mjs';

const root=await mkdtemp(path.join(tmpdir(),'mentory-dual-course-'));
const keyFile=path.join(root,'key'), dataDir=path.join(root,'data');
await writeFile(keyFile,'local-dual-course-fixture',{mode:0o600});
process.env.PLAYWRIGHT_BROWSERS_PATH??=path.resolve('.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');

const realPdf=process.env.MENTORY_REAL_MATERIALS==='1';
const probability=realPdf
  ? {name:'随机变量练习',file:'作业_3.pdf',mime:'application/pdf',page:1,
    data:await readFile(path.join(homedir(),'Documents','2026_概率统计','作业_3.pdf')),
    excerpt:'联合密度函数为',wrong:'归一化常数为 1/6。',correct:'归一化常数为 1/8。',
    original:'内层积分得 6−2x，再从 0 到 2 积分得 8，所以我认为常数为 1/8。'}
  : {name:'抽样与概率',file:'抽样题.pdf',mime:'application/pdf',page:2,
    data:materialPdf(['Reference distractor: five white tiles.','Physical page two: three blue tiles and one green tile. Draw one uniformly.']),
    excerpt:'three blue tiles and one green tile',wrong:'抽到蓝片的概率为 1/4。',correct:'抽到蓝片的概率为 3/4。',
    original:'我数到三个蓝片，四片中取一片，应当是 3/4。'};
const fixtures=[
  probability,
  {name:'地方史料解读',file:'开馆记录.txt',mime:'text/plain',
    data:Buffer.from('市档案馆工作纪要：修缮于 1911 年完成，阅览室在 1912 年正式开放。'),
    excerpt:'阅览室在 1912 年正式开放',wrong:'阅览室正式开放于 1911 年。',correct:'阅览室正式开放于 1912 年。',
    original:'1911 年是修缮完工，我认为开放是在 1912 年。'},
];
const script=[],requests=[],errors=[];
const provider=http.createServer(async(req,res)=>{
  if(!req.url.endsWith('/messages')){res.end('{}');return;}
  try{
    const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    if(!body.tools?.length){respond(res,{text:'{"action":"stay","reason":"继续本次材料对照。"}'});return;}
    requests.push(body);
    const step=script.shift();
    assert.ok(step,'unexpected model request');
    respond(res,typeof step==='function'?await step(body):step);
  }catch(error){
    errors.push(error);
    if(!res.headersSent)res.writeHead(500);
    res.end();
  }
});
const parts=body=>body.messages.flatMap(message=>message.content);
function receipt(body,name){
  const blocks=parts(body);
  const call=blocks.findLast(block=>block.type==='tool_use' && block.name===name);
  const result=blocks.find(block=>block.type==='tool_result' && block.tool_use_id===call?.id);
  assert.ok(result && !result.is_error,JSON.stringify(result));
  return JSON.parse(typeof result.content==='string'?result.content:result.content.map(block=>block.text??'').join(''));
}
const forbiddenUi=/检查算式|核算|审校|复核|待核对|证据链|草稿/;
let app,base,browser,page;
async function start(port=0){
  app=await createApp({port,dataDir,keyFile,mock:false,model:'deepseek-flash',maxTokens:24576,
    baseUrl:'http://127.0.0.1:'+provider.address().port});
  base=await app.listen();
}
async function api(route){
  const response=await fetch(base+route);
  assert.ok(response.ok,route);
  return response.json();
}
async function until(check,label){
  for(let attempt=0;attempt<300;attempt++){
    if(errors.length)throw errors[0];
    const result=await check();
    if(result)return result;
    await delay(25);
  }
  assert.fail(label);
}
async function clickSend(text,replies){
  script.push(...replies);
  await page.getByRole('textbox',{name:'给老师发消息'}).fill(text);
  const [response]=await Promise.all([
    page.waitForResponse(response=>response.url()===base+'/api/messages' && response.request().method()==='POST'),
    page.getByRole('button',{name:'发送消息'}).click(),
  ]);
  const submitted=await response.json();
  assert.ok(response.ok,submitted.error);
  const run=await until(async()=>{
    const current=await api('/api/runs/'+submitted.runId);
    return !['queued','capturing','running'].includes(current.status) && current;
  },'课堂没有完成');
  assert.equal(run.status,'complete',JSON.stringify(run.error));
  assert.equal(script.length,0);
  await page.locator('#message-input:enabled').waitFor();
  return {run,message:submitted.message};
}
function readSource(fixture,material){
  return {tool:'read_course_material',input:{fileId:material.id,...(fixture.page && {page:fixture.page})}};
}
function assertSource(body,fixture,other){
  const source=receipt(body,'read_course_material');
  assert.equal(source.name,fixture.file);
  assert.ok(source.text.includes(fixture.excerpt));
  assert.ok(!source.text.includes(other.excerpt));
  if(fixture.page){
    assert.equal(source.page,fixture.page);
    assert.doesNotMatch(source.text,/Reference distractor/);
  }
  return source;
}

try{
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  await start();
  browser=await chromium.launch();
  page=await browser.newPage({viewport:{width:1300,height:900}});
  page.on('pageerror',error=>errors.push(error));
  await page.goto(base);
  const report=[];
  const classrooms=[];
  const globalInstruction='[DUAL-COURSE-GLOBAL]';
  const harnessDecoy='[DUAL-COURSE-HARNESS-DECOY]';
  await mkdir(path.join(dataDir,'harness'),{recursive:true});
  await writeFile(path.join(dataDir,'AGENTS.md'),globalInstruction);
  await writeFile(path.join(dataDir,'harness','AGENTS.md'),harnessDecoy);
  for(const [index,fixture] of fixtures.entries()){
    await page.locator('#add-course').click();
    await page.getByRole('button',{name:'手动创建课程',exact:true}).click();
    await page.getByLabel('课程名称').fill(fixture.name);
    await page.getByRole('button',{name:'创建课程与私教'}).click();
    await page.locator('.classroom-course').getByText(fixture.name,{exact:true}).waitFor();
    const course=(await api('/api/state')).courses.find(item=>item.name===fixture.name);
    const teacher=app.store.getTeacher(course.teacherId);
    const courseInstruction='[DUAL-COURSE-'+index+']';
    const teacherInstruction='[DUAL-TEACHER-'+index+']';
    const otherTeacher=await app.store.addCourseTeacher(course.id,{name:'同课另一位老师'});
    const otherTeacherDecoy='[DUAL-OTHER-TEACHER-'+index+']';
    await writeFile(path.join(app.store.getCourse(course.id).workDir,'AGENTS.md'),courseInstruction);
    await writeFile(path.join(teacher.instructionDir,'AGENTS.md'),teacherInstruction);
    await writeFile(path.join(otherTeacher.instructionDir,'AGENTS.md'),otherTeacherDecoy);
    classrooms.push({course,teacher,courseInstruction,teacherInstruction,otherTeacherDecoy});
  }
  for(const [index,fixture] of fixtures.entries()){
    const requestOffset=requests.length;
    const other=fixtures[1-index];
    const {course,teacher,courseInstruction,teacherInstruction,otherTeacherDecoy}=classrooms[index];
    const teacherId=teacher.id;
    await page.goto(base+'/#chat/'+encodeURIComponent(teacherId));
    await page.locator('.classroom-course').getByText(fixture.name,{exact:true}).waitFor();
    await page.locator('#file-input').setInputFiles({name:fixture.file,mimeType:fixture.mime,buffer:fixture.data});
    await page.locator('.attachment-chip').getByText(fixture.file,{exact:true}).waitFor();
    const material=app.store.getCourse(course.id).materials.find(item=>item.name===fixture.file);
    assert.ok(material);
    await page.locator('#open-reader').click();
    await page.locator('[data-reader-open="'+material.id+'"]').first().click();
    if(fixture.page){
      for(let openedPage=1;openedPage<fixture.page;openedPage++)await page.getByRole('button',{name:'下一页',exact:true}).click();
      await page.locator('[data-reader-drawer]').click();
      await page.getByRole('button',{name:'引用本页',exact:true}).click();
    }else {
      await page.locator('[data-reader-drawer]').click();
      await page.getByRole('button',{name:'引用整份文件',exact:true}).click();
    }
    await page.locator('[data-draft-ref]').waitFor();
    await page.locator('[data-reader-close]').click();
    const first=await clickSend('请从我引用的材料写出判断。',[
      body=>{
        for(const name of ['read','grep','glob','skill','read_course_material','board_write'])assert.ok(body.tools.some(tool=>tool.name===name),name);
        assert.doesNotMatch(JSON.stringify(body),new RegExp(other.excerpt));
        return readSource(fixture,material);
      },
      body=>{
        const source=assertSource(body,fixture,other);
        return {tool:'board_write',input:{blockId:'same-work',markdown:fixture.wrong+'\n\n依据 '+source.name+(source.page?' 第 '+source.page+' 页':'')}};
      },
      {text:fixture.wrong},
    ]);
    const board=app.store.getBoard(teacherId);
    const pageId=board.currentPageId;
    await page.locator('[data-block-id=same-work]').getByText(fixture.wrong,{exact:true}).waitFor();
    await page.getByRole('button',{name:'红色画笔',exact:true}).click();
    const surface=await page.locator('#board-surface').boundingBox();
    await page.mouse.move(surface.x+182,surface.y+175);
    await page.mouse.down();
    await page.mouse.move(surface.x+255,surface.y+207,{steps:8});
    await page.mouse.up();
    await until(()=>app.store.getBoard(teacherId).pages.find(item=>item.id===pageId).ink.length,'笔迹未保存');

    const [mark]=app.store.getBoard(teacherId).pages.find(item=>item.id===pageId).ink;
    const update=await clickSend(fixture.original+' 请回原文核实，在同一处订正。',[
      readSource(fixture,material),
      async body=>{
        assertSource(body,fixture,other);
        assert.ok(JSON.stringify(body.messages).includes(fixture.original));
        const wire=JSON.stringify(body);
        assert.ok(wire.includes('本条消息发送时的整板摘要：') && wire.includes(mark.id) && wire.includes(fixture.wrong));
        const status=page.locator('#run-status');
        await status.waitFor();
        assert.doesNotMatch(await status.innerText(),forbiddenUi);
        assert.ok(JSON.stringify(app.store.getBoard(teacherId)).includes(fixture.wrong));
        return {tool:'board_write',input:{pageId,blockId:'same-work-correction',markdown:fixture.correct}};
      },
      {text:fixture.correct},
    ]);
    const revised=app.store.getBoard(teacherId);
    assert.equal(revised.currentPageId,pageId);
    assert.ok(revised.pages.find(item=>item.id===pageId).blocks.find(block=>block.id==='same-work-correction').markdown.includes(fixture.correct));
    assert.equal(revised.pages.find(item=>item.id===pageId).ink.length,1);
    const original=(await api('/api/teachers/'+teacherId)).messages.find(item=>item.id===update.run.userMessageId);
    assert.ok(original.text.startsWith(fixture.original));
    const proof=await api('/api/teachers/'+teacherId+'/messages/'+original.id+'/board');
    assert.ok(JSON.stringify(proof.board).includes(fixture.wrong));
    assert.equal(proof.board.pages.find(item=>item.id===pageId).ink.length,1);

    await page.setViewportSize({width:390,height:820});
    await page.locator('#course-modes').getByRole('button',{name:'对话',exact:true}).click();
    await page.locator('#chat-panel').waitFor();
    const reply=page.locator('[data-message-id="'+update.run.assistantMessageId+'"]');
    await reply.locator('.message-activity summary').click();
    await reply.getByText('查阅课程资料',{exact:true}).waitFor();
    assert.doesNotMatch(await reply.locator('.message-activity').innerText(),forbiddenUi);
    assert.doesNotMatch(await reply.locator('.message-activity').ariaSnapshot(),forbiddenUi);
    assert.doesNotMatch(await page.locator('#chat-panel').ariaSnapshot(),forbiddenUi);
    const originalRow=page.locator('[data-message-id="'+original.id+'"]');
    await originalRow.getByRole('button',{name:'查看当时板书'}).click();
    const history=page.getByRole('dialog',{name:'当时的板书'});
    await history.getByText(fixture.wrong,{exact:true}).waitFor();
    assert.equal(await history.locator('.ink-layer path').count(),1);
    assert.doesNotMatch(await history.ariaSnapshot(),forbiddenUi);
    await history.getByRole('button',{name:'关闭历史板书'}).click();
    await page.setViewportSize({width:1300,height:900});
    const otherClassroom=classrooms[1-index];
    const teacherRequests=requests.slice(requestOffset);
    assert.equal(teacherRequests.length,6);
    for(const body of teacherRequests){
      assert.ok(body.tools.some(tool=>tool.name==='read_course_material'));
      assert.ok(body.tools.some(tool=>tool.name==='board_write'));
      const wire=JSON.stringify(body);
      assert.doesNotMatch(wire,/check_math|独立的课堂事实核对员/);
      const reminders=parts(body).filter(block=>block.type==='text' && block.text.startsWith('<system-reminder>') &&
        block.text.includes('Instructions from:'));
      assert.equal(reminders.length,1);
      for(const marker of [globalInstruction,courseInstruction,teacherInstruction]){
        assert.equal(wire.split(marker).length-1,1,marker);
        assert.ok(reminders[0].text.includes(marker),marker);
      }
      for(const marker of [harnessDecoy,otherTeacherDecoy,otherClassroom.courseInstruction,otherClassroom.teacherInstruction,otherClassroom.otherTeacherDecoy]){
        assert.ok(!wire.includes(marker),marker);
      }
    }
    report.push({name:fixture.name,materialId:material.id,page:fixture.page,teacherId,pageId,originalId:original.id,
      modelRequests:requests.length-requestOffset,firstReply:first.run.assistantMessageId,
      nativeInstructions:{global:true,course:true,teacher:true,otherScopesExcluded:true},
      privateTools:requests[requestOffset].tools.map(tool=>tool.name).sort()});
  }
  const port=Number(new URL(base).port);
  await app.close();
  await start(port);
  await page.reload();
  for(const item of report){
    const original=(await api('/api/teachers/'+item.teacherId)).messages.find(message=>message.id===item.originalId);
    assert.ok(original?.submission);
    const historical=await api('/api/teachers/'+item.teacherId+'/messages/'+item.originalId+'/board');
    assert.equal(historical.pageId,item.pageId);
    assert.equal(historical.board.pages.find(p=>p.id===item.pageId).ink.length,1);
  }
  assert.doesNotMatch(await page.locator('#chat-panel').ariaSnapshot(),forbiddenUi);
  assert.ok(requests.every(body=>body.tools.every(tool=>tool.name!=='check_math')));
  assert.deepEqual(errors,[]);
  await mkdir(path.resolve('test-results/harness-reset'),{recursive:true});
  const evidence=realPdf?'dual-course-real-pdf.json':'dual-course.json';
  await writeFile(path.resolve('test-results/harness-reset',evidence),JSON.stringify(report,null,2)+'\n');
  console.log('双科浏览器通过：原生全局、课程和教师 AGENTS 各一次，跨科及同课他师隔离，PDF 物理第 '+probability.page+' 页、纯文本、同页订正、原答和笔迹回看、390px 活动及重启。');
}finally{
  await browser?.close();
  await app?.close();
  provider.closeAllConnections();
  await new Promise(resolve=>provider.close(resolve));
  await rm(root,{recursive:true,force:true});
}
