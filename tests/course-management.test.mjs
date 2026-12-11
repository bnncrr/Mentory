import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createApp} from '../server/app.mjs';

const route=id=>'/api/courses/'+encodeURIComponent(id);

async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-management-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const directory=path.join(root,'space');
  const app=await createApp({dataDir:directory,mock:true,port:0,previousPort:0});
  t.after(()=>app.close());
  const base=await app.listen();
  const call=async(url,method,body)=>{
    const result=await fetch(base+url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    return {status:result.status,value:await result.json()};
  };
  return {root,app,directory,call};
}

test('课程重命名保留编号和手写约定，永久删除须确认名称并清除这门课的数据',async t=>{
  const {root,app,directory,call}=await fixture(t);
  const {course,teacher}=await app.store.createCourse({name:'课程甲'});
  const other=await app.store.createCourse({name:'课程乙'});
  const groupTeacher=await app.store.addCourseTeacher(course.id,{name:'同课老师'});
  const group=await app.store.createGroup(course.id,{name:'本课讨论',teacherIds:[teacher.id,groupTeacher.id]});
  const document=path.join(course.workDir,'AGENTS.md');
  await fs.appendFile(document,'\n## 人工补充\n\n学生自己的学习约定\n');
  assert.equal((await call(route(course.id),'PATCH',{name:'课程乙'})).status,409);
  const renamed=await call(route(course.id),'PATCH',{name:'课程新名称'});
  assert.equal(renamed.status,200);
  assert.equal(renamed.value.course.id,course.id);
  assert.equal(app.store.getGroups(course.id).find(item=>item.id===group.id).title,'课程新名称');
  assert.match(await fs.readFile(document,'utf8'),/# 课程新名称：课程约定[\s\S]*学生自己的学习约定/);
  const shared=await fs.mkdtemp(path.join(root,'shared-'));
  const sentinel=path.join(shared,'保留.md');
  await fs.writeFile(sentinel,'链接目标保留');
  await fs.symlink(shared,path.join(course.workDir,'shared'));
  await fs.writeFile(path.join(course.workDir,'originals','练习.txt'),'合成学生文件');
  const source=await app.store.uploadMaterial({teacherId:'advisor',name:'转入课程.txt',data:Buffer.from('这份原件已经移入本课。').toString('base64')});
  const routed=await app.store.routeMaterial({materialId:source.id,courseId:course.id});
  assert.equal(path.relative(course.workDir,routed.path),routed.relativePath);
  assert.equal(app.store.findUploadedOriginal(source.id).locationCourseId,course.id);
  await app.store.updatePlan({items:[{title:'保留自己的计划',courseId:course.id}]});
  await app.store.addMessage(teacher.id,{role:'user',text:'课程独享的学习问题'});
  await app.store.saveRun({id:randomUUID(),teacherId:teacher.id,status:'complete'});
  const roomId=randomUUID(),jobId=randomUUID(),workId=randomUUID();
  await app.store.mutate(draft=>{
    draft.videoClassrooms={rooms:{[roomId]:{id:roomId,courseId:course.id,teacherId:teacher.id}},
      jobs:{[jobId]:{id:jobId,courseId:course.id,classroomId:roomId,status:'error',workId}},
      work:{[workId]:{owner:jobId}}};
  });
  const scratch=path.join(directory,'.classroom-work',workId);
  await fs.mkdir(scratch,{recursive:true});
  await fs.writeFile(path.join(scratch,'partial.json'),'partial');
  const before=await fs.readFile(path.join(directory,'state.json'));
  const failure=await call(route(course.id),'DELETE',{confirmName:'课程甲'});
  assert.equal(failure.status,400);
  assert.deepEqual(await fs.readFile(path.join(directory,'state.json')),before);
  const deleted=await call(route(course.id),'DELETE',{confirmName:'课程新名称'});
  assert.equal(deleted.status,200,JSON.stringify(deleted));
  const state=app.store.getSnapshot();
  assert.equal(state.courses.some(item=>item.id===course.id),false);
  assert.equal(app.store.getAdvisorMaterial(source.id),undefined);
  assert.equal(app.store.findUploadedOriginal(source.id),undefined);
  assert.equal(state.teachers.some(item=>item.courseId===course.id),false);
  assert.equal(state.groups.some(item=>item.courseId===course.id),false);
  assert.equal(state.learningRecords[course.id],undefined);
  assert.equal(state.messages[teacher.id],undefined);
  assert.equal(state.boards[teacher.id],undefined);
  assert.equal(state.plan.items[0].courseId,undefined);
  assert.equal(state.plan.items[0].courseLabel,'课程新名称');
  assert.equal(state.pendingCourseRemovals && Object.keys(state.pendingCourseRemovals).length,0);
  await assert.rejects(fs.stat(course.workDir),{code:'ENOENT'});
  await assert.rejects(fs.stat(scratch),{code:'ENOENT'});
  assert.deepEqual(state.videoClassrooms?.work,{});
  assert.equal(await fs.readFile(sentinel,'utf8'),'链接目标保留');
  assert.ok((await fs.stat(other.course.workDir)).isDirectory());
  assert.equal((await call(route(other.course.id)+'/teachers/'+other.teacher.id,'DELETE',{confirmName:other.teacher.name})).status,400);
});

test('重开应用继续完成已确认但尚未清理的课程目录',async t=>{
  const {app,directory}=await fixture(t);
  const {course}=await app.store.createCourse({name:'中断清理夹具'});
  await fs.writeFile(path.join(course.workDir,'originals','练习.txt'),'合成内容');
  const plan=await app.store.registerCourseRemoval('course',course.id,undefined,course.name,null,[]);
  assert.ok(app.store.getSnapshot().pendingCourseRemovals[plan.key]);
  assert.ok((await fs.stat(course.workDir)).isDirectory());
  await app.close();
  const restarted=await createApp({dataDir:directory,mock:true,port:0,previousPort:0});
  t.after(()=>restarted.close());
  await restarted.listen();
  await assert.rejects(fs.stat(course.workDir),{code:'ENOENT'});
  assert.deepEqual(restarted.store.getSnapshot().pendingCourseRemovals,{});
});
