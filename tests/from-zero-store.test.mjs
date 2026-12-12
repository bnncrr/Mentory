import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../server/store.mjs';
import { agreementSkeleton } from '../server/agreement-files.mjs';
import { teachingTools } from '../server/teaching-tools.mjs';
import { inspectCollection } from '../server/source-collections.mjs';
import { legacyWelcome, legacyWelcomeTexts } from './fixtures/legacy-advisor-welcome.mjs';

test('启动只回放正式的资料移动日志，保留中断的临时文件', async t=>{
  const dataDir=await fs.mkdtemp(join(tmpdir(),'mentory-journal-'));
  t.after(()=>fs.rm(dataDir,{recursive:true,force:true}));
  await createStore({dataDir}).init();
  const file=join(dataDir,'.upload-transfer-'+crypto.randomUUID());
  await fs.writeFile(file+'.tmp','{');
  await fs.writeFile(file+'.empty.tmp','');
  await createStore({dataDir}).init();
  assert.equal(await fs.readFile(file+'.tmp','utf8'),'{');
  await fs.writeFile(file,'{');
  await assert.rejects(createStore({dataDir}).init(),SyntaxError);
});

test('from zero, advisor creates four courses, saves scoped agreements and imports the four source collections', async t=>{
  const root = await fs.mkdtemp(join(tmpdir(),'mentory-from-zero-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source = join(root,'source');
  const dataDir = join(root,'data');
  const names = ['概率统计','微观经济学','微分方程','财务会计'];
  const counts = [109,21,9,34];
  for (const [i,name] of names.entries()) {
    const directory = join(source,name);
    await fs.mkdir(directory,{recursive:true});
    await Promise.all([
      fs.writeFile(join(directory,'AGENTS.md'),'源课程注释 '+name),
      ...Array.from({length:counts[i]},(_,j)=>fs.writeFile(join(directory,j+'.md'),
        i===1 && j<4 ? '资料 0-'+j : '资料 '+i+'-'+j)),
      ...(i<2 ? [fs.writeFile(join(directory,'~$temporary.md'),'临时项')] : []),
    ]);
  }
  const store = createStore({dataDir});
  await store.init();
  assert.deepEqual(store.getState().courses,[]);
  assert.deepEqual(store.getAdvisorFiles(),[]);
  assert.deepEqual(store.getMessages('advisor'),[]);
  assert.equal(store.getTeacher('advisor').onboarding,undefined);
  const quote = '都先让我自己试一小步';
  const message = await store.addMessage('advisor',{role:'user',text:'我要学这四门课，'+quote+'。'});
  assert.deepEqual(store.getMessages('advisor').map(item=>item.id),[message.id]);
  const tools = teachingTools({store,teacher:store.getTeacher('advisor'),run:{id:'first',userMessageId:message.id}});
  const call = (name,args)=>tools.find(tool=>tool.name===name).execute(args);
  assert.ok(!tools.some(tool=>tool.name==='initialize_learning_space'));
  assert.equal(store.getSnapshot().teachers[0].onboarding,undefined);
  const courses=[];
  for(const name of names){
    const {course,teacher}=await call('create_course',{name});
    courses.push({courseId:course.id,teacherId:teacher.id,name});
  }
  assert.equal(store.getState().agreement,agreementSkeleton('global'));
  assert.equal(Object.hasOwn(await call('read_agreement',{scope:'global'}),'hash'),false);
  const globalWrite = {markdown:agreementSkeleton('global',null,quote),sourceQuote:quote};
  await assert.rejects(call('write_global_agreement',{...globalWrite,sourceQuote:'并非原话'}),/准确原话/);
  const previousGlobal=store.readAgreementFile('global');
  const studentGlobal=agreementSkeleton('global',null,'学生在另一窗口保存的补充。');
  await store.saveAgreementFile({...previousGlobal,markdown:studentGlobal,expectedHash:previousGlobal.hash});
  await assert.rejects(call('write_global_agreement',globalWrite),{status:409,code:'AGREEMENT_CONFLICT'});
  assert.equal(store.readAgreementFile('global').markdown,studentGlobal);
  await call('read_agreement',{scope:'global'});
  await call('write_global_agreement',globalWrite);

  const receipts = [];
  const imported = new Set();
  const sourceCounts = [];
  for (const {name,courseId,teacherId} of courses) {
    const current = await call('read_agreement',{scope:'course',courseId});
    assert.equal(current.markdown,agreementSkeleton('course',name));
    const markdown = agreementSkeleton('course',name,`${quote}，从本课第一份材料开始。`);
    await call('write_course_agreement',{courseId,markdown,sourceQuote:quote});
    const course = store.getCourse(courseId);
    const teacher = store.getTeacher(teacherId);
    assert.equal(teacher.workDir,course.workDir);
    assert.equal(teacher.instructionDir,join(course.workDir,'teachers',teacherId));
    assert.equal(teacher.docsPending,false);
    assert.ok(teacher.docsSeededAt);
    assert.ok((await fs.readFile(join(teacher.instructionDir,'identity.md'),'utf8')).includes(teacherId));
    const teacherAgents = await fs.readFile(join(teacher.instructionDir,'AGENTS.md'),'utf8');
    assert.match(teacherAgents,/\]\(AGENTS\.md\)/);
    assert.doesNotMatch(teacherAgents,/## 本课学习约定|\{\{COURSE_AGREEMENT\}\}/);
    for (const skill of ['onboarding','teaching']) {
      assert.match(await fs.readFile(join(teacher.instructionDir,'skills',skill,'SKILL.md'),'utf8'),/^---\nname:/);
    }
    const tutor = teachingTools({store,teacher,course,run:{}});
    const read = tutor.find(tool=>tool.name==='read_agreement');
    assert.equal((await read.execute({})).markdown,markdown);
    await assert.rejects(read.execute({scope:'global'}),/本课/);
    await assert.rejects(read.execute({courseId:'other'}),/本课/);
    const directory = join(source,name);
    const destination=join(course.workDir,'课程材料');
    await fs.cp(directory,destination,{recursive:true});
    receipts.push(await call('register_course_materials',{courseId,workPath:destination}));
    const manifest = await inspectCollection(directory);
    const hashes = manifest.files.filter(file=>!file.asset).map(file=>file.sha256);
    const sourceDocs = new Set(hashes);
    for (const hash of hashes) imported.add(hash);
    const sourceAgreement=await fs.readFile(join(directory,'AGENTS.md'),'utf8');
    const archivedAgreement=store.getCourse(courseId).materials.find(file=>file.name==='AGENTS.md');
    assert.equal(archivedAgreement.sourcePath,join(destination,'AGENTS.md'));
    assert.notEqual(archivedAgreement.path,archivedAgreement.sourcePath);
    assert.equal(await fs.readFile(archivedAgreement.path,'utf8'),sourceAgreement);
    assert.equal(store.readAgreementFile('course',courseId).markdown,markdown);
    sourceCounts.push(sourceDocs.size);
    assert.match(await fs.readFile(join(course.workDir,'LEARNING.md'),'utf8'),/尚无学习记录/);
    assert.match(await fs.readFile(join(course.workDir,'INDEX.md'),'utf8'),/0\.md/);
  }
  assert.deepEqual(receipts.map(item=>item.documents),counts.map(count=>count+1));
  assert.equal(receipts.reduce((sum,item)=>sum+item.uniqueDocuments,0),177);
  assert.equal(sourceCounts.reduce((sum,count)=>sum+count,0),177);
  assert.equal(imported.size,173);
  assert.equal(receipts.reduce((sum,item)=>sum+item.skipped,0),2);
  const restarted = createStore({dataDir});
  await restarted.init();
  assert.deepEqual(restarted.getState().courses.map(course=>course.materials.length),counts.map(count=>count+1));
  assert.equal(restarted.getState().agreement,globalWrite.markdown);
});
