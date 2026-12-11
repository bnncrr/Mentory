import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createApp} from '../server/app.mjs';
import {modelUsage} from '../server/model-usage.mjs';

const when=Date.parse('2026-07-24T15:00:00Z');
const usage={inputTokens:100,cacheReadTokens:25,cacheWriteTokens:5,outputTokens:20,reasoningTokens:8,totalTokens:150};
const event=(type,data,time=when)=>({type,time,data});
const chunk=u=>[{type:'chunk',chunk:{type:'usage',usage:u}}];
function turn(n,model='model-a',receipt=usage){
  const step={turn:n,step:1};
  return [event('turn/start',{turn:n}),event('step/start',step),
    event('assistant/message',{...step,message:{source:{model,provider:'test'},content:[{type:'text',text:'private-message-body'}]},usage:receipt,stream:receipt?chunk(receipt):[]}),
    event('step/end',step),event('turn/end',{turn:n})];
}
async function session(dir,id,events,{version=4,seed=false}={}){
  const folder=path.join(dir,'harness/sessions/project',id);
  await fs.mkdir(folder,{recursive:true});
  const file=path.join(folder,'session.v'+version+'.jsonl');
  await fs.writeFile(file,[{type:'session',id,isSeeded:seed,version},...events].map(e=>JSON.stringify(e)).join('\n')+'\n');
  return file;
}
function total(data,key){return data.buckets.reduce((s,b)=>s+b[key],0);}

test('原生持久回执按会话和模型归类，换段、重试和课堂副本不会重复计入',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-native-usage-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const roster={teachers:[{id:'a',name:'课程老师',course:'概率',sessions:['private','continued']}],
    groups:[{id:'g',name:'讨论',course:'概率',roomId:'r'}],completed:[{day:when,contact:'a',model:'other',usage}]};
  const store={dataDir:root,getUsageRoster:()=>roster};
  const bot=path.join(root,'harness/bot');await fs.mkdir(bot,{recursive:true});
  await fs.writeFile(path.join(bot,'state.json'),JSON.stringify({rooms:{r:{id:'r',sessions:{botA:'group-a'},segments:{botB:[{sessionId:'group-b'}]}}}}));
  await session(root,'private',turn(1),{version:3});
  const old=await session(root,'private',[...turn(1),event('session/end-seed',{}),...turn(2,'model-a',null)]);
  // Tagged, forked history belongs to its original session.
  await session(root,'continued',[...turn(1),event('session/end-seed',{inherited:true}),...turn(3,'model-b')],{seed:true});
  await session(root,'group-a',turn(1,'group-model'));
  const retried=turn(1,'group-model');
  retried.splice(2,0,event('assistant/attempt',{turn:1,step:1,stream:chunk(usage)}),
    event('llm/retry',{turn:1,step:1}),event('llm/retry-started',{turn:1,step:1}));
  await session(root,'group-b',retried);
  await session(root,'unrelated-helper',turn(1));
  let data=await modelUsage(store);
  assert.equal(data.source,'native');assert.equal(data.unreadable,0);
  assert.equal(total(data,'recorded'),4);assert.equal(total(data,'missing'),1);
  assert.equal(total(data,'input'),650);assert.equal(total(data,'output'),100);
  assert.equal(data.buckets.filter(b=>b.contact==='g').reduce((n,b)=>n+b.recorded,0),2);
  assert.ok(!JSON.stringify(data).includes('private-message-body'));
  assert.ok(!JSON.stringify(data).includes('other'));
  // Appending to a live log must invalidate cached metadata.
  await fs.appendFile(old,turn(4,'model-a').map(e=>JSON.stringify(e)).join('\n')+'\n');
  data=await modelUsage(store);assert.equal(total(data,'recorded'),5);
  const interrupted=path.join(root,'harness/sessions/project','continued','session.v4.jsonl');
  await fs.appendFile(interrupted,'{"type":"assistant/m');
  assert.equal((await modelUsage(store)).unreadable,0);
  assert.equal(total(await modelUsage(store),'recorded'),5);
  await fs.appendFile(interrupted,'\n');
  assert.equal((await modelUsage(store)).unreadable,1);
});

