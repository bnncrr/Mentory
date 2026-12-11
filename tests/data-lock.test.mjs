import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import {spawn} from 'node:child_process';import{once}from'node:events';import{createApp}from'../server/app.mjs';import{acquireDataLock}from'../server/data-lock.mjs';
import {setTimeout as delay} from 'node:timers/promises';
const folder=async()=>{await fs.mkdir(path.resolve('test-results'),{recursive:true});return fs.mkdtemp(path.resolve('test-results/data-lock-'));};
test('第二个服务在初始化前被拒绝，原run不会被误标中断或改写',async()=>{
 const dataDir=await folder(),app=await createApp({dataDir,port:0,mock:true});
 try{await app.store.saveRun({id:'still-running',teacherId:'advisor',status:'running'});const before=await fs.readFile(app.store.stateFile,'utf8');await assert.rejects(()=>createApp({dataDir,port:0,mock:true}),{code:'DATA_DIR_IN_USE'});assert.equal(await fs.readFile(app.store.stateFile,'utf8'),before);assert.equal(app.store.getRun('still-running').status,'running');}finally{await app.close();}
 const next=await createApp({dataDir,port:0,mock:true});assert.equal(next.store.getRun('still-running').status,'interrupted');await next.close();
});
test('进程被SIGKILL后内核自动释放数据锁，不需要删除文件或等待过期',async()=>{
 const dataDir=await folder(),moduleUrl=new URL('../server/data-lock.mjs',import.meta.url).href;
 const ready=path.join(dataDir,'test-child-ready');
 const script=`import {acquireDataLock} from ${JSON.stringify(moduleUrl)};
import {writeFile} from 'node:fs/promises';
const lock=await acquireDataLock(${JSON.stringify(dataDir)});
process.once('SIGTERM',()=>void lock.close());
await writeFile(${JSON.stringify(ready)},String(process.pid));
setInterval(()=>{},1000);`;
 const child=spawn(process.execPath,['--input-type=module','-e',script],{stdio:['ignore','inherit','inherit']});
 const exited=once(child,'exit');
 try {
  await once(child,'spawn');
  let pid;
  for(let index=0;index<200 && !pid && child.exitCode===null;index++){
   pid=await fs.readFile(ready,'utf8').catch(()=>null);
   if(!pid)await delay(30);
  }
  assert.equal(pid,String(child.pid));
  await assert.rejects(()=>acquireDataLock(dataDir),{code:'DATA_DIR_IN_USE'});
  child.kill('SIGKILL');
  await exited;
  const lock=await acquireDataLock(dataDir);
  await lock.close();
 } finally {
  if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL');
  await exited.catch(()=>{});
 }
});
