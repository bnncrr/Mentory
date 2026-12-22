import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {projectLearningRecordMessages,resolveContextReferences,selectedLearningRecords} from '../server/conversation-context.mjs';
import {createStore} from '../server/store.mjs';
import {teachingTools} from '../server/teaching-tools.mjs';

test('当前原答只加入最后一个匹配的学生消息，不改写 DSH 已保存的上下文',()=>{
  const context={source:{kind:'runtime-context',form:'snapshot'},
    content:[{type:'text',text:'保留课程摘要和工作目录'}]};
  const first={source:{kind:'user',rpcId:'admitted'},content:[{type:'text',text:'较早的学生发言'}]};
  const current={source:{kind:'user',rpcId:'admitted'},content:[{type:'text',text:'保留当前学生发言'}]};
  const input=[context,first,current];
  const snapshot=structuredClone(input);
  assert.equal(projectLearningRecordMessages(input),input);
  assert.equal(projectLearningRecordMessages(input,{messageId:'outside',records:[{studentAttempt:'不相关原答'}]}),input);
  const share=projectLearningRecordMessages(input,{messageId:'admitted',records:[{studentAttempt:'本轮原答'}]});
  assert.equal(share[0],context);
  assert.equal(share[1],first);
  assert.ok(share[2].content[1].text.includes('本轮原答'));
  assert.deepEqual(input,snapshot);
});

