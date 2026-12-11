import assert from 'node:assert/strict';
import { access, link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.mjs';
import { bootUpstream } from '../server/runtime/bootstrap.mjs';
import {dispatchAppRequest,dispatchOrigin} from './fixtures/browser-dispatch.mjs';

async function memoryTransport(app, dataDir) {
  if (process.env.MENTORY_MEMORY_TEST_DISPATCH !== '1') return {origin:await app.listen(),fetch:globalThis.fetch};
  const profile=join(dataDir,'harness','profiles','mentory');
  await mkdir(profile,{recursive:true});
  await writeFile(join(profile,'cordis.patch.yml'),
    '- id: webserver\n  disabled: true\n- id: web-runtime\n  disabled: true\n');
  return {origin:dispatchOrigin,fetch:async target=>{
    const sent=await dispatchAppRequest(app,target);
    return new Response(sent.body,{status:sent.status,headers:sent.headers});
  }};
}

test('班主任记忆只读本人的有效条目，资料库保留本人的原件并隐藏没有授权来源的共享文件', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mindalong-memory-view-'));
  const dataDir = join(dir, 'workspace');
  const config = {dataDir, port:0, keyFile:join(dir,'fixture-key'), baseUrl:'http://127.0.0.1:1'};
  await writeFile(config.keyFile, 'offline-fixture');
  const app = await createApp(config);
  t.after(async () => { await app.close(); await rm(dir, {recursive:true, force:true}); });
  const {origin:base,fetch}=await memoryTransport(app,dataDir);
  const url = base + '/api/advisor/memory';
  const list = async () => {
    const response = await fetch(url+'/files');
    assert.equal(response.status, 200);
    return (await response.json()).files;
  };
  const get = async (query='') => {
    const response = await fetch(url + query);
    assert.equal(response.status, 200);
    return response.json();
  };
  const empty = {personal:[], team:[]};
  assert.deepEqual(await get(), empty);
  assert.deepEqual(await list(),[]);
  assert.equal((await fetch(url+'/file?scope=personal&name=MEMORY.md')).status,404);
  assert.equal(app.store.getTeacher('advisor').runtimeBotId, undefined);
  const home = join(dataDir, 'harness');
  const earlyMemory = join(home,'bot','memory');
  await assert.rejects(access(join(earlyMemory,'team')),{code:'ENOENT'});
  await assert.rejects(access(join(home,'sessions')), {code:'ENOENT'});

  // Write through the installed DS Bot tools, then stop the host. The HTTP
  // reader has no running agent and no reachable model endpoint.
  const host = await bootUpstream({...config, home, baseURL:config.baseUrl});
  let advisorId;
  try {
    const advisor = await host.bots.createBot({name:'测试班主任', main:true, pickModel:true});
    advisorId = advisor.id;
    const other = await host.bots.createBot({name:'其他私教', pickModel:true});
    const remember = host.bots.teamTools.find(tool => tool.name === 'remember');
    const save = (bot,args) => remember.execute(args,{agent:{id:host.bots.chatOf(bot.id)}});
    await save(advisor,{text:'测试记忆甲'});
    await save(advisor,{text:'测试专题乙', topic:'自选主题'});
    await save(other,{text:'另一位老师的记录'});
  } finally {
    await host.close();
  }
  const memory = join(home,'bot','memory');
  const put = async (name, content) => {
    await mkdir(dirname(name), {recursive:true});
    await writeFile(name,content);
  };
  await put(join(memory,'bots',advisorId,'旧资料.md'), '- 过期测试 [until: 2000-01-01]\n- 旧版无来源条目\n\n## Index\n- [[这是导航]]\n');
  await put(join(memory,'team','MEMORY.md'), '# 手写的共享笔记\n\n这份旧记录只供学生回看。\n\n## Index\n- [[shared]]\n');
  await put(join(memory,'team','shared.md'), '- 团队的按需条目 [source: part 1; until: 2020-01-01]\n');
  await put(join(memory,'groups','room','MEMORY.md'), '- 群记录\n');
  await put(join(memory,'archive','old','MEMORY.md'), '- 归档记录\n');
  await put(join(memory,'snapshots','old.md'), '- 旧快照\n');

  const unmapped = await get();
  assert.deepEqual(unmapped.personal, []);
  const unmappedFiles = await list();
  assert.deepEqual(unmappedFiles.filter(f=>f.scope==='personal'),[]);
  assert.deepEqual(unmappedFiles,[]);
  assert.equal((await fetch(url+'/file?scope=team&name=shared.md')).status,404);
  assert.deepEqual(unmapped.team,[]);
  await app.store.updateTeacher('advisor',{runtimeBotId:advisorId});
  assert.deepEqual(await get(),unmapped,'项目编号无法认领未绑定的原生 Bot');
  const rosterFile=join(home,'bot','state.json');
  const roster=JSON.parse(await readFile(rosterFile,'utf8'));
  roster.bots[advisorId].instructions='测试班主任\n[mindalong-teacher-id:advisor]';
  await writeFile(rosterFile,JSON.stringify(roster));
  const saved = await get('?teacherId=other&scope=group');
  assert.deepEqual(saved.personal.map(entry=>[entry.text,entry.topic]), [['测试记忆甲',null],['旧版无来源条目','旧资料'],['测试专题乙','自选主题']]);
  assert.deepEqual(saved.team, unmapped.team);
  for (const entry of [...saved.personal, ...saved.team]) {
    assert.deepEqual(Object.keys(entry).sort(), ['source','text','topic']);
    if (entry.text === '旧版无来源条目') assert.equal(entry.source, null);
    else assert.match(entry.source, /^part 1 /);
  }
  const files = await list();
  assert.deepEqual(files.map(f=>[f.scope,f.name]), [
    ['personal','MEMORY.md'],['personal','旧资料.md'],['personal','自选主题.md'],
  ]);
  for(const file of files){
    assert.ok(file.exists);
    const response = await fetch(base+file.url);
    assert.equal(response.status,200);
    assert.match(response.headers.get('content-type'),/^text\/plain/);
    assert.match(response.headers.get('cache-control'),/no-store/);
    const scopePath = file.scope==='team'?'team':join('bots',advisorId);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),await readFile(join(memory,scopePath,file.name)));
  }

  const foreignMemory = join(dir,'other-workspace','harness','bot','memory');
  const foreign = join(foreignMemory,'team','MEMORY.md');
  await put(foreign, '- 其他工作区的团队条目\n');
  await put(join(foreignMemory,'bots',advisorId,'MEMORY.md'), '- 其他工作区的同编号班主任\n');
  await symlink(foreign, join(memory,'bots',advisorId,'外部主题.md'));
  await link(foreign, join(memory,'team','硬链接.md'));
  assert.deepEqual(await get(), saved);
  assert.deepEqual(await list(),files);
  for(const [scope,name] of [['personal','外部主题.md'],['team','硬链接.md']]){
    assert.equal((await fetch(url+'/file?'+new URLSearchParams({scope,name}))).status,404);
  }
  await rm(join(memory,'team','硬链接.md'));
  assert.deepEqual(await get(), saved);
  await app.store.updateTeacher('advisor',{runtimeBotId:'../../team'});
  assert.deepEqual(await get(), saved,'失效的项目编号不能改变已确认的原生归属');
  await app.store.updateTeacher('advisor',{runtimeBotId:advisorId});
  const personal = join(memory,'bots',advisorId);
  await rename(personal, personal + '-real');
  await symlink(join(foreignMemory,'bots',advisorId), personal);
  assert.deepEqual(await get(), unmapped);
  await rm(personal);
  await rename(personal + '-real', personal);
  await rename(join(memory,'team'), join(memory,'saved-team'));
  await symlink(dirname(foreign), join(memory,'team'));
  assert.deepEqual(await get(), {personal:saved.personal, team:[]});
  await rename(home, join(dataDir,'original-harness'));
  await symlink(join(dir,'other-workspace','harness'), home);
  assert.deepEqual(await get(), empty);
  assert.equal(await readFile(foreign,'utf8'), '- 其他工作区的团队条目\n');
  await rm(home);
  await rename(join(dataDir,'original-harness'), home);
  await put(join(memory,'pending.json'), '{"test":"pending"}');
  assert.equal((await fetch(url)).status, 503);
  assert.equal((await fetch(url+'/files')).status,503);
  assert.equal((await fetch(base+files[0].url)).status,503);
  assert.equal(await readFile(join(memory,'pending.json'),'utf8'), '{"test":"pending"}');
});

