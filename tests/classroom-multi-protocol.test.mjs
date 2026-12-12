import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createApp} from '../server/app.mjs';
import {prepareClassroomArtifact} from '../server/classroom-artifact.mjs';
import {classroomRate,markClassroomCallSending,reserveClassroomCall,settleClassroomCall} from '../server/classroom-budget.mjs';
import {createClassroomModelRequest} from '../server/classroom-provider.mjs';
import {runClassroomProjectTutor} from '../server/classroom-stage-model.mjs';
import {seedVideo,videoEndpoint} from './fixtures/classroom-portable.mjs';
import {nativeFixture} from './fixtures/classroom-native.mjs';

import {classroomStreamReply as reply,streamClassroomReply} from './fixtures/classroom-model-stream.mjs';

for(const protocol of ['deepseek','openai-completions','openai-responses','anthropic-messages']){
  test('课堂四条链路实际发送 '+protocol+' 协议，原生讨论返回教学回复',{timeout:20000},async t=>{
    const calls=[];
    const grading=Promise.withResolvers(),release=Promise.withResolvers();
    let directed=false;
    const provider=http.createServer(async(req,res)=>{
      const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      calls.push({target:req.url,headers:req.headers,body});
      if(body.stream){
        const tool=!directed && body.tools?.some(item=>(item.function?.name??item.name)==='call_agent');
        if(tool)directed=true;
        return streamClassroomReply(res,protocol,body.model,tool);
      }
      const guidance=JSON.stringify(body);
      if(guidance.includes('评分参考')){grading.resolve();await release.promise;}
      const matched=body.tools?.some(item=>(item.function?.name??item.name)==='call_agent') && !directed;
      const value=guidance.includes('评分参考')?JSON.stringify({score:.75,comment:reply}):
        guidance.includes('agentId')?JSON.stringify([{agentId:'instructor',text:reply}]):reply;
      let payload;
      if(protocol==='openai-responses'){
        payload={id:'resp_1',model:body.model,created_at:1,status:'completed',
          output:[{id:'msg_1',status:'completed',role:'assistant',type:'message',
            content:[{type:'output_text',text:value,annotations:[]}]}],usage:{input_tokens:10,output_tokens:5,total_tokens:15}};
      }else if(protocol==='anthropic-messages'){
        payload={id:'msg_1',type:'message',role:'assistant',model:body.model,stop_reason:'end_turn',
          content:[{type:'text',text:value}],usage:{input_tokens:10,output_tokens:5}};
      }else payload={choices:[{finish_reason:'stop',message:{content:value}}],usage:{prompt_tokens:10,completion_tokens:5}};
      assert.ok(!matched,'Director speaks via SSE');
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify(payload));
    });
    await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
    t.after(()=>new Promise(resolve=>provider.close(resolve)));
    const peer='http://127.0.0.1:'+provider.address().port;
    const local=protocol==='openai-completions';
    const key=local?'':'fixture-key';
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-protocol-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const baseUrl=['openai-completions','openai-responses'].includes(protocol)?peer+'/v1':peer;
    const app=await createApp({port:0,previousPort:0,dataDir:root,mock:false,keyFile:''});
    t.after(()=>app.close());
    const base=await app.listen();
    const workspace=app.store.getState().workspace.id;
    const httpCall=async(address,value)=>{
      const response=await fetch(base+address,{method:'POST',headers:{'Content-Type':'application/json','X-Mentory-Workspace':workspace},
        body:JSON.stringify(value)});
      const text=await response.text();
      assert.equal(response.status,200,text);
      return text;
    };
    await httpCall('/api/settings',{id:'new',protocol,baseUrl,model:'fixture-tutor',apiKey:key});
    const {course}=await app.store.createCourse({name:'协议验收课程'});
    const id=randomUUID();
    const scope={courseId:course.id,classroomId:id,strict:true};
    const fixture=await nativeFixture(scope,manifest=>{
      manifest.scenes[1].content.questions.push({id:'short',type:'short_answer',question:'写出一个观察条件。',answer:['记录输入。'],points:1});
    });
    t.after(()=>fixture.cleanup());
    await seedVideo(app.store,course,await prepareClassroomArtifact(fixture.artifactFile,scope),{id});
    const {classroom}=app.store.videoClassrooms.detail(course.id,id);
    const archive={artifactId:classroom.artifactId,version:classroom.version};
    const endpoint=videoEndpoint(course.id,id)+'/stage/';
    const first='对话最初的真实请求';
    const tail='这一轮末尾确认条件';
    const messages=Array.from({length:13},(_,index)=>({role:index%2===0?'user':'assistant',
      content:index===0?first:index===12?'读'.repeat(1600)+tail:'保留第 '+index+' 条讨论'}));
    const answer='推导'.repeat(2100)+'最终作答检查点';

    const connection={protocol,key,baseUrl,model:'fixture-tutor',rate:null};
    const job={input:{},execution:{rate:null},status:'running',billing:{calls:{}}};
    const signal=AbortSignal.timeout(10000);
    const generate=createClassroomModelRequest({connection,signal,replies:{},beforeSend:async()=>{},
      reserve:(phase,amount)=>reserveClassroomCall(job,phase,amount),markSending:phase=>markClassroomCallSending(job,phase),
      settle:(phase,result)=>settleClassroomCall(job,phase,result)});
    assert.equal(await generate('outline','生成课堂提纲','观察条件'),reply);
    assert.deepEqual(job.billing.calls.outline,{state:'settled',amount:0});
    const grade=httpCall(endpoint+'grade',{...archive,sceneId:'scene-quiz',questionId:'short',userAnswer:answer});
    await grading.promise;
    try{
      const blocked=await fetch(base+'/api/settings',{method:'POST',headers:{'Content-Type':'application/json','X-Mentory-Workspace':workspace},
        body:JSON.stringify({id:'new',protocol,baseUrl,model:'new-model',apiKey:key})});
      assert.equal(blocked.status,409);
      assert.match(await blocked.text(),/正在进行的回复/);
    }finally{release.resolve();}
    assert.deepEqual(JSON.parse(await grade),
      {result:{score:.75,comment:reply}});
    const project=JSON.parse(await httpCall(endpoint+'project-discussion',{...archive,sceneId:'scene-pbl',messages}));
    assert.equal(project.turns[0].text,reply);
    assert.equal(await runClassroomProjectTutor({instructions:'请简要辅导',text:'分析条件',connection,signal}),reply);
    const discussion=await httpCall(endpoint+'discussion',{...archive,sceneId:'scene-slide',messages});
    assert.ok(directed,discussion);
    assert.match(discussion,/先比较两次观察的条件/);
    assert.match(discussion,/"type":"done"/);
    const dialogueCalls=calls.filter(call=>call.body.stream).map(call=>JSON.stringify(call.body));
    assert.ok(dialogueCalls.some(wire=>wire.includes(first)&&wire.includes(tail)),'实际发出的讨论包含最早消息和长消息末尾');
    assert.ok(calls.some(({body})=>!body.stream&&JSON.stringify(body).includes(answer)),'完整长简答进入评分请求');
    assert.doesNotMatch(discussion,/"type":"error"/);
    if(local){
      const fallback=await httpCall(endpoint+'discussion',{...archive,sceneId:'scene-slide',messages});
      assert.match(fallback,/"type":"error"/);
      assert.match(fallback,/在老师私聊继续/);
      assert.doesNotMatch(fallback,/"type":"done"/);
    }

    const pathTail=protocol==='anthropic-messages'?'/v1/messages':protocol==='openai-responses'?'/v1/responses':
      protocol==='deepseek'?'/chat/completions':'/v1/chat/completions';
    assert.ok(calls.length>=6);
    for(const {target,headers,body} of calls){
      assert.equal(target,pathTail);
      assert.equal(headers.authorization,protocol==='anthropic-messages'||local?undefined:'Bearer '+key);
      assert.equal(headers['x-api-key'],protocol==='anthropic-messages'?key:undefined);
      assert.equal(body.thinking?.type,protocol==='deepseek'?'disabled':undefined);
      if(protocol==='openai-responses')assert.equal(body.store,false);
    }
  });
}

test('非计价连接保存所有回执，官方 DeepSeek 继续记录用量',()=>{
  const rate=classroomRate('deepseek-flash','https://api.deepseek.com');
  assert.ok(rate.input>0);
  assert.equal(classroomRate('deepseek-flash','http://127.0.0.1:11434/v1'),null);
  const job={input:{},execution:{rate:null},status:'running',billing:{calls:{}}};
  for(let i=0;i<17;i++)reserveClassroomCall(job,'phase-'+i,0);
  reserveClassroomCall(job,'overflow',0);
  assert.throws(()=>reserveClassroomCall(job,'overflow',0),{code:'CLASSROOM_BUDGET_REQUEST_CONFLICT'});
  markClassroomCallSending(job,'phase-0');
  assert.equal(settleClassroomCall(job,'phase-0',{sent:true,received:false}),'unknown');
  assert.equal(Object.hasOwn(job.billing.calls['phase-0'],'amount'),false);
});
