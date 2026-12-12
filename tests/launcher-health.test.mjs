import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { ROOT } from '../server/config.mjs';
import {createStore} from '../server/store.mjs';
import {checkMentory, readWorkspaceId, waitForMentory} from '../scripts/service-health.mjs';

test('root identity accepts a matching workspace and refuses a copied directory or contradictory headers', async t=>{
  const scratch=await fs.mkdtemp('/tmp/mentory-launch-identity-');
  t.after(()=>fs.rm(scratch,{recursive:true,force:true}));
  const target=path.join(scratch,'target'), copy=path.join(scratch,'copy');
  await fs.mkdir(target);await fs.mkdir(copy);
  const id='fixture-id',url='http://127.0.0.1:3210';
  const state=path.join(target,'state.json');
  assert.equal(await readWorkspaceId(target),null);
  await fs.writeFile(state,'{"schemaVersion":2}');
  assert.equal(await readWorkspaceId(target),null);
  await fs.writeFile(state,'{"workspaceId":"fixture-id"}');
  assert.equal(await readWorkspaceId(target),id);
  let opened=target,headers={'X-Mentory-Workspace':id}, appId='mentory', refusal;
  const urls=[];
  t.mock.method(globalThis,'fetch',async(endpoint,init)=>{
    assert.equal(init.redirect,'manual');
    urls.push(endpoint);
    if(refusal)throw new TypeError('network failure',{cause:{code:refusal}});
    return Response.json(endpoint.endsWith('/api/health')?{ok:true,appId}:
      {workspace:{id},teachers:[{id:'advisor',role:'advisor',workDir:path.join(opened,'headteacher')}]},{headers});
  });
  const options={expectedWorkspaceId:id,workspaceDirectory:target};
  assert.equal(await checkMentory(url,options),true);
  assert.deepEqual(urls.splice(0),[url+'/api/health',url+'/api/state?summary=1']);
  opened=copy;
  await assert.rejects(checkMentory(url,options),{code:'WORKSPACE_ID_CONFLICT'});
  await assert.rejects(checkMentory(url,{...options,expectedWorkspaceId:null}),{code:'WORKSPACE_ID_CONFLICT'});
  opened=target;
  headers['X-Mentory-Workspace']='other';
  await assert.rejects(checkMentory(url,options),{code:'WORKSPACE_ID_CONFLICT'});
  headers={};
  await assert.rejects(checkMentory(url,options),{code:'WORKSPACE_ID_CONFLICT'});
  headers={'X-Mentory-Workspace':id};
  appId='unrelated';
  await assert.rejects(checkMentory(url,options),/无法确认为 Mentory/);
  refusal='ECONNREFUSED';
  assert.equal(await checkMentory(url,options),false);
  refusal='ECONNRESET';
  await assert.rejects(checkMentory(url,options),/无法确认/);
  assert.equal(await checkMentory(url,{retryClosedConnection:true}),false);
  await fs.writeFile(state,'private-content-that-must-not-appear');
  await assert.rejects(readWorkspaceId(target),error=>error.code==='WORKSPACE_STATE_INVALID' && !error.message.includes('private-content'));
});

