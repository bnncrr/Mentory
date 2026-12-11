import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile,readdir,appendFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {resolveHelperWidget} from '../server/runtime/lesson-helper.mjs';

import {respond} from './fixtures/anthropic-wire.mjs';

const retiredGuidance=/\b(?:check_math|lesson[-_]review|lesson[-_]scope|reviewHold)\b/i;
const roleTools=['structured_output','board_read','create_lesson','read_lesson',
  'list_lesson_classrooms','propose_lesson_classroom','openmaic_widget','openmaic_render','openmaic_slide','openmaic_generate'];

function auditInstructions(body) {
  const names=body.tools.map(tool=>tool.name);
  // Tool calls and results belong to history. Inspect the actual provider's
  // system instructions, tool descriptions and injected text instead.
  const active=JSON.stringify([body.system,body.tools,body.messages.flatMap(message=>
    message.role==='user' && Array.isArray(message.content)
      ? message.content.filter(block=>block.type==='text').map(block=>block.text) : [])]);
  assert.doesNotMatch(active,retiredGuidance);
  for(const name of roleTools)if(!names.includes(name)){
    const index=active.search(new RegExp('\\b'+name+'\\b'));
    assert.equal(index,-1,name+' guidance without a registered tool: '+active.slice(index-70,index+120));
  }
  return names;
}