test('预览保留原始 Markdown 的正文和字节，下载链接绑定创建它的学习空间', async t => {
  const dataDir = await mkdtemp(join(tmpdir(),'mindalong-memory-document-'));
  const app = await createApp({dataDir, port:0, mock:true});
  t.after(async()=>{await app.close();await rm(dataDir,{recursive:true,force:true});});
  const {origin:base,fetch}=await memoryTransport(app,dataDir);
  const path='/api/advisor/memory';
  await app.store.updateTeacher('advisor',{runtimeBotId:'teacher'});
  const folder=join(dataDir,'harness','bot','memory','bots','teacher');
  await mkdir(folder,{recursive:true});
  const name="学期 #2 % + (老师's).md";
  const source=Buffer.from('\ufeff# 我的笔记\r\n\r\n| 时间 | 事项 |\r\n|---|---|\r\n| 周四 | 同学自拟的提纲 |\r\n','utf8');
  await writeFile(join(folder,name),source);
  await writeFile(join(folder,'MEMORY.md'),'');
  const {files}=await (await fetch(base+path+'/files')).json();
  assert.deepEqual(files.map(f=>[f.scope,f.name,f.exists]),[['personal',name,true]]);
  assert.deepEqual(Buffer.from(await(await fetch(base+path+'/file?scope=personal&name=MEMORY.md')).arrayBuffer()),Buffer.alloc(0));
  const fileUrl=new URL(files[0].url,base);
  assert.equal(fileUrl.searchParams.get('workspace'),app.store.getWorkspace().id);
  const response=await fetch(fileUrl);
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-disposition'),/%27/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),source);
  await writeFile(join(folder,'replace.tmp'),source.toString().replace('周四','周五'));
  await rename(join(folder,'replace.tmp'),join(folder,name));
  const updated=(await(await fetch(base+path+'/files')).json()).files.find(f=>f.name===name);
  assert.equal(updated.url,files[0].url);
  assert.notEqual(updated.revision,files[0].revision);
  assert.match(await(await fetch(base+updated.url)).text(),/周五/);
  fileUrl.searchParams.set('workspace','other-test-space');
  assert.equal((await fetch(fileUrl)).status,409);
  for(const [scope,file] of [['team',name],['groups','MEMORY.md'],['personal','../team/MEMORY.md'],['personal','../state.json'],['personal','foo.md\u0000.md']]){
    const result=await fetch(base+path+'/file?'+new URLSearchParams({scope,name:file}));
    assert.equal(result.status,404);
  }
  await rm(join(folder,name));
  assert.equal((await fetch(base+files[0].url)).status,404);
});

