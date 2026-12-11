import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

test('配置单独的 OpenMAIC 服务后，只有明确的在线课堂请求才提供远程生成工具',async t=>{
  const parent=path.resolve('test-results');
  await mkdir(parent,{recursive:true});
  const directory=await mkdtemp(path.join(parent,'openmaic-service-'));
  const requests=[], jobs=[];
  let app;
  const provider=http.createServer(async (request,response)=>{
    const chunks=[];
    for await (const chunk of request) chunks.push(chunk);
    const body=chunks.length?JSON.parse(Buffer.concat(chunks)):undefined;
    const json=value=>{response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify(value));};
    if(request.url==='/api/generate-classroom'){
      jobs.push(body);
      return json({jobId:'geometry',pollUrl:origin+'/api/jobs/geometry'});
    }
    if(request.url==='/api/jobs/geometry') return json({status:'succeeded',result:{classroomId:'geometry'}});
    if(!request.url.endsWith('/messages')) return json({data:[{id:'deepseek-flash'}]});
    if(!body.tools?.length) return respond(response,{text:'合成试教'});
    const available=body.tools.some(tool=>tool.name==='openmaic_generate');
    requests.push({available,messages:body.messages});
    if(available&&!jobs.length) return respond(response,{tool:'openmaic_generate',input:{requirement:'用合成数据复习圆面积。'}});
    return respond(response,{text:available?'合成课堂已生成。':'可以在伴知建立课程。'});
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+provider.address().port;
  t.after(async()=>{
    await app?.close();
    provider.closeAllConnections();
    await new Promise(resolve=>provider.close(resolve));
    await rm(directory,{recursive:true,force:true});
  });

  app=await createApp({dataDir:path.join(directory,'workspace'),port:0,baseUrl:origin,openMaic:{baseUrl:origin}});
  const base=await app.listen();
  async function send(text){
    const response=await fetch(base+'/api/messages',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({teacherId:'advisor',text,requestId:randomUUID()})});
    const {runId,error}=await response.json();
    assert.ok(response.ok,error);
    for(let i=0;i<400;i++){
      const run=app.store.getRun(runId);
      if (['complete','error'].includes(run?.status)){
        assert.equal(run.status,'complete',run.error);
        return;
      }
      await delay(25);
    }
    assert.fail('在线课堂工具调用未结束');
  }
  await send('我想在伴知建立平面几何课。');
  assert.equal(requests[0].available,false);
  assert.deepEqual(jobs,[]);
  await send('请用合成数据生成 OpenMAIC 在线课堂。');
  assert.ok(requests[1].available);
  assert.deepEqual(jobs,[{requirement:'用合成数据复习圆面积。'}]);
  assert.ok(JSON.stringify(requests.at(-1).messages).includes(origin+'/classroom/geometry'));
});
