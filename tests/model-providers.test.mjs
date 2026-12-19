import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {createApp} from '../server/app.mjs';
import {providers} from '../server/model-providers.mjs';
import {discoverModels,readConnectionKey} from '../server/connections.mjs';

test('离线目录只允许在指定协议和目的地显式选择环境变量',async t=>{
  assert.deepEqual(providers.map(p=>p.id),['deepseek','openai','anthropic','openrouter','gemini','siliconflow','ark','ollama','custom']);
  assert.deepEqual(providers.flatMap(p=>p.environment),['DEEPSEEK_API_KEY','OPENAI_API_KEY','ANTHROPIC_API_KEY','OPENROUTER_API_KEY','GEMINI_API_KEY','GOOGLE_API_KEY','SILICONFLOW_API_KEY','ARK_API_KEY']);
  const p=providers.find(row=>row.id==='gemini');
  const profile={...p,presetId:p.id,environmentKey:'GOOGLE_API_KEY'};
  const old=process.env.GOOGLE_API_KEY;
  t.after(()=>{if(old===undefined)delete process.env.GOOGLE_API_KEY;else process.env.GOOGLE_API_KEY=old;});
  process.env.GOOGLE_API_KEY='synthetic-value';
  assert.ok(await readConnectionKey(profile)==='synthetic-value');
  for(const patch of [{environmentKey:'PATH'},{protocol:'deepseek'},{baseUrl:p.baseUrl+'/more'},{presetId:'custom'}])
    await assert.rejects(readConnectionKey({...profile,...patch}),/环境变量/);
  delete process.env.GOOGLE_API_KEY;
  await assert.rejects(readConnectionKey(profile),/未设置/);
});

test('Ollama 明确探测本机标签，缺少原生列表时再读兼容列表',async t=>{
  const p=providers.find(row=>row.id==='ollama');
  const input={...p,presetId:p.id,id:'new'};
  const urls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    urls.push(String(url));
    assert.equal(options.redirect,'error');
    assert.deepEqual(options.headers,{});
    return Response.json(urls.length===1?{models:[{name:'org/local:4b'}]}:{data:[{id:'other:2'}]});
  });
  assert.deepEqual((await discoverModels({},input)).models,['org/local:4b']);
  assert.deepEqual((await discoverModels({},input)).models,['other:2']);
  assert.deepEqual(urls,['http://127.0.0.1:11434/api/tags','http://127.0.0.1:11434/api/tags',p.baseUrl+'/models']);
});

test('备用并发保存不切换活动连接，四种协议试发仅固定文本，拒绝回显上游错误',async t=>{
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-providers-'));
  const calls=[];
  let status=200;
  const server=http.createServer(async(req,res)=>{
    if(status!==200){res.writeHead(status);res.end('sensitive-response');return;}
    if(req.method==='GET'){res.end(JSON.stringify({data:[{id:'a'},{id:'b'}]}));return;}
    const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    calls.push(body);
    const rows=req.url.endsWith('/messages')?[{delta:{type:'text_delta',text:'OK'}},{type:'message_delta',delta:{stop_reason:'end_turn'}},{type:'message_stop'}]:
      req.url.endsWith('/responses')?[{type:'response.output_text.delta',delta:'OK'},{type:'response.completed',response:{status:'completed'}}]:
      [{choices:[{delta:{content:'OK'}}]},{choices:[{finish_reason:'stop'}]}];
    res.writeHead(200,{'content-type':'text/event-stream'});
    for(const row of rows)res.write('data: '+JSON.stringify(row)+'\n\n');
    res.end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const baseUrl='http://127.0.0.1:'+server.address().port+'/v1';
  const app=await createApp({port:0,dataDir,keyFile:'',mock:false});
  const base=await app.listen();
  t.after(async()=>{await app.close();server.close();await fs.rm(dataDir,{recursive:true,force:true});});
  const api=async(route,input)=>fetch(base+'/api/settings'+route,input?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)}:{});
  const initial=await (await api('/providers')).json();
  assert.deepEqual(initial.providers,providers);
  const draft={id:'new',protocol:'openai-completions',baseUrl,model:'a',apiKey:'local-test-value'};
  const active=await (await api('',draft)).json();
  const standby={...draft,activate:false,displayName:'备用一',draftId:'fixture',enabledModels:['a']};
  assert.equal((await api('/test',standby)).status,200);
  assert.equal(calls.length,0);
  const readState=app.store.getState;
  const busy=t.mock.method(app.store,"getState",()=>({...readState(),running:[{id:"running"}]}));
  assert.equal((await api("",draft)).status,409);
  await Promise.all([standby,{...standby,displayName:'备用二',draftId:'second'}].map(async d=>assert.equal((await api('',d)).status,200)));
  busy.mock.restore();
  const data=await (await api('/providers')).json();
  assert.ok(!JSON.stringify(data).includes(draft.apiKey));
  assert.equal(data.connections.length,4);
  assert.equal(data.id,active.id);
  assert.equal(data.modelRevision,active.modelRevision);
  assert.deepEqual(data.pendingConnectionConsent,active.pendingConnectionConsent);
  const backup=data.connections.find(c=>c.displayName==='备用一');
  assert.deepEqual(backup.modelIds,['a','b']);
  assert.equal((await api('',{id:active.id,activate:false})).status,400);
  const edit={id:backup.id,profileRevision:backup.modelRevision,activate:false,displayName:'备用三'};
  assert.equal((await (await api('',edit)).json()).id,active.id);
  assert.equal((await api('',edit)).status,409);
  const keys=path.join(dataDir,'.model-keys');
  if(process.platform!=='win32'){
    assert.equal((await fs.stat(keys)).mode&0o777,0o700);
    for(const file of await fs.readdir(keys))assert.equal((await fs.stat(path.join(keys,file))).mode&0o777,0o600);
  }
  for(const protocol of new Set(providers.map(p=>p.protocol))){
    const result=await (await api('/test',{...draft,protocol,mode:'probe',messages:['sensitive-course'],tools:['test']})).json();
    assert.ok(result.ok&&result.totalMs>=result.firstMs&&result.firstMs>=0);
    const body=calls.at(-1);
    assert.deepEqual(body.messages??body.input,[{role:'user',content:'Reply with OK.'}]);
    assert.equal(body.tools,undefined);
    assert.equal(body.stream,true);
  }
  for(const [code,hint] of [[401,'密钥'],[402,'余额'],[404,'接口'],[429,'频率']]){
    status=code;
    const text=await (await api('/test',draft)).text();
    assert.ok(text.includes(hint)&&!text.includes('sensitive-response'));
  }
  const activated=await (await api('',{id:backup.id})).json();
  assert.equal(activated.id,backup.id);
  assert.deepEqual((await (await fetch(base+'/api/teachers/advisor/model')).json()).models.map(m=>m.id),['a']);
});

