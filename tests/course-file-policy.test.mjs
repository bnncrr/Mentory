import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

const call = (tool,input) => ({tool,input});
const read = file_path => call('read',{file_path});
const write = (file_path,content) => call('write',{file_path,content});
const bash = (command,other={}) => call('bash',{description:'运行验收命令',command,...other});
const deliver = path => call('deliver_file',{path});
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const ended = new Set(['complete','error','cancelled','interrupted']);

test('普通私聊原生文件工具和 Python 限定在课程目录，重试保留原消息和已交付文件', {
  skip:process.platform!=='linux' || !existsSync('/usr/bin/bwrap'),timeout:90000,
},async t=>{
  const results=resolve('test-results');
  await mkdir(results,{recursive:true});
  const root=await mkdtemp(join(results,'course-file-policy-'));
  const other=join(root,'external-project'),dataDir=join(root,'learning');
  await mkdir(other);
  const filename=join(other,'sample.csv');
  await writeFile(filename,'day,value\n1,417\n');
  let app,active,base;
  const model=createServer(async (req,res)=>{
    if (!req.url.endsWith('/messages')) return res.writeHead(200,{'content-type':'application/json'}).end('{"data":[{"id":"deepseek-flash"}]}');
    const request=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const tools=request.tools?.map(tool=>tool.name);
    const blocks=request.messages.flatMap(msg=>Array.isArray(msg.content)?msg.content:[]);
    if (!active || !tools?.includes(active.required) || !JSON.stringify(blocks).includes(active.anchor)) {
      return respond(res,{text:'准备好了。'});
    }
    active.tools=tools;
    const received=blocks.filter(block=>block.type==='tool_result');
    active.receipts=received.slice(active.initialCount ??=received.length);
    return respond(res,active.steps.shift()??{text:'本轮操作结束，已保存完成的文件。'});
  });
  model.listen(0,'127.0.0.1');
  await once(model,'listening');
  const config={dataDir,port:0,baseUrl:'http://127.0.0.1:'+model.address().port,model:'deepseek-flash',
    keyFile:join(root,'fixture.key'),timeoutMs:30000,
    snapshotService:{capture:async (draft,{id})=>({id,pageId:draft.pageId,board:draft.board})}};
  await writeFile(config.keyFile,'fixture-course-boundary-key',{mode:0o600});
  t.after(async ()=>{
    try { await app?.close(); }
    finally {
      model.closeAllConnections();
      await new Promise(r=>model.close(r));
      if (!process.env.MENTORY_KEEP_FILE_POLICY_FIXTURE) await rm(root,{recursive:true,force:true});
      else t.diagnostic('隔离副本 '+root);
    }
  });
  async function launch(){
    app=await createApp(config);
    base=await app.listen();
    t.diagnostic(base);
  }
  await launch();
  async function api(route,input){
    const res=await fetch(base+route,input&&{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
    const body=await res.json();
    assert.ok(res.ok,body.error||route);
    return body;
  }
  const {course,teacher}=await api('/api/courses',{name:'环境观测'});
  const send = (text,teacherId=teacher.id) => api('/api/messages',{teacherId,text});
  async function poll(check,label){
    for(let n=0;n<1000;n++){
      const value=await check();
      if (value) return value;
      await delay(25);
    }
    assert.fail(label);
  }
  const runStatus=async (id)=>poll(async ()=>{
    const run=await api('/api/runs/'+id);
    if (ended.has(run.status)) return run;
  },'等待课程回复结束');
  function script(anchor,steps){
    active={anchor,steps:[...steps],required:'read',receipts:[]};
    return active;
  }
  async function perform(anchor,steps,{retryId,expected='complete',teacherId}={}){
    const capture=script(anchor,steps);
    const {runId}=retryId ? await api('/api/runs/'+retryId+'/retry',{}) : await send(anchor,teacherId);
    const run=await runStatus(runId);
    assert.equal(run.status,expected,run.error);
    assert.deepEqual(capture.steps,[],'所有模型工具请求都已发送');
    active=undefined;
    return {run,tools:capture.tools,receipts:capture.receipts.map(block=>({
      failed:!!block.is_error,text:JSON.stringify(block.content),
    }))};
  }
  const defaultMode=(await api('/api/settings/agent-access')).mode;
  assert.equal(defaultMode,'danger-full-access');
  const outsideResult=join(other,'default-result.txt');
  const original=await perform('读取外部观测表',[
    read(filename),bash('cat '+quote(filename)),write(outsideResult,'外部项目结果'),
    bash("printf '%s' '，已运行' >> "+quote(outsideResult)),
  ]);
  assert.ok(original.tools.includes('write')&&original.tools.includes('grep')&&original.tools.includes('present'));
  for (const receipt of original.receipts.slice(0,2)) assert.match(receipt.text,/417/);
  assert.ok(original.receipts.every(receipt=>!receipt.failed));
  assert.equal(await readFile(outsideResult,'utf8'),'外部项目结果，已运行');
  t.diagnostic('ordinary tutor '+JSON.stringify(original.tools.sort()));

  const protectedCopy=join(course.workDir,'originals','source.md');
  await writeFile(protectedCopy,'产品保留的原件');
  const protectedFile=await perform('验证上传原件保持只读',[
    read(protectedCopy),
    write(protectedCopy,'不得覆盖'),
    bash('LC_ALL=C LANG=C rm -- '+quote(protectedCopy)),
    bash('LC_ALL=C LANG=C mv -- '+quote(join(course.workDir,'originals'))+' '+quote(join(course.workDir,'moved-originals'))),
  ]);
  assert.match(protectedFile.receipts[0].text,/产品保留的原件/);
  assert.match(protectedFile.receipts[1].text,/Mentory 管理/);
  assert.match(protectedFile.receipts[2].text,/Read-only file system|Permission denied/i);
  assert.match(protectedFile.receipts[3].text,/Device or resource busy|Read-only file system|Permission denied/i);
  assert.equal(await readFile(protectedCopy,'utf8'),'产品保留的原件');

  await api('/api/settings/agent-access',{previousMode:defaultMode,mode:'course-only'});
  await mkdir(join(course.workDir,'originals'),{recursive:true});
  await writeFile(join(course.workDir,'originals','local.csv'),'day,value\n1,29\n');
  await symlink(filename,join(course.workDir,'outside.csv'));
  await symlink(other,join(course.workDir,'outside-folder'));
  const restricted=await perform('只在本课程检查观测',[read('originals/local.csv'),
    call('grep',{path:'originals',pattern:'29'}),
    call('glob',{path:'originals',pattern:'*.csv'}),
    write('inside.py','import csv\nfrom pathlib import Path\nwith open("originals/local.csv") as input_file:\n    row = next(csv.DictReader(input_file))\nPath("inside.txt").write_text("inside Python "+row["value"])\n'),
    bash('python3 inside.py'),
    deliver('inside.py'),
    read(filename),read('outside.csv'),read('outside-folder/sample.csv'),
    call('read_image',{file_path:filename}),
    call('grep',{path:'outside-folder',pattern:'417'}),call('glob',{path:other,pattern:'*.csv'}),
    write('outside-folder/output.txt','denied'),
    bash('pwd',{workdir:other}),bash('cat '+quote(filename)),
    bash('cat outside.csv'),bash('cat outside-folder/sample.csv'),
    bash('printf nope > '+quote(join(other,'output.txt'))),
    deliver(filename),call('present',{files:[{path:filename}]}),
  ]);
  t.diagnostic('course-only tutor '+JSON.stringify(restricted.tools.sort()));
  for (const tool of ['read','write','edit','read_image','grep','glob','bash','present','deliver_file']) assert.ok(restricted.tools.includes(tool),tool);
  assert.ok(!restricted.tools.includes('job_list') && !restricted.tools.includes('apply_patch'));
  assert.equal(restricted.run.lessonRef,undefined);
  assert.equal(app.store.getSnapshot().lessonStage,undefined);
  assert.deepEqual(app.store.getSnapshot().videoClassrooms.rooms,{});
  assert.equal(restricted.receipts.length,20);
  assert.ok(!restricted.tools.includes('import_course_material'));
  assert.match(restricted.receipts[0].text,/29/);
  assert.match(restricted.receipts[1].text,/29/);
  assert.match(restricted.receipts[2].text,/local\.csv/);
  assert.ok(restricted.receipts.slice(0,6).every(receipt=>!receipt.failed));
  assert.equal(await readFile(join(course.workDir,'inside.txt'),'utf8'),'inside Python 29');
  for (const [index,receipt] of restricted.receipts.slice(6).entries()){
    assert.doesNotMatch(receipt.text,/day,value|1,417/);
    if(index+6>=14&&index+6<=17)assert.match(receipt.text,/exit code: [1-9]/);
    else assert.ok(receipt.failed,receipt.text);
    assert.match(receipt.text,/仅课程目录|sandbox: file access denied/);
  }
  assert.equal(existsSync(join(other,'output.txt')),false);

  const mixed=await perform('分别检查成功和失败命令的回执',[
    bash("printf 'No such file or directory\\n' >&2"),
    bash("printf 'No such file or directory\\n' >&2; exit 7"),
  ]);
  assert.deepEqual(mixed.receipts.map(receipt=>receipt.failed),[false,false]);
  assert.doesNotMatch(mixed.receipts[0].text,/课程外路径已隔离|exit code/);
  assert.match(mixed.receipts[1].text,/exit code: 7/);
  assert.match(mixed.receipts[1].text,/课程外路径已隔离/);
  assert.deepEqual(mixed.run.evidence.filter(event=>event.name==='bash' && event.status!=='started')
    .map(event=>event.status),['completed','failed']);
  const mixedText=app.store.getMessages(teacher.id).find(message=>message.id===mixed.run.assistantMessageId).text;
  assert.equal(mixedText,'本轮操作结束，已保存完成的文件。');

  const cancelText='写下检查点，再取消本课命令';
  script(cancelText,[write('checkpoint.txt','保存的内容'),deliver('checkpoint.txt'),
    bash('touch started; sleep 30; touch late')]);
  const pending=await send(cancelText);
  await poll(()=>existsSync(join(course.workDir,'started')),'等待真实子进程开始');
  await api('/api/runs/'+pending.runId+'/cancel',{});
  const cancelled=await runStatus(pending.runId);
  assert.equal(cancelled.status,'cancelled');
  assert.equal(cancelled.deliveries.length,1);
  assert.equal(existsSync(join(course.workDir,'late')),false);

  const failure=await perform(cancelText,[
    bash('exit 17'),{error:'受控模型失败',text:'中断'},
  ],{retryId:cancelled.id,expected:'error'});
  assert.equal(failure.run.deliveries[0].id,cancelled.deliveries[0].id);
  await app.close();
  await launch();
  assert.equal((await api('/api/settings/agent-access')).mode,'course-only');
  const resumed=await perform(cancelText,[read('checkpoint.txt'),deliver('checkpoint.txt')],{retryId:failure.run.id});
  assert.equal(resumed.run.userMessageId,cancelled.userMessageId);
  assert.equal(resumed.run.deliveries.length,1);
  const [attachment]=resumed.run.deliveries;
  assert.equal(attachment.id,cancelled.deliveries[0].id);
  assert.equal(existsSync(join(course.workDir,'late')),false);
  assert.equal(await (await fetch(base+attachment.url)).text(),'保存的内容');
  const detail=await api('/api/teachers/'+teacher.id);
  assert.equal(detail.messages.filter(message=>message.id===cancelled.userMessageId).length,1);
  assert.equal(detail.messages.find(message=>message.id===resumed.run.assistantMessageId).attachments[0].id,attachment.id);
  const materials=(await api('/api/courses/'+course.id)).materials;
  assert.equal(materials.filter(file=>file.id===attachment.id).length,1);

  const advisor=await perform('班主任在自己的工作目录整理记录',[
    write('advisor.txt','班主任工作文件'),read('advisor.txt'),read(join(course.workDir,'inside.txt')),
    bash('cat advisor.txt'),bash('cat '+quote(join(course.workDir,'inside.txt'))),
  ],{teacherId:'advisor'});
  t.diagnostic('headteacher '+JSON.stringify(advisor.tools.sort()));
  assert.match(advisor.receipts[1].text,/班主任工作文件/);
  assert.ok(advisor.receipts[2].failed);
  assert.match(advisor.receipts[3].text,/班主任工作文件/);
  assert.match(advisor.receipts[4].text,/仅课程目录/);
  assert.doesNotMatch(advisor.receipts[4].text,/inside Python 29/);
});

test('保护资料挂载时保留 DSH 为前台与后台分别指定的超时行为',async()=>{
  const {installMaterialProtection}=await import('../server/runtime/course-file-policy.mjs');
  const ctx={shell:{execute:spec=>spec},sandbox:{confine(){}}};
  installMaterialProtection(ctx,process.cwd());
  for(const onExpiry of ['kill','none']){
    const spec=ctx.shell.execute({sandboxPolicy:{mode:'workspace-write'},timeoutMs:400,onExpiry});
    assert.equal(spec.sandboxPolicy.mentoryMaterialProtection,true);
    assert.equal(spec.onExpiry,onExpiry);
    assert.equal(spec.timeoutMs,400);
  }
});
