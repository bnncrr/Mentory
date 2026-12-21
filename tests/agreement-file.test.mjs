import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../server/store.mjs';
import { createApp } from '../server/app.mjs';
import { agreementSkeleton } from '../server/agreement-files.mjs';

async function fixture(t) {
  const dataDir = await fs.mkdtemp(join(tmpdir(),'mentory-agreement-'));
  t.after(()=>fs.rm(dataDir,{recursive:true,force:true}).catch(error=>{
    // Windows 上数据锁句柄在服务关闭前会阻止删除锁文件；句柄随进程退出释放，残留由系统临时目录回收。
    if(!['EBUSY','EPERM','ENOTEMPTY'].includes(error.code))throw error;
  }));
  const store = createStore({dataDir});
  await store.init();
  return store;
}

test('live agreement files drive every reader and persist only file metadata', async t=>{
  const store = await fixture(t);
  const {course,teacher} = await store.createCourse({name:'图论'});
  const global = agreementSkeleton('global',null,'先看直觉。');
  const local = agreementSkeleton('course',course.name,'保留原答。');
  await fs.writeFile(join(store.dataDir,'AGENTS.md'),global);
  await fs.writeFile(join(course.workDir,'AGENTS.md'),local);
  assert.equal(store.getState().agreement,global);
  assert.equal(store.getCourse(course.id).agreement,local);
  for (const text of [store.getAgreements(course.id),store.getHandoff(course.id)]) {
    assert.match(text,/先看直觉/);
    assert.match(text,/保留原答/);
  }
  await store.addMessage(teacher.id,{role:'user',text:'我想先学树。'});
  assert.equal(store.getTeacher(teacher.id).onboarding,undefined);
  await store.addCourseTeacher(course.id,{name:'另一个老师'});
  await store.ensureTeacherWorkspace(teacher.id);
  const saved = JSON.parse(await fs.readFile(store.stateFile,'utf8'));
  for (const [scope,owner,id] of [['global',saved],['course',saved.courses[0],course.id]]) {
    assert.equal(owner.preferences,undefined);
    assert.deepEqual(Object.keys(owner.agreementFile).sort(),['hash','path','updatedAt']);
    assert.equal(owner.agreementFile.hash,store.readAgreementFile(scope,id).hash);
    assert.equal(owner.agreementFile.path,scope==='global'?'AGENTS.md':join(course.name,'AGENTS.md'));
  }
  assert.equal(saved.teachers.find(item=>item.id===teacher.id).onboarding,undefined);
  assert.equal(await fs.readFile(join(store.dataDir,'AGENTS.md'),'utf8'),global);
  assert.equal(await fs.readFile(join(course.workDir,'AGENTS.md'),'utf8'),local);
});

test('validates full documents and rejects stale or concurrent saves', async t=>{
  const store = await fixture(t);
  const {markdown,hash:expectedHash} = store.readAgreementFile('global');
  const save = text=>store.saveAgreementFile({scope:'global',markdown:text,expectedHash});
  for (const invalid of [markdown,'# 任意文字',markdown+'\n- 待填写\n',markdown+'\n'+'中'.repeat(8000),
    markdown.replace('## 我是谁','```md\n## 我是谁\n```')+'\n具体内容']) {
    await assert.rejects(save(invalid),{code:'INVALID_AGREEMENT'});
  }
  const results = await Promise.allSettled([save(markdown+'先给提示。\n'),save(markdown+'先示范。\n')]);
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(results[1].reason.code,'AGREEMENT_CONFLICT');
  assert.equal(store.readAgreementFile('global').hash,results[0].value.hash);
});

test('failure after state commit rolls back metadata and leaves original agreement bytes intact', async t=>{
  const store = await fixture(t);
  const before = await fs.readFile(store.stateFile);
  const {markdown,hash:expectedHash} = store.readAgreementFile('global');
  const filename = join(store.dataDir,'AGENTS.md');
  const nativeRename = fs.rename;
  const rename = t.mock.method(fs,'rename',async (source,target)=>{
    if (target===filename) throw Object.assign(Error('injected agreement rename failure'),{code:'EACCES'});
    return nativeRename(source,target);
  });
  const save = ()=>store.saveAgreementFile({scope:'global',markdown:markdown+'每次一步。\n',expectedHash});
  await assert.rejects(save(),{code:'EACCES'});
  assert.deepEqual(await fs.readFile(store.stateFile),before);
  assert.equal(await fs.readFile(filename,'utf8'),markdown);
  assert.equal((await fs.readdir(store.dataDir)).some(name=>name.endsWith('.tmp')),false);
  assert.equal(store.getState().preferencesVersion,0);
  rename.mock.restore();
  assert.match((await save()).markdown,/每次一步/);
});

test('advisor role file is created once and never overwritten by workspace repair', async t=>{
  const store = await fixture(t);
  const advisor = store.getTeacher('advisor');
  const filename = join(advisor.workDir,'AGENTS.md');
  const before = await fs.readFile(filename,'utf8');
  await store.ensureTeacherWorkspace(advisor.id);
  assert.equal(await fs.readFile(filename,'utf8'),before);
});

test('an edit during state commit wins the file compare-and-swap', async t=>{
  const store = await fixture(t);
  const before = await fs.readFile(store.stateFile);
  const {markdown,hash:expectedHash} = store.readAgreementFile('global');
  const filename = join(store.dataDir,'AGENTS.md');
  const external = markdown+'手写更新。\n';
  const nativeRename = fs.rename;
  let edited = false;
  t.mock.method(fs,'rename',async (source,target)=>{
    await nativeRename(source,target);
    if (target === store.stateFile && !edited) {
      edited = true;
      await fs.writeFile(filename,external);
    }
  });
  await assert.rejects(store.saveAgreementFile({scope:'global',markdown:markdown+'模型更新。\n',expectedHash}),
    {code:'AGREEMENT_CONFLICT'});
  assert.deepEqual(await fs.readFile(store.stateFile),before);
  assert.equal(store.getState().agreement,external);
});

test('Markdown download and range preserve the current agreement bytes under file guards',async t=>{
  const store=await fixture(t);
  const app=await createApp({store,mock:true,port:0,previousPort:0});
  t.after(()=>app.close());
  const base=await app.listen();
  const filename=join(store.dataDir,'AGENTS.md');
  const original=agreementSkeleton('global',null,'先看直觉。','保留手写补充。');
  await fs.writeFile(filename,original);
  const request=async range=>{
    const response=await fetch(base+'/files/AGENTS.md',{
      headers:{'x-mentory-workspace':store.getWorkspace().id,...(range&&{range})},
    });
    return {status:response.status,headers:response.headers,bytes:Buffer.from(await response.arrayBuffer())};
  };
  const result=await request();
  assert.equal(result.status,200);
  assert.equal(result.bytes.toString(),store.readAgreementFile('global').markdown);
  assert.equal(result.bytes.toString(),original);
  const range=await request('bytes=0-23');
  assert.equal(range.status,206);
  assert.equal(range.headers.get('Content-Range'),'bytes 0-23/'+result.bytes.length);
  assert.deepEqual(range.bytes,result.bytes.subarray(0,24));
  assert.equal(await fs.readFile(filename,'utf8'),original);
  await fs.rename(filename,join(store.dataDir,'custom.md'));
  await fs.symlink('custom.md',filename);
  assert.equal((await request()).status,404);
});
