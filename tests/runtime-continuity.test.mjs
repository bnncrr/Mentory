import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,mkdir,readFile,writeFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRuntime} from '../server/runtime/index.mjs';
import {upstreamImport} from '../server/runtime/bootstrap.mjs';

function sendSse(res,blocks,{inputTokens=200,outputTokens=30,stopReason}={}) {
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});
  const event=data=>res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
  event({type:'message_start',message:{id:'msg-fixture',type:'message',role:'assistant',model:'deepseek-flash',content:[],usage:{input_tokens:inputTokens,output_tokens:0}}});
  for(let index=0;index<blocks.length;index++){
    const block=blocks[index];event({type:'content_block_start',index,content_block:block.type==='text'?{type:'text',text:''}:{type:'tool_use',id:block.id,name:block.name,input:{}}});
    if(block.type==='text'){
      for(const text of block.chunks??[block.text])event({type:'content_block_delta',index,delta:{type:'text_delta',text}});
    }else event({type:'content_block_delta',index,delta:{type:'input_json_delta',partial_json:JSON.stringify(block.input)}});
    event({type:'content_block_stop',index});
  }
  event({type:'message_delta',delta:{stop_reason:stopReason??(blocks.some(b=>b.type==='tool_use')?'tool_use':'end_turn')},usage:{output_tokens:outputTokens}});event({type:'message_stop'});res.end();
}
async function jsonlFiles(dir){const files=[];for(const entry of await readdir(dir,{withFileTypes:true})){const path=join(dir,entry.name);if(entry.isDirectory())files.push(...await jsonlFiles(path));else if(entry.name.endsWith('.jsonl'))files.push(path);}return files;}

