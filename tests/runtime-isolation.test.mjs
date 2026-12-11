import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile} from 'node:fs/promises';
import http from 'node:http';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {bootUpstream} from '../server/runtime/bootstrap.mjs';
import {createRuntime} from '../server/runtime/index.mjs';

test('a standalone host cannot select the learning roster, workspace or model credential, including after restore', async t => {
  await mkdir('test-results',{recursive:true});
  const root = await mkdtemp(resolve('test-results/runtime-isolation-'));
  const dataDir = join(root, 'learning');
  const home = join(dataDir, 'harness');
  const expected = join(home, 'bot', 'workspace');
  const foreign = join(root, 'standalone');
  await mkdir(foreign);
  await writeFile(join(foreign, 'keep.txt'), 'untouched');
  const inherited = {
    DS_BOT_WORKSPACE: join(foreign,'workspace'),
    DS_BOT_HOME: foreign,
    DS_BOT_APP: '1',
    DS_BOT_SECRETS_PASSPHRASE_FILE: join(foreign,'secret'),
    DSBOT_MCP_TOKEN: 'foreign-agent-bridge',
    DSH_HOME: foreign,
    DEEPSEEK_API_KEY: 'sk\x2dstandalone-fixture',
  };
  const before = Object.fromEntries(Object.keys(inherited).map(name => [name, process.env[name]]));
  Object.assign(process.env,inherited);
  t.after(async () => {
    for (const [name,value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root,{recursive:true,force:true});
  });
  const sentKeys = [];
  const server = http.createServer((req,res) => {
    sentKeys.push(req.headers['x-api-key'] ?? req.headers.authorization);
    res.writeHead(503,{'content-type':'application/json'});
    res.end('{"error":{"type":"api_error","message":"offline probe"}}');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const config = {dataDir,home,protocol:'deepseek',model:'deepseek-flash',baseUrl,baseURL:baseUrl,timeoutMs:2500};
  const teacher = {id:'advisor',name:'隔离测试班主任'};
  const oldFolder = join(root,'previous-workspace');
  await mkdir(oldFolder);
  const host = await bootUpstream(config);
  try {
    assert.equal(host.bots.teamFolder(),expected);
    assert.equal(host.bots.home,join(home,'bot'));
    assert.equal(process.env.DSH_HOME,home);
    assert.equal(process.env.DS_BOT_SECRETS_PASSPHRASE_FILE,undefined);
    assert.equal(process.env.DS_BOT_APP,undefined);
    assert.equal(process.env.DSBOT_MCP_TOKEN,undefined);
    // Reproduce earlier persisted paths in the learning home's own registry and roster.
    await host.bots.setTeamWorkspace(oldFolder);
    const bot = await host.bots.createBot({name:teacher.name,main:true,workDir:oldFolder});
    bot.mindalongTeacherId = teacher.id;
    teacher.runtimeBotId = bot.id;
    teacher.upstreamSessionId = host.bots.chatOf(bot.id);
    delete bot.kickoff;
    await host.bots.save();
  } finally {
    await host.close();
  }
  await rename(oldFolder, join(root,'old-files'));
  const store = {getTeacher:() => teacher,updateTeacher:async (_id,patch) => Object.assign(teacher,patch),getState:() => ({preferences:{}}),getLearningRecords:() => []};
  Object.assign(process.env,inherited);
  const runtime = await createRuntime({store,config});
  try {
    let turnError;
    try { await runtime.runTurn({teacher,messages:[{id:'probe',text:'probe'}]}); }
    catch(error) { turnError=error; }
    assert.ok(turnError);
    assert.ok(sentKeys.includes('local-no-auth'), 'the local upstream received the private no-auth placeholder');
    assert.ok(sentKeys.every(key => !String(key).includes(inherited.DEEPSEEK_API_KEY)));
  } finally {
    await runtime.close();
  }
  const restored = await bootUpstream(config);
  try {
    const {bots,ctx} = restored;
    const id = bots.chatOf(teacher.runtimeBotId);
    const agent = await bots.resolveAgent(id);
    assert.equal(bots.teamFolder(),expected);
    assert.equal(id,teacher.upstreamSessionId);
    assert.equal(bots.botOf(teacher.runtimeBotId).workDir,join(dataDir,'headteacher'));
    assert.equal(ctx.workingDirectory.get(agent.session),join(dataDir,'headteacher'));
    assert.equal(await readFile(join(foreign,'keep.txt'),'utf8'),'untouched');
    assert.deepEqual(await readdir(foreign),['keep.txt']);
    await assert.rejects(readdir(oldFolder),{code:'ENOENT'});
  } finally {
    await restored.close();
  }
});

test('a linked team workspace is rejected before the embedded host can write into it', async () => {
  await mkdir('test-results',{recursive:true});
  const root = await mkdtemp(resolve('test-results/runtime-isolation-link-'));
  try {
    const home = join(root,'harness');
    const foreign = join(root,'original');
    await mkdir(join(home,'bot'),{recursive:true});
    await mkdir(foreign);
    await symlink(foreign,join(home,'bot','workspace'),'dir');
    await assert.rejects(bootUpstream({home}),/独立的运行目录/);
    assert.deepEqual(await readdir(foreign),[]);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});