test('Messages 试发须在有效停止原因后收到 message_stop，断流不能报成功', async t => {
  const input={id:'new',mode:'probe',baseUrl:'http://127.0.0.1:12345',model:'fixture'};
  const text={type:'content_block_delta',delta:{type:'text_delta',text:'好'}};
  const reason=stop_reason=>({type:'message_delta',delta:{stop_reason}});
  const end=reason('end_turn');
  const stop={type:'message_stop'};
  let rows;
  t.mock.method(globalThis,'fetch',async()=>{
    const wire=Buffer.from(rows.map(row=>'data: '+JSON.stringify(row)+'\r\n\r\n').join(''));
    const split=wire.indexOf('好')+1;
    return new Response(new ReadableStream({start(controller){
      controller.enqueue(wire.subarray(0,split));
      controller.enqueue(wire.subarray(split));
      controller.close();
    }}));
  });
  for (const protocol of ['deepseek','anthropic-messages']) {
    const probe=()=>discoverModels({}, {...input,protocol});
    for (rows of [[text,end],[text,stop],[text,stop,end],[end,stop],[text,reason('max_tokens'),stop]]) {
      await assert.rejects(probe(),/未返回有效结果/);
    }
    for (rows of [[text,end,stop],[text,reason('stop_sequence'),stop]]) {
      assert.equal((await probe()).ok,true);
    }
  }
});

test('列表分页不丢命名空间，拒绝循环游标、无终态的试发及跨目的地环境凭据',async t=>{
  const input={id:'new',protocol:'anthropic-messages',baseUrl:'http://127.0.0.1:12345/v1',model:'x'};
  const urls=[];
  t.mock.method(globalThis,'fetch',async url=>{
    urls.push(String(url));
    if(String(url).endsWith('/messages'))return new Response('data: {"delta":{"type":"text_delta","text":"partial"}}\n\n');
    return Response.json({data:[{id:'publisher/M'+urls.length}],has_more:urls.length!==2,last_id:'M1'});
  });
  assert.deepEqual((await discoverModels({},input)).models,['publisher/M1','publisher/M2']);
  assert.match(urls[1],/\/v1\/models\?limit=1000&after_id=M1$/);
  await assert.rejects(discoverModels({},input),/分页/);
  await assert.rejects(discoverModels({},{...input,mode:'probe'}),/未返回有效结果/);
  const count=urls.length;
  await assert.rejects(discoverModels({},{...input,presetId:'anthropic',environmentKey:'ANTHROPIC_API_KEY'}),/环境变量/);
  assert.equal(urls.length,count);
});