async function nativeSessionLogs(root) {
  const files=await jsonlFiles(join(root,'data/harness/sessions'));
  return Promise.all(files.map(async file=>(await readFile(file,'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse)));
}

async function observeNativeContext(t,observe) {
  const {AgentLoop}=await upstreamImport('@deepseek-ai/dsh-agent-loop');
  const initialize=AgentLoop.prototype.initializeAgent;
  const observed=new WeakSet();
  t.mock.method(AgentLoop.prototype,'initializeAgent',function(owner,options){
    const ctx=this.runtime.ctx;
    if(!observed.has(ctx)){
      observed.add(ctx);
      observe(ctx);
    }
    return initialize.call(this,owner,options);
  });
}

for(const scenario of ['compact','failed checkpoint','switch','cutoff followed by idle switch','failed idle handoff','switch before logging input','switch sends input back','switch receives a stale attempt','overflow with reused tool id'])test(`low-threshold DS Bot ${scenario} preserves the native turn outcome`,async t=>{
  const base=resolve('test-results');await mkdir(base,{recursive:true});const root=await mkdtemp(join(base,'runtime-continuity-'));
  const keyFile=join(root,'key.txt');await writeFile(keyFile,'sk\x2doffline-continuity-key',{mode:0o600});
  const requests=[],sockets=new Set();
  const failOnce=scenario==='failed checkpoint';
  const cutoff=scenario==='cutoff followed by idle switch';
  const sendsBack=scenario==='switch sends input back';
  const staleAttempt=scenario==='switch receives a stale attempt';
  const switchBeforeInput=scenario==='switch before logging input'||sendsBack||staleAttempt;
  let carriedId, formerInput;
  if(switchBeforeInput){
    const {createUserMessage}=await upstreamImport('@deepseek-ai/dsh-llm');
    const movedDir=join(root,'moved-course');
    await mkdir(movedDir);
    await observeNativeContext(t,ctx=>{
      ctx.on('agent/pre-step',async (payload,next)=>{
        const input=payload.messages.find(message=>message.source?.rpcId==='continuity-1b');
        if(!input)return next();
        if(staleAttempt && !formerInput){
          formerInput=input;
          return next();
        }
        if(!carriedId){
          carriedId=input.id;
          const bots=ctx.get('mentoryBots');
          const bot=bots.botOf(bots.selfOf(payload.agent.id));
          const oldDir=bot.workDir;
          bot.workDir=movedDir;
          if(sendsBack){
            t.mock.method(bots,'createSession',()=>{
              bot.workDir=oldDir;
              const ensureCapabilities=bots.ensureCapabilities;
              t.mock.method(bots,'ensureCapabilities',async function(...args){
                await new Promise(resolve=>setTimeout(resolve,250));
                return ensureCapabilities.apply(this,args);
              },{times:1});
              throw Error('fixture switch could not create a successor');
            },{times:1});
          }
          return next();
        }
        const decision=await next();
        if(staleAttempt && decision.kind==='enter' && input.id!==carriedId){
          const copied=createUserMessage({content:formerInput.content,source:formerInput.source});
          return {...decision,messages:decision.messages.map(message=>message.id===input.id?copied:message)};
        }
        return decision;
      },{prepend:true});
    });
  }
  const failedIdleHandoff=scenario==='failed idle handoff';
  if(failedIdleHandoff)await observeNativeContext(t,ctx=>{
    // An idle handoff gets DS Bot's fixed acknowledgement without calling the
    // provider. Fail at its native stopping boundary after that acknowledgment.
    ctx.on('agent/turn-stopping',({agent})=>{
      const source=agent.session.deriveMessages().findLast(message=>message.source?.kind==='user'||message.source?.kind==='bot')?.source;
      if(source?.handoff===true && source.resume!==true)throw Error('fixture idle handoff failure');
    });
  });
  const overflow=scenario==='overflow with reused tool id';
  const action=scenario==='switch'||cutoff||failedIdleHandoff?'switch':'compact';
  const sharedCallId='reused-bash-call';
  const original='我的原答：导数是 2x。请保留这份原答；本题还没学完，先讲第一步。';
  const revisedPlan='第七题安排已改到 2026-12-12';
  const revisedAgreement='今后每次先核对定义域';
  let conversation=0, checkpoints=0;
  const server=http.createServer(async(req,res)=>{
    if(req.url.endsWith('/models')){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{id:'deepseek-flash',object:'model'}]}));return;}
    if(req.method!=='POST'){res.writeHead(404);res.end();return;}
    let raw='';for await(const c of req)raw+=c;let body;try{body=JSON.parse(raw);}catch{res.writeHead(400);res.end();return;}
    if(!req.url.endsWith('/messages')){res.writeHead(200,{'content-type':'application/json'});res.end('{}');return;}
    const serialized=JSON.stringify(body);const last=(body.messages??[]).at(-1);const tail=JSON.stringify(last);
    const kind=serialized.includes('You are the context steward')?'steward':tail.includes('You are now writing a checkpoint')?'checkpoint':tail.includes('## Goals')&&tail.includes('## Open')?'handoff':'conversation';
    const results=body.messages.flatMap(message=>message.content).filter(block=>block.type==='tool_result').map(block=>JSON.stringify(block));
    requests.push({path:req.url,kind,model:body.model,thinking:body.thinking?.type,effort:body.output_config?.effort,
      tools:(body.tools??[]).map(t=>t.name),hasStudentAnswer:serialized.includes(original),
      originalFromNativeHistory:results.some(result=>result.includes('] User: '+original)),
      hasLatestPlan:serialized.includes(revisedPlan),hasLatestAgreement:serialized.includes(revisedAgreement),
      hasOriginalPage:serialized.includes('power-functions-page'),
      hasCourseHandoffInstruction:tail.includes('课堂接续需留下当前题号'),
      hasUnresolved:serialized.includes('还没检查定义域'),
      hasCheckpoint:serialized.includes('[Checkpoint 1]'),hasHandoff:serialized.includes('[Handoff · part 2]')});
    if(kind==='steward'){sendSse(res,[{type:'text',text:JSON.stringify({action,reason:'保留原答继续'})}]);return;}
    if(kind==='checkpoint'){
      checkpoints++;
      const text=failOnce && checkpoints===1 ? '' : '幂函数题页 power-functions-page，学生已确认原答导数为 2x。还没检查定义域，用 read_own_chat 搜索“我的原答”。';
      sendSse(res,[{type:'text',text}]);return;
    }
    if(kind==='handoff'){
      sendSse(res,[{type:'text',text:'## Goals\n继续幂函数。\n## Constraints and preferences\n保留原答2x，一次一步。\n## Progress\nDone: 已压缩记录。 In progress: 幂函数题页 power-functions-page。 Blocked: 无。\n## Decisions\n一次一步。\n## Facts to keep\n学生原答2x。\n## Open threads\n还没检查定义域。\n## Next step\n调用verify_learning。\n## Where to look\nread_own_chat搜索“我的原答”。'}]);return;}
    conversation++;
    if(overflow && [2,4].includes(conversation)){
      sendSse(res,[{type:'tool_use',id:sharedCallId,name:'bash',
        input:{command:conversation===2?'exit 7':'exit 0',description:'核对命令退出'}}]);
      return;
    }
    if(overflow && conversation===3){
      res.writeHead(400,{'content-type':'application/json'});
      res.end(JSON.stringify({error:{type:'invalid_request_error',message:'maximum context length'}}));
      return;
    }
    if(conversation===1||conversation===2){sendSse(res,[{type:'text',text:'这是保留在历史中的长讲解。'.repeat(600)}],{inputTokens:conversation===1?4500:11000,outputTokens:6000,stopReason:cutoff&&conversation===2?'max_tokens':undefined});return;}
    if(conversation===3){sendSse(res,[{type:'tool_use',id:'history-3',name:'read_own_chat',input:{query:'我的原答'}}]);return;}
    if(conversation===4||conversation===6){sendSse(res,[{type:'tool_use',id:'tool-'+conversation,name:'verify_learning',input:{answer:'2x'}}]);return;}
    const pressure=failOnce && conversation===5 ? {inputTokens:14000,outputTokens:3000}:undefined;
    sendSse(res,[{type:'text',text:'你的原答2x仍然保留，教学工具已记录，继续下一步。'}],pressure);
  });
  server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});await new Promise(r=>server.listen(0,'127.0.0.1',r));
  let teacher={id:'continuity',name:'低阈值验收私教',courseId:'math'};const course={id:'math',name:'数学',workDir:join(root,'course')};await mkdir(course.workDir,{recursive:true});
  let plan='原计划';
  await writeFile(join(course.workDir,'AGENTS.md'),'一次一步');
  const transcript=[];
  const store={updateTeacher:async(_id,p)=>Object.assign(teacher,p),getCourse:()=>course,getState:()=>({}),
    getHandoff:()=>plan,getLearningRecords:()=>[],getMessages:()=>transcript,setSession:async()=>{}};
  const events=[],calls=[];const tools=[{name:'verify_learning',description:'记录学生原答',parameters:{type:'object',properties:{answer:{type:'string'}},required:['answer'],additionalProperties:false},execute:async args=>{calls.push(args);return{ok:true}}}];
  const config={dataDir:join(root,'data'),keyFile,baseUrl:`http://127.0.0.1:${server.address().port}`,model:'deepseek-flash',checkTokens:14000,retainTokens:400,timeoutMs:8000,maxTokens:18000};
  let runtime=await createRuntime({store,config});
  const page={id:'power-functions-page',title:'幂函数',blocks:[{id:'problem',type:'markdown',markdown:'求幂函数导数。'}]};
  const board={version:1,currentPageId:page.id,pages:[page]};
  const teach=(id,text,extra={})=>{
    const submission={pageId:page.id,board};
    transcript.push({id,text,role:'user',submission});
    return runtime.runTurn({teacher,course,messages:transcript,board,submission,tools,onEvent:e=>{if(e.type!=='delta')events.push(e);},...extra});
  };
  try{
    const first=await teach(staleAttempt?'continuity-1b':'continuity-1',original);
    const beforeSwitch=requests.length;
    const next=teach('continuity-1b','接着前面的长解释，本题仍未结束，再解释第二步。',{modelSelection:{model:'deepseek-flash',effort:'low'}});
    if(cutoff){
      await assert.rejects(next,/模型回复达到输出上限/);
      const logs=await nativeSessionLogs(root);
      const truncated=logs.find(events=>events.some(event=>event.type==='turn/end'&&event.data.reason?.kind==='max-tokens'));
      assert.ok(truncated,'原生会话须记录本次正文后的 max-tokens');
      const terminal=truncated.find(event=>event.type==='turn/end'&&event.data.reason?.kind==='max-tokens');
      assert.ok(truncated.some(event=>event.type==='assistant/message'&&event.data.turn===terminal.data.turn &&
        event.data.message.content.some(block=>block.type==='text'&&block.text.includes('这是保留在历史中的长讲解。'))));
      const bareHandoff=logs.some(events=>events!==truncated&&events.some(event=>
        event.type==='user/message' && event.data.source?.handoff===true && event.data.source.resume!==true));
      assert.ok(bareHandoff,'另一会话须实际收到不续答的空闲交接');
      return;
    }
    if(staleAttempt){
      const outcome=await next.then(value=>({value}),error=>({error}));
      const logs=await nativeSessionLogs(root);
      const old=logs.find(log=>log.some(event=>event.type==='user/message' && event.data.id===formerInput.id));
      assert.ok(logs.some(log=>log!==old && log.some(event=>event.type==='user/message' &&
        event.data.source?.rpcId==='continuity-1b' && event.data.id!==carriedId)));
      assert.ok(outcome.error,'a copied older attempt cannot complete this submission');
      return;
    }
    const middle=await next;
    if(switchBeforeInput){
      assert.equal(middle.sessionId===first.sessionId,sendsBack);
      const records=(await nativeSessionLogs(root)).flat();
      const inputs=records.filter(event=>event.type==='user/message' && event.data.source?.rpcId==='continuity-1b');
      assert.equal(inputs.length,1);
      assert.ok(carriedId && inputs[0].data.id!==carriedId,'DS Bot regenerates the carried message ID');
      assert.equal(middle.text,'这是保留在历史中的长讲解。'.repeat(600));
      return;
    }
    if(failedIdleHandoff){
      assert.notEqual(middle.sessionId,first.sessionId);
      assert.equal(middle.text,'这是保留在历史中的长讲解。'.repeat(600));
      const logs=await nativeSessionLogs(root);
      const bare=logs.find(events=>events.some(event=>event.type==='user/message' &&
        event.data.source?.handoff===true && event.data.source.resume!==true));
      assert.ok(bare?.some(event=>event.type==='turn/end' && event.data.reason?.kind==='error' &&
        event.data.reason.error.message.includes('fixture idle handoff failure')));
      assert.ok(logs.some(events=>events!==bare && events.some(event=>event.type==='turn/end' &&
        event.data.reason?.kind==='completed')));
      return;
    }
    if(overflow){
      assert.notEqual(middle.sessionId,first.sessionId);
      assert.equal(middle.text,'你的原答2x仍然保留，教学工具已记录，继续下一步。');
      const parts=(await nativeSessionLogs(root)).filter(log=>log.some(event=>
        event.type==='tool/call' && event.data.callId===sharedCallId));
      assert.equal(parts.length,2);
      assert.ok(parts.some(log=>log.some(event=>event.type==='turn/end' &&
        event.data.reason?.error?.code==='CONTEXT_WINDOW_EXCEEDED')));
      assert.ok(parts.some(log=>log.some(event=>event.type==='user/message' &&
        event.data.source?.handoff===true && event.data.source.resume===true)));
      const receipts=events.filter(event=>event.type==='tool'&&event.name==='bash');
      const [firstId,secondId]=receipts.filter(event=>event.status==='started').map(event=>event.callId);
      assert.ok(firstId && secondId && firstId!==secondId);
      assert.deepEqual(receipts.map(({callId,status,exitCode})=>[callId,status,exitCode]),[
        [firstId,'started',undefined],[firstId,'failed',7],
        [secondId,'started',undefined],[secondId,'completed',0],
      ]);
      return;
    }
    assert.ok(requests.length>beforeSwitch);
    for(const req of requests.slice(beforeSwitch)){
      assert.equal(req.model,'deepseek-flash',req.kind);
      assert.equal(req.thinking,'enabled',req.kind);
      assert.equal(req.effort,'low',req.kind);
    }
    const prior=events.filter(event=>event.continuityId);
    assert.equal(prior.length,1,'原生事件每次只核对一次');
    assert.equal(prior[0].status,failOnce?'compaction_retryable':action==='compact'?'compacted':'part_ready');
    assert.equal(prior[0].studentMessageId,'continuity-1b');
    assert.equal(prior[0].boardPageId,page.id);
    assert.equal(prior[0].studentSessionId,first.sessionId);
    assert.ok(Number.isSafeInteger(prior[0].studentSeq));
    if(failOnce)assert.equal(middle.sessionId,first.sessionId);
    await runtime.close();
    plan=revisedPlan;await writeFile(join(course.workDir,'AGENTS.md'),revisedAgreement);
    runtime=await createRuntime({store,config});
    const resumeIndex=requests.length;
    const second=await teach('continuity-2','接着上一题，请调用verify_learning记录我的原答2x。',
      failOnce?{}:{board:undefined,submission:undefined});
    const resumed=requests.slice(resumeIndex).find(request=>request.kind==='conversation');
    assert.ok(resumed.hasLatestPlan && resumed.hasLatestAgreement && resumed.hasOriginalPage);
    assert.equal(resumed.hasCheckpoint,action==='compact' && !failOnce);
    assert.equal(resumed.hasHandoff,action==='switch');
    assert.equal(resumed.hasUnresolved,!failOnce);
    assert.ok(requests.some(r=>r.hasCourseHandoffInstruction && (r.kind==='checkpoint'||r.kind==='handoff')));
    assert.ok(requests.slice(resumeIndex).some(request=>request.originalFromNativeHistory),'重启后通过原生聊天检索精确核对原答');
    if(failOnce){
      assert.equal(second.sessionId,first.sessionId);
      assert.ok(events.some(event=>event.status==='compacted' && event.compactionId!==prior[0].compactionId),'原会话随后成功重试');
    }
    const ids=events.filter(event=>event.continuityId).map(event=>event.continuityId);
    assert.equal(new Set(ids).size,ids.length);
    assert.equal(first.botId,second.botId);assert.equal(calls[0]?.answer,'2x');
    const logFiles=await jsonlFiles(join(root,'data/harness/sessions'));const logs=(await Promise.all(logFiles.map(p=>readFile(p,'utf8')))).join('\n');
    assert.match(logs,/我的原答：导数是 2x/);
    assert.equal(middle.text.includes('Noted. I have my handoff note and carry on from here.'),false);
    if(action==='compact'){
      assert.ok(logs.includes('compaction/end'),'应记录实际compaction/end');
      const parsed=logs.split('\n').filter(Boolean).map(line=>JSON.parse(line));
      const longAnswer=parsed.find(event=>event.type==='assistant/message'&&JSON.stringify(event.data).includes('这是保留在历史中的长讲解。'));
      assert.ok(parsed.some(event=>event.type==='compaction/summary'&&event.data.shadowedSeqs.includes(longAnswer.seq)),'长讲解必须实际进入被压缩范围');
      assert.ok(requests.some(r=>r.kind==='checkpoint'));
    } else {
      assert.notEqual(middle.sessionId,first.sessionId,'后台应自动切换到新的会话段');
      assert.equal(middle.botId,first.botId);
    }
    const rollover=await runtime.rollover(teacher,{summary:'学生原答2x，继续幂函数。'});
    const third=await teach('continuity-3','新后台段继续，请调用verify_learning记录原答2x。');
    assert.equal(third.botId,first.botId);assert.notEqual(rollover.sessionId,first.sessionId);assert.equal(calls.length,2);
    await writeFile(join(root,'evidence.json'),JSON.stringify({passed:true,first:{...first,text:'[长讲解已保存在原始日志]'},middle:{...middle,text:'[第二次长讲解保存在原始日志]'},second,third,rollover,requests,events,calls},null,2));
  }finally{await runtime.close();for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));}
});

