import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createStore} from '../server/store.mjs';
import {directoryAction} from '../server/library-directory.mjs';
import {teachingTools} from '../server/teaching-tools.mjs';

test('班主任能在多页课程里找到归档课，查阅和恢复分别处理', async () => {
  const courses=Array.from({length:65},(_,i)=>({id:'course-'+i,name:'测试课程 '+i,teacherId:'teacher-'+i,archived:i===64}));
  const store={
    getCourseDirectory:()=>courses,
    getCourse:id=>({workDir:join(tmpdir(),id)}),
    turnOrigin:id=>id==='test'?'initial-course-request':id,
    setCourseArchived:async (id,archived,{operationId})=>{
      assert.equal(operationId,'initial-course-request');
      courses.find(course=>course.id===id).archived=archived;
      return {courseId:id,archived};
    },
  };
  const events=[];
  const toolsFor=id=>teachingTools({store,teacher:{id},run:{id:'test'},emit:event=>events.push(event)});
  assert.equal(toolsFor('teacher-64').some(t=>t.name==='course_directory'),false);
  const directory=toolsFor('advisor').find(t=>t.name==='course_directory');
  const first=await directory.execute({query:'测试课'});
  assert.equal(first.total,65);
  const last=await directory.execute({query:'测试课',offset:60});
  assert.equal(last.courses.at(-1).id,'course-64');
  assert.equal(last.nextOffset,undefined);
  assert.equal(first.nextOffset,first.courses.length);
  const archived=await directory.execute({scope:'archived'});
  assert.equal(archived.courses[0].teacherId,'teacher-64');
  assert.equal(archived.courses[0].workDir,join(tmpdir(),'course-64'));
  assert.equal(events.some(e=>e.type==='state'),false);
  await assert.rejects(directory.execute({action:'archive',query:'测试课程'}));
  await directory.execute({action:'restore',courseId:'course-64'});
  assert.equal((await directory.execute({scope:'archived'})).total,0);
  assert.equal(events.filter(e=>e.type==='state').length,1);
});

test('单件按 ID 移动，整个目录仍验证已浏览的状态，资料检索可续页',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'mentory-directory-tool-'));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const store=createStore({dataDir});
  await store.init();
  const advisor=store.getTeacher('advisor');
  const handoff='学生原话：我看到之前显示“已归档”。';
  const attachment=await store.uploadMaterial({teacherId:'advisor',name:'班主任文件.md',data:Buffer.from(handoff).toString('base64')});
  const advisorTools=teachingTools({store,teacher:advisor,run:{}});
  const created=await advisorTools.find(tool=>tool.name==='create_course').execute({name:'索引续查',handoff});
  const course=store.getCourse(created.course.id), teacher=store.getTeacher(created.teacher.id);
  assert.equal(course.handoff,handoff);
  assert.equal(store.getAdvisorMaterial(attachment.id).path,attachment.path);
  const tools=teachingTools({store,teacher,course,run:{}});
  const index=tools.find(tool=>tool.name==='course_material_index');
  const search=tools.find(tool=>tool.name==='read_course_material');
  const folder=async path=>directoryAction(store,course.id,{action:'mkdir',path});
  await folder('待整理');
  await folder('已整理');
  let file;
  for(let n=0;n<12;n++){
    file=await store.uploadMaterial({courseId:course.id,name:'资料 '+n+'.md',
      data:Buffer.from('字'.repeat(200)+'共同关键词 '+n+'字'.repeat(800)).toString('base64'),folder:'待整理'});
  }
  const first=await search.execute({query:'共同关键词'});
  assert.equal(first.total,12);
  assert.equal(first.hits.length,10);
  assert.equal(first.nextOffset,10);
  assert.ok(first.hits.every(hit=>hit.truncated && hit.nextOffset>hit.offset));
  const next=await search.execute({query:'共同关键词',offset:first.nextOffset});
  assert.equal(next.hits.length,2);
  assert.equal(next.nextOffset,null);
  assert.equal(new Set([...first.hits,...next.hits].map(hit=>hit.id)).size,12);

  const browse=()=>index.execute({directory:{action:'browse',path:'待整理'}});
  assert.equal(Object.hasOwn(await browse(),'revision'),false);
  await folder('无关目录');
  await index.execute({directory:{action:'moveFile',id:file.id,to:'已整理'}});
  const move={directory:{action:'moveFolder',path:'待整理',to:'上课资料'}};
  await assert.rejects(index.execute(move),{status:409});
  await browse();
  await index.execute(move);
  const view=await index.execute({directory:{action:'browse',path:'已整理'}});
  assert.equal(view.files[0].id,file.id);
});

test('原样归课只接受当轮选中的课程及带相同摘要的原件',async()=>{
  const message={role:'user',text:'归到所选课',courseReference:{id:'a'},attachments:[{id:'f',sha256:'one'}]};
  const moves=[];
  const store={getMessage:()=>message,getCourse:id=>({id}),findUploadedOriginal:id=>({id,sha256:'one',directory:true}),
    routeMaterial:async args=>{moves.push(args);return args;}};
  const route=teachingTools({store,teacher:{id:'advisor'},run:{userMessageId:'ask'}}).find(t=>t.name==='route_material');
  await assert.rejects(route.execute({courseId:'b',materialId:'f'}),/指定的在学课程/);
  await assert.rejects(route.execute({courseId:'a',materialId:'other'}),/原件/);
  message.attachments=[];
  message.references=[{materialId:'f',scope:'file',courseId:'advisor',sha256:'changed'}];
  await assert.rejects(route.execute({courseId:'a',materialId:'f'}),/原件/);
  message.references[0].sha256='one';
  message.contextReferences=[{type:'course',id:'b'}];
  await route.execute({courseId:'b',materialId:'f'});
  assert.deepEqual(moves,[{courseId:'b',materialId:'f'}]);
});