async function rootEntryFixture(t) {
  const scratch=await fs.mkdtemp('/tmp/mentory-root-launch-');
  const children=[];
  t.after(async()=>{
    for(const {child,exited} of children)if(child.exitCode===null && child.signalCode===null){child.kill('SIGKILL');await exited.catch(()=>{});}
    await fs.rm(scratch,{recursive:true,force:true});
  });
  const appDir=path.join(scratch,'Mentory');
  const bin=path.join(scratch,'bin'), calls=path.join(scratch,'browser-calls');
  await fs.mkdir(path.join(appDir,'.runtime'),{recursive:true});
  await fs.mkdir(bin);
  await fs.symlink(path.join(ROOT,'scripts'),path.join(appDir,'scripts'),'dir');
  await fs.writeFile(path.join(appDir,'.runtime','install-state.json'),'{"state":"installed"}');
  await fs.writeFile(path.join(bin,'xdg-open'),'#!/bin/sh\nprintf "%s\\n" "$1" >> "$TEST_BROWSER_CALLS"\nexit 1\n',{mode:0o755});
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^(MENTORY|MINDALONG|DSH|DS_BOT|DSBOT)_/.test(name) && name!=='NODE_OPTIONS'));
  Object.assign(env,{HOME:scratch,XDG_CONFIG_HOME:path.join(scratch,'config'),XDG_DATA_HOME:path.join(scratch,'data'),
    PATH:[bin,path.dirname(process.execPath),env.PATH].join(path.delimiter),MENTORY_MOCK:'1',MENTORY_OPENMAIC_URL:'',
    MENTORY_API_KEY:'',MENTORY_API_KEY_FILE:'',MENTORY_PREVIOUS_PORT:'0',MENTORY_DRAFT_RECOVERY_ON_DEMAND:'0',
    MENTORY_ACTIVATION_TOKEN:'',TEST_BROWSER_CALLS:calls});
  async function start(dataDir,port,options={}) {
    const filename=path.join(scratch,'launch-'+children.length+'.log');
    const log=await fs.open(filename,'w',0o600);
    let child,exited;
    try {
      child=spawn(options.legacy?process.execPath:'./scripts/mentory',options.legacy?[path.join(ROOT,'server','index.mjs')]:[],
        {cwd:appDir,env:{...env,MENTORY_DATA_DIR:dataDir,MENTORY_PORT:String(port),...options.env},stdio:['ignore',log.fd,log.fd]});
      exited=once(child,'exit').then(([code,signal])=>({code,signal}));
      children.push({child,exited});
      await once(child,'spawn');
    } finally {
      await log.close();
    }
    const output=()=>fs.readFile(filename,'utf8');
    const collect=async()=>({...await bounded(exited,'进程退出'),text:await output()});
    return {child,exited,output,collect};
  }
  return {scratch,calls,start};
}
async function bounded(promise,label) {
  const signal=AbortSignal.timeout(9000);
  return Promise.race([promise,new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('超时 '+label)),{once:true}))]);
}
async function waitForStartup(started) {
  for(let attempt=0;attempt<225;attempt++){
    const logs=await started.output();
    const url=logs.match(/Mentory · (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if(url)return url;
    if(started.child.exitCode!==null)throw Error('应用提前退出 '+logs);
    await delay(30);
  }
  assert.fail('应用启动超时');
}
async function listenLocal(server,port=0) {
  await new Promise((resolve,reject)=>server.once('error',reject).listen(port,'127.0.0.1',resolve));
  return server.address().port;
}

test('installed root entry exits promptly on an unreadable workspace without opening a browser', async t=>{
  const fixture=await rootEntryFixture(t);
  const directory=path.join(fixture.scratch,'bad');
  await fs.mkdir(directory);
  const filename=path.join(directory,'state.json');
  await fs.writeFile(filename,'damaged fixture');
  const launched=await fixture.start(directory,0);
  const {code,text}=await launched.collect();
  assert.equal(code,1);
  assert.match(text,/无法读取目标学习空间的编号/);
  assert.equal(await fs.readFile(filename,'utf8'),'damaged fixture');
  await assert.rejects(fs.stat(fixture.calls),{code:'ENOENT'});
});

test('root launcher binds one PID, verifies workspace and path, and keeps the legacy direct entry working',async t=>{
  const fixture=await rootEntryFixture(t);
  const a=path.join(fixture.scratch,'space-a'), b=path.join(fixture.scratch,'space-b');
  const absent=path.join(fixture.scratch,'empty');
  const running=await fixture.start(a,0);
  const url=await waitForStartup(running),port=Number(new URL(url).port);
  assert.ok(port>0);
  const health=await fetch(url+'/api/health');
  const expected=await readWorkspaceId(a);
  assert.equal((await health.json()).appId,'mentory');
  assert.equal(health.headers.get('x-mentory-workspace'),expected);
  const lock=JSON.parse(await fs.readFile(path.join(a,'.mindalong.lock'),'utf8'));
  assert.equal(lock.pid,running.child.pid);
  for(let attempt=0;attempt<100 && !(await running.output()).includes('请在浏览器打开 '+url);attempt++)await delay(20);
  assert.match(await running.output(),/请在浏览器打开 http:\/\/127\.0\.0\.1:\d+/);
  assert.equal((await fs.readFile('/proc/'+lock.pid+'/task/'+lock.pid+'/children','utf8')).trim(),'');
  await createStore({dataDir:b}).init();
  for(const wrong of [b,absent]){
    const conflict=await (await fixture.start(wrong,port)).collect();
    assert.equal(conflict.code,1);
    assert.match(conflict.text,/另一个学习空间|无法核对目标空间/);
  }
  await assert.rejects(fs.stat(absent),{code:'ENOENT'});
  const copy=path.join(fixture.scratch,'restored-copy');
  await fs.mkdir(copy);
  await fs.copyFile(path.join(a,'state.json'),path.join(copy,'state.json'));
  assert.equal(await readWorkspaceId(copy),expected);
  assert.equal((await (await fixture.start(copy,port)).collect()).code,1);
  const reopen=await (await fixture.start(a,port)).collect();
  assert.equal(reopen.code,0);
  assert.match(reopen.text,/Mentory 已在运行/);
  assert.equal(running.child.exitCode,null);
  assert.deepEqual((await fs.readFile(fixture.calls,'utf8')).trim().split('\n'),[url,url]);
  running.child.kill('SIGINT');
  assert.equal((await running.collect()).code,0);
  const legacy=await fixture.start(a,port,{legacy:true});
  assert.equal(await waitForStartup(legacy),url);
  assert.equal((await fetch(url+'/api/health')).headers.get('x-mentory-workspace'),expected);
  assert.equal(JSON.parse(await fs.readFile(path.join(a,'.mindalong.lock'),'utf8')).pid,legacy.child.pid);
  legacy.child.kill('SIGTERM');
  assert.equal((await legacy.collect()).code,0);
});

test('root launcher rejects a fake HTTP 200 and a service winning the port after the probe',async t=>{
  const fixture=await rootEntryFixture(t);
  const dataDir=path.join(fixture.scratch,'workspace');
  let server=http.createServer((_req,res)=>res.writeHead(200,{'content-type':'application/json'}).end('{"ok":true,"appId":"other"}'));
  t.after(()=>server.close());
  const port=await listenLocal(server);
  const foreign=await (await fixture.start(dataDir,port)).collect();
  assert.equal(foreign.code,1);
  assert.match(foreign.text,/无法确认为 Mentory/);
  await new Promise(resolve=>server.close(resolve));
  const ready=path.join(fixture.scratch,'probe'), release=path.join(fixture.scratch,'release');
  const preload=path.join(fixture.scratch,'probe.mjs');
  await fs.writeFile(preload,`import {stat,writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
const fetchNative=globalThis.fetch;
globalThis.fetch=async function gatedFetch(...args) {
  try { return await fetchNative(...args); }
  catch(error) {
    if(error.cause?.code==='ECONNREFUSED' && String(args[0]).endsWith('/api/health')) {
      await writeFile(process.env.TEST_PROBE,'ready');
      for(let count=0;count<300;count++){
        if(await stat(process.env.TEST_RELEASE).catch(()=>false))throw error;
        await delay(20);
      }
    }
    throw error;
  }
};`);
  const racing=await fixture.start(dataDir,port,{env:{NODE_OPTIONS:'--import='+preload,TEST_PROBE:ready,TEST_RELEASE:release}});
  for(let attempt=0;attempt<250 && !await fs.stat(ready).catch(()=>false);attempt++)await delay(20);
  assert.ok(await fs.stat(ready));
  server=http.createServer((_req,res)=>res.end('late occupant'));
  assert.equal(await listenLocal(server,port),port);
  await fs.writeFile(release,'go');
  const lost=await racing.collect();
  assert.equal(lost.code,1);
  assert.match(lost.text,/端口 .*已在使用/);
  await assert.rejects(fs.stat(dataDir),{code:'ENOENT'});
  await assert.rejects(fs.stat(fixture.calls),{code:'ENOENT'});
});

test('启动和安装入口只接受 Mentory，拒绝占用端口的其他应用', async t => {
  const parent = path.join(ROOT, 'test-results');
  await fs.mkdir(parent, { recursive:true });
  const scratch = await fs.mkdtemp(path.join(parent, 'launcher-isolation-'));
  t.after(() => fs.rm(scratch, { recursive:true, force:true }));
  const calls = path.join(scratch, 'calls');
  for (const name of ['systemctl', 'xdg-open']) {
    await fs.writeFile(path.join(scratch, name), '#!/bin/sh\nprintf "%s %s\\n" "$0" "$*" >> "$TEST_CALLS"\n', { mode:0o755 });
  }
  const seen = [];
  let status = 200, type = 'application/json', payload = { ok:true, name:'DS Bot' };
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(status, { 'content-type':type, ...(status === 302 && { location:'/redirect-target' }) });
    res.end(type === 'application/json' ? JSON.stringify(payload) : '<html>another app</html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PATH:scratch, MENTORY_PORT:String(port), MENTORY_DATA_DIR:path.join(scratch,'workspace'), TEST_CALLS:calls,
    XDG_CONFIG_HOME:path.join(scratch,'.config'), XDG_DATA_HOME:path.join(scratch,'.local/share') };
  const run = (script, ...args) => promisify(execFile)(process.execPath, [path.join(ROOT, 'scripts', script), ...args], { env });
  const legacy = { ok:true, name:'MindAlong 伴知', version:'0.1.0', mock:false };

  for (const script of ['open.mjs', 'install-service.mjs']) {
    await assert.rejects(run(script, '--enable'), /无法确认为 Mentory/);
  }
  payload = { ...legacy, appId:'other' };
  await assert.rejects(run('open.mjs'), /无法确认为 Mentory/);
  type = 'text/html';
  await assert.rejects(run('open.mjs'), /无法确认为 Mentory/);
  status = 302;
  await assert.rejects(run('open.mjs'), /无法确认为 Mentory/);
  assert.ok(seen.every(route => route === '/api/health'));
  await assert.rejects(fs.stat(calls), { code:'ENOENT' });
  await assert.rejects(fs.stat(path.join(scratch, '.config')), { code:'ENOENT' });
  await assert.rejects(fs.stat(path.join(scratch, '.local')), { code:'ENOENT' });

  status = 200; type = 'application/json'; payload = legacy;
  await assert.rejects(run('open.mjs'), /无法确认为 Mentory/);
  payload = { ok:true, appId:'mindalong' };
  await assert.rejects(run('open.mjs'), /无法确认为 Mentory/);
  payload = { ok:true, appId:'mentory' };
  await run('open.mjs');
  await run('install-service.mjs', '--enable');
  const commands = (await fs.readFile(calls, 'utf8')).trim().split('\n').map(line => line.slice(scratch.length + 1));
  assert.deepEqual(commands, [`xdg-open ${url}`, 'systemctl --user show --property=WorkingDirectory --value mentory.service',
    'systemctl --user daemon-reload', 'systemctl --user start mentory.service', 'systemctl --user enable mentory.service']);
  await new Promise(resolve => server.close(resolve));
  assert.equal(await checkMentory(url), false);
});

test('应用菜单指向正式安装目录，忙时拒绝卸载，空闲时归档入口并保留空间', async t => {
  const parent = path.join(ROOT,'test-results');
  await fs.mkdir(parent,{recursive:true});
  const scratch = await fs.mkdtemp(path.join(parent,'launcher-lifecycle-'));
  t.after(() => fs.rm(scratch,{recursive:true,force:true}));
  const calls = path.join(scratch,'calls');
  const workspace = path.join(scratch,'workspace');
  const userUnits = path.join(scratch,'config','systemd','user');
  const launcher = path.join(scratch,'data','applications','mentory.desktop');
  const service = path.join(userUnits,'mentory.service');
  const stateFile = path.join(workspace,'state.json');
  await fs.mkdir(workspace);
  const privateWorkspace='{"schemaVersion":3,"videoClassrooms":{"rooms":{},"jobs":{},"work":{}},"note":"private synthetic workspace"}';
  await fs.writeFile(stateFile,privateWorkspace);
  await fs.writeFile(path.join(workspace,'.mindalong.lock'),JSON.stringify({pid:process.pid}));
  await fs.writeFile(path.join(scratch,'systemctl'),`#!/bin/sh
printf '%s\\n' "$*" >> "$TEST_CALLS"
case "$3" in
  --property=WorkingDirectory) if [ -f "$TEST_SERVICE" ]; then printf '%s\\n' "$TEST_INSTALL_ROOT"; fi ;;
  --property=MainPID) printf '%s\\n' "$TEST_SERVICE_PID" ;;
  --property=UnitFileState) printf 'enabled\\n' ;;
esac
`,{mode:0o755});
  let busy = true;
  const leases=[];
  const server = http.createServer(async (req,res) => {
    let value;
    if (req.url==='/api/health') value={ok:true,appId:'mentory'};
    if (req.url==='/api/state?summary=1') value={teachers:[{id:'advisor',workDir:path.join(workspace,'headteacher')}],workspace:{id:'fixture-space'}};
    if (req.url==='/api/local/workspace-switch') {
      const token=req.headers['x-mentory-switch'];
      const proof=path.join(workspace,'.switch-'+token);
      assert.equal((await fs.stat(proof)).mode & 0o777,0o600);
      const action=req.headers['x-mentory-action'];
      leases.push(action);
      if (action==='acquire' && busy) {
        res.statusCode=409;
        value={error:'还有学生轮次正在进行。'};
      } else value={ok:true,pid:process.pid};
    }
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify(value));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const env={...process.env,PATH:scratch,MENTORY_PORT:String(server.address().port),MENTORY_DATA_DIR:workspace,
    XDG_CONFIG_HOME:path.join(scratch,'config'),XDG_DATA_HOME:path.join(scratch,'data'),XDG_STATE_HOME:path.join(scratch,'state'),
    TEST_CALLS:calls,TEST_SERVICE:service,TEST_INSTALL_ROOT:ROOT,TEST_SERVICE_PID:String(process.pid)};
  const run=(script,environment=env,...args)=>promisify(execFile)(process.execPath,[path.join(ROOT,'scripts',script),...args],{env:environment});
  await run('install-service.mjs',env,'--enable');
  assert.match(await fs.readFile(launcher,'utf8'),/^Name=Mentory$/m);
  assert.ok((await fs.readFile(launcher,'utf8')).includes(path.join(ROOT,'scripts/open.mjs')));
  assert.match(await fs.readFile(service,'utf8'),/^Description=Mentory$/m);
  await assert.rejects(run('install-service.mjs',{...env,TEST_INSTALL_ROOT:scratch}),/已安装在/u);
  await assert.rejects(run('uninstall-service.mjs'),/学生轮次正在进行/u);
  assert.ok((await fs.stat(launcher)).isFile());
  assert.doesNotMatch(await fs.readFile(calls,'utf8'),/\bstop\b/u);

  busy=false;
  await run('uninstall-service.mjs');
  await assert.rejects(fs.stat(launcher),{code:'ENOENT'});
  await assert.rejects(fs.stat(service),{code:'ENOENT'});
  assert.equal(await fs.readFile(stateFile,'utf8'),privateWorkspace);
  assert.deepEqual((await fs.readdir(workspace)).sort(),['.mindalong.lock','state.json']);
  assert.deepEqual(leases,['acquire','release','acquire','release']);
  const archiveParent=path.join(env.XDG_STATE_HOME,'mentory','launcher-archives');
  const [archive]=await fs.readdir(archiveParent);
  assert.equal((await fs.stat(path.join(archiveParent,archive))).mode & 0o777,0o700);
  assert.deepEqual((await fs.readdir(path.join(archiveParent,archive))).sort(),['mentory.desktop','mentory.service']);
  assert.match(await fs.readFile(calls,'utf8'),/--user stop mentory\.service\n--user disable mentory\.service/u);
});

test('重启等待可重试已关闭的连接，最终必须验明服务身份', async t => {
  let closeNext = true, appId = 'mentory', requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    if (closeNext) {
      closeNext = false;
      req.socket.destroy();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok:true, appId }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(checkMentory(url), /无法确认/);
  closeNext = true;
  await waitForMentory(url);
  assert.equal(requests, 3);
  closeNext = true;
  appId = 'another-app';
  await assert.rejects(waitForMentory(url), /无法确认为 Mentory/);
  assert.equal(requests, 5);
});

test('黑板截图浏览器仍在运行时 Ctrl+C 由服务完成关停', {skip:process.platform==='win32'},async()=>{
  await promisify(execFile)(process.execPath,['--input-type=module','-e',`
    import {launchLocalChromium} from './server/local-browser.mjs';
    const browser=await launchLocalChromium({headless:true});
    process.once('SIGINT',async()=>{await browser.close();});
    process.kill(process.pid,'SIGINT');
  `],{cwd:ROOT,timeout:15000});
});