for(const unrelatedResume of [false,true])test('native cancellation between steps keeps partial text and the committed write'+(unrelatedResume?' despite unrelated resume':''),async t=>{
  const {createUserMessage}=await upstreamImport('@deepseek-ai/dsh-llm');
  const root=await mkdtemp(join(tmpdir(),'mentory-native-cancel-'));
  const keyFile=join(root,'key');
  const saved=join(root,'saved.txt');
  await writeFile(keyFile,'local-cancel-fixture');
  const student={id:'original-question',role:'user',text:'请记录测量值。'};
  const partial='已记录当前的测量值，还需要核对。';
  let requests=0, nativeContext, saveSession, runtime, injectUnrelated=false;
  await observeNativeContext(t,ctx=>{
    nativeContext=ctx;
    if(unrelatedResume)ctx.on('agent/status',({agent,status})=>{
      if(status!=='idle' || !injectUnrelated || agent.id!==saveSession?.id)return;
      injectUnrelated=false;
      agent.followup(createUserMessage({
        content:[{type:'text',text:'独立的交接消息。'}],
        source:{kind:'bot',form:'relay',role:'handoff',handoff:true,resume:true,exchangeId:'unrelated-resume'},
      }));
    });
  });
  const server=http.createServer(async (req,res)=>{
    if(!req.url.endsWith('/messages'))return res.end('{}');
    const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    if(!body.tools?.length)return sendSse(res,[{type:'text',text:'课堂。'}]);
    if(++requests===1)return sendSse(res,[
      {type:'text',text:partial},
      {type:'tool_use',id:'save-before-stop',name:'board_write',input:{}},
    ]);
    return sendSse(res,[{type:'text',text:'已从原问题继续。'}]);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    await runtime?.close();
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  const teacher={id:'cancel-tutor',role:'tutor',name:'测量老师',courseId:'measurements'};
  const course={id:teacher.courseId,name:'测量',workDir:join(root,'course')};
  await mkdir(course.workDir);
  const store={getState:()=>({}),getCourse:()=>course,getLearningRecords:()=>[],
    updateTeacher:async(_id,patch)=>Object.assign(teacher,patch)};
  runtime=await createRuntime({store,config:{dataDir:join(root,'data'),keyFile,
    baseUrl:'http://127.0.0.1:'+server.address().port,model:'deepseek-flash'}});
  const tools=[{name:'board_write',description:'保存隔离测试记录',
    parameters:{type:'object',properties:{},additionalProperties:false},async execute(_args,execution){
      saveSession=execution.session;
      await writeFile(saved,'测量值 12',{flag:'wx'});
      return {saved:true};
    }}];
  const events=[];
  const signal=new AbortController().signal;
  const stopped=await runtime.runTurn({teacher,course,messages:[student],tools,signal,onEvent(event){
    events.push(event);
    if(event.type==='tool' && event.name==='board_write' && event.status==='completed'){
      const agent=nativeContext.agents.get(saveSession.id);
      injectUnrelated=unrelatedResume;
      agent.cancel({kind:'user'});
    }
  }}).then(result=>({result}),error=>({error}));
  assert.equal(signal.aborted,false);
  assert.equal(requests,unrelatedResume?2:1);
  assert.equal(await readFile(saved,'utf8'),'测量值 12');
  assert.ok(events.some(event=>event.type==='delta' && event.text===partial));
  const log=(await nativeSessionLogs(root)).find(events=>events.some(event=>event.type==='tool/result'));
  const call=log.find(event=>event.type==='tool/call' && event.data.name==='board_write');
  const end=log.find(event=>event.type==='turn/end' && event.data.turn===call.data.turn);
  assert.equal(end.data.reason.kind,'aborted');
  assert.ok(log.some(event=>event.type==='user/message'&&event.data.source.rpcId===student.id));
  assert.ok(log.some(event=>event.type==='assistant/message'&&event.data.turn===end.data.turn &&
    event.data.message.content.some(block=>block.type==='text'&&block.text===partial)));
  assert.ok(stopped.error,'原生取消必须使本轮中断，即使已经产生正文');
  assert.equal((await runtime.runTurn({teacher,course,messages:[student],tools})).text,'已从原问题继续。');
  assert.equal(await readFile(saved,'utf8'),'测量值 12');
});

for(const outcome of ['complete','shutdown'])test('手动续段等待并收回真正的交接任务 · '+outcome,{timeout:10000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'mentory-handoff-'));
  const keyFile=join(root,'key');await writeFile(keyFile,'local-fixture');
  const entered=Promise.withResolvers(), wireClosed=Promise.withResolvers();
  let resumeNote,notes=0;
  const server=http.createServer(async(req,res)=>{
    if(!req.url.endsWith('/messages'))return res.end('{"data":[{"id":"deepseek-flash"}]}');
    const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    if(JSON.stringify(body.messages.at(-1)).includes('You are now writing a handoff note')){
      notes++;
      res.once('close',wireClosed.resolve);
      resumeNote=()=>sendSse(res,[{type:'text',text:['Goals','Constraints and preferences','Progress','Decisions','Facts to keep','Open threads','Next step','Where to look'].map(label=>'## '+label+'\n继续原题。').join('\n')}]);
      entered.resolve(body);
      return;
    }
    sendSse(res,[{type:'text',text:'继续原题。'}]);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const teacher={id:'advisor',role:'advisor',name:'班主任'};
  const store={getState:()=>({}),getLearningRecords:()=>[],updateTeacher:async(_id,patch)=>Object.assign(teacher,patch)};
  const runtime=await createRuntime({store,config:{dataDir:join(root,'space'),keyFile,baseUrl:'http://127.0.0.1:'+server.address().port,model:'deepseek-flash'}});
  t.after(async()=>{await runtime.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});});
  const ask=id=>runtime.runTurn({teacher,messages:[{id,role:'user',text:'记下这条计划。'}]});
  const first=await ask('first');
  const pending=runtime.rollover(teacher,{modelSelection:{model:'deepseek-flash',effort:'max'}});
  const settled=pending.then(value=>({value}),error=>({error}));
  const request=await entered.promise;
  assert.equal(request.output_config.effort,'max');
  await assert.rejects(ask('overlapping'),/处理上一轮/);
  if(outcome==='complete'){
    // A clock step makes the old 30 s absolute wall-clock cutoff expire;
    // native timers and the model's healthy connection continue normally.
    const now=Date.now.bind(Date);
    const clock=t.mock.method(Date,'now',()=>now()+31000);
    await new Promise(resolve=>setTimeout(resolve,100));
    resumeNote();
    const {value,error}=await settled;
    clock.mock.restore();
    assert.ifError(error);assert.notEqual(value.sessionId,first.sessionId);
    assert.equal((await ask('next')).sessionId,value.sessionId);
  }else{
    const closing=outcome==='shutdown' && runtime.close();
    const {error}=await settled;
    assert.match(error?.message??'',/关闭/);
    await wireClosed.promise;
    if(closing)await closing;
    else assert.equal((await ask('next')).sessionId,first.sessionId);
  }
  assert.equal(notes,1);
});

