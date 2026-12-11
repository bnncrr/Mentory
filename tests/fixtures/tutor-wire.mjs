import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../../server/app.mjs';
import {respond} from './anthropic-wire.mjs';
import {dispatchAppRequest} from './browser-dispatch.mjs';

export async function waitFor(check,label) {
  for(let i=0;i<600;i++){
    const found=await check();
    if(found)return found;
    await delay(25);
  }
  assert.fail('等待超时 '+label);
}

export async function wireFixture({inProcess=false}={}) {
  const parent=path.resolve('test-results');
  await mkdir(parent,{recursive:true});
  const directory=await mkdtemp(path.join(parent,'tutor-wire-'));
  const keyFile=path.join(directory,'synthetic-key'), dataDir=path.join(directory,'data');
  await writeFile(keyFile,'synthetic-local-wire-only',{mode:0o600});
  const calls=[], queue=[];
  async function replyTo(request,res,signal) {
    if(!request.tools?.length)return respond(res,{text:'已读取课堂。'});
    calls.push(request);
    const step=queue.shift();
    try {
      return respond(res,typeof step==='function'?await step(request,signal):step??{text:'测试用的额外回复。'});
    } catch(error) {
      res.writeHead(400,{'content-type':'application/json'});
      res.end(JSON.stringify({error:{message:error.message}}));
    }
  }
  const provider=inProcess?null:http.createServer(async (req,res)=>{
    if(!new URL(req.url,'http://127.0.0.1').pathname.endsWith('/messages'))return res.end('{}');
    const chunks=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    await replyTo(JSON.parse(Buffer.concat(chunks).toString('utf8')),res);
  });
  if(provider)await new Promise((resolve,reject)=>provider.once('error',reject).listen(0,'127.0.0.1',resolve));
  const origin=provider?'http://127.0.0.1:'+provider.address().port:'https://tutor-wire.test';
  const originalFetch=globalThis.fetch;
  if(inProcess)globalThis.fetch=async (input,init)=>{
    const request=new Request(input,init);
    const target=new URL(request.url);
    assert.equal(target.origin,origin,'只向当前测试提供方发送模型请求');
    if(!target.pathname.endsWith('/messages'))return new Response('{}');
    const payload=await request.json();
    const sent=await dispatchResponse(res=>replyTo(payload,res,request.signal));
    return new Response(sent.body,{status:sent.status,headers:sent.headers});
  };
  let app, base;
  const start=async(overrides={})=>{
    app=await createApp({port:0,dataDir,keyFile,baseUrl:origin,...(inProcess && {snapshotService:{
        capture:async (submission,{id})=>({...submission,id}),
      }}),...overrides});
    if(inProcess){
      // The fixture exercises the production runtime and provider adapter without a web listener.
      const profile=path.join(dataDir,'harness','profiles','mentory');
      await mkdir(profile,{recursive:true});
      await writeFile(path.join(profile,'cordis.patch.yml'),
        '- id: webserver\n  disabled: true\n- id: web-runtime\n  disabled: true\n');
    }
    if(!inProcess)base=await app.listen();
    return base;
  };
  const stop=async()=>{await app?.close();app=null;};
  const close=async()=>{
    try{await stop();}
    finally{
      if(inProcess)globalThis.fetch=originalFetch;
      if(provider){
        provider.closeAllConnections();
        await new Promise(resolve=>provider.close(resolve));
      }
    }
  };
  async function fetchApp(route,input,headers={}) {
    const method=input===undefined?'GET':'POST';
    const requestHeaders={'content-type':'application/json','x-mentory-workspace':app.store.getWorkspace().id,...headers};
    const body=input===undefined?undefined:JSON.stringify(input);
    if(inProcess){
      const sent=await dispatchAppRequest(app,route,{method,headers:requestHeaders,body});
      return new Response([204,304].includes(sent.status)?null:sent.body,{status:sent.status,headers:sent.headers});
    }
    return fetch(base+route,{method,headers:requestHeaders,body});
  }
  async function request(route,input,headers) {
    const response=await fetchApp(route,input,headers);
    return {status:response.status,value:await response.json()};
  }
  const api=async(route,input)=>{
    const {status,value}=await request(route,input);
    assert.ok(status<300,JSON.stringify(value));
    return value;
  };
  const finished=async runId=>{
    const run=await waitFor(()=>{
      const value=app.store.getRun(runId);
      return ['complete','error','cancelled','interrupted'].includes(value?.status) && value;
    },runId);
    assert.equal(run.status,'complete',JSON.stringify(run));
    return run;
  };
  return {directory,dataDir,keyFile,origin,calls,queue,start,stop,close,api,request,fetchApp,finished,
    get app(){return app;},get base(){return base;}};
}

function dispatchResponse(handler) {
  return new Promise(resolve=>{
    let status=200;
    const headers={};
    const chunks=[];
    handler({
      setHeader(name,value){headers[name]=value;},
      writeHead(code,fields){status=code;Object.assign(headers,fields);},
      write(chunk){chunks.push(chunk);},
      end(chunk){if(chunk!==undefined)chunks.push(chunk);resolve({status,headers,body:chunks.join('')});},
    });
  });
}

