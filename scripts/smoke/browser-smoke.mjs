import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {constants,createReadStream} from 'node:fs';
import fs from 'node:fs/promises';
import {execFile, execFileSync, spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import net from 'node:net';
import http from 'node:http';
import {pipeline} from 'node:stream/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify, parseArgs} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';

const script = fileURLToPath(import.meta.url);
const scripts = path.dirname(script);
const repository = path.resolve(scripts, '../..');
const home = homedir();
const git = (...args) => execFileSync('git', ['-C', repository, ...args], {encoding:'utf8'}).trim();
const runCommand = promisify(execFile);
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const names = ['概率统计', '微观经济学', '微分方程', '财务会计'];
const prompt = '我这学期上概率统计、微观经济学、微分方程和财务会计。这些是四门课的资料，帮我放进各自的课程里吧。我还没建课，麻烦你也帮我建一下。';

async function fileDigest(file) {
  const sum = createHash('sha256');
  for await (const bytes of createReadStream(file)) sum.update(bytes);
  return sum.digest('hex');
}

async function writeJson(file, value) {
  await fs.writeFile(file, JSON.stringify(value, null, 2) + '\n', {mode:0o600, flag:'wx'});
}

async function sourceFacts(files) {
  return Object.fromEntries(await Promise.all(files.map(async file => {
    const stat = await fs.lstat(file, {bigint:true});
    assert.ok(stat.isFile(), path.basename(file) + ' 应为普通文件');
    return [path.basename(file), {size:Number(stat.size), ino:String(stat.ino),
      dev:String(stat.dev), mtimeNs:String(stat.mtimeNs), sha256:await fileDigest(file)}];
  })));
}

function socketReleased(port) {
  return new Promise(resolve => {
    const connection = net.createConnection({host:'127.0.0.1', port});
    connection.setTimeout(2000);
    const settle = result => { connection.destroy(); resolve(result); };
    connection.once('connect', () => settle(false));
    connection.once('timeout', () => settle(false));
    connection.once('error', error => settle(error.code === 'ECONNREFUSED'));
  });
}

async function recordToolTrace(workspace, userMessageId, requests, save) {
  const dir = path.join(workspace, 'harness/sessions');
  const entries = await fs.readdir(dir,{recursive:true}).catch(error=>{
    if(error.code==='ENOENT')return [];
    throw error;
  });
  const paths = entries.filter(name=>name.endsWith('/session.v4.jsonl'));
  const called = [], results = new Map();
  const mainSessions = new Set(requests.map(request => request.sessionId));
  let studentRecorded = false;
  for (const relative of paths) {
    const session = path.basename(path.dirname(relative));
    if (!mainSessions.has(session)) continue;
    const events = (await fs.readFile(path.join(dir, relative), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    for (const {type,data} of events) {
      if (type === 'user/message' && data.source?.kind === 'user' && data.source.rpcId === userMessageId) studentRecorded = true;
      if (type === 'tool/call') {
        called.push({session,...data});
      }
      if (type === 'tool/result') {
        const key = session + ':' + data.message.toolCallId;
        const matches=results.get(key)??[];
        matches.push(data);
        results.set(key,matches);
      }
    }
  }
  const known = new Set(called.map(call=>call.session+':'+call.callId));
  const receipts = [...results.values()].flat();
  await save('tool-trace.json',{
    calls:called.map(call=>({...call,results:results.get(call.session+':'+call.callId)??[]})),
    unmatched:[...results.entries()].filter(([key])=>!known.has(key)),
  });
  return {studentRecorded,calls:called.length,results:receipts.length,
    failedToolCalls:receipts.filter(row=>row.message.isError===true).length};
}

async function observeProgress(base, signal) {
  const stop = new AbortController();
  const response = await fetch(base+'/api/events',{signal:AbortSignal.any([signal,stop.signal])});
  assert.ok(response.ok && response.body,'无法订阅冒烟进度');
  const byRun = new Map();
  let error;
  const pending = (async()=>{
    let rest='';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      const lines=(rest+chunk).split('\n');
      rest=lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const {type,status,name,runId,callId}=JSON.parse(line.slice(6));
        if (!runId || !['status','tool','delta'].includes(type)) continue;
        const progress=byRun.get(runId)??{revision:0,activeTools:new Set(),requestInFlight:false};
        progress.revision++;
        if (type==='status' && status==='request') progress.requestInFlight=true;
        if (type==='status' && status==='assistant_step') progress.requestInFlight=false;
        if (type==='tool' && callId) {
          if (status==='started') progress.activeTools.add(callId);
          else progress.activeTools.delete(callId);
          progress.lastTool={name,status};
        }
        byRun.set(runId,progress);
      }
    }
    if (!stop.signal.aborted && !signal.aborted) throw Error('冒烟事件流提前结束');
  })().catch(cause=>{if (!stop.signal.aborted && !signal.aborted) error=cause;});
  return {
    sample:id=>byRun.get(id),
    async close() {
      stop.abort();
      await pending;
      if (error) throw error;
    },
  };
}

async function waitForRun(store, id, signal, runDir, progress) {
  const started = performance.now();
  let lastSample = -10000, lastProgress = started, lastEvidence = 0, notified = false;
  const feed = await fs.open(path.join(runDir, 'progress.jsonl'), 'wx', 0o600);
  try {
    for (;;) {
      signal.throwIfAborted();
      const run = store.getRun(id);
      if (run?.finishedAt) return run;
      const now = performance.now();
      const sample = progress.sample(id);
      if (sample && lastEvidence !== sample.revision) {
        lastEvidence = sample.revision;
        lastProgress = now;
        notified = false;
      }
      if (now - started - lastSample >= 10000) {
        lastSample = now - started;
        const row = {elapsedMs:Math.round(now-started),quietMs:Math.round(now-lastProgress),runId:id,
          status:run?.status,requestInFlight:sample?.requestInFlight??null,lastTool:sample?.lastTool??null,
          activeTools:sample?.activeTools.size??null};
        await feed.write(JSON.stringify(row)+'\n');
        if (row.quietMs >= 60000 && !notified) {
          console.log('长时间未观察到进展，实例继续等待模型。');
          notified = true;
        }
      }
      await delay(400, undefined, {signal});
    }
  } finally { await feed.close(); }
}

async function worker(runDir, options) {
  const workspace = path.join(runDir, 'workspace');
  const checks = {terminal:{complete:false}, reply:{nonempty:false}, sourceUnchanged:null, evidenceErrors:[]};
  let app, browser, page, base, key, paths, before, progress, review;
  const abort = new AbortController();
  for (const name of ['SIGINT','SIGTERM']) process.once(name, ()=>abort.abort(new Error('操作员停止冒烟')));
  const redact = text => (key ? text.replaceAll(key,'[隐藏凭据]') : text).replace(/sk\x2d[A-Za-z0-9_-]{12,}/g,'[隐藏凭据]');
  const save = (name, object) => writeJson(path.join(runDir, name), JSON.parse(redact(JSON.stringify(object))));
  const recordError = error => checks.evidenceErrors.push(redact(String(error.message ?? error)));
  const screenshot = async name => {
    if (page) await page.screenshot({path:path.join(runDir,name),timeout:6000}).catch(()=>{});
  };

  try {
    const head = git('rev-parse','HEAD');
    const short = git('rev-parse','--short','HEAD');
    assert.equal(git('status','--porcelain'), '', '真实冒烟要求干净的 Git 工作树');
    const release = path.join(home,'.local/share/mentory/releases',short);
    const provenance = (await fs.readFile(path.join(release,'RELEASE-PROVENANCE'),'utf8')).split('\n')[0];
    assert.equal(provenance,'commit '+head, 'release 必须对应当前 HEAD');
    const load = file => import(pathToFileURL(path.join(release,file)));
    const sources = path.resolve(options.sources);
    const input = path.join(runDir,'input-audit.json');
    await runCommand('python3',['-I','-B',path.join(scripts,'input-audit.py'),'--sources',sources,'--output',input],{signal:abort.signal});
    const baseline = await readJson(input);
    assert.deepEqual(Object.keys(baseline),names);
    paths = names.map(name=>path.join(sources,baseline[name].zipName));
    before = await sourceFacts(paths);
    for (const source of Object.values(baseline)) {
      assert.equal(before[source.zipName].sha256,source.zipSha256);
      assert.equal(before[source.zipName].size,source.zipBytes);
    }

    const {nativeImageSupport} = await load('server/model-selection.mjs');
    const profile = {id:'smoke-deepseek',secretRef:randomUUID(),protocol:'deepseek',model:'deepseek-flash',
                     baseUrl:'https://api.deepseek.com'};
    profile.supportsImages = nativeImageSupport(profile.model,profile.baseUrl,profile.protocol);
    assert.equal(typeof profile.supportsImages,'boolean','官方模型能力缺失');
    const keyFile = options['credential-file'];
    const credential = await fs.lstat(keyFile);
    assert.ok(credential.isFile() && (credential.mode&0o777)===0o600,'凭据文件要求为 0600 普通文件');
    key = (await fs.readFile(keyFile,'utf8')).trim();
    assert.ok(key,'凭据文件为空');

    const {createStore} = await load('server/store.mjs');
    const {createApp} = await load('server/app.mjs');
    await fs.mkdir(workspace,{mode:0o700});
    const store = await createStore({dataDir:workspace}).init();
    const initial = store.getSnapshot();
    assert.ok(!initial.courses.length && !initial.advisorFiles.length && !Object.values(initial.messages).flat().length,
      '冒烟实例须从全新零态开始');
    const keyDir = path.join(workspace,'.model-keys');
    await fs.mkdir(keyDir,{mode:0o700});
    await fs.writeFile(path.join(keyDir,profile.secretRef+'.key'),key,{mode:0o600,flag:'wx'});
    await store.updateConfig({modelConnections:[profile],activeConnectionId:profile.id,model:profile.model,
      baseUrl:profile.baseUrl,agentAccess:'workspace-write'});
    app = await createApp({store,dataDir:workspace,host:'127.0.0.1',port:0,previousPort:0,keyFile:'',mock:false});
    assert.ok(app.config.configured && !app.config.mock && app.config.model==='deepseek-flash');
    assert.equal(store.getSnapshot().config.agentAccess,'workspace-write');
    base = await app.listen();
    const endpoint = new URL(base);
    assert.equal(endpoint.hostname,'127.0.0.1');
    assert.notEqual(endpoint.port,'3211');
    assert.equal(git('rev-parse','HEAD'),head);
    checks.instance = {port:Number(endpoint.port),commit:head,short,workspaceId:store.getWorkspace().id,model:profile.model};
    await save('instance.json',{...checks.instance,pid:process.pid,sourceBefore:before});

    const probe = await fetch('https://api.deepseek.com/chat/completions',{
      method:'POST',redirect:'error',signal:abort.signal,headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
      body:JSON.stringify({model:profile.model,messages:[{role:'user',content:'请只回复 OK。'}],thinking:{type:'disabled'},max_tokens:16}),
    });
    const reply = await probe.json();
    assert.ok(probe.ok && reply.model===profile.model && reply.choices?.[0]?.message?.content?.trim(),
      '官方 DeepSeek Flash 独立推理探测失败');
    await save('provider-probe.json',{status:probe.status,model:reply.model,nonempty:true});

    process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(release,'.tools/browsers');
    const {chromium}=createRequire(script)(path.join(release,'.tools/node_modules/playwright'));
    browser = await chromium.launch({headless:true});
    page = await browser.newPage({viewport:{width:1440,height:900}});
    page.setDefaultTimeout(25000);
    await page.goto(base+'/#chat/advisor');
    await page.locator('#message-input:enabled').waitFor();
    await page.locator('#attach-button').click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByText('上传附件',{exact:true}).click();
    const uploadStarted = performance.now();
    await (await chooser).setFiles(paths);
    for (const filename of Object.keys(before))
      await page.locator('#attachment-tray .attachment-chip').getByText(filename,{exact:true}).waitFor({timeout:180000});
    const rows = store.getAdvisorFiles();
    assert.deepEqual(new Set(rows.map(row=>row.name)),new Set(Object.keys(before)));
    assert.equal(rows.length,paths.length);
    await save('uploads.json',{elapsedMs:Math.round(performance.now()-uploadStarted),
      files:rows.map(({id,name,size,sha256})=>({id,name,size,sha256}))});
    await screenshot('uploads.png');
    progress = await observeProgress(base,abort.signal);
    const started = performance.now();
    await page.getByLabel('给老师发消息').fill(prompt);
    const request = page.waitForResponse(response=>response.url()===base+'/api/messages' && response.request().method()==='POST');
    await page.getByRole('button',{name:'发送消息',exact:true}).click();
    const posted = await request;
    assert.equal(posted.status(),200);
    const {runId} = await posted.json();
    assert.ok(runId,'投递没有轮次 ID');
    await save('active-round.json',{runId});
    const run = await waitForRun(store,runId,abort.signal,runDir,progress);
    const requestEvents = (run.evidence??[]).filter(event=>event.type==='status' && event.status==='request');
    checks.terminal = {complete:run.status==='complete',status:run.status,runId,
      elapsedMs:Math.round(performance.now()-started),modelRequests:requestEvents.length};
    const transcript = store.getMessages('advisor').filter(row=>row.runId===runId
      || row.id===run.userMessageId || row.id===run.assistantMessageId);
    const user = transcript.find(row=>row.role==='user' && row.id===run.userMessageId);
    const assistant = transcript.find(row=>row.role==='assistant' && row.id===run.assistantMessageId);
    checks.reply = {nonempty:!!assistant?.text?.trim(),hasToolMarkup:/[<｜|]DSML[｜|>]/i.test(assistant?.text??''),
      assistantMessageId:assistant?.id};
    await save('dialogue.json',transcript.map(({role,text,id,runId,attachments})=>({role,text,id,runId,attachments:attachments?.map(({name,id})=>({name,id}))})));
    await save('round-1.json',{...checks.terminal,...checks.reply,evidence:run.evidence});
    await screenshot('round-1.png');
    try {
      assert.equal(user?.text,prompt);
      assert.deepEqual(user?.attachments?.map(row=>row.id).sort(),rows.map(row=>row.id).sort());
      assert.ok(requestEvents.length && requestEvents.every(event=>event.model==='deepseek-flash'),'缺少真实模型主轮请求');
      checks.trace = await recordToolTrace(workspace,run.userMessageId,requestEvents,save);
    } catch (error) { recordError(error); }

    await progress.close();
    progress = undefined;
    if (options.review) {
      review = await openReview(base,{workspace});
      const {port} = review.address();
      await save('review.json',{
        entry:`http://127.0.0.1:${port}/#chat/advisor`,port,workspace,sources,
        workspaceView:`http://127.0.0.1:${port}/__mentory_review__/workspace`,
        studentPrompt:prompt,studentMessageId:run.userMessageId,
        runId,workspaceId:store.getWorkspace().id,terminal:checks.terminal,
      });
      console.log('验收页面与证据入口已就绪。');
      const finish = path.join(runDir,'finish-review');
      while (!await fs.stat(finish).then(stat=>stat.isFile(), error=>{
        if(error.code==='ENOENT')return false;
        throw error;
      })) await delay(400,undefined,{signal:abort.signal});
    }
  } catch (error) {
    recordError(error);
  } finally {
    try { await progress?.close(); } catch (error) { recordError(error); }
    if (review) {
      const closed = new Promise((resolve,reject)=>review.close(error=>error ? reject(error) : resolve()));
      review.closeAllConnections();
      try { await closed; } catch (error) { recordError(error); }
    }
    try { await browser?.close(); } catch (error) { recordError(error); }
    try { await app?.close(); } catch (error) { recordError(error); }
    if (before) {
      try {
        const after = await sourceFacts(paths);
        checks.sourceUnchanged = JSON.stringify(after) === JSON.stringify(before);
        await save('source-after.json',{unchanged:checks.sourceUnchanged,files:after});
        assert.ok(checks.sourceUnchanged,'源 ZIP 摘要或元数据发生改变');
      } catch (error) { recordError(error); }
    }
    await save('checks.json',checks);
  }
  process.exitCode = checks.evidenceErrors.length || !checks.terminal.complete ? 1 : 0;
}

// The review endpoint exposes the actual student app with writes disabled.
// The app itself stays on a separate random loopback socket owned by the driver.
export async function openReview(base,{workspace}={}) {
  const upstream = new URL(base);
  const root = workspace && await fs.realpath(workspace);
  const allowed = new Set(root?['state.json','headteacher',
    ...(await readJson(path.join(root,'state.json'))).courses.map(course=>course.directoryName)]:[]);
  const server = http.createServer((req,res) => {
    if (!['GET','HEAD'].includes(req.method)) {
      res.writeHead(405,{Allow:'GET, HEAD'});
      return res.end();
    }
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) {
      res.writeHead(400);
      return res.end();
    }
    const reviewHost='127.0.0.1:'+server.address().port;
    if(req.headers.host!==reviewHost){
      res.writeHead(403);
      return res.end();
    }
    const url = new URL(req.url,upstream);
    if (root && url.pathname==='/__mentory_review__/workspace') {
      void serveReviewWorkspace(url,req.method,res,root,allowed);
      return;
    }
    // The browser's same-origin module requests carry the review origin.
    const headers = {...req.headers,host:reviewHost};
    const observed = http.request(upstream,{
      method:req.method,path:req.url,headers,
    }, incoming=>{
      res.writeHead(incoming.statusCode,incoming.headers);
      incoming.pipe(res);
    });
    observed.once('error',()=>{
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    res.once('close',()=>observed.destroy());
    observed.end();
  });
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',resolve);
  });
  return server;
}

