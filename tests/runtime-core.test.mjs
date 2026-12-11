import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {bootUpstream,runtimeRequire,nativeBaseURL} from '../server/runtime/bootstrap.mjs';
import {createRuntime} from '../server/runtime/index.mjs';

await mkdir(resolve('test-results'),{recursive:true});
const root=await mkdtemp(resolve('test-results/runtime-core-'));
const keyFile=join(root,'test-key.txt');await writeFile(keyFile,'sk\x2doffline-fixture-key',{mode:0o600});

test('the Mentory profile mounts the stock DSH presets in real DS Bot sessions',async()=>{
  assert.equal(nativeBaseURL('https://api.deepseek.com'),'https://api.deepseek.com/anthropic');
  assert.equal(nativeBaseURL('https://api.deepseek.com/v1/'),'https://api.deepseek.com/anthropic');
  assert.equal(nativeBaseURL('http://127.0.0.1:1234/'),'http://127.0.0.1:1234');
  for(const name of ['dsh-agent','dsh-llm','dsh-tools','dsh-session','dsh-scope'])assert.equal(runtimeRequire(`@deepseek-ai/${name}/package.json`).version,'0.2.2-rc.1');
  // Card formatting can legitimately load the original module before the host.
  const original=await import(new URL('../.runtime/node_modules/ds-bot/src/host/parts.js',import.meta.url));
  assert.equal(typeof original.questionReply,'function');
  const up=await bootUpstream({home:join(root,'boot'),keyFile,dataDir:root,agentAccess:'workspace-write'});
  try {
    assert.ok(up.ctx.sessionController);assert.ok(up.ctx.attachments);assert.ok(up.ctx.sessionPersistence);
    assert.equal(typeof up.bots.createBot,'function');assert.equal(typeof up.bots.newPart,'function');
    const bot=await up.bots.createBot({name:'验收老师',pickModel:true});
    const agent=await up.bots.resolveAgent(up.bots.chatOf(bot.id));
    const tools=new Set(up.ctx.tools.definitions(agent).map(tool=>tool.name));
    for(const name of ['read','write','edit','glob','grep',process.platform==='win32'?'pwsh':'bash']){
      assert.ok(tools.has(name),'Bot session mounts '+name);
    }
    assert.equal(up.ctx.permissionPresets.catalog().defaultPreset,'workspace-write');
    assert.equal(typeof up.bots.contextCheckFor,'function');
  }finally{await up.close();}
});

test('real DSH adapter errors and cancellation converge without late teaching actions',async()=>{
  let hanging=false,requests=0;const sockets=new Set();
  const server=http.createServer((req,res)=>{
    if(req.url.endsWith('/models')){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({object:'list',data:[{id:'deepseek-flash',object:'model'}]}));return;}
    if(req.method==='POST'){requests++;if(hanging)return;res.writeHead(503,{'content-type':'application/json'});res.end(JSON.stringify({error:{type:'api_error',message:'受控的离线模型故障'}}));return;}
    res.writeHead(404);res.end();
  });
  server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const dataDir=join(root,'turns');let teacher={id:'runtime-offline',name:'恢复测试老师'};
  const store={updateTeacher:async(_id,p)=>Object.assign(teacher,p),getState:()=>({preferences:{pace:'慢'}}),getLearningRecords:()=>[]};
  const runtime=await createRuntime({store,config:{dataDir,keyFile,baseUrl:`http://127.0.0.1:${server.address().port}`,model:'deepseek-flash',timeoutMs:3000,maxTokens:200}});
  try {
    await assert.rejects(runtime.runTurn({teacher,messages:[{id:'failure-message',text:'请继续'}],onEvent:()=>{}}));
    assert.ok(requests>=1);const before=requests;
    hanging=true;const controller=new AbortController();let toolsCalled=0;
    const pending=runtime.runTurn({teacher,messages:[{id:'cancel-message',text:'请调用 mark 然后继续'}],signal:controller.signal,tools:[{name:'mark',description:'测试动作',parameters:{type:'object',properties:{},additionalProperties:false},execute:async()=>{toolsCalled++;return'完成';}}],onEvent:e=>{if(e.type==='status'&&e.status==='request')setTimeout(()=>controller.abort(new Error('测试取消')),20);}});
    await assert.rejects(pending,/测试取消/);assert.equal(toolsCalled,0);assert.ok(requests>=before);
    hanging=false;
    await assert.rejects(runtime.runTurn({teacher,messages:[{id:'after-cancel',text:'取消后重新提问'}],onEvent:()=>{}}),error=>!/上一轮/.test(error.message));
    hanging=true;let closePromise;
    const closingTurn=runtime.runTurn({teacher,messages:[{id:'close-active',text:'关闭时应中止'}],onEvent:e=>{if(e.type==='status'&&e.status==='request')queueMicrotask(()=>{closePromise=runtime.close();});}});
    await assert.rejects(closingTurn,/关闭/);await closePromise;
    await assert.rejects(runtime.runTurn({teacher,messages:[{text:'不应在关闭后开始'}]}),/关闭/);
  }finally{await runtime.close();for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));}
});
