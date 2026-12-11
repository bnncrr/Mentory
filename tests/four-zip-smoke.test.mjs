import assert from 'node:assert/strict';
import http from 'node:http';
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import test from 'node:test';
import {executionCompleted,openReview} from '../scripts/smoke/browser-smoke.mjs';

test('四包证据工具定位异常并完整列出差异', async ()=>{
  const script=fileURLToPath(new URL('../scripts/smoke/negative-controls.py',import.meta.url));
  const {stdout}=await promisify(execFile)('python3',['-I','-B',script,'--fixtures']);
  assert.match(stdout,/固定夹具通过/);
});

test('驱动只报告轮次与证据的完成情况',()=>{
  const run={exit:{code:0,signal:null},portReleased:true,credentialsCleared:true,
    stopped:false,checks:{terminal:{status:'complete',complete:true},evidenceErrors:[],sourceUnchanged:true}};
  assert.equal(executionCompleted(run),true);
  const withBusinessDifferences={...run,checks:{...run.checks,observedDifferences:['课程缺文件']}};
  assert.equal(executionCompleted(withBusinessDifferences),true);
  assert.equal(executionCompleted({...run,exit:{code:null,signal:'SIGKILL'}}),false);
  assert.equal(executionCompleted({...run,portReleased:false}),false);
  assert.equal(executionCompleted({...run,credentialsCleared:false}),false);
  assert.equal(executionCompleted({...run,checks:{...run.checks,terminal:{complete:false,status:'interrupted'}}}),false);
});

test('验收浏览器走只读回环端口，提交和删除不会抵达实例',async t=>{
  const workspace=await fs.mkdtemp(path.join(tmpdir(),'mentory-review-'));
  t.after(()=>fs.rm(workspace,{recursive:true,force:true}));
  await fs.mkdir(path.join(workspace,'示例课'));
  await fs.writeFile(path.join(workspace,'示例课','资料.md'),'文件原字节');
  await fs.writeFile(path.join(workspace,'state.json'),JSON.stringify({courses:[{directoryName:'示例课'}]}));
  await fs.mkdir(path.join(workspace,'.model-keys'));
  await fs.writeFile(path.join(workspace,'.model-keys','fixture.key'),'test-only');
  await fs.symlink(path.join(workspace,'.model-keys','fixture.key'),path.join(workspace,'示例课','伪资料.md'));

  const requests=[];
  const upstream=http.createServer((req,res)=>{
    requests.push([req.method,req.url]);
    if(req.headers.origin && req.headers.origin!=='http://'+req.headers.host){
      res.writeHead(403);
      return res.end();
    }
    res.end('现有学生页面');
  });
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  const review=await openReview('http://127.0.0.1:'+upstream.address().port,{workspace});
  t.after(async()=>{
    const close=server=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    await Promise.all([close(review),close(upstream)]);
  });
  const endpoint='http://127.0.0.1:'+review.address().port;
  assert.equal(await (await fetch(endpoint+'/course?q=%E8%AF%BE',{headers:{origin:endpoint}})).text(),'现有学生页面');
  assert.equal((await fetch(endpoint+'/api/messages',{method:'POST',body:'不会发送'})).status,405);
  assert.equal((await fetch(endpoint+'/api/courses/test',{method:'DELETE'})).status,405);
  const view=endpoint+'/__mentory_review__/workspace';
  const entry=file=>view+'?'+new URLSearchParams({path:file});
  assert.deepEqual((await (await fetch(view)).json()).map(row=>row.name).sort(),['state.json','示例课'].sort());
  assert.equal(await (await fetch(entry('示例课/资料.md'))).text(),'文件原字节');
  assert.equal((await fetch(entry('示例课/伪资料.md'))).status,404);
  assert.equal((await fetch(entry('.model-keys/fixture.key'))).status,404);
  assert.deepEqual(requests,[['GET','/course?q=%E8%AF%BE']]);
});