test('published exercise receipts constrain completion and verify a shared variant across restart',async t=>{
  const dataDir=await fs.mkdtemp('/tmp/mentory-exercise-history-');
  t.after(()=>fs.rm(dataDir,{recursive:true,force:true}));
  let store=await createStore({dataDir}).init();
  const {course,teacher}=await store.createCourse({name:'份量练习'});
  const second=await store.addCourseTeacher(course.id,{name:'换一题的老师'});
  const foreign=await store.createCourse({name:'另一门课'});
  async function turn(teacher,text,options={}) {
    const id=randomUUID(),messageId=randomUUID(),replyId=randomUUID();
    const run={id,teacherId:teacher.id,userMessageId:messageId,assistantMessageId:replyId,requestId:id,status:'running'};
    await store.saveTurnWithMessage(run,{id:messageId,role:'user',runId:id,text,...options});
    const tools=teachingTools({store,teacher,course:store.getCourse(teacher.courseId),run});
    const execute=(name,input)=>tools.find(tool=>tool.name===name).execute(input);
    return {run,execute,async finish(text) {
      await store.settlePrivateTurn(run,{id:replyId,role:'assistant',status:'complete',text,runId:id},
        {status:'complete'},new AbortController().signal);
    }};
  }
  const question='把 20 瓶按 4 箱平均分配，每箱多少瓶？';
  const begin=await turn(teacher,'请先写题目，我自己试一试。');
  const original=await begin.execute('board_problem',{statement:question});
  await begin.finish('先读题，再写你想到的式子。');
  const first=await turn(teacher,'我先想到每箱一样多。');
  await first.finish('你的起点已经保留。');
  // A prompt label cannot reclassify an intervening reply as the opening.
  const hint=await turn(teacher,'给我一条提示。');
  const hintSource='先把总量作为被除数。';
  await hint.finish(hintSource);
  // Start a different question for the known-hint grade with no unclassified replies.
  const next=await turn(teacher,'请给一题新的，先等我算。');
  const known=await next.execute('board_problem',{statement:'把 21 份样本均分给 3 组，每组几份？'});
  await next.finish('请写出你的求法。');
  const guided=await turn(teacher,'我需要一个提示。');
  await guided.finish(hintSource);
  const answer='我算 21 ÷ 3 = 7。';
  const answered=await turn(teacher,answer);
  const provisional=await answered.execute('record_learning',{attempt:answer,summary:answer});
  assert.equal(Object.hasOwn(provisional,'evidenceLevel'),false);
  const feedback='七份是正确的。';
  await answered.finish(feedback);
  const record=store.getLearningRecords(course.id).find(record=>record.id===provisional.id);
  assert.equal(record.exercise.prompt.blockId,known.statementBlockId);
  const source=record.exercise.priorPublications.find(item=>item.messageId===guided.run.assistantMessageId);
  assert.equal(source.text,hintSource);
  assert.equal(record.exercise.reply.messageId,answered.run.assistantMessageId);
  assert.ok(record.exercise.prompt.order < source.order);
  assert.ok(source.order < record.exercise.order);
  assert.equal((await answered.execute('record_learning',{attempt:answer})).id,record.id);
  assert.doesNotMatch(JSON.stringify(store.getTeachingRecords(course.id,second.id)),/21 ÷ 3/);

  const ref={type:'learning-record',id:record.id,courseId:course.id,revision:record.revision};
  const advisor=store.getTeacher('advisor');
  const group=await store.createGroup(course.id,{name:'小组课',teacherIds:[teacher.id,second.id]});
  for(const contact of [foreign.teacher,advisor]){
    assert.throws(()=>resolveContextReferences(store,contact,[ref]),{status:400,code:'LEARNING_RECORD_SCOPE'});
    assert.deepEqual(selectedLearningRecords(store,contact,[ref]),[]);
  }
  const groupShared=resolveContextReferences(store,group,[ref]);
  assert.equal(selectedLearningRecords(store,group,groupShared)[0].studentAttempt,answer);
  assert.throws(()=>resolveContextReferences(store,second,[{...ref,revision:'stale'}]),{status:409});
  const origin={recordId:record.id,courseId:course.id,revision:record.revision};
  const refused=await turn(second,'请给一道题。');
  await assert.rejects(refused.execute('board_problem',{statement:'未经授予的变式',sourceRecordId:origin.recordId}),{code:'EXERCISE_REFERENCE_REQUIRED'});
  await refused.finish('请先引用你要讨论的原答。');
  const selected=resolveContextReferences(store,second,[ref]);
  assert.equal(selectedLearningRecords(store,second,selected)[0].studentAttempt,answer);
  const variation=await turn(second,'把这个条件改一下，给我一题新练习。',{contextReferences:selected});
  const variantQuestion='把 24 份样本均分给 3 组，每组几份？';
  const variant=await variation.execute('board_problem',{statement:variantQuestion,sourceRecordId:origin.recordId});
  await variation.finish('条件已经改变，你先独立做。');
  const variantAnswer='我算 24 ÷ 3 = 8。';
  const solved=await turn(second,variantAnswer);
  const independent=await solved.execute('record_learning',{attempt:variantAnswer,summary:'独立完成'});
  assert.equal(Object.hasOwn(independent,'evidenceLevel'),false);
  assert.deepEqual(independent.exercise.variantOf,origin);
  await solved.finish('八份正确。');
  const latest=store.getLearningRecords(course.id).find(record=>record.id===independent.id);
  assert.equal(latest.exercise.prompt.blockId,variant.statementBlockId);
  assert.notEqual(latest.exercise.id,record.exercise.id);
  const selection={type:'plan-basis',id:latest.id,courseId:course.id,revision:latest.revision};
  assert.throws(()=>resolveContextReferences(store,second,[selection]),{status:403});
  assert.throws(()=>resolveContextReferences(store,advisor,[{...selection,revision:'stale'}]),{status:409});
  const selectedBasis=resolveContextReferences(store,advisor,[selection]);
  assert.deepEqual(selectedLearningRecords(store,advisor,selectedBasis),[]);
  const planning=await store.addMessage('advisor',{role:'user',text:'把这条记录用作复习安排依据。',contextReferences:selectedBasis});
  const tools=teachingTools({store,teacher:advisor,run:{id:'selected-basis',userMessageId:planning.id}});
  const update=tools.find(tool=>tool.name==='update_plan');
  assert.doesNotMatch(JSON.stringify(update.parameters),/recordId|revision|learningBasis/);
  const plan=await update.execute({items:[
    {id:'followup',courseId:course.id,title:'复习平均分配',scheduledDate:'2026-12-10'},
    {id:'elsewhere',courseId:foreign.course.id,title:'另外一门课的安排'},
  ]});
  assert.equal(plan.items.find(item=>item.id==='elsewhere').learningBasis,undefined);
  const savedRaw=store.getSnapshot().learningRecords[course.id].find(item=>item.id===latest.id);
  assert.ok(!Object.hasOwn(savedRaw,'studentAttempt') && !Object.hasOwn(savedRaw,'pendingPublication'));
  assert.ok(savedRaw.exercise.promptId && !Object.hasOwn(savedRaw.exercise,'priorPublications'));
  assert.ok(store.getSnapshot().exercises[savedRaw.exercise.id].publications.every(event=>!event.messageId));
  assert.equal(plan.items.find(item=>item.id==='followup').learningBasis.recordId,latest.id);
  store=await createStore({dataDir}).init();
  assert.equal(store.getLearningRecords(course.id).find(record=>record.id===latest.id).revision,latest.revision);
  assert.equal(store.getPlan().items.find(item=>item.id==='followup').learningBasis.recordId,latest.id);

  const about=await turn(teacher,'我圈的这一步为什么这样？');
  const circle=await about.execute('record_learning',{attempt:'我圈的这一步为什么这样？',summary:'只问了一步'});
  assert.equal(Object.hasOwn(circle,'evidenceLevel'),false);
  await about.finish('这个地方可以再讨论。');
  const knownSolution=await turn(teacher,'直接展示解法。');
  await knownSolution.execute('board_solve',{statement:question,work:'20 ÷ 4 = 5。'});
  await knownSolution.finish('答案为每箱五瓶。');
  const reading=await turn(teacher,'我复述 20 ÷ 4 = 5。');
  const copied=await reading.execute('record_learning',{attempt:'20 ÷ 4 = 5。',summary:'看过解析'});
  assert.equal(Object.hasOwn(copied,'evidenceLevel'),false);
  const earlierBoard=copied.exercise.priorPublications.find(item=>item.blockId);
  assert.ok(earlierBoard);
  assert.notEqual(copied.exercise.prompt.blockId,earlierBoard.blockId);
  assert.ok(copied.exercise.prompt.blockId!==original.statementBlockId || earlierBoard.order<copied.exercise.order);
  await reading.finish('解析回放，每箱五瓶。');
  assert.equal(store.getLearningRecords(course.id).find(item=>item.id===copied.id).exercise.reply.messageId,reading.run.assistantMessageId);

  const {Readable}=await import('node:stream');
  const {createApp}=await import('../server/app.mjs');
  const app=await createApp({dataDir,port:0,mock:true});
  try{
    const before=app.store.getSnapshot();
    for(const contact of [foreign.teacher,advisor]){
      const body={teacherId:contact.id,text:'请讨论选中的学习记录。',contextReferences:[ref]};
      const request=Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),{
        url:'/api/messages',method:'POST',headers:{
          host:'127.0.0.1','content-type':'application/json','x-mentory-workspace':app.store.getWorkspace().id,
        },
      });
      const rejected=await new Promise(resolve=>{
        let status;
        app.server.emit('request',request,{
          setHeader(){},writeHead(code){status=code;},
          end(body){resolve({status,result:JSON.parse(body)});},
        });
      });
      assert.equal(rejected.status,400);
      assert.equal(rejected.result.code,'LEARNING_RECORD_SCOPE');
      assert.equal(rejected.result.runId,undefined);
    }
    const after=app.store.getSnapshot();
    assert.deepEqual(after.runs,before.runs);
    assert.deepEqual(after.messages,before.messages);
    assert.deepEqual(after.learningRecords,before.learningRecords);
  }finally{await app.close();}
});