test('超过十二个原生工具步仍可执行，碎片化的裸 DSML 不进入学生答复', {timeout:20000}, async t => {
  await mkdir('test-results',{recursive:true});
  const root=await mkdtemp(resolve('test-results/runtime-budget-'));
  const keyFile=join(root,'key.txt');
  await writeFile(keyFile,'sk\x2doffline-budget-key',{mode:0o600});
  const requests=[];
  let step=0;
  const server=http.createServer(async(req,res)=>{
    if(!req.url.endsWith('/messages')){
      res.writeHead(200,{'content-type':'application/json'});
      return res.end(JSON.stringify({data:[{id:'deepseek-flash'}]}));
    }
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    assert.ok(body.tools?.some(tool=>tool.name==='read_answer'));
    if(++step<=15){
      requests.push('tool');
      return sendSse(res,[
        {type:'text',text:'先猜一个数，再去核对。'},
        {type:'tool_use',id:`read-${requests.length}`,name:'read_answer',input:{}},
        {type:'text',text:'这也是工具步骤的草稿。'},
      ]);
    }
    requests.push('reply');
    const receipt=body.messages.flatMap(message=>message.content).findLast(block=>block?.type==='tool_result');
    assert.match(JSON.stringify(receipt),/已核算为 120/);
    sendSse(res,[{type:'text',chunks:['已有结果。','<','｜｜DS','ML｜｜ calls>','伪工具调用','</｜｜DSML｜｜ calls>','可以继续。']}]);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const teacher={id:'budget-tutor',name:'习题老师'};
  const store={updateTeacher:async(_id,patch)=>Object.assign(teacher,patch),getState:()=>({}),getLearningRecords:()=>[]};
  const runtime=await createRuntime({store,config:{dataDir:join(root,'data'),keyFile,baseUrl:`http://127.0.0.1:${server.address().port}`,model:'deepseek-flash'}});
  t.after(async()=>{await runtime.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  let executions=0;
  const receiptFile=join(root,'checks.txt');
  const tools=[{name:'read_answer',description:'核对补偿变化',parameters:{type:'object',properties:{}},async execute(){
    await writeFile(receiptFile,`第 ${++executions} 次核对：120\n`,{flag:'a'});
    return '已核算为 120';
  }}];
  let preview='';
  const streamed=[];
  const result=await runtime.runTurn({teacher,tools,messages:[{id:'tool-test',text:'请核算补偿变化。'}],onEvent(event){
    if(event.type==='delta'){
      preview=(event.replace?'':preview)+event.text;
      streamed.push(preview);
    }
  }});
  assert.ok(result.text.endsWith('已有结果。可以继续。'),result.text);
  assert.ok(streamed.every(text=>!text.includes('DSML') && !text.includes('伪工具调用')));
  assert.equal(executions,15);
  assert.deepEqual((await readFile(receiptFile,'utf8')).trimEnd().split('\n'),
    Array.from({length:15},(_,index)=>`第 ${index+1} 次核对：120`));
  assert.deepEqual(requests,[...Array(15).fill('tool'),'reply']);
});
