import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../server/store.mjs';
import { agreementSkeleton } from '../server/agreement-files.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'mentory-agents-files-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const store = createStore({dataDir:root});
  await store.init();
  return {root, store};
}

const skillFile = (teacher, skill) => join(teacher.instructionDir, 'skills', skill, 'SKILL.md');

test('arbitrary courses seed separate files for 1, 3 and 7 tutors and retain the root skill mirror', async t => {
  const {root, store} = await fixture(t);
  const advisor = store.getTeacher('advisor');
  assert.equal(advisor.workDir, join(root,'headteacher'));
  assert.equal(advisor.instructionDir, advisor.workDir);
  assert.equal(advisor.docsPending, false);
  assert.ok(advisor.docsSeededAt);
  assert.match(await fs.readFile(join(advisor.instructionDir,'identity.md'),'utf8'), /班主任的身份/);

  for (const [name, count] of [
    ['陶艺与釉色', 1], ['Field Recording', 3], ['🧭🎒', 7],
    ['长'.repeat(80), 3],
  ]) {
    const {course, teacher: primary} = await store.createCourse({name, teacherName:'Lead', description:'Shared course description'});
    assert.equal(course.workDir, join(root,name));
    const teachers = [primary];
    for (let i = 1; i < count; i++) {
      teachers.push(await store.addCourseTeacher(course.id, {name:'Tutor ' + i, description:'Responsibility ' + i}));
    }
    assert.equal(store.getCourseTeachers(course.id).length, count);
    assert.deepEqual((await fs.readdir(join(course.workDir,'teachers'))).sort(), teachers.map(teacher => teacher.id).sort());
    assert.equal(await fs.readFile(join(course.workDir,'AGENTS.md'),'utf8'), agreementSkeleton('course',name));
    for (const teacher of teachers) {
      const dir = join(course.workDir,'teachers',teacher.id);
      assert.equal(teacher.instructionDir, dir);
      assert.equal(teacher.workDir, course.workDir);
      assert.equal(teacher.docsPending, false);
      assert.ok(teacher.docsSeededAt);
      const identity = await fs.readFile(join(dir,'identity.md'),'utf8');
      assert.ok(identity.startsWith('# 本老师的身份\n'));
      assert.ok(identity.includes(teacher.id));
      assert.ok(identity.includes(name));
      assert.ok(identity.includes('Shared course description'));
      if (teacher.description) assert.ok(identity.includes(teacher.description));
      const instructions = await fs.readFile(join(dir,'AGENTS.md'),'utf8');
      assert.ok(instructions.startsWith('# 本老师的工作约定\n'));
      assert.match(instructions,/## 我的额外讲法\n\n## 视频课堂\n\n/);
      assert.match(instructions,/## 资料与连续学习/);
      assert.doesNotMatch(instructions,/## 本课学习约定|\{\{COURSE_AGREEMENT\}\}/);
      for (const target of ['AGENTS.md','../AGENTS.md','INDEX.md','LEARNING.md']) {
        assert.ok(instructions.includes('](' + target + ')'));
      }
      for (const skill of ['onboarding','teaching']) {
        assert.match(await fs.readFile(skillFile(teacher,skill),'utf8'), /^---\nname: mentory-tutor-/);
        assert.match(await fs.readFile(join(course.workDir,'skills',skill,'SKILL.md'),'utf8'), /^---\nname: mentory-tutor-/);
      }
    }
  }
});

test('teacher add replay is exact-once and pending init keeps existing teacher file bytes', async t => {
  const {root, store} = await fixture(t);
  const {course, teacher: primary} = await store.createCourse({name:'Night Skies'});
  const add = () => store.addCourseTeacher(course.id, {name:'Observer', operationId:'same-request'});
  const [teacher, replay] = await Promise.all([add(), add()]);
  assert.deepEqual(replay,teacher);
  assert.deepEqual((await fs.readdir(join(course.workDir,'teachers'))).sort(), [primary.id,teacher.id].sort());

  const identity = join(teacher.instructionDir,'identity.md');
  const instructions = join(teacher.instructionDir,'AGENTS.md');
  const onboarding = skillFile(teacher,'onboarding');
  const originals = [
    [identity,'# 手写身份\r\n'],
    [instructions,'# 手写工作约定\r\n'],
    [onboarding,'# 手写首次对话流程\r\n'],
  ];
  for (const [filename, bytes] of originals) await fs.writeFile(filename,bytes);
  const teaching = skillFile(teacher,'teaching');
  await fs.unlink(teaching);
  const draft = store.getSnapshot();
  const pending = draft.teachers.find(item => item.id === teacher.id);
  pending.docsPending = true;
  await fs.writeFile(store.stateFile,JSON.stringify(draft));

  const restarted = createStore({dataDir:root});
  await restarted.init();
  const seeded = restarted.getTeacher(teacher.id);
  assert.equal(seeded.workDir,course.workDir);
  assert.equal(seeded.instructionDir,teacher.instructionDir);
  assert.equal(seeded.docsPending,false);
  assert.ok(seeded.docsSeededAt);
  assert.match(await fs.readFile(teaching,'utf8'), /^---\nname: mentory-tutor-teaching/);
  await restarted.ensureTeacherWorkspace(teacher.id);
  const afterRestartReplay = await restarted.addCourseTeacher(course.id,{name:'Observer',operationId:'same-request'});
  assert.equal(afterRestartReplay.id, teacher.id);
  assert.equal(afterRestartReplay.docsSeededAt, seeded.docsSeededAt);
  assert.deepEqual((await fs.readdir(join(course.workDir,'teachers'))).sort(), [primary.id,teacher.id].sort());
  for (const [filename, bytes] of originals) assert.deepEqual(await fs.readFile(filename),Buffer.from(bytes));
});

test('course names cannot escape or collide with the workspace root', async t => {
  const {root,store} = await fixture(t);
  await fs.writeFile(join(root,'已保留的文件'),'保留原文');
  const directories=new Set();
  for (const name of ['../../field/notes','头条\\笔记','headteacher','长'.repeat(100)]) {
    const {course}=await store.createCourse({name});
    assert.equal(course.name,name);
    assert.equal(course.workDir,join(root,course.directoryName));
    assert.equal(course.directoryName.includes('/'),false);
    assert.notEqual(course.workDir,join(root,'headteacher'));
    assert.equal((await fs.lstat(course.workDir)).isDirectory(),true);
    directories.add(course.workDir);
  }
  assert.equal(directories.size,4);
  await assert.rejects(store.createCourse({name:'已保留的文件'}),{status:409});
  assert.equal(store.getState().courses.length,4);
  assert.equal(await fs.readFile(join(root,'已保留的文件'),'utf8'),'保留原文');
});

test('course agreement saves validate the edited document and read the actual file before writing', async t => {
  const {store} = await fixture(t);
  const {course} = await store.createCourse({name:'Pattern Design'});
  const file = join(course.workDir,'AGENTS.md');
  const original = agreementSkeleton('course',course.name);
  const next = agreementSkeleton('course',course.name,'请让我先试一题。');
  const save = (markdown,expectedHash=store.readAgreementFile('course',course.id).hash) =>
    store.saveAgreementFile({scope:'course',courseId:course.id,markdown,expectedHash});
  await assert.rejects(save(next.replace('## 老师分工','')),{code:'INVALID_AGREEMENT'});
  assert.equal(await fs.readFile(file,'utf8'),original);
  const originalHash=store.readAgreementFile('course',course.id).hash;
  await fs.unlink(file);
  await assert.rejects(save(next,originalHash),{code:'AGREEMENT_CONFLICT'});
  await assert.rejects(fs.access(file),{code:'ENOENT'});
  await fs.writeFile(file,original.replaceAll('\n','\r\n'));
  assert.equal((await save(next)).markdown,next);
  assert.equal(await fs.readFile(file,'utf8'),next);
});

test('renaming a teacher changes the display name but not teacher-owned files', async t => {
  const {store} = await fixture(t);
  const {course,teacher} = await store.createCourse({name:'任意课程',teacherName:'旧称呼'});
  const identityPath = join(teacher.instructionDir,'identity.md');
  const agentsPath = join(teacher.instructionDir,'AGENTS.md');
  const identity = await fs.readFile(identityPath,'utf8');
  const agents = await fs.readFile(agentsPath,'utf8');
  const renamed = await store.renameCourseTeacher(course.id,teacher.id,{name:'新称呼'});
  assert.equal(renamed.name,'新称呼');
  assert.equal(await fs.readFile(identityPath,'utf8'),identity);
  assert.equal(await fs.readFile(agentsPath,'utf8'),agents);
  assert.equal(store.getTeacher(teacher.id).name,'新称呼');
  assert.equal(store.getTeacher(teacher.id).instructionDir,teacher.instructionDir);
});
