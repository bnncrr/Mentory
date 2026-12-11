import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { modelCatalog, modelRegistrations, resolveModelSelection } from '../server/model-selection.mjs';
import { connectionModelRevision, discoverModels, restoreConnections, saveConnection } from '../server/connections.mjs';

test('DeepSeek exposes enabled native levels, preserves model features and rejects invalid selections', () => {
  const config = { model: 'deepseek-flash', protocol: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' };
  const [flash, pro] = modelCatalog(config);
  assert.deepEqual([flash.id, pro.id], ['deepseek-flash', 'deepseek-v4-pro']);
  for (const model of [flash, pro]) {
    assert.deepEqual(model.efforts.map(option => option.id), ['low', 'high', 'max']);
    assert.equal(model.defaultEffort, 'max');
  }
  assert.equal(flash.supportsImages, true);
  assert.equal(pro.supportsImages, false);
  assert.equal(modelCatalog({...config,supportsImages:false})[0].supportsImages, false);
  assert.equal(modelCatalog({...config,model:pro.id,supportsImages:true})[0].supportsImages, false);
  assert.equal(modelRegistrations(config)[0].systemPromptUpdate, 'in-history');
  assert.equal(modelRegistrations(config)[0].maxTokens, undefined);
  assert.equal(modelRegistrations({...config,maxTokens:18000})[0].maxTokens, 18000);
  assert.deepEqual(resolveModelSelection(config), {model:flash.id,effort:'max'});
  assert.deepEqual(resolveModelSelection(config,{model:pro.id,effort:'low'}), {model:pro.id,effort:'low'});
  for(const effort of ['off','medium','ultra',null]) {
    assert.throws(()=>resolveModelSelection(config,{model:flash.id,effort}),{status:400});
  }
  assert.deepEqual(resolveModelSelection(config,{model:'removed',effort:'low'},{fallback:true}),{model:flash.id,effort:'max'});
});

test('a matching model id on another protocol or endpoint does not inherit official capabilities', () => {
  const native = { protocol:'deepseek',baseUrl:'http://127.0.0.1:1991',model:'deepseek-flash' };
  assert.equal(modelCatalog(native).length, 1);
  assert.throws(()=>resolveModelSelection(native,{model:'deepseek-v4-pro'}),{status:400});
  const openai = { protocol:'openai-responses',baseUrl:'https://api.openai.com/v1',model:'o3-mini' };
  assert.deepEqual(modelCatalog(openai)[0].efforts.map(option => option.id), ['low','medium','high']);
  assert.equal(resolveModelSelection(openai).effort,'high');
  assert.deepEqual(modelRegistrations(openai)[0].reasoningEfforts,{low:'low',medium:'medium',high:'high'});
  for(const config of [{...openai,baseUrl:native.baseUrl},{...openai,protocol:'openai-completions'}]) {
    assert.deepEqual(resolveModelSelection(config),{model:'o3-mini',effort:null});
    assert.equal(modelRegistrations(config)[0].reasoningEfforts,undefined);
    assert.throws(()=>resolveModelSelection(config,{effort:'high'}),{status:400});
  }
  for(const [protocol,baseUrl] of [
    ['openai-completions','https://api.deepseek.com.example/v1'],
    ['openai-responses','https://api.deepseek.com/another-tenant'],
    ['anthropic-messages','https://api.deepseek.com/v1'],
    ['openai-completions','https://api.deepseek.com/anthropic'],
  ]) {
    const alternative={protocol,baseUrl,model:'deepseek-flash'};
    assert.equal(resolveModelSelection(alternative).effort,null);
    assert.deepEqual(modelCatalog(alternative).map(model=>model.id),['deepseek-flash']);
  }
});

test('the official retired Flash names keep their actual route and capabilities without duplicate menu entries', () => {
  for (const alias of ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']) {
    const config={protocol:'deepseek',baseUrl:'https://api.deepseek.com',model:alias};
    restoreConnections(config);
    assert.deepEqual(modelCatalog(config).map(model=>model.id),[alias,'deepseek-v4-pro']);
    assert.deepEqual(resolveModelSelection(config),{model:alias,effort:'max'});
    const model=modelRegistrations(config)[0];
    assert.equal(model.id,alias);
    assert.deepEqual(model.inputModalities,['text','image']);
    assert.equal(model.maxTokens,undefined);
    const ordinary={...config,model:'deepseek-flash',discoveredModels:[alias,'deepseek-flash','deepseek-v4-pro']};
    assert.deepEqual(modelCatalog(ordinary).map(model=>model.id),['deepseek-flash','deepseek-v4-pro']);
    assert.equal(resolveModelSelection({...config,baseUrl:'http://127.0.0.1:8080'}).effort,null);
  }
});

test('a discovered list follows the saved endpoint and credential, survives restart, and cannot be injected by a client', async t => {
  const provider = http.createServer((_req,res)=>{
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({data:[{id:'lesson-a'},{id:'lesson-b'},{id:'unexpected id'},{id:'lesson-b'}]}));
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-models-'));
  t.after(async()=>{
    provider.closeAllConnections();
    await new Promise(resolve=>provider.close(resolve));
    await fs.rm(dataDir,{recursive:true,force:true});
  });
  const config = {dataDir,model:'deepseek-flash',baseUrl:'https://api.deepseek.com'};
  restoreConnections(config);
  let saved;
  const store = {async updateConfig(state){saved=state;},hasClassroomHistory:()=>false,hasModelRun:()=>false,latestConnectionInference:()=>undefined};
  const baseUrl='http://127.0.0.1:'+provider.address().port;
  const draft={id:'new',protocol:'openai-completions',model:'lesson-a',baseUrl,apiKey:'fixture-one'};
  assert.deepEqual((await discoverModels(config,draft)).models,['lesson-a','lesson-b']);
  assert.equal(config.model,'deepseek-flash');
  await saveConnection(config,store,{...draft,discoveredModels:['injected']});
  assert.deepEqual(modelCatalog(config).map(model=>model.id),['lesson-a','lesson-b']);
  const restarted={dataDir};
  restoreConnections(restarted,saved);
  assert.deepEqual(modelCatalog(restarted).map(model=>model.id),['lesson-a','lesson-b']);
  const initialRevision=connectionModelRevision(config);
  assert.equal(initialRevision,connectionModelRevision(restarted));
  await saveConnection(restarted,store,{id:config.id,apiKey:'fixture-two',discoveredModels:['injected']});
  assert.notEqual(initialRevision,connectionModelRevision(restarted));
  const stale={id:config.id,profileRevision:initialRevision,model:'lesson-before-refresh'};
  await assert.rejects(saveConnection(restarted,store,stale),{status:409});
  await assert.rejects(discoverModels(restarted,stale),{status:409});
  assert.deepEqual(modelCatalog(restarted).map(model=>model.id),['lesson-a']);
  await discoverModels(restarted,{id:config.id});
  await saveConnection(restarted,store,{id:config.id,baseUrl:baseUrl+'/alternate',apiKey:'fixture-two'});
  assert.deepEqual(modelCatalog(restarted).map(model=>model.id),['lesson-a']);
});

test('overlapping discovery in two settings tabs preserves each endpoint’s own list and credential', async t => {
  let releaseFirst, firstArrived;
  const release = new Promise(resolve=>{releaseFirst=resolve;});
  const arrived = new Promise(resolve=>{firstArrived=resolve;});
  const seen=[];
  const provider = http.createServer(async(req,res)=>{
    seen.push([req.url,req.headers.authorization]);
    const service=req.url.split('/')[1];
    if(service==='alpha'){firstArrived();await release;}
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({data:[{id:service+'-model'},{id:service+'-second'}]}));
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-tabs-'));
  t.after(async()=>{
    releaseFirst();
    provider.closeAllConnections();
    await new Promise(resolve=>provider.close(resolve));
    await fs.rm(dataDir,{recursive:true,force:true});
  });
  const config={dataDir,model:'deepseek-flash',baseUrl:'https://api.deepseek.com'};
  restoreConnections(config);
  const draft = service=>({id:'new',model:service+'-model',protocol:'openai-completions',
    baseUrl:'http://127.0.0.1:'+provider.address().port+'/'+service,apiKey:'fixture-'+service});
  const first=discoverModels(config,draft('alpha'));
  await arrived;
  await discoverModels(config,draft('beta'));
  releaseFirst();
  await first;
  for (const service of ['beta','alpha']) {
    await saveConnection(config,{async updateConfig(){},hasClassroomHistory:()=>false,hasModelRun:()=>false,latestConnectionInference:()=>undefined},draft(service));
    assert.deepEqual(modelCatalog(config).map(model=>model.id),[service+'-model',service+'-second']);
    await discoverModels(config,{id:config.id});
  }
  assert.deepEqual(seen,[
    ['/alpha/models','Bearer fixture-alpha'],['/beta/models','Bearer fixture-beta'],
    ['/beta/models','Bearer fixture-beta'],['/alpha/models','Bearer fixture-alpha'],
  ]);
});
