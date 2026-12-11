import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import {openSync,closeSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {paidSession} from '../scripts/live-acceptance.mjs';

async function run(root,script,args){
  const output=path.join(root,'output.json');
  const fd=openSync(output,'w');
  const child=spawn(process.execPath,[script,...args],{stdio:['ignore',fd,fd]});
  closeSync(fd);
  const [exitCode]=await once(child,'exit');
  return {exitCode,report:JSON.parse(await fs.readFile(output,'utf8'))};
}

test('真实课堂门禁及兼容入口均保留失败退出码，预检不读取凭据或写目录',async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'mentory-live-gate-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const out=path.join(root,'unused');
  for(const script of ['scripts/verify-video-product-live.mjs','scripts/verify-classroom-live.mjs']){
    const preflight=await run(root,script,['--key-file',path.join(root,'absent'),'--out',out]);
    assert.deepEqual(preflight,{exitCode:0,report:{ok:true,preflightOnly:true,livePassed:false}});
    const unauthorized=await run(root,script,['--run','--out',out]);
    assert.equal(unauthorized.exitCode,1);
    assert.equal(unauthorized.report.ok,false);
    assert.equal(unauthorized.report.livePassed,false);
    await assert.rejects(fs.stat(out),{code:'ENOENT'});
  }
});

test('单次验收统一限制原生和视频请求，结果未知也占用预算',async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'mentory-live-meter-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const file=path.join(root,'key');
  const key='sk\x2dsynthetic-only';
  await fs.writeFile(file,key,{mode:0o600});
  let calls=0;
  const session=await paidSession({'key-file':file,'max-cny':'4.03','max-seconds':'10'},{fetchImpl:async()=>{
    calls++;
    if(calls===1)throw Error('synthetic timeout');
    return Response.json({ok:true});
  }});
  const send=route=>session.fetch('https://api.deepseek.com'+route,{method:'POST',
    headers:{Authorization:'Bearer '+key},body:JSON.stringify({model:'deepseek-flash',max_tokens:1024})});
  await assert.rejects(()=>send('/anthropic/v1/messages'),/synthetic timeout/);
  assert.ok((await send('/chat/completions')).ok);
  await assert.rejects(()=>send('/chat/completions'),/费用上限/);
  assert.equal(calls,2);
  assert.deepEqual(session.report().calls.map(call=>call.status),['unknown',200]);
});