test('临时助手在独立 DSH 会话核对、制图，课堂收取原稿，重试与取消保持原板书', {timeout:45000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'mindalong-class-helpers-'));
  const keyFile=join(root,'fixture-key'),dataDir=join(root,'data');
  await writeFile(keyFile,'sk\x2doffline-helper-fixture',{mode:0o600});
  const wire=[],queue=[],parents=[];
  let delayChild=false,heldResponse,modelError,selectedPath;
  const selectedBody='只有这份委派原件里的文字';
  const excludedBody='同课的另一份资料未经选择';
  let excludedPath;
  const html='<label>边长 <input type="range" min="1" max="4" value="2" oninput="this.nextElementSibling.value=this.value**2"><output>4</output></label>';
  const model=http.createServer(async (req,res)=>{
    if (!req.url.endsWith('/messages')) {res.writeHead(200);res.end('{}');return;}
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    if (JSON.stringify(body.system).includes('临时请来的课堂助手')) {
      wire.push(body);
      if(delayChild){heldResponse=res;return;}
      const task=JSON.stringify(body.messages);
      if(task.includes('核对选中的讲义')){
        const replies=body.messages.flatMap(m=>m.content).filter(part=>part?.type==='tool_result');
        if(!replies.length)return respond(res,{tool:'read',input:{file_path:excludedPath}});
        if(replies.length===1){
          assert.match(JSON.stringify(replies[0]),/只可读委派中随附/);
          return respond(res,{tool:'read',input:{file_path:selectedPath}});
        }
        assert.match(JSON.stringify(replies[1]),new RegExp(selectedBody));
        assert.doesNotMatch(JSON.stringify(replies),new RegExp(excludedBody));
        return respond(res,{text:'已查看选中的讲义。'});
      }
      respond(res,{text:task.includes('面积卡')?html:'代入后结果是 4。'});
      return;
    }
    if (!body.tools?.length) {respond(res,{text:'课堂'});return;}
    parents.push(body);
    const current=queue.shift();
    if (!current) {respond(res,{text:'本轮结束。'});return;}
    try {respond(res,typeof current==='function'?current(body):current);}
    catch(error){modelError=error;respond(res,{text:'测试断言失败'});}
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  let previews=0;
  const config={discoveredModels:['deepseek-v4-pro'],port:0,dataDir,keyFile,mock:false,baseUrl:'http://127.0.0.1:'+model.address().port,timeoutMs:15000,
    snapshotService:{capture:async(draft,{id})=>({id,pageId:draft.pageId,board:draft.board}),verifyWidget:async()=>{previews++;return {ok:true};}}};
  let app=await createApp(config),base=await app.listen();
  t.after(async()=>{await app.close();model.closeAllConnections();await new Promise(resolve=>model.close(resolve));await rm(root,{recursive:true,force:true});});
  async function api(path,input) {
    const resp=await fetch(base+path,input===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
    const result=await resp.json();assert.ok(resp.ok,result.error);return result;
  }
  async function wait(runId) {
    for (let n=0;n<500;n++) {const run=await api('/api/runs/'+runId);if(!['running','queued','capturing'].includes(run.status))return run;await delay(20);}
    assert.fail('等待课堂回复超时');
  }
  async function turn(teacherId,text,replies,other={}) {
    queue.push(...replies);
    const {runId}=await api('/api/messages',{teacherId,text,requestId:randomUUID(),...other});
    const run=await wait(runId);if(modelError)throw modelError;
    assert.equal(run.status,'complete',run.error);assert.equal(queue.length,0);return run;
  }
  const {course,teacher:first}=await api('/api/courses',{name:'概率'});
  const {teacher:second}=await api('/api/courses/'+course.id+'/teachers',{name:'推导老师'});
  const group=await app.store.createGroup(course.id,{teacherIds:[first.id,second.id],name:'共同讨论'});
  const instructions=app.store.getTeacher(first.id).instructionDir;
  const guide=join(instructions,'skills','teaching','SKILL.md');
  const identity=join(instructions,'identity.md'), privateAgents=join(instructions,'AGENTS.md');
  await appendFile(guide,'\n保留老师自行确认能影响结论的条件。\n');
  await appendFile(identity,'\n及时核对学生给出的请求。\n');
  await appendFile(privateAgents,'\n引导时保留学生原答。\n');
  const secret='只在原课堂出现的灯笼密语';
  await turn(first.id,secret,[{text:'记下这段谈话。'}]);
  const tutorTools=auditInstructions(parents.at(-1));
  for(const name of ['board_read','openmaic_widget','openmaic_render','openmaic_slide','propose_video_classroom'])
    assert.ok(tutorTools.includes(name),name);
  assert.match(JSON.stringify(parents.at(-1)),/保留老师自行确认能影响结论的条件|引导时保留学生原答/);
  const ask={tool:'delegate_task',input:{task:'独立计算边长为 2 的正方形面积。'}};
  await turn(first.id,'核对正方形面积。',[ask,{text:'边长为 2 时是 4。'}],{modelSelection:{model:'deepseek-v4-pro',effort:'low'}});
  for(const body of [wire[0],...parents.slice(-2)]){
    assert.equal(body.model,'deepseek-v4-pro');
    assert.equal(body.thinking.type,'enabled');
    assert.equal(body.output_config.effort,'low');
  }
  assert.equal(wire.length,1, JSON.stringify(parents.at(-1).messages.at(-1)));
  assert.match(JSON.stringify(parents.at(-1).messages),/代入后结果是 4/);
  const homework='第七题的方形区域';
  const card={tool:'delegate_task',input:{task:'为第七题制作改变边长的面积卡，交回原始 HTML。'}};
  const draftId='old-draft';
  function publish(body) {
    assert.ok(JSON.stringify(body.messages.at(-1)).includes('this.nextElementSibling'),'原生助手交回实际 HTML');
    return {tool:'board_widget',input:{kind:'html',blockId:'area-card',title:'面积',html}};
  }
  const before=app.store.getBoard(second.id);
  before.pages[0].blocks.push({id:'q7',boardRole:'statement',type:'markdown',markdown:homework});
  before.pages[0].notes.push({id:'student-mark',text:'我从这里开始'});
  await app.store.saveBoard(second.id,before,{expectedVersion:before.version});
  const taskRun=await turn(second.id,'给我做一道能拖动的面积题。',[card,publish,card,publish,{text:'请在原页拖动边长。'}]);
  assert.equal(wire.length,2,'同一任务重复请求只创建一个子助手');
  assert.ok(previews>0,'教具沿用宿主的预览');
  const board=app.store.getBoard(second.id);
  assert.equal(board.pages[0].blocks.filter(b=>b.widget).length,1);
  assert.equal(board.pages[0].notes[0].id,'student-mark');
  // Historical delegated drafts in saved runs can still be opened by their
  // owning teacher, including after a later pen stroke on that problem.
  await app.store.mutate(draft=>{
    const page=board.pages[0];
    const problem=createHash('sha256').update(JSON.stringify([null,[['q7',homework]]])).digest('hex');
    draft.runs[taskRun.id].helperResults[draftId]={teacherId:second.id,pageId:page.id,title:'面积',html,problem};
  });
  assert.throws(()=>resolveHelperWidget({draftId},{store:app.store,teacher:first,run:taskRun}),/当前课堂/);
  assert.throws(()=>resolveHelperWidget({draftId,pageId:'another'},{store:app.store,teacher:second,run:taskRun}),/原题页/);
  const withInk=app.store.getBoard(second.id);
  withInk.pages[0].ink.push({id:'new-stroke',points:[{x:10,y:12},{x:20,y:25}]});
  await app.store.saveBoard(second.id,withInk,{expectedVersion:withInk.version});
  assert.equal(resolveHelperWidget({draftId},{store:app.store,teacher:second,run:taskRun}).pageId,board.currentPageId);
  const replaced=app.store.getBoard(second.id);
  replaced.pages[0].blocks[0].markdown='另一道题在同一页复用原块';
  await app.store.saveBoard(second.id,replaced,{expectedVersion:replaced.version});
  assert.throws(()=>resolveHelperWidget({draftId},{store:app.store,teacher:second,run:taskRun}),/原题已变更/);
  const after=app.store.getBoard(second.id);
  assert.equal(app.store.getState().teachers.length,3);
  await turn('advisor','帮我独立核对这一项。',[ask,{text:'核对好了。'}]);
  const advisorTools=auditInstructions(parents.at(-1));
  assert.ok(advisorTools.includes('create_course'));
  assert.ok(!advisorTools.includes('initialize_learning_space'));
  assert.ok(!advisorTools.includes('board_read'));
  await turn(group.id,'请推导老师独立核对。',[card,{text:'已回到本群，讨论如何画。'}],{contextReferences:[{type:'teacher',id:second.id}]});
  assert.equal(wire.length,4);
  const groupTools=auditInstructions(parents.at(-1));
  assert.ok(groupTools.includes('read_group_chat'));
  assert.ok(!groupTools.includes('board_read'));
  if(process.env.MENTORY_HARNESS_AUDIT){
    await writeFile(process.env.MENTORY_HARNESS_AUDIT,JSON.stringify({
      tutor:tutorTools,lesson:lessonTools,advisor:advisorTools,group:groupTools,
      helper:auditInstructions(wire[0]),
    },null,2));
  }
  assert.equal(JSON.stringify(app.store.getBoard(second.id)),JSON.stringify(after),'群里的草稿没有写入老师私聊黑板');
  for(const child of wire) {
    assert.ok(JSON.stringify(child.system).includes('临时请来的课堂助手'));
    assert.deepEqual(auditInstructions(child),['todo_write']);
    assert.doesNotMatch(JSON.stringify(child.system),/structured_output/);
    assert.equal(child.messages.length,1);
    assert.ok(!JSON.stringify(child).includes(secret));
    assert.ok(!JSON.stringify(child).includes(first.id));
  }
  assert.equal((await readdir(join(dataDir,'harness','bot','memory','bots'))).length,3);
  const upload=async (name,text)=>api('/api/upload',{courseId:course.id,name,
    data:Buffer.from(text).toString('base64')});
  const selected=await upload('选中的讲义.txt',selectedBody);
  const excluded=await upload('另外的文件.txt',excludedBody);
  const materials=app.store.getCourse(course.id).materials;
  selectedPath=materials.find(file=>file.id===selected.id).path;
  excludedPath=materials.find(file=>file.id===excluded.id).path;
  await turn(second.id,'核对选中的讲义。',[{tool:'delegate_task',input:{task:'核对选中的讲义',fileIds:[selected.id]}},
    {text:'已查看选中的讲义。'}]);
  assert.deepEqual(auditInstructions(wire.at(-1)).sort(),['read','read_image','todo_write']);
  delayChild=true;
  queue.push({...card,input:{...card.input,task:'这次取消的制图'}});
  const pending=await api('/api/messages',{teacherId:second.id,text:'请画图，稍后取消。',requestId:randomUUID()});
  for (let n=0;n<200&&!heldResponse;n++)await delay(15);
  assert.ok(heldResponse);await api('/api/runs/'+pending.runId+'/cancel',{});
  const cancelled=await wait(pending.runId);
  assert.equal(cancelled.status,'cancelled');assert.ok(!cancelled.helperResults);
  for (let n=0;n<60&&!heldResponse.destroyed;n++)await delay(10);
  assert.ok(heldResponse.destroyed,'取消后关闭正在生成的子助手请求');
  assert.equal(app.store.getBoard(second.id).pages[0].blocks.filter(b=>b.widget).length,1);
  delayChild=false;
  queue.push(card,publish,{text:'课堂还在复核。',error:'夹具模拟课堂网络中断'});
  const paused=await api('/api/messages',{teacherId:first.id,text:'请用图复核第七题。',requestId:randomUUID()});
  const failed=await wait(paused.runId);
  if(modelError)throw modelError;
  assert.equal(failed.status,'error');
  const callsBeforeRestart=wire.length;
  const firstBoard=app.store.getBoard(first.id);
  assert.equal(firstBoard.pages[0].blocks.filter(b=>b.widget).length,1);
  await app.close();
  app=await createApp(config);base=await app.listen();
  queue.push(card,publish,{text:'核对已恢复。'});
  const {runId:retryId}=await api('/api/runs/'+paused.runId+'/retry',{});
  const retry=await wait(retryId);if(modelError)throw modelError;
  assert.equal(retry.status,'complete',retry.error);
  assert.equal(queue.length,0);
  assert.equal(wire.length,callsBeforeRestart,'重启后复用原任务结果');
  assert.deepEqual(app.store.getBoard(first.id),firstBoard,'已上板的草稿重试不会改动原板书');
});
