import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createRuntime} from '../server/runtime/index.mjs';

test('cancelling an auxiliary context steward aborts its wire request and drains close',async()=>{
  await mkdir('test-results',{recursive:true});const root=await mkdtemp(resolve('test-results/runtime-auxiliary-'));const keyFile=join(root,'key.txt');await writeFile(keyFile,'sk\x2doffline-auxiliary-key',{mode:0o600});
  const controller=new AbortController(),sockets=new Set();let stewardRequests=0,toolsCalled=0;
  const server=http.createServer(async(req,res)=>{
    if(req.url.endsWith('/models')){res.writeHead(200,{'content-type':'application/json'});res.end('{"data":[{"id":"deepseek-flash","object":"model"}]}');return;}
    if(!req.url.endsWith('/messages')){res.writeHead(200,{'content-type':'application/json'});res.end('{}');return;}
    let body='';for await(const c of req)body+=c;
    if(body.includes('You are the context steward')){stewardRequests++;setTimeout(()=>controller.abort(new Error('在整理上下文时取消')),20);return;}
    res.writeHead(200,{'content-type':'text/event-stream'});const event=x=>res.write(`event: ${x.type}\ndata: ${JSON.stringify(x)}\n\n`);event({type:'message_start',message:{id:'main',type:'message',role:'assistant',model:'deepseek-flash',content:[],usage:{input_tokens:5000,output_tokens:0}}});event({type:'content_block_start',index:0,content_block:{type:'text',text:''}});event({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'保留原答，等待下一步。'.repeat(1000)}});event({type:'content_block_stop',index:0});event({type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:10000}});event({type:'message_stop'});res.end();
  });server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const teacher={id:'aux-test',name:'上下文取消验收'};const store={updateTeacher:async(_id,p)=>Object.assign(teacher,p),getState:()=>({}),getLearningRecords:()=>[]};
  const runtime=await createRuntime({store,config:{dataDir:join(root,'data'),keyFile,baseUrl:`http://127.0.0.1:${server.address().port}`,model:'deepseek-flash',checkTokens:6000,retainTokens:400,timeoutMs:3000}});
  const started=Date.now();try{
    const pending=runtime.runTurn({teacher,messages:[{id:'aux-cancel',text:'我的原答2x，请先给一段解释，题目还没完成。'}],signal:controller.signal,tools:[{name:'late_probe',description:'不应迟到执行',parameters:{type:'object',properties:{}},execute:async()=>{toolsCalled++;return'意外';}}]});
    await assert.rejects(pending,/整理上下文时取消/);await runtime.close();assert.equal(stewardRequests,1);assert.equal(toolsCalled,0);assert.ok(Date.now()-started<2500,'取消不能等待上游两分钟的steward超时');
  }finally{await runtime.close();for(const socket of sockets)socket.destroy();await new Promise(r=>server.close(r));}
});
