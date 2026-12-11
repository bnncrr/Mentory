import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, readdir, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

const testResults = resolve('test-results');
await mkdir(testResults,{recursive:true});
const dataDir = await mkdtemp(join(testResults,'background-job-'));
delete process.env.MENTORY_API_KEY;
delete process.env.MINDALONG_API_KEY;
const completedText = 'background-fixture-finished';
const liveText = 'background-fixture-running';
const completionReply = '收到原生后台作业的完成事件。';
const errors = [];
const observed = {idleCompletionRequests:0};
let phase, step;

const model = createServer(async (req,res) => {
  try {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const content = body.messages.flatMap(message => message.content ?? []);
    const last = content.findLast(block => block.type === 'tool_result');
    const receipt = typeof last?.content === 'string' ? last.content : last?.content?.map(block => block.text).join('\n') ?? '';
    if (phase === 'await-completion' && content.some(block => block.type === 'text' && block.text.includes('background job '+observed.completedJob) && block.text.includes(completedText))) {
      observed.idleCompletionRequests++;
      return respond(res,{text:completionReply});
    }
    const sendTool = (tool,input) => {
      assert.ok(body.tools.some(item => item.name === tool),tool);
      return respond(res,{tool,input});
    };
    if (phase === 'start-complete' || phase === 'start-cancel') {
      const complete = phase === 'start-complete';
      if (step++ === 0) return sendTool('bash',{
        command:complete ? `for tick in {1..400}; do if [ -e ready-for-background ]; then printf '%s\\n' '${completedText}'; exit 0; fi; sleep 0.05; done; exit 8`
          : `printf '%s\\n' '${liveText}'; sleep 20`,
        description:complete ? '等待合成信号后完成后台作业' : '写入合成输出后等待取消',run_in_background:true,
      });
      const id = receipt.match(/bash-[a-f0-9]{16}/)?.[0];
      assert.ok(id,receipt);
      if (complete) observed.completedJob = id;
      else observed.cancelledJob = id;
      return respond(res,{text:'后台命令已开始。'});
    }
    if (phase === 'read-completion') {
      if (step++ === 0) return sendTool('job_output',{job_id:observed.completedJob,wait:true,timeout_ms:5000});
      assert.match(receipt,/completed/);
      observed.completedReceipt = receipt;
      return respond(res,{text:'后台命令的状态为已完成。'});
    }
    if (phase === 'read-and-cancel') {
      switch (step++) {
        case 0: return sendTool('job_list',{});
        case 1:
          assert.match(receipt,new RegExp(observed.cancelledJob+'.*running'));
          await delay(500);
          return sendTool('job_output',{job_id:observed.cancelledJob});
        case 2:
          assert.ok(receipt.includes(liveText),receipt);
          observed.liveReceipt = receipt;
          return sendTool('job_kill',{job_id:observed.cancelledJob,reason:'结束合成测试'});
        case 3: return sendTool('job_output',{job_id:observed.cancelledJob,wait:true,timeout_ms:5000});
        default:
          assert.match(receipt,/killed/);
          observed.stoppedReceipt = receipt;
          return respond(res,{text:'后台命令已结束。'});
      }
    }
    return respond(res,{text:'合成试验正在进行。'});
  } catch (error) {
    errors.push(error.message);
    res.writeHead(500); res.end();
  }
});
await new Promise(done => model.listen(0,'127.0.0.1',done));
let app;
try {
  app = await createApp({port:0,keyFile:'',baseUrl:'http://127.0.0.1:'+model.address().port,dataDir,lessonReview:false});
  const base = await app.listen();
  async function turn(nextPhase,text) {
    phase = nextPhase;
    step = 0;
    const submitted = await fetch(base+'/api/messages',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({teacherId:'advisor',text})});
    const submission = await submitted.json();
    assert.ok(submitted.ok,submission.error);
    const deadline = Date.now()+20_000;
    let run;
    do {
      run = await fetch(base+'/api/runs/'+submission.runId).then(response => response.json());
      assert.deepEqual(errors,[]);
      if (['complete','error','cancelled'].includes(run.status)) break;
      await delay(40);
    } while (Date.now()<deadline);
    assert.equal(run.status,'complete',run.error);
    return run;
  }

  await turn('start-complete','开始一个等测试信号的后台任务。');
  phase = 'await-completion';
  await writeFile(join(dataDir,'headteacher','ready-for-background'),'');
  const sessionsDir = join(dataDir,'harness','sessions');
  async function readCompletionNotice() {
    const files = (await readdir(sessionsDir,{recursive:true})).filter(file => file.endsWith('.jsonl'));
    for (const file of files) {
      const log = await readFile(join(sessionsDir,file),'utf8');
      for (const line of log.trim().split('\n')) {
        const event = JSON.parse(line);
        const text = event.data?.content?.[0]?.text;
        if (event.data?.source?.kind === 'tool-jobs' && text?.includes('background job '+observed.completedJob) && text?.includes(completedText)) return text;
      }
    }
  }
  const idleDeadline = Date.now()+6000;
  while (Date.now()<idleDeadline && !(observed.nativeCompletionNotice = await readCompletionNotice())) await delay(40);
  assert.ok(observed.nativeCompletionNotice,'原生会话没有收到空闲时完成通知');
  const completed = await turn('read-completion','查看后台任务的最终结果。');
  assert.ok(completed.evidence.some(event => event.name === 'job_output' && event.type === 'tool'));
  observed.idleReplyInMentoryChat = app.store.getMessages('advisor').some(message => message.text === completionReply);

  await turn('start-cancel','开始第二个后台任务，下一轮停止。');
  const stopped = await turn('read-and-cancel','列出后台任务，查看输出并停止第二个。');
  for (const name of ['job_list','job_output','job_kill']) assert.ok(stopped.evidence.some(event => event.name === name && event.type === 'tool'),name);
  await writeFile(join(dataDir,'job-verification.json'),JSON.stringify(observed,null,2));
  console.log('✓ 私聊后台命令：实际读取完成与运行输出、停止并核对原生空闲通知。',observed,dataDir);
} finally {
  await app?.close();
  await new Promise(done => model.close(done));
}
