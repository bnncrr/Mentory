import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { createApp } from '../server/app.mjs';
import { inferenceRevision } from '../server/connections.mjs';

// An unrelated product is configured on the same machine.
process.env.DEEPSEEK_API_KEY = 'sk\x2dfixture-other-product';
delete process.env.MINDALONG_API_KEY;

function stream(res, protocol, model) {
  res.writeHead(200, {'content-type':'text/event-stream'});
  const send = event => res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
  if (protocol==='openai-completions') {
    for (const [delta,finish_reason] of [[{role:'assistant',content:'收到本课问题。'},null],[{},'stop']]) {
      res.write('data: '+JSON.stringify({id:'chatcmpl-1',object:'chat.completion.chunk',created:1,model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
    }
    res.write('data: [DONE]\n\n');
  } else if (protocol==='openai-responses') {
    const response={id:'resp_1',model,created_at:1,status:'completed',output:[],usage:{input_tokens:10,output_tokens:5,total_tokens:15}};
    const item={id:'msg_1',role:'assistant',type:'message',content:[],status:'in_progress'};
    send({type:'response.created',response:{...response,status:'in_progress'}});
    send({type:'response.output_item.added',output_index:0,item});
    send({type:'response.content_part.added',item_id:item.id,output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}});
    send({type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:'收到本课问题。'});
    const done={...item,status:'completed',content:[{type:'output_text',text:'收到本课问题。',annotations:[]}]};
    send({type:'response.output_item.done',output_index:0,item:done});
    send({type:'response.completed',response:{...response,output:[done]}});
  } else {
    send({type:'message_start',message:{id:'msg_1',type:'message',role:'assistant',model,content:[],usage:{input_tokens:10,output_tokens:0}}});
    send({type:'content_block_start',index:0,content_block:{type:'text',text:''}});
    send({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'收到本课问题。'}});
    send({type:'content_block_stop',index:0});
    send({type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:5}});
    send({type:'message_stop'});
  }
  res.end();
}

