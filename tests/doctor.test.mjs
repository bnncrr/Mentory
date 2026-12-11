import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createStore} from '../server/store.mjs';

import {captureChild} from './fixtures/captured-child.mjs';
async function tree(dir) {
  const rows = [];
  async function walk(current) {
    for (const entry of await readdir(current,{withFileTypes:true})) {
      const file = path.join(current,entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) rows.push({
        file:path.relative(dir,file),
        hash:createHash('sha256').update(await readFile(file)).digest('hex'),
        mtime:(await stat(file)).mtimeMs,
      });
    }
  }
  await walk(dir);
  return rows.sort((a,b)=>a.file.localeCompare(b.file));
}
async function doctor(workspace) {
  const result=await captureChild(process.execPath,['scripts/doctor.mjs','--workspace',workspace,'--json']);
  assert.equal(result.signal,null,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.equal(report.ok,!report.checks.some(check=>check.required&&!check.ok));
  assert.equal(result.code,report.ok?0:1,result.stdout);
  return {...result,report};
}

test('doctor accepts an empty workspace and is read-only', {timeout:120000}, async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'mentory-doctor-empty-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const before=await tree(root);
  const result=await doctor(root);
  assert.equal(result.report.checks.find(item=>item.label==='state.json / 数据目录')?.ok,true,result.stdout);
  assert.equal(result.report.checks.find(item=>item.label==='课程/老师文件布局')?.ok,true,result.stdout);
  assert.deepEqual(await tree(root),before);
});

test('doctor reports missing course files in the named directory and refuses data without state', {timeout:120000}, async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'mentory-doctor-errors-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dataDir=path.join(root,'space');
  const store=createStore({dataDir});
  await store.init();
  const {course}=await store.createCourse({name:'生成课程 · doctor'});
  assert.equal(course.workDir,path.join(dataDir,course.name));
  assert.equal((await doctor(dataDir)).report.checks.find(item=>item.label==='课程/老师文件布局').ok,true);
  await rm(path.join(course.workDir,'INDEX.md'));
  const expected=await tree(dataDir);
  const bad=await doctor(dataDir);
  assert.equal(bad.code,1,bad.stdout);
  assert.equal(bad.report.ok,false);
  const structure=bad.report.checks.find(item=>item.label==='课程/老师文件布局');
  assert.equal(structure.ok,false);
  assert.match(structure.detail,/INDEX\.md/);
  assert.deepEqual(await tree(dataDir),expected,'doctor must not repair or write the workspace');

  const missingState=path.join(root,'missing-state');
  await mkdir(path.join(missingState,'headteacher'),{recursive:true});
  await writeFile(path.join(missingState,'headteacher','identity.md'),'手写');
  const missing=await doctor(missingState);
  assert.equal(missing.code,1,missing.stdout);
  const state=missing.report.checks.find(item=>item.label==='state.json / 数据目录');
  assert.equal(state.ok,false);
  assert.match(state.detail,/state\.json 缺失/);
});
