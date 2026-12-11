import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {agreementSkeleton} from '../server/agreement-files.mjs';
import {wireFixture} from './fixtures/tutor-wire.mjs';
import {dispatchOrigin} from './fixtures/browser-dispatch.mjs';

for(const inProcess of [true,false]) test(
  (inProcess?'进程内原生 DS Bot':'HTTP 原生 DS Bot')+' 保留个人记忆、群和定向转告', {timeout:60000}, async t => {
  const f=await wireFixture({inProcess});
  const {api,fetchApp,directory:dir,dataDir}=f;
  t.after(async()=>{
    try{await f.close();}
    finally{await rm(dir,{recursive:true,force:true});}
  });
  const start=()=>f.start({checkTokens:200000,
    snapshotService:{capture:async (draft,{id})=>({id,pageId:draft.pageId,board:draft.board})}});
  const wire=f.calls, steps=f.queue;
  const oldReviewNotes=['私聊旧审校夹具标记','群聊旧审校夹具标记'];
  const origin=()=>f.base??dispatchOrigin;
  const call=(tool,input)=>({tool,input});
  const say=text=>({text});
  async function turn(teacherId,text,replies,extra={}) {
    const startIndex=wire.length;
    steps.push(...replies);
    const {runId}=await api('/api/messages',{teacherId,text,requestId:randomUUID(),...extra});
    for(let i=0;i<500;i++) {
      const run=await api('/api/runs/'+runId);
      if(['complete','error','interrupted','cancelled'].includes(run.status)){
        assert.equal(run.status,'complete',run.error);
        assert.ok((run.evidence??[]).every(event=>event.status!=='lesson_review'));
        const requests=wire.slice(startIndex);
        assert.equal(requests.length,replies.length,text+' 的模型步骤与预期不同');
        const received=JSON.stringify(requests);
        assert.ok(oldReviewNotes.every(note=>!received.includes(note)));
        replies.forEach((reply,i)=>{
          if(reply.tool)assert.ok(requests[i].tools.some(tool=>tool.name===reply.tool),'工具未提供给当前身份：'+reply.tool);
        });
        return requests;
      }
      await delay(25);
    }
    assert.fail('课堂未完成：'+text);
  }
  // Preload the same pinned native writer through a linked dependency path.
  const memoryModule = new URL('../.runtime/node_modules/ds-bot/src/host/memory.js',import.meta.url);
  const linkedWriter = join(dir,'linked-memory.js');
  await symlink(fileURLToPath(memoryModule),linkedWriter);
  const {importTeacherMemoryHost} = await import('../server/runtime/ds-bot-host.mjs');
  await importTeacherMemoryHost(pathToFileURL(linkedWriter));
  await start();
  const {course,teacher}=await api('/api/courses',{name:'概率统计',teacherName:'概率推导老师'});
  await f.app.store.addMessage(teacher.id,{role:'system',source:{kind:'lesson-review'},text:oldReviewNotes[0]});
  const privateFact='我的转专业备选项目代号是朱槿。';
  const advisorFact='我的个人画册暂定名叫银叶树。';
  const personalRule='我的转专业作品集叫青竹。';
  const boardFact='窗边的向日葵是只在这间课堂板上留的项目名。';
  const courseRule='概率课的练习按靛青色小册子编排。';
  const progress='第七题已独立订正逆变换雅可比，行列式绝对值为二分之一。';
  const globalRule='以后所有课程用空心菱形标记我应先尝试的步骤。';
  const note='下次会计课请带现金流量表第三页。';
  await api('/api/preferences',{scope:'course',courseId:course.id,markdown:courseRule});
  await turn('advisor',advisorFact+'这件事先只和你谈。',[say('我们可以在这里接着讨论。')]);
  const temporary='这次先用紫色画圈，别记住这次的颜色。';
  await turn(teacher.id,temporary,[say('这次先用紫色。')]);
  assert.deepEqual((await api('/api/courses/'+course.id+'/memory/files')).files,[]);
  await turn(teacher.id,privateFact+'先留在我们这次谈话里。'+personalRule,[say('需要我长期记住“'+personalRule+'”吗？')]);
  const privateLine=(await api('/api/teachers/'+teacher.id)).messages.find(m=>m.text?.endsWith(personalRule));
  const originalSource='student:'+privateLine.id;
  const approval='是的。';
  const confirmed=await turn(teacher.id,approval,[
    call('read_own_chat',{query:'转专业作品集叫青竹'}),
    call('remember',{text:personalRule,topic:'作品集'}),
    say('我已保存作品集的名称。')]);
  const historyReceipt=confirmed[1].messages.flatMap(message=>message.content).findLast(block=>block.type==='tool_result');
  const historyText=historyReceipt.content[0].text;
  assert.ok(historyText.includes(originalSource));
  const nativeAnchor=/\[#(\d+) · [^\]]+\] User: 我的转专业备选项目/.exec(historyText)?.[1];
  assert.ok(nativeAnchor,'原答另有上游历史锚点');
  const memoryReceipt=confirmed.at(-1).messages.flatMap(message=>message.content).findLast(block=>block.type==='tool_result');
  assert.match(JSON.stringify(memoryReceipt),/recall finds it now/);
  const unrelated=await turn(teacher.id,'请长期记住：我的复习时间是每周三。',[
    call('remember',{text:'每周三复习。'}),say('已经记录复习时间。')]);
  const unrelatedReceipt=unrelated.at(-1).messages.flatMap(message=>message.content).findLast(block=>block.type==='tool_result');
  assert.match(JSON.stringify(unrelatedReceipt),/recall finds it now/);
  const repeatApproval='请长期记住我的转专业作品集名称。';
  await turn(teacher.id,repeatApproval,[call('remember',{text:personalRule,topic:'作品集'}),say('作品集名称已经保存。')]);
  const storedApproval=(await api('/api/teachers/'+teacher.id)).messages.find(m=>m.text===approval);
  async function courseFile(name) {
    const response=await fetchApp('/files/courses/'+course.id+'/'+name);
    assert.ok(response.ok);
    return response.text();
  }
  assert.ok(!(await courseFile('LEARNING.md')).includes(privateFact),'单老师课程文档不应抄入私聊节选');
  await turn(teacher.id,'第七题我现在算出来了：u=2x，v=y，逆变换的行列式是 1/2。',[
    call('record_learning',{summary:progress}),say('下次可以从换元后的支持域接着讲。')]);
  assert.ok((await courseFile('LEARNING.md')).includes(progress));
  assert.ok(!(await courseFile('AGENTS.md')).includes(personalRule));
  const {board}=await api('/api/teachers/'+teacher.id);
  board.pages[0].blocks.push({id:'private-note',type:'markdown',markdown:boardFact});
  await api('/api/boards/'+teacher.id,{board,expectedVersion:board.version});
  const consultation=await turn('advisor','请概率推导老师只核对第七题的订正。',[
    call('consult_teacher',{courseId:course.id,teacherId:teacher.id,question:'请核对第七题那一步的订正。'}),
    say('逆变换的绝对值是二分之一。'),say('已核对第七题。')]);
  const consulted=JSON.stringify(consultation[1]);
  assert.ok(consulted.includes(progress) && consulted.includes(courseRule),'同事交接应能读课程记录和约定');
  for (const privateText of [privateFact,personalRule,advisorFact,boardFact]) {
    assert.ok(!consulted.includes(privateText),'班主任征询课程老师时，只传本次委托及课程事实');
  }
  const privateTools=['remember','recall','forget','read_own_chat'];
  const writes=['record_learning','write_global_agreement','write_course_agreement','update_preferences','update_plan','course_material_index','course_groups','forward_student_request'];
  for(const tool of consultation[1].tools){
    assert.ok(!tool.name.startsWith('board_')&&!privateTools.includes(tool.name)&&!writes.includes(tool.name),'受托老师不应收到此工具：'+tool.name);
  }
  const {teacher:second}=await api('/api/courses/'+course.id+'/teachers',{name:'教材老师'});
  const {group}=await api('/api/courses/'+course.id+'/groups',{name:'概率讨论',teacherIds:[teacher.id,second.id]});
  await f.app.store.addMessage(group.id,{role:'system',source:{kind:'lesson-review'},text:oldReviewNotes[1]});
  const away=await turn(second.id,'上回第七题我订正到了哪一步？',[say('逆变换的行列式已经订正。')]);
  const room=await turn(group.id,'请教材老师接着第七题讲。',[say('从新的支持域开始。')],{contextReferences:[{type:'teacher',id:second.id}]});
  for(const request of [...away,...room]){
    const context=JSON.stringify(request);
    assert.ok(context.includes(progress),'同科可接续已保存的订正');
    assert.ok(!context.includes(privateFact) && !context.includes(personalRule),'其他老师或群收到了原老师的私聊');
  }
  const task='独立核对 u=2x、v=y 的逆变换行列式。';
  const beforeHelper=await api('/api/state');
  const assisted=await turn(teacher.id,'请找助手独立验算第七题的系数。',[
    call('delegate_task',{task}),say('逆变换的对角元为 1/2 和 1，行列式为 1/2。'),
    say('验算结果和你的订正相同。')]);
  const helperContext=JSON.stringify(assisted[1]);
  assert.ok(helperContext.includes(task));
  assert.ok(!helperContext.includes(privateFact) && !helperContext.includes(personalRule));
  assert.deepEqual((await api('/api/state')).teachers.map(t=>t.id),beforeHelper.teachers.map(t=>t.id));
  const globalTurn=await turn(teacher.id,globalRule,[
    call('forward_student_request',{kind:'global_agreement',quote:globalRule}),
    call('read_agreement',{}),
    call('write_global_agreement',{markdown:agreementSkeleton('global',null,globalRule),sourceQuote:globalRule}),
    say('已更新全局学习约定。'),say('班主任已更新，全科都会沿用。')]);
  for (const receiverRequest of globalTurn.slice(1,-1)) {
    const context=JSON.stringify(receiverRequest);
    for(const forbidden of [privateFact,personalRule,advisorFact,boardFact,progress,courseRule]){
      assert.ok(!context.includes(forbidden),'班主任代办全科约定时，只收当前委托和全局约定');
    }
    for(const {name} of receiverRequest.tools) assert.ok(!privateTools.includes(name),'受托班主任不能查私聊：'+name);
  }
  let state=await api('/api/state');
  assert.equal(state.agreement.split(globalRule).length-1,1);
  const {teacher:finance}=await api('/api/courses',{name:'财务会计',teacherName:'班主任'});
  const planId='probability-due';
  await api('/api/plan',{items:[
    {id:planId,title:'交第七题订正',courseId:course.id,dueDate:'2026-12-08'},
    {id:'eighth',title:'交第八题订正',courseId:course.id,dueDate:'2026-12-09'},
  ]});
  const broadRequest='请班主任把订正延后。', clarification='延后第七题还是第八题的订正？';
  const clarified=await turn(teacher.id,broadRequest,[
    call('forward_student_request',{kind:'plan',quote:broadRequest}),
    say(clarification),say(clarification)]);
  assert.ok(JSON.stringify(clarified.at(-1).messages.at(-1)).includes(clarification),'班主任的具体追问应回到原课堂');
  const deadline='请班主任把第七题订正的截止日改为 2026-12-12。';
  const scheduled=await turn(teacher.id,deadline,[
    call('forward_student_request',{kind:'plan',quote:deadline}),
    call('update_plan',{items:[{id:planId,dueDate:'2026-12-12'}]}),
    say('第七题的原待办已改期。'),say('已改到十二日。')]);
  const planReceipt=scheduled.at(-1).messages.flatMap(message=>message.content).findLast(block=>block.type==='tool_result');
  assert.match(planReceipt.content[0].text,/"updated":true,"resource":"study-plan"/);
  const directed=call('forward_student_request',{kind:'message',courseName:'财务会计',recipient:'班主任',quote:note});
  await turn(teacher.id,'只转告财务会计老师这句话：'+note,[directed,directed,say('已送达财务会计老师。')]);
  const stateBefore=await api('/api/state');
  await f.stop(); await start();
  state=await api('/api/state');
  assert.deepEqual(state.teachers.map(t=>t.id),stateBefore.teachers.map(t=>t.id));
  assert.deepEqual(state.groups.map(g=>g.id),[group.id]);
  assert.deepEqual(state.plan.items.filter(i=>i.id===planId).map(i=>[i.title,i.dueDate]),[['交第七题订正','2026-12-12']]);
  const next=await turn(finance.id,'今天的会计课从哪里开始？',[say('一起看现金流量表。')]);
  const financeContext=JSON.stringify(next[0]);
  for(const expected of [note,globalRule]) assert.ok(financeContext.includes(expected));
  for(const forbidden of [privateFact,personalRule,progress]) assert.ok(!financeContext.includes(forbidden));
  const recipient=await api('/api/teachers/'+finance.id);
  assert.equal(recipient.messages.filter(m=>m.source?.kind==='teacher-note'&&m.text===note).length,1);
  assert.ok(!(await api('/api/teachers/advisor')).messages.some(m=>m.source?.kind==='teacher-note'&&m.text===note),'同名收件人以学生指定的课程为准');
  const requester=await api('/api/teachers/'+teacher.id);
  assert.ok(requester.messages.some(m=>m.text?.includes(privateFact)));
  const originalTeacher=await turn(teacher.id,'我的作品集叫什么？',[call('recall',{topic:'作品集'}),say('青竹。')]);
  assert.ok(JSON.stringify(originalTeacher.at(-1)).includes(personalRule));
  const originalAdvisor=await turn('advisor','回到我们两人聊的画册。',[say('可以继续商量画册的名字。')]);
  assert.ok(JSON.stringify(originalAdvisor[0]).includes(advisorFact));
  const {files}=await api('/api/courses/'+course.id+'/memory/files');
  assert.deepEqual(files.map(f=>[f.scope,f.name]),[[teacher.id,'MEMORY.md'],[teacher.id,'作品集.md']]);
  const topicFile=files[1];
  const memoryBody=async()=> (await (await fetchApp(topicFile.url)).text());
  assert.equal((await memoryBody()).split(personalRule).length-1,1);
  assert.ok(!(await memoryBody()).includes(temporary));
  const sourcePath=anchor=>{
    const url=new URL(topicFile.url,origin());
    url.pathname=url.pathname.replace(/\/file$/,'/source');
    url.searchParams.set('source',anchor);
    return url.pathname+url.search;
  };
  const approvalSource='student-message:'+teacher.id+':'+storedApproval.id;
  assert.deepEqual(await api(sourcePath(approvalSource)),{teacherId:teacher.id,messageId:storedApproval.id});
  assert.equal((await fetchApp(sourcePath(approvalSource).replace(encodeURIComponent(teacher.id),encodeURIComponent(second.id)))).status,404);
  const fixed='我的转专业作品集叫白露。';
  const correction='请更正作品集名称：'+fixed;
  await turn(teacher.id,correction,[
    call('remember',{replace:personalRule,topic:'作品集',text:fixed}),say('作品集名称已订正。')]);
  assert.ok((await memoryBody()).includes(fixed));
  assert.ok(!(await memoryBody()).includes(personalRule));
  const correctedMessage=(await api('/api/teachers/'+teacher.id)).messages.find(m=>m.text===correction);
  assert.deepEqual(await api(sourcePath('student-message:'+teacher.id+':'+correctedMessage.id)),{teacherId:teacher.id,messageId:correctedMessage.id});
  await turn(teacher.id,'请删除我的作品集名称的记忆。',[
    call('forget',{entry:fixed,topic:'作品集'}),say('已删除这条记忆。')]);
  assert.equal((await fetchApp(topicFile.url)).status,404);
  assert.ok(!(await courseFile('LEARNING.md')).includes(privateFact));
  assert.ok((await readFile(join(dataDir,'AGENTS.md'),'utf8')).includes(globalRule));
  for(const [index,id] of [teacher.id,group.id].entries())
    assert.ok(f.app.store.getMessages(id).some(message=>message.text===oldReviewNotes[index]));
  assert.equal(steps.length,0);
});
