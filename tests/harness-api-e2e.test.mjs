import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createApp} from '../server/app.mjs';

test('the harness creates arbitrary 1/3/7-teacher courses through the API and keeps their files after restart', {timeout:60000}, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mentory-harness-api-'));
  const dataDir = path.join(dir,'space');
  let app = await createApp({port:0, dataDir, mock:true});
  let base = await app.listen();
  t.after(async () => { await app?.close(); await rm(dir,{recursive:true,force:true}); });
  const call = async (route,body,method=body===undefined?'GET':'POST') => {
    const response=await fetch(base+route,{method,headers:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
    const value=await response.json();
    assert.ok(response.ok,`${method} ${route}: ${value.error||''}`);
    return value;
  };
  const names=['任意课程 · 单师 🧭','任意课程 · 三师','任意课程 · 七师 ★'];
  const expected=[1,3,7];
  const courses=[];
  for (const [index,count] of expected.entries()) {
    const created=await call('/api/courses',{name:names[index],description:'生成名称，不依赖四门课夹具'});
    const course=created.course;
    courses.push(course);
    for (let i=1;i<count;i++) {
      await call(`/api/courses/${encodeURIComponent(course.id)}/teachers`,{name:'成员-'+index+'-'+i,description:'分工 '+i});
    }
    const teachers=app.store.getCourseTeachers(course.id);
    assert.equal(teachers.length,count);
    for (const filename of ['AGENTS.md','INDEX.md','LEARNING.md']) {
      assert.ok((await stat(path.join(course.workDir,filename))).isFile(),filename);
    }
    for (const teacher of teachers) {
      for (const filename of ['identity.md','AGENTS.md','skills/onboarding/SKILL.md','skills/teaching/SKILL.md']) {
        assert.ok((await stat(path.join(teacher.instructionDir,filename))).isFile(),`${teacher.name} ${filename}`);
      }
    }
    const uploaded=await call('/api/upload',{teacherId:course.teacherId,name:'note-'+index+'.txt',data:Buffer.from('生成资料 '+index).toString('base64')});
    assert.ok(uploaded.id);
    assert.equal(app.store.getCourse(course.id).materials.length,1);
    if (count>=2) {
      const group=await call(`/api/courses/${encodeURIComponent(course.id)}/groups`,{name:'讨论-'+index,teacherIds:teachers.slice(0,2).map(t=>t.id)});
      assert.ok(group.group.id);
    }
  }
  await app.close();
  app=await createApp({port:0,dataDir,mock:true});
  base=await app.listen();
  assert.equal(app.store.getState().courses.length,3);
  for (const [index,course] of courses.entries()) {
    const restored=app.store.getCourse(course.id);
    assert.equal(app.store.getCourseTeachers(course.id).length,expected[index]);
    assert.equal(restored.materials.length,1);
    assert.ok((await readFile(path.join(restored.workDir,'AGENTS.md'),'utf8')).length>0);
  }
});
