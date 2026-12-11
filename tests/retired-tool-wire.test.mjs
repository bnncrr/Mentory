import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import http from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

test('native requests retain old tool results and recover an interrupted call without executing it', {timeout:30000}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'mentory-retired-tool-'));
  const keyFile=join(root,'key');
  await writeFile(keyFile,'retired-tool-fixture',{mode:0o600});
  const requests=[],queue=[];
  const model=http.createServer(async(req,res)=>{
    if(!req.url.endsWith('/messages')){res.end('{}');return;}
    const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    requests.push(body);
    respond(res,queue.shift()??{text:'继续学生的问题。'});
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  let app,base;
  t.after(async()=>{
    await app?.close();
    model.closeAllConnections();
    await new Promise(resolve=>model.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  const dataDir=join(root,'data');
  async function start(){
    app=await createApp({dataDir,keyFile,port:0,mock:false,lessonReview:false,
      baseUrl:'http://127.0.0.1:'+model.address().port});
    base=await app.listen();
  }
  async function api(path,body){
    const response=await fetch(base+path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const result=await response.json();
    assert.ok(response.ok,JSON.stringify(result));
    return result;
  }
  async function send(teacherId,text,...replies){
    queue.push(...replies);
    const {runId}=await api('/api/messages',{teacherId,text,requestId:randomUUID()});
    for(let attempt=0;attempt<160;attempt++){
      const run=await api('/api/runs/'+runId);
      if(run.status==='complete'){assert.equal(queue.length,0);return;}
      assert.ok(['queued','running','capturing'].includes(run.status),JSON.stringify(run.error));
      await delay(25);
    }
    assert.fail('turn did not finish');
  }
  await start();
  const {teacher}=await api('/api/courses',{name:'会话恢复验收'});
  const oldRole='---\nname: archived-teaching-fixture\ndescription: Verify access to a teacher-owned skill.\n---\n'+
    await readFile(new URL('./fixtures/retired-role-teaching.md',import.meta.url),'utf8');
  const roleFile=join(app.store.getTeacher(teacher.id).instructionDir,'skills','teaching','SKILL.md');
  await writeFile(roleFile,oldRole);
  const boardRead={tool:'board_read',input:{}};
  await send(teacher.id,'第一次读取。',boardRead,{text:'旧课堂公开答复。'});
  await send(teacher.id,'第二次读取。',boardRead,{text:'这段代表崩溃后未写入原生日志的尾部。'});
  const sessionId=app.store.getTeacher(teacher.id).upstreamSessionId;
  await app.close();

  // Build the old-format journal in this disposable fixture only. The second
  // assistant tool call was committed just before the process stopped.
  const sessionRoot=join(dataDir,'harness','sessions');
  const journal=(await readdir(sessionRoot,{recursive:true})).find(file=>file.endsWith(join(sessionId,'session.v4.jsonl')));
  assert.ok(journal);
  const file=join(sessionRoot,journal);
  const events=(await readFile(file,'utf8')).trimEnd().split('\n').map(line=>JSON.parse(line));
  const matches=events.filter(event=>event.type==='assistant/message' &&
    event.data.message.content.some(block=>block.type==='tool-call' && block.name==='board_read'));
  assert.equal(matches.length,2);
  const [closed,open]=matches.map(event=>event.data.message.content.find(block=>block.type==='tool-call').id);
  const legacy=events.slice(0,events.indexOf(matches[1])+1).map(event=>JSON.stringify(event).replaceAll('"board_read"','"check_math"')).join('\n')+'\n';
  await writeFile(file,legacy);
  requests.length=0;

  await start();
  await send(teacher.id,'从之前的内容继续。',{tool:'skill',input:{name:'archived-teaching-fixture'}},
    {tool:'check_math',input:{expression:'2+2'}},{text:'回到这条问题，不运行旧工具。'});
  const [first,afterSkill,afterAttempt]=requests.filter(body=>body.tools?.some(tool=>tool.name==='read'));
  assert.ok(first && afterSkill && afterAttempt);
  assert.match(JSON.stringify(first.messages),/archived-teaching-fixture/);
  assert.doesNotMatch(JSON.stringify(first.messages),/教师手写补充：请保留我对课堂节奏的约定/);
  assert.match(JSON.stringify(afterSkill.messages),/教师手写补充：请保留我对课堂节奏的约定/);
  assert.equal(await readFile(roleFile,'utf8'),oldRole);
  for(const body of requests){
    assert.ok(!(body.tools??[]).some(tool=>tool.name==='check_math'));
    assert.doesNotMatch(JSON.stringify(body.system),/check_math/);
  }
  const blocks=body=>body.messages.flatMap(message=>message.content);
  const result=(body,id)=>blocks(body).find(block=>block.type==='tool_result' && block.tool_use_id===id);
  assert.equal(result(first,closed)?.is_error??false,false);
  assert.ok(result(first,closed),'closed legacy result');
  assert.equal(result(first,open)?.is_error,true);
  const attempted=blocks(afterAttempt).filter(block=>block.type==='tool_use' && block.name==='check_math').at(-1);
  assert.ok(attempted && attempted.id!==open);
  assert.equal(result(afterAttempt,attempted.id)?.is_error,true);
  assert.ok(app.store.getMessages(teacher.id).some(message=>message.text==='旧课堂公开答复。'));
});
