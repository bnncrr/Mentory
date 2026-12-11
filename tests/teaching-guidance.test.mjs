import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStore } from '../server/store.mjs';
import { teachingTools } from '../server/teaching-tools.mjs';

async function fresh(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mentory-teaching-guidance-'));
  t.after(() => fs.rm(dataDir, {recursive:true,force:true}));
  const store = createStore({dataDir});
  await store.init();
  return store;
}

async function afterStudent(store, teacherId, text, extra = {}) {
  const teacher = store.getTeacher(teacherId);
  const message = await store.addMessage(teacher.id, {role:'user',text});
  const course = teacher.courseId ? store.getCourse(teacher.courseId) : null;
  const run = {id:message.id,userMessageId:message.id,...extra};
  const tools = teachingTools({store,teacher,course,run});
  return async (name,args) => {
    const tool = tools.find(candidate => candidate.name === name);
    if (!tool) throw Error('本轮没有工具 '+name);
    return tool.execute(args);
  };
}

test('班主任从自然对话建课，首位老师只带自己的自由文字指引', async t => {
  const store = await fresh(t);
  const cue = '讲到抽象换元先给一个可写下来的例子，然后留一步让我做。';
  const advisor = await afterStudent(store,'advisor','我想学微分方程和微观。微分的老师 '+cue+'。微观先让我找题。');
  const first = await advisor('create_course',{name:'微分方程',teachingGuidance:cue});
  const second = await advisor('create_course',{name:'微观经济学'});
  assert.equal(first.teachingGuidanceSaved,true);
  assert.equal(store.getTeacher(first.teacher.id).teachingGuidance,cue);
  assert.equal(store.getTeacher(second.teacher.id).teachingGuidance,undefined);
  const existing = await advisor('create_course',{name:'微分方程',teachingGuidance:'另一种讲法'});
  assert.equal(existing.existing,true);
  assert.equal(existing.teachingGuidanceSaved,false);
  assert.equal(store.getTeacher(first.teacher.id).teachingGuidance,cue);
  const created = await advisor('create_course',{name:'财务会计',teachingGuidance:'复核我的分录后先告诉我是哪一笔有问题。'});
  assert.equal(created.teachingGuidanceSaved,true);
  const reopened = createStore({dataDir:store.dataDir});
  await reopened.init();
  assert.equal(reopened.getTeacher(first.teacher.id).teachingGuidance,cue);
  assert.equal(reopened.getTeacher(second.teacher.id).teachingGuidance,undefined);
});

test('私教直接为本课增设老师并保留个别指引，修改需原话且不串到同课其他老师', async t => {
  const store = await fresh(t);
  const {course,teacher} = await store.createCourse({name:'微分方程'});
  const other = await store.createCourse({name:'微观经济学'});
  const cue = '我能写齐通解时，只核对定义域和初值。';
  const creator = await afterStudent(store,teacher.id,'帮我再找一位只和我订正作业的老师。'+cue);
  const added = await creator('course_teachers',{action:'add',name:'订正老师',description:'订正作业',teachingGuidance:cue});
  const duplicate = await creator('course_teachers',{action:'add',name:'订正老师',description:'订正作业',teachingGuidance:cue});
  assert.equal(added.teacher.id,duplicate.teacher.id);
  assert.equal(store.getCourseTeachers(course.id).length,2);
  assert.equal(store.getTeacher(added.teacher.id).teachingGuidance,cue);
  assert.equal(store.getMessages(added.teacher.id)[0].source.fromTeacherId,teacher.id);
  await assert.rejects(creator('course_teachers',{action:'add',courseId:other.course.id,name:'跨课老师'}),/本课/);
  await assert.rejects(creator('course_teachers',{action:'guidance',teacherId:added.teacher.id}),/可改自己的称呼/);
  const delegated = await afterStudent(store,teacher.id,'协助班主任',{delegation:{kind:'consultation'}});
  await assert.rejects(delegated('course_teachers',{action:'add',name:'由委派新增'}),/本轮没有工具/);

  const quote = '以后只在你这儿，先告诉我结果，再问要不要看推导';
  const member = await afterStudent(store,added.teacher.id,quote+'。');
  assert.equal((await member('course_teachers',{action:'guidance'})).teachingGuidance,cue);
  await assert.rejects(member('course_teachers',{action:'guidance',teachingGuidance:'编造的方式',sourceQuote:'未说过的原话'}),/原话/);
  const clearer = await afterStudent(store,'advisor','以前请订正老师只核对初值的习惯，可以删掉。');
  const removal={action:'guidance',courseId:course.id,teacherId:added.teacher.id,teachingGuidance:'',sourceQuote:'以前请订正老师只核对初值的习惯，可以删掉'};
  await assert.rejects(clearer('course_teachers',removal),/请先读取/);
  await clearer('course_teachers',{action:'guidance',courseId:course.id,teacherId:added.teacher.id});
  const updated = await member('course_teachers',{action:'guidance',teachingGuidance:quote,sourceQuote:quote});
  assert.equal(updated.teacher.teachingGuidance,quote);
  assert.equal(store.getTeacher(teacher.id).teachingGuidance,undefined);
  await assert.rejects(clearer('course_teachers',removal),{status:409});
  await clearer('course_teachers',{action:'guidance',courseId:course.id,teacherId:added.teacher.id});
  await clearer('course_teachers',removal);
  assert.equal(store.getTeacher(added.teacher.id).teachingGuidance,undefined);
});