test('saved connections drive the real Harness protocols and keep credentials scoped across restart', async t => {
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-connections-'));
  const calls=[], catalogRequests=[];
  let extraModels=[], rejectInference=false;
  const model='acme/lesson-v1';
  const provider=http.createServer(async(req,res)=>{
    if(req.method==='GET'&&req.url.includes('/models')){
      catalogRequests.push({url:req.url,bearer:req.headers.authorization,apiKey:req.headers['x-api-key']});
      const capabilities={effort:{supported:true,high:{supported:true},max:{supported:true}},
        thinking:{supported:true,types:{adaptive:{supported:true}}}};
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{id:model,capabilities},...extraModels]}));return;
    }
    const body=JSON.parse(await Array.fromAsync(req).then(parts=>Buffer.concat(parts).toString('utf8')));
    const protocol=req.url.endsWith('/chat/completions')?'openai-completions':req.url.endsWith('/responses')?'openai-responses':'anthropic-messages';
    calls.push({protocol,model:body.model,tools:body.tools,auth:req.headers.authorization||req.headers['x-api-key'],
      effort:body.output_config?.effort,thinking:body.thinking?.type});
    if(rejectInference){
      res.writeHead(401,{'content-type':'application/json'});
      res.end(JSON.stringify({error:{message:'Fixture inference permission denied',type:'authentication_error'}}));return;
    }
    stream(res,protocol,body.model);
  });
  await new Promise(r=>provider.listen(0,'127.0.0.1',r));
  const host='http://127.0.0.1:'+provider.address().port;
  const keyDir=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-external-key-'));
  t.after(()=>fs.rm(keyDir,{recursive:true,force:true}));
  const keyFile=path.join(keyDir,'external.key');
  await fs.writeFile(keyFile,'sk\x2dfixture-legacy',{mode:0o600});
  let app=await createApp({port:0,mock:false,dataDir,keyFile,baseUrl:host,timeoutMs:10000});
  let base=await app.listen();
  t.after(async()=>{await app.close();provider.closeAllConnections();await new Promise(r=>provider.close(r));await fs.rm(dataDir,{recursive:true,force:true});});
  const api=async(route,input)=>{
    const res=await fetch(base+route,input===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
    return {status:res.status,body:await res.json()};
  };
  const initial=(await api('/api/state')).body.config;
  assert.equal(initial.configured,true);
  assert.equal(initial.model,'deepseek-flash');
  assert.equal(initial.keyFile,undefined);
  assert.deepEqual((await api('/api/settings/test',{id:'default'})).body.models,[model]);
  assert.equal(catalogRequests.at(-1).bearer,'Bearer sk\x2dfixture-legacy');
  assert.equal((await api('/api/settings/test',{id:'new',protocol:'openai-completions',baseUrl:host,model})).status,200);
  assert.equal(catalogRequests.at(-1).bearer,undefined);
  const waitForRun=async id=>{
    let run;
    for(let i=0;i<300;i++){
      run=(await api('/api/runs/'+id)).body;
      if(['error','complete','cancelled'].includes(run.status))break;
      await new Promise(r=>setTimeout(r,30));
    }
    return run;
  };
  const legacyTurn=await api('/api/messages',{teacherId:'advisor',text:'合成外部凭据检查。',requestId:'legacy-key'});
  assert.equal(legacyTurn.status,200);
  assert.equal((await waitForRun(legacyTurn.body.runId)).inference?.status,'ready');
  const savedLegacy=await api('/api/settings',{id:'default'});
  assert.equal(savedLegacy.body.inferenceStatus,'ready');
  assert.equal(savedLegacy.body.modelListRead,true);
  let first, activeId='default';
  for(const protocol of ['openai-completions','anthropic-messages','openai-responses']){
    const key='fixture-token-'+protocol;
    const baseUrl=host+(protocol==='anthropic-messages'?'':'/v1');
    const draft={id:'new',protocol,baseUrl,model,apiKey:key,supportsImages:false};
    const listed=await api('/api/settings/test',draft);
    assert.deepEqual(listed.body.models,[model]);
    assert.equal(catalogRequests.at(-1)[protocol==='anthropic-messages'?'apiKey':'bearer'],protocol==='anthropic-messages'?key:'Bearer '+key);
    assert.equal((await api('/api/state')).body.config.id,activeId);
    const result=await api('/api/settings',draft);
    assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(JSON.stringify(result.body).includes(key),false);
    activeId=result.body.id;
    const message=await api('/api/messages',{teacherId:'advisor',text:'请确认你收到这个问题。',requestId:'probe-'+protocol,
      connectionConsent:result.body.pendingConnectionConsent?.id});
    assert.equal(message.status,200);
    const run=await waitForRun(message.body.runId);
    assert.equal(run.status,'complete',run.error);
    first ??= {id:result.body.id,catalogRevision:result.body.modelRevision,runId:run.id};
    assert.ok(calls.some(c=>c.protocol===protocol&&c.model===model&&c.tools?.length&&[key,'Bearer '+key].includes(c.auth)));
    if(protocol==='anthropic-messages'){
      assert.ok(calls.some(c=>c.protocol===protocol&&c.effort==='max'&&c.thinking==='adaptive'));
    }
  }
  process.env.MENTORY_API_KEY='fixture-product-variable';
  t.after(()=>{delete process.env.MENTORY_API_KEY;});
  assert.deepEqual((await api('/api/settings/test',{id:'default'})).body.models,[model]);
  assert.equal(catalogRequests.at(-1).bearer,'Bearer fixture-product-variable');
  assert.equal((await api('/api/state')).body.config.connections.find(profile=>profile.id==='default').inferenceStatus,'ready');
  const reactivated=await api('/api/settings',{id:'default'});
  assert.equal(reactivated.body.inferenceStatus,'unverified');
  assert.equal(reactivated.body.modelListRead,true);
  const forbidden=await api('/api/settings/test',{id:first.id,baseUrl:'https://example.invalid/v1',model});
  assert.equal(forbidden.status,400);
  assert.match(forbidden.body.error,/粘贴 API Key/);
  const privateDir=path.join(dataDir,'.model-keys');
  const files=(await fs.readdir(privateDir)).filter(name=>name.endsWith('.key'));
  assert.equal(files.length,3);
  assert.equal((await fs.stat(path.join(privateDir,files[0]))).mode&0o777,0o600);
  assert.doesNotMatch(await fs.readFile(path.join(dataDir,'state.json'),'utf8'),/fixture-token-/);
  assert.equal((await fetch(base+'/files/.model-keys/'+files[0])).status,404);
  assert.equal((await fs.stat(path.join(privateDir,'classroom-scope'))).mode&0o777,0o600);
  assert.equal((await fetch(base+'/files/.model-keys/classroom-scope')).status,404);
  await app.close();
  app=await createApp({port:0,mock:false,dataDir,keyFile});
  base=await app.listen();
  const recovered=(await api('/api/state')).body.config;
  assert.equal(recovered.connections.length,4);
  const switched=await api('/api/settings',{id:first.id});
  assert.equal(switched.body.id,first.id);
  assert.equal(switched.body.inferenceStatus,'ready');
  assert.deepEqual((await api('/api/settings/test',{id:first.id})).body.models,[model]);
  assert.equal(catalogRequests.at(-1).bearer,'Bearer fixture-token-openai-completions');
  const beforeRefresh=calls.length;
  extraModels=[{id:'another-lesson-model'}];
  assert.deepEqual((await api('/api/settings/test',{id:first.id})).body.models,[model,'another-lesson-model']);
  const refreshed=await api('/api/settings',{id:first.id,profileRevision:switched.body.modelRevision});
  assert.equal(refreshed.body.inferenceStatus,'ready');
  assert.equal(refreshed.body.modelListRead,true);
  assert.notEqual(refreshed.body.modelRevision,switched.body.modelRevision);
  assert.deepEqual(refreshed.body.pendingConnectionConsent,switched.body.pendingConnectionConsent);
  assert.equal(calls.length,beforeRefresh);
  rejectInference=true;
  const denied=await api('/api/messages',{teacherId:'advisor',text:'合成鉴权失败测试',requestId:'denied',
    connectionConsent:refreshed.body.pendingConnectionConsent?.id});
  assert.equal(denied.status,200);
  assert.equal((await waitForRun(denied.body.runId)).inference?.status,'unauthorized');
  const afterDenial=calls.length;
  extraModels=[{id:'new-lesson-model'}];
  assert.equal((await api('/api/settings/test',{id:first.id})).status,200);
  const updated=await api('/api/settings',{id:first.id,apiKey:'fixture-token-openai-completions'});
  assert.equal(updated.body.inferenceStatus,'unauthorized');
  assert.equal(updated.body.modelListRead,true);
  assert.equal(calls.length,afterDenial);
  const rekeyed=await api('/api/settings',{id:first.id,apiKey:'fixture-rotated-key'});
  assert.equal(rekeyed.body.inferenceStatus,'unverified');
  assert.equal(rekeyed.body.modelListRead,false);
  const edited=await api('/api/settings',{id:first.id,baseUrl:host+'/another',apiKey:'fixture-new-endpoint'});
  assert.equal(edited.status,200);
  assert.equal(edited.body.id,first.id);
  assert.equal(edited.body.inferenceStatus,'unverified');
  assert.equal(edited.body.modelListRead,false);
  assert.notEqual(edited.body.pendingConnectionConsent.id,switched.body.pendingConnectionConsent.id);
  const refused=await api('/api/messages',{teacherId:'advisor',text:'合成旧确认测试',
    connectionConsent:switched.body.pendingConnectionConsent.id});
  assert.equal(refused.status,409);
  assert.equal(refused.body.code,'MODEL_CONNECTION_CONSENT_REQUIRED');
});

