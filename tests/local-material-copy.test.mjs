import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { registerCourseMaterials } from '../server/materials.mjs';
import { bootUpstream } from '../server/runtime/bootstrap.mjs';
import { courseFileViolation } from '../server/runtime/course-file-policy.mjs';
import { createStore } from '../server/store.mjs';

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

test('四档执行真实 DSH 本机复制工具，源件和课程工作目录稳定', {timeout:90_000}, async t=>{
  const testRoot=path.resolve('test-results');
  await fs.mkdir(testRoot,{recursive:true});
  const root=await fs.mkdtemp(path.join(testRoot,'mentory-local-copy-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dataDir=path.join(root,'data');
  const store=await createStore({dataDir}).init();
  const {course,teacher}=await store.createCourse({name:'本机登记测试资料'});
  const outside=path.join(root,'outside.md');
  await fs.writeFile(outside,'本机权限文件夹具。');
  const original={sha256:sha(await fs.readFile(outside)),mtimeMs:(await fs.stat(outside)).mtimeMs};
  const cases={'danger-full-access':true,'workspace-write':true,'course-only':false,'read-only':false};
  for(const [mode,allowed] of Object.entries(cases)){
    await store.updateConfig({agentAccess:mode});
    const runtime=await bootUpstream({home:path.join(root,mode),agentAccess:mode,
      baseURL:'http://127.0.0.1:1',model:'deepseek-flash'},'local-no-auth');
    try {
      const sessionId=await runtime.bots.createSession('测试文件工具',{dir:teacher.workDir});
      const agent=await runtime.bots.resolveAgent(sessionId);
      runtime.setWorkspaceBoundary(agent.session,teacher.workDir);
      runtime.ctx.permissionPresets.set(agent.session,mode);
      const signal=new AbortController().signal;
      const toolSet=await runtime.ctx.tools.resolve({agent,signal,modelSelection:{provider:'deepseek-official',model:'deepseek-flash'}});
      const target=path.join(teacher.workDir,mode+'.md');
      try {
        async function execute(id,command) {
          return runtime.ctx.tools.execute({agent,signal,toolSet,calls:[{type:'tool-call',id,name:'bash',
            arguments:JSON.stringify({description:'验证真实本机文件工具',command})}]});
        }
        if(mode==='course-only')assert.match(courseFileViolation(teacher.workDir,'read',{file_path:outside}),/仅课程目录/);
        if(mode==='read-only'){
          const read=await execute('read-only-read','cat -- '+quote(outside));
          assert.match(JSON.stringify(read),/本机权限文件夹具/);
        }
        const result=await execute('copy','cp -- '+quote(outside)+' '+quote(target));
        const copied=await fs.readFile(target).catch(error=>{assert.equal(error.code,'ENOENT');});
        assert.equal(!!copied,allowed,JSON.stringify(result));
        if(allowed){
          assert.equal(sha(copied),original.sha256);
          const receipt=await registerCourseMaterials(store,teacher,{workPath:path.basename(target)});
          assert.equal(receipt.sha256,original.sha256);
          assert.equal(receipt.path,target);
        } else {
          await assert.rejects(registerCourseMaterials(store,teacher,{workPath:path.basename(target)}),
            {code:mode==='read-only'?'MATERIAL_READ_ONLY':'MATERIAL_NOT_FOUND'});
        }
        t.diagnostic(JSON.stringify({mode,copied:allowed,sourceSha256:sha(await fs.readFile(outside)),sourceMtimeMs:(await fs.stat(outside)).mtimeMs}));
      } finally {await toolSet.dispose();}
    } finally {await runtime.close();}
  }
  assert.equal(sha(await fs.readFile(outside)),original.sha256);
  assert.equal((await fs.stat(outside)).mtimeMs,original.mtimeMs);
  await store.renameCourse(course.id,'改名后的资料测试课程');
  assert.equal(store.getCourse(course.id).workDir,course.workDir);
  const reopened=await createStore({dataDir}).init();
  assert.equal(reopened.getCourse(course.id).workDir,course.workDir);
  assert.equal(reopened.getCourse(course.id).materials.length,2);
  assert.equal(reopened.getCourse(course.id).materials[0].sha256,original.sha256);
});