async function serveReviewWorkspace(url,method,res,root,allowed) {
  const requested = url.searchParams.get('path')||'';
  const segments = requested.split('/');
  if (requested && (!allowed.has(segments[0]) || segments.some(part=>!part||part.startsWith('.')||/[\\\0]/.test(part)))) {
    res.writeHead(404);
    return res.end();
  }
  const file = requested ? path.join(root,...segments) : root;
  let handle;
  try {
    const info = await fs.lstat(file);
    if (await fs.realpath(file)!==file || !(info.isDirectory()||info.isFile())) {
      res.writeHead(404);
      return res.end();
    }
    if(info.isDirectory()){
      const entries=(await fs.readdir(file,{withFileTypes:true}))
        .filter(entry=>!entry.name.startsWith('.')&&(requested||allowed.has(entry.name)))
        .map(entry=>({name:entry.name,type:entry.isDirectory()?'directory':entry.isFile()?'file':'other'}));
      res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
      return res.end(method==='HEAD'?undefined:JSON.stringify(entries));
    }
    handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const opened=await handle.stat();
    if(!opened.isFile()){
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':opened.size,
      'X-Content-Type-Options':'nosniff','Cache-Control':'no-store'});
    if(method==='HEAD')return res.end();
    await pipeline(handle.createReadStream({autoClose:false}),res);
  } catch(error) {
    if(!res.headersSent)res.writeHead(['ENOENT','ENOTDIR','ELOOP'].includes(error.code)?404:500);
    res.end();
  } finally {await handle?.close().catch(()=>{});}
}

