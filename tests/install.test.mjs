import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import path from 'node:path';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {packageLock,verifyPackages} from '../scripts/install-verify.mjs';
import {fetchModelAsset,seedDefaultModelSettings} from '../scripts/install-models.mjs';

test('一键启动等待安装完成，同一请求传入启动参数',async t=>{
  const temp=await fs.mkdtemp(path.join(tmpdir(),'mentory-first-launch-'));
  t.after(()=>fs.rm(temp,{recursive:true,force:true}));
  const root=path.join(temp,'release with spaces');
  const receipt=path.join(root,'.runtime/install-state.json');
  const events=path.join(root,'events');
  await fs.mkdir(path.join(root,'scripts'),{recursive:true});
  await fs.copyFile(new URL('../scripts/mentory',import.meta.url),path.join(root,'scripts/mentory'));
  await fs.writeFile(path.join(root,'scripts/install.sh'),`#!/usr/bin/env bash
set -eu
test "$#" -eq 0
printf 'install\\n' >> events
if [ "$INSTALL_EXIT" != 0 ]; then exit "$INSTALL_EXIT"; fi
mkdir -p .runtime
printf '{"state":"installed"}\\n' > .runtime/install-state.json
`,{mode:0o755});
  await fs.writeFile(path.join(root,'scripts/launch.mjs'),`import {appendFileSync,readFileSync} from 'node:fs';
const {state}=JSON.parse(readFileSync('.runtime/install-state.json','utf8'));
appendFileSync('events',JSON.stringify({state,args:process.argv.slice(2)})+'\\n');
process.exitCode=Number(process.env.LAUNCH_EXIT);
`);
  const args=['two words','--literal=课堂'];
  async function run(installExit,launchExit=0){
    await fs.writeFile(events,'');
    const child=spawn(path.join(root,'scripts/mentory'),args,{cwd:temp,
      env:{...process.env,INSTALL_EXIT:String(installExit),LAUNCH_EXIT:String(launchExit)},stdio:'ignore'});
    const [status]=await once(child,'exit');
    return {status,events:(await fs.readFile(events,'utf8')).trim().split('\n')};
  }
  const launched=JSON.stringify({state:'installed',args});
  assert.deepEqual(await run(23),{status:23,events:['install']});
  assert.deepEqual(await run(0,19),{status:19,events:['install',launched]});
  assert.deepEqual(await run(23),{status:0,events:[launched]});
  for(const previous of ['{','{"state":"failed"}']){
    await fs.writeFile(receipt,previous);
    assert.deepEqual(await run(0),{status:0,events:['install',launched]});
  }
});

test('正式安装入口的 dry-run 成功、无效参数及缺锁场景均为零写入', {timeout:30000},async t=>{
  const temp=await fs.mkdtemp(path.join(tmpdir(),'mentory-install-preflight-'));
  t.after(()=>fs.rm(temp,{recursive:true,force:true}));
  const root=path.join(temp,'release');
  for(const file of ['scripts/install.sh','package.json','package-lock.json','.runtime/package.json','.runtime/package-lock.json',
    '.tools/package.json','.tools/package-lock.json','.runtime/office/requirements.txt','.runtime/export-audio/requirements.txt','server/config.mjs',
    'server/local-tools.mjs','server/classroom-tts-models.mjs','server/classroom-tts.mjs','server/data-lock.mjs','server/video-workspace.mjs',
    'server/workspace-state.mjs','scripts/install.mjs',
    'scripts/install-models.mjs','scripts/install-native.mjs','scripts/install-verify.mjs']){
    await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});
    await fs.copyFile(file,path.join(root,file));
  }
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(MENTORY|MINDALONG|DSH|XDG)_/.test(key)));
  Object.assign(env,{HOME:path.join(temp,'home'),XDG_CONFIG_HOME:path.join(temp,'config'),
    XDG_DATA_HOME:path.join(temp,'xdg-data'),MENTORY_DATA_DIR:path.join(temp,'workspace'),MENTORY_PORT:'0'});
  const snapshot=async()=> (await fs.readdir(temp,{recursive:true})).filter(file=>file!=='output').sort();
  const run=async args=>{
    const output=await fs.open(path.join(temp,'output'),'w');
    const child=spawn('./scripts/install.sh',args,{cwd:root,env,stdio:['ignore',output.fd,output.fd]});
    const [status]=await once(child,'exit');
    await output.close();
    return {status,text:await fs.readFile(path.join(temp,'output'),'utf8')};
  };
  const before=await snapshot();
  const normal=await run(['--dry-run']);
  assert.equal(normal.status,0,normal.text);
  assert.match(normal.text,/已通过 preflight/);
  assert.deepEqual(await snapshot(),before);
  const invalid=await run(['--dry-run','--bad-argument']);
  assert.equal(invalid.status,1);
  assert.deepEqual(await snapshot(),before);
  const exportLock=path.join(root,'.runtime/export-audio/requirements.txt');
  const exportRequirements=await fs.readFile(exportLock);
  await fs.rm(exportLock);
  const withoutExportLock=await snapshot();
  const missingExport=await run(['--dry-run']);
  assert.equal(missingExport.status,1);
  assert.match(missingExport.text,/缺少视频导出语音依赖锁定清单/);
  assert.deepEqual(await snapshot(),withoutExportLock);
  await fs.writeFile(exportLock,exportRequirements);
  await fs.rm(path.join(root,'.tools/package-lock.json'));
  const withoutLock=await snapshot();
  assert.equal((await run(['--dry-run'])).status,1);
  assert.deepEqual(await snapshot(),withoutLock);
  await fs.copyFile('.tools/package-lock.json',path.join(root,'.tools/package-lock.json'));
  const offline=await run(['--offline','--no-desktop','--skip-models']);
  assert.equal(offline.status,1);
  assert.match(offline.text,/base 离线校验失败/);
  assert.match(offline.text,/联网运行 .\/scripts\/install.sh/);
  assert.equal(await fs.stat(path.join(root,'node_modules')).catch(error=>error.code),'ENOENT');
});