test('绑定与旧空间启动只补真正缺失的主文件，保留手写内容并恢复中断的初始化', async t => {
  const dataDir=await mkdtemp(join(tmpdir(),'mindalong-memory-seed-'));
  const config={dataDir,port:0,mock:true};
  let app=await createApp(config);
  t.after(async()=>{await app?.close();await rm(dataDir,{recursive:true,force:true});});
  const home=join(dataDir,'harness'), root=join(home,'bot','memory');
  const team=join(root,'team','MEMORY.md'), advisor=join(root,'bots','local-session','MEMORY.md');
  const {EMPTY_MAIN}=await import('../.runtime/node_modules/ds-bot/src/host/memory-entries.js');
  await assert.rejects(access(team),{code:'ENOENT'});
  await Promise.all([1,2,3].map(()=>app.store.updateTeacher('advisor',{runtimeBotId:'local-session'})));
  assert.equal(await readFile(advisor,'utf8'),EMPTY_MAIN);
  const own='# 自己整理的记忆\r\n\r\n|第一列|第二列|\r\n';
  await writeFile(advisor,own);
  await app.store.updateTeacher('advisor',{runtimeBotId:'local-session'});
  assert.equal(await readFile(advisor,'utf8'),own);
  await app.close();
  // A legacy team file must survive an upgrade unchanged.
  await mkdir(dirname(team),{recursive:true});
  const oldTeam='# 旧档\r\n\r\n学生手写的旧记录\r\n';
  await writeFile(team,oldTeam);
  const abandoned=join(dirname(advisor),'.mindalong-empty-memory-00000000-0000-0000-0000-000000000000.tmp');
  await link(advisor,abandoned);
  app=await createApp(config);
  assert.equal(await readFile(advisor,'utf8'),own);
  assert.equal(await readFile(team,'utf8'),oldTeam);
  await assert.rejects(access(abandoned),{code:'ENOENT'});
  // A recoverable native transaction takes precedence on the next launch.
  await app.close();
  await rm(advisor);
  await writeFile(join(root,'pending.json'),'native transaction');
  app=await createApp(config);
  await assert.rejects(access(advisor),{code:'ENOENT'});
  assert.equal(await readFile(join(root,'pending.json'),'utf8'),'native transaction');
  await app.close();
  await rm(join(root,'pending.json'));
  app=await createApp(config);
  assert.equal(await readFile(advisor,'utf8'),EMPTY_MAIN);
  assert.equal(await readFile(team,'utf8'),oldTeam);
  await app.close();
  const foreign=join(dataDir,'unrelated');
  await mkdir(foreign);
  await rename(home,home+'-original');
  await symlink(foreign,home);
  app=await createApp(config);
  assert.deepEqual(await readdir(foreign),[]);
});
