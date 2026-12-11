import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import http from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

function toolBatch(res,calls){
  res.writeHead(200,{'content-type':'text/event-stream'});
  const send=data=>res.write('event: '+data.type+'\ndata: '+JSON.stringify(data)+'\n\n');
  send({type:'message_start',message:{id:randomUUID(),type:'message',role:'assistant',model:'deepseek-flash',content:[],usage:{input_tokens:120,output_tokens:0}}});
  for(const [index,{id,name,args}] of calls.entries()){
    send({type:'content_block_start',index,content_block:{type:'tool_use',id,name,input:{}}});
    for(let i=0;i<args.length;i+=5)send({type:'content_block_delta',index,delta:{type:'input_json_delta',partial_json:args.slice(i,i+5)}});
    send({type:'content_block_stop',index});
  }
  send({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:72}});send({type:'message_stop'});res.end();
}

test('原生 DeepSeek SSE 仅修复可证的排版转义，重填有歧义的参数时保留同批已完成的板书',{timeout:35000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mentory-notation-')),keyFile=join(dir,'key');await writeFile(keyFile,'offline-notation',{mode:0o600});
  const steps=[],requests=[];let app,unexpected;
  const provider=http.createServer(async(req,res)=>{
    if(!req.url.endsWith('/messages')){res.writeHead(200);return res.end('{}');}
    let text='';for await(const chunk of req)text+=chunk;
    const body=JSON.parse(text);
    assert.doesNotMatch(JSON.stringify(body.system),/独立的课堂事实核对员/);
    if(!body.tools?.length)return respond(res,{text:'课堂'});
    requests.push(body);const action=steps.shift();
    if(!action){unexpected='意外调用';return respond(res,{text:unexpected});}
    if(Array.isArray(action))return toolBatch(res,action);
    respond(res,action);
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{try{await app?.close();}finally{provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));await rm(dir,{recursive:true,force:true});}});
  app=await createApp({dataDir:join(dir,'lesson'),port:0,keyFile,model:'deepseek-flash',baseUrl:'http://127.0.0.1:'+provider.address().port,snapshotService:{capture:async(draft,{id})=>({id,pageId:draft.pageId,board:draft.board})}});
  const base=await app.listen(),{teacher,course}=await app.store.createCourse({name:'代数'});
  async function turn(text){
    const res=await fetch(base+'/api/messages',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({teacherId:teacher.id,text})});
    const {runId}=await res.json();assert.ok(runId);
    for(let i=0;i<500;i++){const run=app.store.getRun(runId);assert.equal(unexpected,undefined);if(!['capturing','queued','running'].includes(run.status))return run;await delay(16);}
    assert.fail('等待课堂超时');
  }
  const safe=String.raw`{"summary":"保存核对","hints":["从 \(A^{\mathsf T}y\) 开始"]}`;
  steps.push([{id:'saved-work',name:'board_solve',args:String.raw`{"statement":"假定 v 非零。","lines":["\(Av\)"]}`},
    {id:'safe-record',name:'record_learning',args:safe}],{text:'我们从给定条件开始。'});
  assert.equal((await turn('v 非零，核对这一行。')).status,'complete');
  assert.equal(app.store.getLearningRecords(course.id)[0].hints[0],String.raw`从 \(A^{\mathsf T}y\) 开始`);
  const trace=JSON.stringify(requests.at(-1).messages);assert.ok(trace.includes('safe-record')&&trace.includes('saved-work'));

  steps.push([{name:'board_problem',id:'guided-problem',args:String.raw`{"statement":"已知 \(x>0\)，求 \(\ln x\) 的导数。","step":"先记 \(t=\ln x\)。"}`}],
    {text:'先自己找一下外层和内层分别是什么。'});
  const guided=await turn('先别给答案，把题和代号写出来就好。');
  assert.equal(guided.status,'complete',guided.error);
  assert.equal(guided.savedSolution,undefined);
  const board=app.store.getBoard(teacher.id);
  assert.deepEqual(board.pages.find(page=>page.id===board.currentPageId).blocks.map(block=>[block.boardRole,block.markdown]),[
    ['statement',String.raw`已知 \(x>0\)，求 \(\ln x\) 的导数。`],
    ['step',String.raw`先记 \(t=\ln x\)。`],
  ]);

  const records=()=>app.store.getLearningRecords(course.id);
  const ambiguous=String.raw`{"summary":"有歧义的原始草稿","hints":["假定 \(v\ne0\)"]}`;
  const n=requests.length;
  steps.push([{name:'board_write',id:'one-write',args:String.raw`{"blockId":"once","markdown":"给定 \(v\) 非零。"}`},
    {name:'record_learning',id:'asked',args:ambiguous}],
    {tool:'record_learning',input:{summary:'学生询问非零向量。',hints:['v 不等于 0。']}},{text:'本题给定 v 不等于 0。'});
  const repaired=await turn('再解释 v 非零。');assert.equal(repaired.status,'complete',repaired.error);
  assert.equal(requests.length,n+3);assert.equal(records().length,2);assert.equal(records()[1].hints[0],'v 不等于 0。');
  assert.match(JSON.stringify(requests[n+1].messages),/本次调用没有执行/);
  assert.equal(repaired.evidence.filter(e=>e.name==='board_write'&&e.status==='started').length,1);
  assert.ok(!JSON.stringify(records()).includes('有歧义的原始草稿'));
  steps.push([{name:'record_learning',id:'broken',args:'{"summary":"未闭合的对象"'}]);
  assert.equal((await turn('不要猜省略的参数。')).status,'error');assert.equal(records().length,2);
  steps.push([{name:'board_write',id:'wrong-field',args:String.raw`{"blockId":"bad\selector","markdown":"不应写板"}`}]);
  assert.equal((await turn('核对定位。')).status,'error');assert.ok(!JSON.stringify(app.store.getBoard(teacher.id)).includes('不应写板'));
  const explanation='记录没有保存，我们继续核对。';
  steps.push([{name:'record_learning',id:'amb2',args:ambiguous}],{text:explanation});
  const declined=await turn('请核对并如实说明。');
  steps.push([{name:'record_learning',id:'amb3',args:ambiguous}],
    [{name:'board_write',id:'different-tool',args:JSON.stringify({markdown:'换用板书说明'})}],
    {text:'记录没有保存，我把说明写到了板书。'});
  const switched=await turn('也可以换用板书。');
  assert.deepEqual([declined.status,switched.status],['complete','complete']);
  assert.equal(app.store.getMessage(teacher.id,declined.assistantMessageId).text,explanation);
  assert.ok(JSON.stringify(app.store.getBoard(teacher.id)).includes('换用板书说明'));
  assert.equal(records().length,2);

  for(const [markdown,error] of [
    ['直接写入',/DeepSeek Messages stream: duplicate tool call id/],
    [String.raw`核对 \(v\ne0\)`,/DeepSeek Messages stream: tool input is invalid JSON/],
  ]){
    const beforeDuplicate=app.store.getBoard(teacher.id);
    const beforeRequests=requests.length;
    steps.push(['first','second'].map(part=>({
      name:'board_write',id:'duplicate',args:'{"blockId":"duplicate-'+part+'","markdown":"'+markdown+'"}',
    })),{text:'重复编号后继续。'});
    const duplicate=await turn('核对两处板书。');
    assert.deepEqual(app.store.getBoard(teacher.id),beforeDuplicate);
    assert.equal(duplicate.status,'error');
    assert.match(duplicate.error,error);
    assert.ok(!duplicate.evidence.some(event=>event.type==='tool'&&event.name==='board_write'));
    assert.equal(requests.length,beforeRequests+1);
    // The second request is never made for a batch rejected by the adapter.
    steps.pop();
  }
});
