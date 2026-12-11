import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createApp } from '../server/app.mjs';
import { ROOT } from '../server/config.mjs';
import { useWorkspace } from '../scripts/use-workspace.mjs';

test('服务切换在隔离工作区保护会话、拒绝覆盖、验证进程和回滚', async t => {
  const parent = path.join(ROOT, 'test-results');
  await fs.mkdir(parent, { recursive:true });
  const scratch = await fs.mkdtemp(path.join(parent, 'unit-switch-'));
  const personal = path.join(scratch, '个人');
  const showcase = path.join(scratch, '课堂 50% "一"');
  const userUnits = path.join(scratch, 'units');
  const dropIn = path.join(userUnits, 'mentory.service.d', '90-mentory-workspace.conf');
  const staged = await createApp({ mock:true, dataDir:showcase, port:0 });
  const {course} = await staged.store.createCourse({name:'统计'});
  assert.equal(course.workDir,path.join(showcase,course.name));
  const second = await staged.store.addCourseTeacher(course.id, {name:'课程老师'});
  await staged.close();
  let current = await createApp({ mock:true, dataDir:personal, port:0 });
  const base = await current.listen(), port = current.config.port;
  let failure, extraRestartChecks, restartCount = 0;
  // Real server and locks, simulated unit manager rooted only in this fixture.
  async function ctl(action, property) {
    if (action === 'show') return property === '--property=WorkingDirectory' ? ROOT : String(process.pid);
    if (action === 'daemon-reload') return '';
    assert.equal(action, 'restart');
    restartCount++;
    const config = await fs.readFile(dropIn, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
    const line = config?.split('\n').find(s => s.startsWith('Environment='));
    const target = line ? JSON.parse(line.slice('Environment='.length)).replaceAll('%%', '%').slice('MENTORY_DATA_DIR='.length) : personal;
    if (extraRestartChecks) { const check = extraRestartChecks; extraRestartChecks = null; await check(); }
    await current.close();
    if (failure === 'restart') { failure = null; throw Error('模拟启动失败'); }
    const dataDir = failure === 'wrong-space' ? personal : target;
    failure = null;
    current = await createApp({ mock:true, dataDir, port });
    await current.listen();
  }
  const use = choice => useWorkspace(choice, { ctl, userUnits, base, waitMs:350 });
  const send = (route, data, headers = {}) => fetch(base + route, { method:'POST', headers:{ 'content-type':'application/json', ...headers }, body:JSON.stringify(data) });
  t.after(async () => { await current.close(); await fs.rm(scratch, { recursive:true, force:true }); });

  await assert.rejects(use(path.join(scratch, 'missing')));
  const stateFile=path.join(showcase,'state.json');
  const savedSpace = await fs.readFile(stateFile,'utf8');
  const badSpace = JSON.parse(savedSpace);
  await fs.writeFile(stateFile,JSON.stringify({...badSpace,schemaVersion:2}));
  await assert.rejects(use(showcase),/新建学习空间/);
  badSpace.courses[0].directoryName=path.join('courses',course.id);
  await fs.writeFile(stateFile,JSON.stringify(badSpace));
  await assert.rejects(use(showcase),/课程和老师资料不一致/);
  badSpace.courses[0].directoryName=course.name;
  badSpace.teachers.find(teacher=>teacher.id===second.id).workDir = personal;
  await fs.writeFile(stateFile,JSON.stringify(badSpace));
  await assert.rejects(use(showcase),/工作目录不一致/);
  await fs.writeFile(stateFile,savedSpace);
  assert.equal(restartCount, 0);
  await assert.rejects(useWorkspace(showcase,{ctl,userUnits,base,expectedSource:{directory:personal,digest:'old'}}),/原学习空间已更新/);
  assert.equal(restartCount,0);
  const untrusted = await send('/api/local/workspace-switch', {}, { 'x-mentory-switch': randomUUID() });
  assert.equal(untrusted.status, 403);
  // A request still streaming its body has not created a persistent run yet.
  const socket = http.request(base + '/api/messages', { method:'POST' });
  socket.on('error', () => {});
  socket.write('{"teacherId":');
  await fetch(base + '/api/health');
  await assert.rejects(use(showcase), /正在进行/);
  socket.destroy();
  await current.store.saveRun({ id:'busy', teacherId:'advisor', status:'running' });
  await assert.rejects(use(showcase), /正在进行/);
  assert.equal(restartCount, 0);
  await current.store.updateRun('busy', { status:'complete' });
  const inUse = await createApp({ mock:true, dataDir:showcase, port:0 });
  try { await assert.rejects(use(showcase), /另一项服务/); } finally { await inUse.close(); }
  await fs.writeFile(dropIn, '# private override\n', { flag:'wx' });
  await assert.rejects(use(showcase), /其他工具/);
  assert.equal(await fs.readFile(dropIn, 'utf8'), '# private override\n');
  await fs.unlink(dropIn);
  extraRestartChecks = async () => {
    assert.equal((await send('/api/messages', { teacherId:'advisor', text:'测试切换中' })).status, 503);
    await assert.rejects(use(showcase), /另一个切换/);
  };
  assert.equal(await use(showcase), showcase);
  assert.equal(current.config.dataDir, showcase);
  assert.equal(await use(showcase), showcase);
  assert.equal(restartCount, 1);
  const managed = await fs.readFile(dropIn);
  assert.equal(await use('personal'), personal);
  assert.equal(current.config.dataDir, personal);
  await assert.rejects(fs.stat(dropIn), { code:'ENOENT' });
  await fs.writeFile(dropIn, managed); // Simulate termination between writing the override and reloading the unit.
  assert.equal(await use('personal'), personal);
  assert.equal(restartCount, 2);
  await assert.rejects(fs.stat(dropIn), { code:'ENOENT' });
  for (const fault of ['restart','wrong-space']) {
    failure = fault;
    await assert.rejects(use(showcase), /已恢复原工作区/);
    assert.equal(current.config.dataDir, personal);
    assert.equal((await send('/api/plan', { items:[{title:'恢复后可以继续学习'}] })).status, 200);
    await assert.rejects(fs.stat(dropIn), { code:'ENOENT' });
    assert.ok(!(await fs.readdir(personal)).some(name => name.startsWith('.switch-')));
  }
});

test('正式启动可先开放健康和状态核对，原凭证解除屏障之前禁止课堂和设置写入', async t => {
  const parent=path.join(ROOT,'test-results');
  await fs.mkdir(parent,{recursive:true});
  const dataDir=await fs.mkdtemp(path.join(parent,'activation-'));
  let app;
  t.after(async()=>{await app?.close();await fs.rm(dataDir,{recursive:true,force:true});});
  const activationToken=randomUUID();
  const alternate=randomUUID();
  const setup={mock:true,dataDir,activationToken,port:0};
  await assert.rejects(createApp(setup),/缺少启动验证凭证/);
  for(const token of [activationToken,alternate])await fs.writeFile(path.join(dataDir,'.switch-'+token),'',{mode:0o600});
  app=await createApp(setup);
  const base=await app.listen();
  const api=(route,options)=>fetch(base+route,options);
  const post=(route,data,headers={})=>api(route,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(data)});
  assert.equal((await api('/api/health')).status,200);
  assert.equal((await api('/api/state?summary=1')).status,200);
  assert.equal((await api('/api/teachers/advisor')).status,503);
  const rejected=await post('/api/plan',{items:[{title:'启动期间不可达'}]});
  assert.equal(rejected.status,503);
  assert.equal((await rejected.json()).code,'WORKSPACE_ACTIVATING');
  assert.equal((await post('/api/local/workspace-switch',{},{
    'x-mentory-switch':alternate,'x-mentory-action':'release',
  })).status,403);
  assert.equal((await api('/api/teachers/advisor')).status,503);
  assert.equal((await post('/api/local/workspace-switch',{},{
    'x-mentory-switch':activationToken,'x-mentory-action':'release',
  })).status,200);
  assert.equal((await api('/api/teachers/advisor')).status,200);
  assert.equal((await post('/api/plan',{items:[{title:'验证后恢复保存'}]})).status,200);
});
