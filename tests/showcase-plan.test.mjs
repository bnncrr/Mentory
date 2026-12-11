import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createApp} from '../server/app.mjs';
import {lessons} from '../docs/examples/showcase/lessons.mjs';
import {extendShowcasePlan} from '../scripts/extend-showcase-plan.mjs';

test('四科展示可以一次补入月份和寒假条目，拒绝普通空间，重跑保留学生删改',async t=>{
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'mindalong-semester-'));
  let app=await createApp({port:0,dataDir,mock:true});
  t.after(async()=>{await app.close();await fs.rm(dataDir,{recursive:true,force:true});});
  let base=await app.listen();
  const report={anchor:'2026-11-18',courses:[]};
  for(const {key,name} of lessons) {
    const {course,teacher}=await app.store.createCourse({name});
    report.courses.push({key,name,courseId:course.id,teacherId:teacher.id});
  }
  await fs.writeFile(path.join(dataDir,'showcase.json'),JSON.stringify(report));
  await app.store.updatePlan({items:[{id:'own',title:'原来的学生安排'}]});
  await assert.rejects(extendShowcasePlan(base,dataDir),/与指定展示工作区不符/);
  await app.store.addMessage('advisor',{role:'user',text:'演示四个课程',source:{kind:'showcase-student'}});
  await assert.rejects(extendShowcasePlan(base,dataDir),/原课程题面不符/);
  for(const {courseId} of report.courses)await app.store.uploadMaterial({courseId,name:'课堂题面.md',description:'示范课堂自编题面',data:Buffer.from('示范题目').toString('base64')});
  assert.deepEqual(await extendShowcasePlan(base,dataDir),{added:6});
  assert.deepEqual(app.store.getModelPlan().items.map(item=>item.id),['own']);
  const blocked=await fetch(base+'/api/messages',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({teacherId:'advisor',text:'请读取我的展示安排。'})});
  assert.equal(blocked.status,409);
  assert.equal((await blocked.json()).code,'SHOWCASE_VIEW_ONLY');
  const plan=app.store.getPlan(),exam=plan.items.find(t=>t.id==='showcase-finals');
  assert.match(exam.dateLabel,/示范.*2027 年 1 月/);assert(!exam.scheduledDate&&!exam.dueDate);
  assert.equal(plan.items.filter(t=>t.courseId&&t.parentId).length,4);
  await app.store.updatePlanTask({action:'edit',task:{id:'showcase-winter',title:'按自己的打算过寒假'}});
  await app.store.updatePlanTask({action:'remove',task:{id:exam.id}});
  const expected=app.store.getPlan();
  await app.close();app=await createApp({port:0,dataDir,mock:true});base=await app.listen();
  assert.deepEqual(await extendShowcasePlan(base,dataDir),{added:0});
  assert.deepEqual(app.store.getPlan(),expected);
});