test('完整零回执、缺失回执与跨本地午夜按稳定课程身份分别计入',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-local-usage-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const course='calculus-a', other='calculus-b';
  const roster={teachers:[{id:'a',name:'老师',course:'数学',courseId:course,sessions:['first']},
    {id:'b',name:'老师',course:'数学',courseId:other,sessions:['second']},
    {id:'advisor',name:'班主任',courseId:null,sessions:['head']}],
    groups:[{id:'g',name:'讨论',courseId:course,roomId:'g'}],completed:[]};
  const store={dataDir:root,getUsageRoster:()=>roster};
  const bot=path.join(root,'harness/bot');await fs.mkdir(bot,{recursive:true});
  await fs.writeFile(path.join(bot,'state.json'),JSON.stringify({rooms:{g:{id:'g'}}}));
  const localMidnight=Date.parse('2026-07-24T16:00:00Z');
  const timed=(events,time)=>events.map(event=>({...event,time}));
  await session(root,'first',timed(turn(1),localMidnight-1));
  await session(root,'second',timed(turn(1,'model-a',{inputTokens:0,outputTokens:0,totalTokens:0}),localMidnight));
  await session(root,'g',timed(turn(1),localMidnight));
  await session(root,'head',timed(turn(1,'model-a',{totalTokens:0}),localMidnight));
  const report=await modelUsage(store,{timeZone:'Asia/Shanghai'});
  const rows=Object.fromEntries(report.buckets.map(row=>[row.contact,row]));
  assert.equal(rows.a.day,'2026-07-24');
  assert.equal(rows.b.day,'2026-07-25');
  assert.equal(rows.b.recorded,1);assert.equal(rows.b.input+rows.b.output,0);
  assert.equal(rows.advisor.recorded,0);assert.equal(rows.advisor.missing,1);
  assert.equal(rows.g.input+rows.g.output,150);
  assert.equal(rows.a.input,130);
  assert.deepEqual(report.contacts.map(({id,courseId})=>[id,courseId]),[['a',course],['b',other],['advisor',null],['g',course]]);
  const utc=await modelUsage(store,{timeZone:'UTC'});
  assert.ok(utc.buckets.every(row=>row.day==='2026-07-24'),'cached receipt timestamps remain independent of zone');
});

test('设置 API 可在没有模型连接时查到旧轮次回执，回复副本及重试复制值只取一次',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-saved-usage-'));
  const app=await createApp({dataDir:root,port:0,mock:true});
  t.after(async()=>{await app.close();await fs.rm(root,{recursive:true,force:true});});
  const url=await app.listen(), now=new Date().toISOString();
  const get=()=>fetch(url+'/api/settings/model-usage').then(r=>r.json());
  assert.deepEqual((await get()).buckets,[]);
  await app.store.saveRun({id:'first',teacherId:'advisor',createdAt:now,status:'complete',usage,modelSelection:{model:'model-x'}});
  await app.store.addMessage('advisor',{id:'answer',role:'assistant',runId:'first',usage,text:'private-message-body'});
  await app.store.saveRun({id:'retry',teacherId:'advisor',createdAt:now,status:'complete',retryOf:'first',usage});
  await app.store.saveRun({id:'demo',teacherId:'advisor',createdAt:now,status:'complete',usage:{totalTokens:0}});
  const data=await get();assert.equal(data.source,'saved');
  assert.equal(total(data,'recorded'),1);assert.equal(total(data,'missing'),2);
  assert.equal(total(data,'input'),130);assert.equal(total(data,'output'),20);
  assert.ok(!JSON.stringify(data).includes('private-message-body'));
});