export function executionCompleted({checks,exit,portReleased,credentialsCleared,stopped}) {
  return !stopped && exit.code===0 && !exit.signal && portReleased && credentialsCleared
    && checks?.terminal?.complete===true && checks.terminal.status==='complete'
    && checks.evidenceErrors?.length===0 && checks.sourceUnchanged===true;
}

async function supervise(options) {
  assert.ok(options['credential-file'],'请用 --credential-file 提供已获授权的凭据文件');
  const output = path.resolve(options['output-root']);
  const protectedRoots = [path.join(home,'Documents'),path.resolve(options.sources),
    path.join(home,'.local/share/mentory/releases'),path.join(home,'.local/share/mentory/workspaces')];
  const missing = [];
  let ancestor = output, resolved;
  for (;;) {
    try { resolved = await fs.realpath(ancestor); break; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      missing.unshift(path.basename(ancestor));
      ancestor = path.dirname(ancestor);
    }
  }
  const realOutput = path.join(resolved,...missing);
  assert.ok(!protectedRoots.some(root=>realOutput===root || realOutput.startsWith(root+path.sep)), '冒烟产物须保存在独立目录');
  await fs.mkdir(realOutput,{mode:0o700,recursive:true});
  const runDir = await fs.mkdtemp(path.join(realOutput,'four-zip-'));
  const runId = path.basename(runDir);
  const executionFile = path.join(runDir,'run.json');
  await writeJson(executionFile,{runId,mode:'live',completed:false,finalized:false});
  console.log('冒烟运行 ' + runId + '  ' + runDir);
  const log = await fs.open(path.join(runDir,'driver.log'),'wx',0o600);
  let stopped = false;
  const child = spawn(process.execPath,[script,...process.argv.slice(2)],{
    cwd:repository,stdio:['ignore',log.fd,log.fd],env:{...process.env,MENTORY_SMOKE_WORKER_DIR:runDir},
  });
  const stop = ()=>{stopped=true;child.kill('SIGTERM');};
  for (const name of ['SIGINT','SIGTERM']) process.once(name,stop);
  const exit = await new Promise(resolve=>{
    child.once('error',error=>resolve({code:null,signal:null,error:error.message}));
    child.once('close',(code,signal)=>resolve({code,signal}));
  });
  await log.close();
  const checks = await readJson(path.join(runDir,'checks.json')).catch(()=>null);
  const instance = await readJson(path.join(runDir,'instance.json')).catch(()=>null);
  const portReleased = !!instance?.port && await socketReleased(instance.port);
  let credentialsCleared = false;
  try {
    await fs.rm(path.join(runDir,'workspace/.model-keys'),{force:true,recursive:true});
    await fs.rm(path.join(runDir,'workspace/harness/.credentials.yaml'),{force:true});
    credentialsCleared = true;
  } catch {}
  const review = await readJson(path.join(runDir,'review.json')).catch(()=>null);
  const reviewPortReleased = !review || await socketReleased(review.port);
  const completed=executionCompleted({checks,exit,portReleased:portReleased&&reviewPortReleased,credentialsCleared,stopped});
  const execution = {runId,mode:'live',finalized:true,completed,workerExit:exit,portReleased,
    reviewPortReleased,credentialsCleared,stopped,checks};
  await writeJson(path.join(runDir,'run.final'),execution);
  await fs.rename(path.join(runDir,'run.final'),executionFile);
  console.log((completed?'模型轮次已跑完':'模型轮次未完整结束')+' '+executionFile);
  process.exitCode = completed ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1])===script) {
  process.umask(0o077);
  try {
    const {values} = parseArgs({options:{
      sources:{type:'string',default:path.join(home,'Downloads/这学期课程资料')},
      'output-root':{type:'string',default:path.join(home,'.local/state/mentory/rollouts')},
      'credential-file':{type:'string'},review:{type:'boolean'},
    }});
    const workerDir=process.env.MENTORY_SMOKE_WORKER_DIR;
    if (workerDir) {
      const marker=await readJson(path.join(workerDir,'run.json'));
      assert.ok(marker.runId===path.basename(workerDir) && marker.finalized===false);
      await worker(workerDir,values);
    } else await supervise(values);
  } catch (error) {
    console.error('四包运行失败：' + String(error.message).replace(/sk\x2d[A-Za-z0-9_-]{12,}/g,'[隐藏凭据]'));
    process.exitCode=1;
  }
}
