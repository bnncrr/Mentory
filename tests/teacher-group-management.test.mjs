import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {wireFixture} from './fixtures/tutor-wire.mjs';

test('课程群保留原生房间和私聊，按稳定编号永久移除同名老师与所属会话',{timeout:50000},async t=>{
  const f=await wireFixture();
  t.after(()=>f.close());
  await f.start();
  const app=f.app;
  const {course,teacher}=await app.store.createCourse({name:'课程群验收'});
  const second=await app.store.addCourseTeacher(course.id,{name:teacher.name});
  const third=await app.store.addCourseTeacher(course.id,{name:'小组助教'});
  const other=await app.store.createCourse({name:'其他课程'});
  const group=await app.store.createGroup(course.id,{name:'课程组原名',teacherIds:[teacher.id,second.id]});
  const base='/api/courses/'+encodeURIComponent(course.id);
  const groupRoute=base+'/groups/'+group.id;
  const teacherRoute=base+'/teachers/'+teacher.id;
  async function change(route,method,body){
    const response=await fetch(f.base+route,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    return {status:response.status,body:await response.json()};
  }
  const talk=async (contact,text,groupTarget)=>{
    f.queue.push({text:'已记录这次练习。'});
    const {runId}=await f.api('/api/messages',{teacherId:contact,text,requestId:randomUUID(),...(groupTarget&&{groupTarget})});
    await f.finished(runId);
  };
  await talk(teacher.id,'仅属于被移除老师的对话标记');
  await talk(second.id,'同名老师保留的对话标记');
  await talk(group.id,'会被解散的课程群标记',{mode:'named',ids:[teacher.id]});
  await talk(group.id,'早期群成员保留至解散的标记',{mode:'named',ids:[second.id]});
  for(const [teacherId,title] of [[teacher.id,'待删除老师的定时任务'],[second.id,'同名老师保留的定时任务']]){
    const {tasks}=await f.api('/api/scheduled-tasks',{action:'create',teacherId,title,prompt:'提醒练习',
      when:{kind:'at',at:new Date(Date.now()+3600000).toISOString()}});
    assert.ok(tasks.some(task=>task.title===title));
  }
  const originalRoom=app.store.getGroups(course.id).find(item=>item.id===group.id).runtimeRoomId;
  assert.ok(originalRoom);
  assert.equal((await change(teacherRoute,'DELETE',{confirmName:teacher.name})).status,409);
  assert.equal((await change(groupRoute,'PATCH',{name:'跨课群',teacherIds:[other.teacher.id,teacher.id]})).status,400);
  const changed=await change(groupRoute,'PATCH',{name:'课程组新名',teacherIds:[teacher.id,third.id]});
  assert.equal(changed.status,200,JSON.stringify(changed));
  assert.equal(changed.body.group.runtimeRoomId,originalRoom);
  assert.equal(changed.body.group.name,'课程组新名');
  assert.ok(app.store.getMessages(group.id).some(row=>row.text==='会被解散的课程群标记'));
  assert.equal((await change(groupRoute,'DELETE',{confirmName:'错误群名'})).status,400);
  const disbanded=await change(groupRoute,'DELETE',{confirmName:'课程组新名'});
  assert.equal(disbanded.status,200,JSON.stringify(disbanded));
  assert.equal(app.store.getGroups(course.id).length,0);
  const removed=await change(teacherRoute,'DELETE',{confirmName:teacher.name});
  assert.equal(removed.status,200,JSON.stringify(removed));
  assert.equal(removed.body.teacherId,second.id);
  assert.equal(app.store.getCourse(course.id).teacherId,second.id);
  assert.ok(app.store.getMessages(second.id).some(row=>row.text==='同名老师保留的对话标记'));
  await assert.rejects(fs.stat(path.join(course.workDir,'teachers',teacher.id)),{code:'ENOENT'});
  async function logs(dir){
    const files=await fs.readdir(dir,{recursive:true,withFileTypes:true});
    return (await Promise.all(files.filter(file=>file.isFile()&&/^session.*\.jsonl$/.test(file.name))
      .map(file=>fs.readFile(path.join(file.parentPath,file.name),'utf8')))).join('\n');
  }
  const schedules=await f.api('/api/scheduled-tasks');
  assert.deepEqual(schedules.tasks.map(task=>task.title),['同名老师保留的定时任务']);
  const content=await logs(path.join(f.dataDir,'harness','sessions'));
  assert.doesNotMatch(content,/仅属于被移除老师的对话标记|会被解散的课程群标记|早期群成员保留至解散的标记/);
  assert.match(content,/同名老师保留的对话标记/);
});