test('模型下载仅重试临时网络和响应错误，退避遵循取消',async()=>{
  const connection=Object.assign(new Error('socket disconnected'),{code:'ECONNRESET'});
  const failed=new TypeError('fetch failed',{cause:new AggregateError([connection])});
  const logs=[],waits=[];
  const options={label:'本机模型',log:line=>logs.push(line),pause:async ms=>waits.push(ms)};
  const url='https://example.invalid/weights';
  let cancelled=false;
  const unavailable=new Response(new ReadableStream({cancel(){cancelled=true;}}),{status:503});
  const replies=[failed,unavailable,new Response('verified separately')];
  const fetchImpl=async()=>{const reply=replies.shift();if(reply instanceof Error)throw reply;return reply;};
  const result=await fetchModelAsset(url,{}, {...options,fetchImpl});
  assert.equal(await result.text(),'verified separately');
  assert.equal(cancelled,true);
  assert.deepEqual(waits,[750,2000]);
  assert.match(logs[0],/ECONNRESET/);
  assert.match(logs[1],/HTTP 503/);

  let attempts=0;
  assert.equal((await fetchModelAsset(url,{}, {...options,fetchImpl:async()=>{
    attempts++;return new Response(null,{status:403});
  }})).status,403);
  assert.equal(attempts,1);
  const disk=Object.assign(new Error('disk full'),{code:'ENOSPC'});
  await assert.rejects(fetchModelAsset(url,{}, {...options,fetchImpl:async()=>{throw disk;}}),error=>error===disk);
  attempts=0;
  await assert.rejects(fetchModelAsset(url,{}, {...options,fetchImpl:async()=>{attempts++;throw failed;}}),
    /下载多次中断.*ECONNRESET.*重新运行 .\/scripts\/install.sh/);
  assert.equal(attempts,3);
  attempts=0;
  const controller=new AbortController();
  const cancelledByUser=new Error('stop');
  await assert.rejects(fetchModelAsset(url,{signal:controller.signal},{...options,fetchImpl:async()=>{attempts++;throw failed;},
    pause:async(_ms,_value,{signal})=>{controller.abort(cancelledByUser);signal.throwIfAborted();}}),error=>error===cancelledByUser);
  assert.equal(attempts,1);
});

test('依赖回执基于锁文件的实际安装项，目录存在与版本错误均不足以通过',async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'mentory-dependency-receipt-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dependency=path.join(root,'node_modules','example');
  await fs.mkdir(dependency,{recursive:true});
  const project={name:'mentory-fixture',version:'1.0.0',dependencies:{example:'1.2.3'}};
  const lock={name:project.name,lockfileVersion:3,packages:{'':project,'node_modules/example':{
    version:'1.2.3',integrity:'sha512-Zml4dHVyZQ==',
  }}};
  await fs.writeFile(path.join(root,'package.json'),JSON.stringify(project));
  await fs.writeFile(path.join(root,'package-lock.json'),JSON.stringify(lock));
  const expected=await packageLock(root);
  await assert.rejects(()=>verifyPackages(root,expected),/node_modules\/example/);
  const packageFile=path.join(dependency,'package.json');
  await fs.writeFile(packageFile,JSON.stringify({version:'1.2.4'}));
  await assert.rejects(()=>verifyPackages(root,expected),/node_modules\/example/);
  await fs.writeFile(packageFile,JSON.stringify({version:'1.2.3'}));
  assert.equal(await verifyPackages(root,expected),1);
  await fs.writeFile(path.join(root,'package.json'),JSON.stringify({...project,dependencies:{}}));
  await assert.rejects(()=>packageLock(root),/依赖声明与锁文件不一致/);
});

test('全量安装可补写新空间默认语音设置，保留已有内容与外部模型选择',async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'mentory-model-settings-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dataDir=path.join(root,'second-workspace');
  const config={root,dataDir};
  await fs.mkdir(dataDir);
  await fs.writeFile(path.join(dataDir,'classroom-tts.json'),'{ "modelId": "custom", "keep": true }\n');
  await Promise.all([seedDefaultModelSettings(config),seedDefaultModelSettings(config)]);
  const speech=path.join(dataDir,'speech-settings.json');
  assert.deepEqual(JSON.parse(await fs.readFile(speech,'utf8')),{providerId:'sensevoice-fp32',language:'auto',downloadSource:'auto'});
  assert.match(await fs.readFile(path.join(dataDir,'classroom-tts.json'),'utf8'),/"keep": true/);
  assert.deepEqual((await fs.readdir(dataDir)).sort(),['classroom-tts.json','speech-settings.json']);

  const external={root,dataDir:path.join(root,'external-workspace'),speechDir:path.join(root,'external-asr'),
    classroomTtsDir:path.join(root,'external-tts')};
  await seedDefaultModelSettings(external);
  await assert.rejects(fs.lstat(external.dataDir),{code:'ENOENT'});
  const fresh={...config,dataDir:path.join(root,'new-workspace')};
  await seedDefaultModelSettings(fresh);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(fresh.dataDir,'classroom-tts.json'),'utf8')),
    {modelId:'kokoro-multi-lang-v1_1'});
});
