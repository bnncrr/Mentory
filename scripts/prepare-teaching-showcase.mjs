import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {defaultAgentAccess} from '../server/agent-access.mjs';
import {acquireDataLock} from '../server/data-lock.mjs';
import {directoryAction} from '../server/library-directory.mjs';
import {collectionCatalog, verifyCollection} from '../server/source-collections.mjs';
import {registerCourseMaterials} from '../server/materials.mjs';
import {atomicWrite, createStore} from '../server/store.mjs';

const {values} = parseArgs({options:{output:{type:'string'},'materials-root':{type:'string'}}});
if (!values.output || !values['materials-root']) {
  throw Error('用法：node scripts/prepare-teaching-showcase.mjs --output 新工作区目录 --materials-root 四科资料的父目录');
}

const courses = ['概率统计', '微观经济学', '微分方程', '财务会计'];
const materialRoot = await fs.realpath(path.resolve(values['materials-root']));
const requested = path.resolve(values.output);
const parent = await fs.realpath(path.dirname(requested));
const dataDir = path.join(parent, path.basename(requested));
const within = (target, root) => target === root || target.startsWith(root + path.sep);
const sources = await Promise.all(courses.map(async name => {
  const directory = path.join(materialRoot, '2026_' + name);
  if (await fs.realpath(directory) !== directory || !(await fs.stat(directory)).isDirectory()) {
    throw Error('请选择原资料目录，而非符号链接：' + directory);
  }
  if (within(dataDir, directory)) throw Error('展示工作区不能建立在课程原件目录内。');
  return {name, directory};
}));

// The absolute path is saved with each newly indexed artifact. Require a
// fresh final directory and use the same lock as the running application.
await fs.mkdir(dataDir, {mode:0o700});
const lease = await acquireDataLock(dataDir);
try {
  const store = createStore({dataDir});
  await store.init();
  const materials = [];
  const advisor=store.getTeacher('advisor');
  for (const {name, directory} of sources) {
    const {course, teacher} = await store.createCourse({name});
    const relative=path.basename(directory);
    const destination=path.join(course.workDir,relative);
    await fs.cp(directory,destination,{recursive:true,verbatimSymlinks:true});
    const imported=await registerCourseMaterials(store,advisor,{courseId:course.id,workPath:destination});
    await directoryAction(store, course.id, {action:'liftFolder', path:imported.name});
    const archive = await collectionCatalog(store, course.id, imported.id);
    const verified = await verifyCollection(store, course.id, imported.id);
    assert.equal(archive.root, destination, name + ' 的资料位置不一致。');
    assert.equal(archive.files.length, imported.count, name + ' 的归档清单数量不一致。');
    assert.ok(archive.files.every(file => file.materialId), name + ' 有未进入索引的资料。');
    assert.equal(verified.errors.length, 0, name + ' 有无法从归档核对的原件。');
    assert.equal(verified.verified, imported.count, name + ' 的原件校验数量不一致。');
    materials.push({name, courseId:course.id, teacherId:teacher.id, collectionId:archive.id, directory,
      entries:verified.verified, documents:verified.documents, assets:verified.assets, bytes:verified.bytes, skipped:verified.skipped});
    process.stderr.write(name + '：核验 ' + verified.verified + ' 份原件\n');
  }
  const snapshot = store.getSnapshot();
  const messages = Object.values(snapshot.messages).flat();
  assert.equal(snapshot.courses.length, courses.length);
  assert.equal(snapshot.teachers.length, courses.length + 1);
  assert.ok(messages.every(message => message.id === 'advisor-welcome' || message.source?.kind === 'advisor-handoff'));
  assert.ok(Object.values(snapshot.boards).every(board => board.pages.every(page =>
    !page.blocks.length && !page.ink.length && !page.notes.length)));
  assert.equal(Object.keys(snapshot.runs).length, 0);
  assert.equal(snapshot.plan.items.length, 0);
  assert.equal(Object.values(snapshot.learningRecords).flat().length, 0);
  assert.deepEqual(snapshot.config, {agentAccess:defaultAgentAccess});
  await store.mutate(draft => { draft.workspaceKind = 'teaching-showcase'; });

  const report = {kind:'teaching-showcase', workspaceId:snapshot.workspaceId, dataDir,
    preparedAt:new Date().toISOString(), entries:materials.reduce((count, course) => count + course.entries, 0),
    authoredTurns:0, boardWorks:0, copiedCredentials:false, courses:materials};
  const record = JSON.stringify(report, null, 2) + '\n';
  await atomicWrite(path.join(dataDir, 'teaching-showcase-preparation.json'), record);
  process.stdout.write(record);
} finally {
  await lease.close();
}