test('inference receipts depend on the selected model and effective connection capabilities',()=>{
  const base={id:'fixture',baseUrl:'http://127.0.0.1:12345',protocol:'anthropic-messages',
    model:'lesson',supportsImages:true,secretRef:'credential-a'};
  const revision=inferenceRevision(base);
  assert.equal(inferenceRevision({...base,discoveredModels:['lesson','unrelated']}),revision);
  assert.notEqual(inferenceRevision({...base,discoveredModels:[{id:'lesson',supportsImages:false}]}),revision);
  assert.notEqual(inferenceRevision({...base,discoveredModels:[{id:'lesson',efforts:['high']}]}),revision);
  assert.notEqual(inferenceRevision({...base,discoveredModels:['lesson','alternate']},'alternate'),revision);
  for(const edit of [{model:'new-lesson'},{baseUrl:base.baseUrl+'/other'},{protocol:'openai-completions'},
    {supportsImages:false},{secretRef:'credential-b'}]){
    assert.notEqual(inferenceRevision({...base,...edit}),revision);
  }
});

test('a foreign environment key leaves the setup empty and the local keyless profile survives restart',async t=>{
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-keyless-'));
  const keyDir=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-empty-key-'));
  t.after(()=>fs.rm(keyDir,{recursive:true,force:true}));
  const keyFile=path.join(keyDir,'empty.key');
  await fs.writeFile(keyFile,'');
  let app=await createApp({mock:false,dataDir,keyFile,port:0});
  let url=await app.listen();
  t.after(async()=>{await app.close();await fs.rm(dataDir,{recursive:true,force:true});});
  const send=input=>fetch(url+'/api/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
  const state=async()=>(await(await fetch(url+'/api/state')).json()).config;
  assert.equal((await state()).configured,false);
  assert.equal((await state()).hasCredential,false);
  assert.equal((await send({id:'default'})).status,400);
  assert.equal((await send({id:'new',protocol:'openai-completions',baseUrl:'https://example.invalid/v1',model:'a'})).status,400);
  assert.equal((await state()).id,'default');
  await app.close();
  process.env.MENTORY_API_KEY='fixture-product-default';
  t.after(()=>{delete process.env.MENTORY_API_KEY;});
  app=await createApp({mock:false,dataDir,keyFile,port:0});url=await app.listen();
  const configured=await state();
  assert.equal(configured.configured,true);
  assert.equal(configured.hasCredential,true);
  assert.doesNotMatch(JSON.stringify(configured),/fixture-product-default/);
  const local=await send({id:'new',protocol:'openai-completions',baseUrl:'http://127.0.0.1:11434/v1',model:'local'});
  assert.equal(local.status,200);
  const selected=await local.json();assert.equal(selected.hasCredential,false);
  await app.close();app=await createApp({mock:false,dataDir,keyFile,port:0});url=await app.listen();
  assert.equal((await state()).configured,true);assert.equal((await state()).id,selected.id);
});

test('all official DeepSeek API formats send enabled reasoning at the selected effort using their own connection', async t => {
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-official-formats-'));
  const calls=[];
  const provider=http.createServer(async(req,res)=>{
    const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    const protocol=req.url.endsWith('/chat/completions')?'openai-completions':req.url.endsWith('/responses')?'openai-responses':'anthropic-messages';
    calls.push({protocol,body,path:req.url,auth:req.headers['x-api-key']||req.headers.authorization});
    stream(res,protocol,body.model);
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const local='http://127.0.0.1:'+provider.address().port;
  const fetchOriginal=globalThis.fetch;
  // Exercise the real adapter and SDK for the declared official URL. Redirect
  // only the final test transport to the loopback fixture; no real credential.
  t.mock.method(globalThis,'fetch',(input,init)=>{
    const url=new URL(input instanceof Request ? input.url : input);
    if(url.origin!=='https://api.deepseek.com') return fetchOriginal(input,init);
    const request=new Request(input,init);
    return fetchOriginal(new Request(local+url.pathname+url.search,request));
  });
  const app=await createApp({dataDir,keyFile:'',port:0,mock:false,timeoutMs:10000});
  t.after(async()=>{
    await app.close();
    provider.closeAllConnections();
    await new Promise(resolve=>provider.close(resolve));
    await fs.rm(dataDir,{recursive:true,force:true});
  });
  const base=await app.listen();
  async function api(route,input) {
    const response=await fetch(base+route,input===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
    const result=await response.json();
    assert.ok(response.ok,result.error);
    return result;
  }
  for(const [protocol,root] of [
    ['openai-completions','https://api.deepseek.com/v1'],
    ['openai-responses','https://api.deepseek.com'],
    ['anthropic-messages','https://api.deepseek.com/anthropic'],
  ]) {
    const key='fixture-'+protocol;
    const profile=await api('/api/settings',{id:'new',model:'deepseek-flash',protocol,baseUrl:root,apiKey:key});
    assert.equal(profile.protocol,protocol);
    assert.equal(profile.baseUrl,root);
    const choices=await api('/api/teachers/advisor/model');
    assert.equal(choices.selection.effort,'max');
    for(const [model,effort] of [['deepseek-flash','max'],['deepseek-v4-pro','low']]) {
      const offered=choices.models.find(item=>item.id===model);
      assert.deepEqual(offered.efforts.map(item=>item.id),['low','high','max']);
      assert.equal(offered.supportsImages,model==='deepseek-flash');
      const {runId}=await api('/api/messages',{teacherId:'advisor',text:'请确认收到。',requestId:protocol+model,
        connectionConsent:profile.pendingConnectionConsent?.id,
        ...(effort==='max'?{}:{connectionId:choices.connectionId,modelSelection:{model,effort}})});
      let run;
      for(let i=0;i<350;i++) {
        run=await api('/api/runs/'+runId);
        if(['error','complete','cancelled'].includes(run.status)) break;
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      assert.equal(run.status,'complete',run.error);
      const call=calls.find(item=>item.protocol===protocol&&item.body.model===model);
      assert.ok(call);
      assert.equal(new URL(call.path,local).pathname,{'openai-completions':'/v1/chat/completions','openai-responses':'/responses',
        'anthropic-messages':'/anthropic/v1/messages'}[protocol]);
      assert.equal(call.auth,protocol==='anthropic-messages'?key:'Bearer '+key);
      if(protocol==='openai-completions') {
        assert.equal(call.body.thinking.type,'enabled');
        assert.equal(call.body.reasoning_effort,effort);
      } else if(protocol==='anthropic-messages') {
        assert.equal(call.body.thinking.type,'adaptive');
        assert.equal(call.body.output_config.effort,effort);
      } else {
        assert.equal(call.body.reasoning.effort,effort);
      }
      assert.equal(call.body.max_tokens??call.body.max_output_tokens,256000);
    }
    assert.equal((await api('/api/state')).config.id,profile.id);
  }
});
