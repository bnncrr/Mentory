import test from 'node:test';
import assert from 'node:assert/strict';
import { teachingTools } from '../server/teaching-tools.mjs';
import { revisePlan, reviseTask, activityByDay, planMarkdown } from '../server/planning.mjs';
import { planCalendarHtml } from '../public/plan-calendar.js';
import { learningRevision } from '../server/learning.mjs';

function planStore(draft){
  return {getPlan:()=>structuredClone(draft.plan),updatePlan:(patch,options)=>{
    const previous=draft.plan;
    const plan=revisePlan(draft,patch,options);
    const receipt=options.operationId && draft.operations?.['plan:'+options.operationId];
    const changed=receipt?.changed ?? plan!==previous;
    if (receipt) receipt.changed=changed;
    return {plan,changed,changedItemIds:[]};
  }};
}

test('plan basis accepts only the current published same-course record and survives a manual reschedule',()=>{
  const course={id:'measure',name:'测量',teacherId:'teacher-a'}, other={id:'other',name:'其他课',teacherId:'teacher-b'};
  const record={id:'exercise-result',teacherId:course.teacherId,messageId:'student-answer',originRunId:'run',summary:'已写出解题步骤'};
  const run={id:record.originRunId,teacherId:course.teacherId,userMessageId:record.messageId,assistantMessageId:'reply',status:'running'};
  const draft={courses:[course,other],plan:{items:[]},learningRecords:{[course.id]:[record]},
    runs:{[run.id]:run},
    messages:{[course.teacherId]:[{id:record.messageId,role:'user',text:'我的作答'}]}};
  const basis={courseId:course.id,recordId:record.id,revision:learningRevision(record)};
  const task={id:'review-date',title:'复习这道练习',courseId:course.id,scheduledDate:'2026-12-01',learningBasis:basis};
  assert.throws(()=>revisePlan(draft,{items:[{...task,courseId:other.id}]}),{status:400});
  assert.throws(()=>revisePlan(draft,{items:[{...task,learningBasis:{...basis,revision:'invalid'}}]}),{status:409});
  assert.throws(()=>revisePlan(draft,{items:[task]}),{status:409});
  run.status='complete';
  draft.messages[course.teacherId].push({id:run.assistantMessageId,role:'assistant',status:'complete',runId:run.id,text:'确实已写出步骤。'});
  const saved=revisePlan(draft,{items:[task]},{mergeItems:true,operationId:'create'});
  assert.deepEqual(saved.items[0].learningBasis,basis);
  assert.match(planMarkdown(saved,draft.courses),/查看安排依据.*#records\/measure\/exercise-result/);
  record.summary='修订后的记录';
  const edit=reviseTask(draft,{action:'edit',task:{id:task.id,title:task.title,scheduledDate:'2026-12-04'},operationId:'reschedule'});
  assert.equal(edit.items[0].id,task.id);
  assert.equal(edit.items[0].scheduledDate,'2026-12-04');
  assert.deepEqual(edit.items[0].learningBasis,basis);
  assert.equal(reviseTask(draft,{action:'edit',task:{id:task.id,title:task.title,scheduledDate:'2026-12-04'},operationId:'reschedule'}).items.length,1);
  assert.throws(()=>reviseTask(draft,{action:'edit',task:{id:task.id,title:task.title,courseId:other.id}}),{status:400});
  assert.equal(reviseTask(draft,{action:'edit',task:{id:task.id,title:task.title,courseId:other.id,learningBasis:null}}).items[0].learningBasis,undefined);
});

test('截止日、时长、课程与时间原话在嵌套、勾选与变更后仍可接续',()=>{
  const courses=[{id:'math',name:'数学'}];
  const draft={plan:{items:[]},courses};
  const {items:[parent,review]}=revisePlan(draft,{items:[
    {id:'math-review',title:'复习函数',dueDate:'2026-11-20',courseId:'math',duration:45},
    {id:'notebook-review',title:'整理本周笔记',dateLabel:'复盘时'},
    {id:'course-goal',title:'先从作业一开始'},
  ]});
  assert.equal(parent.dueDate,'2026-11-20');
  assert.equal(parent.courseId,'math');
  assert.equal(parent.duration,45);
  assert.equal(review.dateLabel,'复盘时');
  reviseTask(draft,{action:'add',task:{title:'试画函数图',parentId:parent.id}});
  const child=draft.plan.items.at(-1);
  assert.match(planMarkdown(draft.plan,courses),/ {2}- \[ \] 试画函数图/);
  const version=draft.plan.updatedAt;
  reviseTask(draft,{action:'toggle',task:{id:child.id,done:true}});
  assert.throws(()=>reviseTask(draft,{action:'edit',task:{id:child.id,title:'冲突'},expectedUpdatedAt:version}),{status:409});
  assert.throws(()=>reviseTask(draft,{action:'edit',task:{id:parent.id,title:parent.title,parentId:child.id}}),/循环/);
  revisePlan(draft,{items:[{id:parent.id,title:'复习反函数'}]},{mergeItems:true});
  assert.equal(draft.plan.items.length,4);
  assert.equal(draft.plan.items[0].dueDate,'2026-11-20');
  assert.equal(draft.plan.items.find(t=>t.id===child.id).done,true);
  reviseTask(draft,{action:'edit',task:{id:parent.id,title:'晚一点再复习',dueDate:'',courseId:''}});
  assert.equal(draft.plan.items[0].dueDate,'');
  assert.equal(draft.plan.items[0].courseId,'');
  assert.equal(draft.plan.items[0].courseLabel,'');
  reviseTask(draft,{action:'remove',task:{id:parent.id}});
  assert.equal(draft.plan.items.find(t=>t.id===child.id).parentId,'');
  const before=draft.plan.items.map(t=>t.id);
  revisePlan(draft,{items:[{id:'course-goal',title:'**学期方向**'}]},{mergeItems:true});
  assert.deepEqual(draft.plan.items.map(t=>t.id),before);
  assert.match(planMarkdown(draft.plan,courses),/学期方向/);
});
test('学习足迹按有实际回复的原消息计数，重试和多位群成员不重复',()=>{
  const date=new Date(2026,10,18,13).toISOString();
  const after=new Date(2026,10,19,13).toISOString();
  const user=(id,source)=>({id,role:'user',createdAt:date,source});
  const reply=(id,runId)=>({id,runId,role:'assistant',status:'complete',text:'完成讨论',createdAt:after});
  const runs=Object.fromEntries([
    ['r1','advisor','q1','reply1'],['retry','advisor','q1','reply2'],
    ['g1','group','g-question','unused'],['broken','advisor','q2','no-reply'],
    ['demo','advisor','q3','demo-reply'],
  ].map(([id,teacherId,userMessageId,assistantMessageId])=>[id,{id,teacherId,userMessageId,assistantMessageId,status:'complete'}]));
  const messages={
    advisor:[user('q1'),user('q2'),user('q3',{kind:'showcase-student'}),reply('reply1','r1'),reply('reply2','retry'),reply('demo-reply','demo')],
    group:[{...user('g-question'),attachments:[{},{}]},reply('g-reply-1','g1'),reply('g-reply-2','g1')],
  };
  assert.deepEqual(activityByDay({runs,messages,groups:[{id:'group'}]}),{'2026-11-18':{advisor:1,group:1}});
});

test('完整安排、局部动作和重试共用版本，旧请求不会覆盖人工改动',()=>{
  const draft={plan:{items:[]},courses:[]};
  const plan=revisePlan(draft,{items:[{id:'p',title:'主项'},{id:'c',title:'子项',parentId:'p'}]});
  const first=revisePlan(draft,{expectedUpdatedAt:plan.updatedAt,items:[{id:'c',done:true},{id:'d',title:'新安排'}]},
    {mergeItems:true,operationId:'tool-1'});
  assert.equal(first.items.find(t=>t.id==='c').title,'子项');
  const second=revisePlan(draft,{items:[{id:'c'},{id:'d',title:'手动补充'}],removeIds:['p'],expectedUpdatedAt:first.updatedAt},
    {mergeItems:true,operationId:'whole-2'});
  assert.equal(second.items.find(t=>t.id==='c').parentId,'');
  assert.deepEqual(revisePlan(draft,{items:[{id:'d',title:'新安排'}],expectedUpdatedAt:plan.updatedAt},{operationId:'tool-1'}),second);
  assert.deepEqual(revisePlan(draft,{items:[{id:'d',title:'手动补充'}]},{mergeItems:true}),second);
  assert.throws(()=>revisePlan(draft,{items:[{id:'d',title:'冲突'}],expectedUpdatedAt:first.updatedAt},{mergeItems:true}),{status:409});
  assert.throws(()=>revisePlan(draft,{items:[{id:'c',parentId:'absent'}]},{mergeItems:true}),/不存在/);
  assert.equal(draft.plan.items.find(t=>t.id==='d').title,'手动补充');
  const removal={action:'remove',task:{id:'c'},expectedUpdatedAt:second.updatedAt,operationId:'task-3'};
  reviseTask(draft,removal);
  const final=reviseTask(draft,removal);
  assert.deepEqual(final.items.map(t=>t.title),['手动补充']);
  assert.ok(!Object.hasOwn(final,'operationId'));
});

test('班主任可读取当前安排，冲突后重读可安全调整，重放原工具动作保留学生的修改',async()=>{
  const draft={plan:{items:[]},courses:[]};
  revisePlan(draft,{items:[{id:'p',title:'读例题'}]});
  const store=planStore(draft);
  const tool=teachingTools({store,teacher:{id:'advisor'},run:{requestId:'turn'}}).find(t=>t.name==='update_plan');
  const original=await tool.execute({});
  revisePlan(draft,{items:[{id:'time',title:'晚间复习'}]},{mergeItems:true});
  await assert.rejects(tool.execute({items:[{id:'p',done:true}]}),{status:409});
  const latest=await tool.execute({});
  assert.notEqual(latest.updatedAt,original.updatedAt);
  const patch={items:[{id:'p',done:true},{title:'按理解程度调整'}]};
  await tool.execute(patch);
  revisePlan(draft,{items:[{id:'p',done:false}]},{mergeItems:true});
  const result=await tool.execute(patch);
  assert.equal(result.items[0].done,false);
  assert.equal(result.resource,'study-plan');
  assert.equal(result.url,'/#files/advisor/study-plan');
  assert.deepEqual(result.items.map(t=>t.title),['读例题','晚间复习','按理解程度调整']);
});

test('班主任可安排两次同名练习，重放只生效一次，改期按原编号写入',async()=>{
  const draft={plan:{items:[]},courses:[]};
  const store=planStore(draft);
  const teacher=teachingTools({store,teacher:{id:'advisor'},run:{requestId:'weekly-practice'}}).find(tool=>tool.name==='update_plan');
  const first=await teacher.execute({items:[{title:'口头解释本章概念',dueDate:'2026-11-23'}]});
  const next={items:[{title:'口头解释本章概念',dueDate:'2026-11-26'}]};
  const second=await teacher.execute(next);
  await teacher.execute(next);
  assert.deepEqual(draft.plan.items.map(task=>task.dueDate),['2026-11-23','2026-11-26']);
  assert.notEqual(first.items[0].id,second.items[1].id);
  await teacher.execute({items:[{id:second.items[1].id,dueDate:'2026-11-27'}]});
  assert.deepEqual(draft.plan.items.map(task=>task.dueDate),['2026-11-23','2026-11-27']);
});

test('班主任更新拒绝输错的条目字段，计划日和截止日分别同步到日历',async()=>{
  const draft={plan:{items:[]},courses:[{id:'math',name:'数学'}]};
  revisePlan(draft,{items:[{id:'p',title:'核对例题'}]});
  const store=planStore(draft);
  const tool=teachingTools({store,teacher:{id:'advisor'},run:{requestId:'plan-fields'}}).find(tool=>tool.name==='update_plan');
  const before=store.getPlan();
  await assert.rejects(tool.execute({preview:true,items:[{id:'p',done:true}]}),error=>
    error.status===400 && /preview/.test(error.message));
  await assert.rejects(tool.execute({items:[{id:'p',done:true},{title:'预习',scheduled_date:'2026-11-22'}]}),error=>
    error.status===400 && /scheduled_date/.test(error.message));
  for(const retired of [{task:'内容别名'},{deadline:'2026-11-23'}])
    await assert.rejects(tool.execute({items:[{id:'p',...retired}]}),{status:400});
  assert.deepEqual(store.getPlan(),before);
  assert.equal(draft.operations,undefined);

  const receipt=await tool.execute({items:[{id:'p',title:'复做例题',dueDate:'2026-11-23',courseId:'math',scheduledDate:'2026-11-22'}]});
  const [item]=receipt.items;
  assert.deepEqual([item.id,item.title,item.courseId,item.scheduledDate,item.dueDate],
    ['p','复做例题','math','2026-11-22','2026-11-23']);
  const calendar=planCalendarHtml({courses:draft.courses},{selected:item.scheduledDate},receipt.items,{checkbox:()=>'',title:title=>title});
  assert.match(calendar,/data-cal-preview="2026-11-22" data-edit-task="p"/);
  assert.match(calendar,/data-cal-preview="2026-11-23" data-edit-task="p"/);
});

test('计划日、截止和模糊时间独立保存，改期或清空不会改写另一种日期',()=>{
  const draft={plan:{items:[]},courses:[]};
  revisePlan(draft,{items:[{id:'a',title:'读年报',dateLabel:'寒假'}]});
  const edit=patch=>revisePlan(draft,{items:[{id:'a',...patch}]},{mergeItems:true}).items[0];
  assert.deepEqual([draft.plan.items[0].dateLabel,draft.plan.items[0].dueDate],['寒假','']);
  let row=edit({dueDate:'2027-03-01'});
  assert.equal(row.dateLabel,'寒假');
  row=edit({scheduledDate:'2027-02-02',dateLabel:''});
  assert.deepEqual([row.scheduledDate,row.dueDate,row.dateLabel],['2027-02-02','2027-03-01','']);
  row=edit({scheduledDate:'',dateLabel:'开学之后'});
  assert.deepEqual([row.scheduledDate,row.dueDate,row.dateLabel],['','2027-03-01','开学之后']);
  assert.match(planMarkdown(draft.plan,[]),/开学之后 · 截止 2027-03-01/);
  const saved=structuredClone(draft.plan);
  assert.deepEqual(revisePlan(draft,{}),saved);
  assert.throws(()=>edit({scheduledDate:'2027-02-29'}),/真实日期/);
  assert.throws(()=>edit({dateLabel:{value:'明年'}}),/用文字/);
  assert.deepEqual(draft.plan,saved);
});

test('按师生指定的顺序移动同级或整支提纲，移动、冲突和重试都保留原编号',async()=>{
  const draft={courses:[],plan:{items:[]}};
  revisePlan(draft,{items:[
    {id:'a',title:'读年报',dateLabel:'明年'},{id:'b',title:'错题',dueDate:'2026-11-19'},
    {id:'c',parentId:'a',title:'对账',scheduledDate:'2026-11-20'},{id:'d',parentId:'c',title:'核对金额'},
    {id:'e',parentId:'a',title:'选一家企业'}
  ]});
  const store=planStore(draft);
  const tool=teachingTools({store,teacher:{id:'advisor'},run:{requestId:'sorting'}}).find(t=>t.name==='update_plan');
  assert.ok(planMarkdown(draft.plan,[]).indexOf('读年报')<planMarkdown(draft.plan,[]).indexOf('错题'));
  const first=await tool.execute({move:{id:'b',beforeId:'a'}});
  assert.deepEqual(first.items.filter(t=>!t.parentId).map(t=>t.id),['b','a']);
  const operation={action:'move',task:{id:'c',parentId:'b'},operationId:'ui-move',expectedUpdatedAt:first.updatedAt};
  const result=reviseTask(draft,operation);
  assert.equal(result.items.find(t=>t.id==='c').scheduledDate,'2026-11-20');
  assert.equal(result.items.find(t=>t.id==='d').parentId,'c');
  assert.equal(reviseTask(draft,operation),result);
  assert.throws(()=>reviseTask(draft,{...operation,operationId:'other',task:{id:'b',parentId:'d'}}),{status:409});
  assert.throws(()=>reviseTask(draft,{action:'move',task:{id:'b',parentId:'d'}}),/循环/);
  assert.throws(()=>reviseTask(draft,{action:'move',task:{id:'b',beforeId:'e',parentId:''}}),/同一层/);
  assert.deepEqual(draft.plan,result);
  assert.match(planMarkdown(draft.plan,[]),/错题（截止 2026-11-19）\n  - \[ \] 对账（计划 2026-11-20）\n    - \[ \] 核对金额\n- \[ \] 读年报/);
  reviseTask(draft,{action:'remove',task:{id:'b'}});
  assert.deepEqual(draft.plan.items.filter(t=>!t.parentId).map(t=>t.id),['c','a']);
  assert.equal(draft.plan.items.find(t=>t.id==='d').parentId,'c');
});
