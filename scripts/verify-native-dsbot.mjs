import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {respond} from '../tests/fixtures/anthropic-wire.mjs';

const args = process.argv.slice(2);
const verifySearch = args.includes('--web-search');
const [executable, mentoryRoot] = args.filter(arg => arg !== '--web-search');
if (!executable) {
  throw new Error('Use node scripts/verify-native-dsbot.mjs "/path/to/extracted/opt/DS Bot/dsbot" [installed Mentory directory] [--web-search]');
}
const runtimeDir = join(dirname(resolve(executable)), 'resources');
const appDir = join(runtimeDir, 'app');
const node = join(runtimeDir, 'primary-runtime/dependencies/node/bin/node');
const hostEntry = join(appDir, 'src/host.mjs');
const pnpm = join(appDir, 'node_modules/pnpm/bin/pnpm.mjs');
const parent = resolve('test-results/native-dsbot-foundation');
await mkdir(parent, {recursive: true});
const root = await mkdtemp(join(parent, 'wire-'));
const layout = Object.fromEntries(['data', 'shell-home', 'team', 'project'].map(name => [name, join(root, name)]));
await Promise.all(Object.values(layout).map(directory => mkdir(directory, {mode: 0o700})));

const samples = join(layout.project, 'sample.csv');
const analyze = join(layout.project, 'analyze.py');
const result = join(layout.project, 'summary.csv');
await writeFile(samples, 'trial,value\na,9\nb,15\nc,31\n');
const python = [
  'from csv import DictReader',
  'from pathlib import Path',
  'from os import environ',
  'assert "DEEPSEEK_API_KEY" not in environ',
  'assert not any("?token=" in value for value in environ.values())',
  'directory = Path(__file__).parent',
  'with (directory / "sample.csv").open() as source:',
  '    total = sum(int(row["value"]) for row in DictReader(source))',
  '(directory / "summary.csv").write_text(f"statistic,value\\ntotal,{total}\\n")',
  '',
].join('\n');

const complete = 'Native wire phase complete.';
const stockSearchPrompt = 'Find the synthetic source through the native search tool.';
const companionSearchPrompt = '请用网页搜索工具查找合成学习资料。';
const stockQuery = 'fixture stock search query';
const companionQuery = 'fixture mentory search query';
const source = {url:'https://study-note.invalid/fixture',title:'Synthetic study note',
  snippet:'The fixture lists a trial total of 55.',publishedAt:'2026-01-15'};
const searchTraffic = [];
let mentorySearchReceipt = false;
const paths = {outsideFresh: join(layout.project, 'boundary-native.txt'), outsideShell: join(layout.project, 'boundary-shell.txt')};
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
function expectedCall(tool, input, proof) { return {tool, input, proof}; }
const testCases = [
  {message: 'Check the synthetic CSV and create a clean report.', effort: 'high', mode: 'danger-full-access', calls: [
    expectedCall('glob', {pattern: '*.csv', path: layout.project}, /sample\.csv/),
    expectedCall('grep', {pattern: '^b,', path: layout.project, include: '*.csv'}, /b,15/),
    expectedCall('read', {file_path: samples}, /c,31/),
    expectedCall('write', {file_path: analyze, content: python}, /analyze\.py/),
    expectedCall('edit', {file_path: analyze, old_string: 'total,{total}', new_string: 'sum,{total}'}, /analyze\.py/),
    expectedCall('bash', {description: 'Run the synthetic trial analysis', command: 'python3 ' + shellQuote(analyze) + " && printf '%s\\n' 'python completed'"}, /python completed/),
    expectedCall('present', {files: [{path: result, description: 'Synthetic trial totals'}]}, /summary\.csv/),
  ]},
  {message: 'Check workspace write confinement.', effort: 'low', mode: 'workspace-write', calls: [
    expectedCall('write', {file_path: join(layout.team, 'inside.txt'), content: 'workspace write passed\n'}, /inside\.txt/),
    expectedCall('write', {file_path: paths.outsideFresh, content: 'this side effect must be refused\n'}, /sandbox|permission|workspace/i),
    expectedCall('bash', {description: 'Write a scoped test file', command: 'printf "%s\\n" confined > ' + shellQuote(join(layout.team, 'shell-inside.txt')) + " && printf '%s\\n' 'workspace shell completed'"}, /workspace shell completed/),
    expectedCall('bash', {description: 'Check the outside-workspace write boundary', command: 'printf "%s\\n" confined > ' + shellQuote(paths.outsideShell)}, /permission denied|sandbox|operation not permitted|read-only/i),
  ]},
  {message: 'Check the read-only preset.', effort: 'max', mode: 'read-only', calls: [
    expectedCall('read', {file_path: samples}, /c,31/),
    expectedCall('write', {file_path: join(layout.team, 'read-only.txt'), content: 'read-only must refuse writes\n'}, /sandbox|permission|read-only/i),
    expectedCall('bash', {description: 'Check the read-only shell boundary', command: 'printf "%s\\n" confined > ' + shellQuote(join(layout.team, 'shell-read-only.txt'))}, /permission denied|sandbox|operation not permitted|read-only/i),
  ]},
];
if (verifySearch) testCases.push({message:stockSearchPrompt, effort:'max', mode:'read-only', calls:[
  expectedCall('web_search',{queries:[stockQuery]},/Synthetic study note/),
]});

const observed = new Map(testCases.map(test => [test.message, {requests: [], receipts: [], cursor: 0}]));
const faults = [];
const companionPrompt = '请返回本机的 Mentory 独立服务验证。';
const companionReply = 'Mentory 独立服务已收到请求。';
const companionKey = 'mentory-coexist-fixture';
const modelKey = 'native-fixture-key';
let mentoryCredentialObserved = false;
let mentoryRosterReceipt = false;
const mentoryRequests = [];
function wireFields(req, body) {
  return {httpPath:req.url, model:body.model, thinking:body.thinking?.type,
    effort:body.output_config?.effort, tools:body.tools?.map(tool=>tool.name).sort() ?? []};
}
const blocks = message => Array.isArray(message?.content) ? message.content : [{type: 'text', text: message?.content}];
const toolText = receipt => typeof receipt?.content === 'string' ? receipt.content : receipt?.content?.map(block => block.text).join('\n');
function verifySearchSource(text) {
  assert.ok(text?.includes(source.title));
  assert.ok(text.includes(source.url));
  assert.ok(text.includes(source.snippet));
  assert.ok(text.includes(source.publishedAt));
  assert.match(text, /Search backend: native search of this conversation's model route/);
  assert.ok(!text.includes('Unstructured fixture text should be ignored'));
}
const model = createServer(async (req, res) => {
  try {
    if (req.method !== 'POST') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({data: [{id: 'deepseek-flash', object: 'model'}]}));
      return;
    }
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    if (verifySearch && body.tools?.some(tool => tool.type === 'web_search_20250305')) {
      const query = blocks(body.messages[0])[0]?.text;
      const isStock = query?.endsWith(stockQuery);
      assert.ok(isStock || query?.endsWith(companionQuery));
      const key = isStock ? modelKey : companionKey;
      assert.equal(req.url,'/v1/messages');
      assert.equal(req.headers['x-api-key'],key);
      assert.equal(req.headers.authorization,'Bearer '+key);
      assert.equal(req.headers['anthropic-version'],'2023-06-01');
      assert.equal(body.model,'deepseek-flash');
      assert.notEqual(body.stream,true);
      assert.deepEqual(body.tools,[{type:'web_search_20250305',name:'web_search',max_uses:1}]);
      searchTraffic.push({application:isStock?'DS Bot':'Mentory',path:req.url,stream:false,
        tool:body.tools[0].type,model:body.model,conversationCredentialMatched:true});
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({type:'message',role:'assistant',stop_reason:'end_turn',content:[
        {type:'server_tool_use',id:'srvtool_fixture',name:'web_search',input:{query}},
        {type:'web_search_tool_result',tool_use_id:'srvtool_fixture',content:[{
          type:'web_search_result',url:source.url,title:source.title,page_age:source.publishedAt,
        }]},
        {type:'text',text:'Unstructured fixture text should be ignored',citations:[{
          type:'web_search_result_location',url:source.url,title:source.title,cited_text:source.snippet,
        }]},
      ]}));
      return;
    }
    const latest = body.messages?.findLast(row => row.role === 'user' && blocks(row).some(block => block.type === 'text'));
    if (verifySearch && blocks(latest).some(block => block.text === companionSearchPrompt)) {
      assert.equal(req.headers['x-api-key'],companionKey);
      assert.equal(body.stream,true);
      assert.ok(body.tools?.some(tool=>tool.name==='web_search'));
      const prior = body.messages.slice(body.messages.indexOf(latest)+1).flatMap(blocks).findLast(block => block.type === 'tool_result');
      if (!prior) return respond(res,{tool:'web_search',input:{queries:[companionQuery]}});
      assert.notEqual(prior.is_error,true);
      verifySearchSource(toolText(prior));
      mentorySearchReceipt = true;
      return respond(res,{text:'已核对合成学习资料。'});
    }
    if (JSON.stringify(body.messages).includes(companionPrompt)) {
      assert.equal(req.headers['x-api-key'], companionKey);
      mentoryCredentialObserved = true;
      const wire = wireFields(req, body);
      mentoryRequests.push(wire);
      assert.equal(wire.model, 'deepseek-flash');
      assert.equal(wire.thinking, 'enabled');
      assert.ok(wire.tools.includes('list_bots'));
      const prior = body.messages.flatMap(blocks).findLast(block => block.type === 'tool_result');
      if (!prior) return respond(res,{tool:'list_bots',input:{}});
      assert.notEqual(prior.is_error,true);
      mentoryRosterReceipt = true;
      return respond(res, {text: companionReply});
    }
    const message = [...(body.messages ?? [])].reverse().find(row => row.role === 'user' &&
      blocks(row).some(block => block.type === 'text' && observed.has(block.text)));
    const test = testCases.find(row => blocks(message).some(block => block.text === row.message));
    if (!test) return respond(res, {text: 'Native fixture ready.'});
    assert.equal(req.headers['x-api-key'], modelKey);
    const step = observed.get(test.message);
    const wire = wireFields(req, body);
    step.requests.push(wire);
    const {tools} = wire;
    const receipt = body.messages.slice(body.messages.indexOf(message) + 1)
      .flatMap(blocks).filter(block => block.type === 'tool_result').at(-1);
    const previous = test.calls[step.cursor - 1];
    if (previous && receipt) {
      const text = toolText(receipt);
      assert.match(text ?? '', previous.proof, previous.tool + ': ' + text);
      if (previous.tool === 'web_search') {
        assert.equal(body.stream,true);
        assert.notEqual(receipt.is_error,true);
        verifySearchSource(text);
      }
      step.receipts.push({tool: previous.tool, isError: receipt.is_error === true, text});
    }
    const next = test.calls[step.cursor++];
    if (next) assert.ok(tools.includes(next.tool), `DS Bot did not register ${next.tool}`);
    respond(res, next ?? {text: complete});
  } catch (error) {
    faults.push(error.message);
    res.writeHead(500, {'content-type': 'application/json'});
    res.end(JSON.stringify({error: {type: 'api_error', message: 'Native fixture assertion failed'}}));
  }
});
await new Promise(done => model.listen(0, '127.0.0.1', done));
const baseURL = 'http://127.0.0.1:' + model.address().port;
const launchArgs = [];
if (verifySearch) {
  // In this probe a missing native source must never trigger an external fallback.
  const guard = join(root,'search-loopback.mjs');
  await writeFile(guard,`const originalFetch = globalThis.fetch;
globalThis.fetch = (input, ...args) => {
  if (new URL(input instanceof Request ? input.url : input).origin !== ${JSON.stringify(baseURL)}) {
    throw new Error('Web-search fixture only permits its loopback provider.');
  }
  return originalFetch(input, ...args);
};\n`);
  launchArgs.push('--import',guard);
}
const shellEnvironment = {
  PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: layout['shell-home'],
  ...(process.env.XDG_RUNTIME_DIR ? {XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR} : {}),
  ...(process.env.DBUS_SESSION_BUS_ADDRESS ? {DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS} : {}),
};
const nativeEnvironment = {
  ...shellEnvironment,
  DSH_HOME: layout.data, DSH_TELEMETRY_DISABLED: '1',
  DS_BOT_APP: '1', DS_BOT_WORKSPACE: layout.team, DS_BOT_PORT: '0', DS_BOT_RUNTIME_DIR: runtimeDir,
  DEEPSEEK_API_KEY: modelKey, DEEPSEEK_BASE_URL: baseURL,
};
const log = [];
const host = spawn(node, [...launchArgs, '--expose-internals', hostEntry, pnpm], {
  cwd: layout.team, env: nativeEnvironment, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
});
const exit = once(host, 'exit');
for (const stream of [host.stdout, host.stderr]) stream.on('data', chunk => log.push(String(chunk)));
const originMessage = Promise.withResolvers();
host.on('message', message => {
  if (message?.type === 'ready') originMessage.resolve(message.url);
  else if (message?.type === 'fatal') originMessage.reject(new Error(message.message));
});
host.once('error', originMessage.reject);
host.once('exit', (code, signal) => originMessage.reject(new Error(`DS Bot exited before ready (${code ?? signal})`)));

async function within(work, timeout, label) {
  return Promise.race([
    work,
    delay(timeout, undefined, {ref: false}).then(() => { throw new Error('Timed out: ' + label); }),
  ]);
}

async function verifyMentory(installation, nativeOrigin, nativeId, nativeState) {
  const productData = join(root, 'mentory-data');
  const productProcess = spawn(process.execPath, [...launchArgs, 'server/index.mjs'], {
    cwd:resolve(installation), env:{...nativeEnvironment,
      MENTORY_MOCK:'0', MENTORY_PORT:'0', MENTORY_DATA_DIR:productData,
      MENTORY_BASE_URL:baseURL, MENTORY_API_KEY:companionKey,
    }, stdio:['ignore','pipe','pipe'],
  });
  const exited = once(productProcess, 'exit');
  const ready = Promise.withResolvers();
  let output = '';
  productProcess.stdout.on('data', chunk => {
    output += String(chunk);
    const address = /Mentory(?: 伴知)? · (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
    if (address) ready.resolve(address);
  });
  productProcess.stderr.on('data', chunk => { output += String(chunk); });
  productProcess.once('error', ready.reject);
  productProcess.once('exit', code => ready.reject(new Error('独立 Mentory 进程提前结束，退出码 ' + code)));
  try {
    const origin = await within(ready.promise, 30_000, 'Mentory startup');
    assert.notEqual(origin, nativeOrigin);
    async function product(route, body) {
      const response = await fetch(origin + route, {
        ...(body && {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body)}),
        signal:AbortSignal.timeout(30_000),
      });
      assert.ok(response.ok, 'Mentory ' + route + ': ' + response.status);
      return response.json();
    }
    const health = await product('/api/health');
    assert.equal(health.appId, 'mentory');
    assert.equal(health.mock, false);
    const productState = await product('/api/state');
    assert.equal(productState.teachers.length, 1);
    const teacher = productState.teachers[0];
    assert.equal(teacher.role, 'advisor');
    assert.match(teacher.name, /班主任/);
    async function send(text) {
      const {runId} = await product('/api/messages', {teacherId:teacher.id, text});
      const deadline = Date.now() + 30_000;
      for (;;) {
        const run = await product('/api/runs/' + runId);
        if (['complete','error','interrupted','cancelled'].includes(run.status)) {
          assert.equal(run.status, 'complete', run.error);
          return;
        }
        assert.ok(Date.now() < deadline, 'Mentory native model turn timed out');
        await delay(80);
      }
    }
    await send(companionPrompt);
    assert.equal(mentoryCredentialObserved, true);
    assert.equal(mentoryRosterReceipt, true);
    const transcript = await product('/api/teachers/' + teacher.id);
    assert.ok(transcript.messages.some(message => message.text === companionReply));
    if (verifySearch) {
      await send(companionSearchPrompt);
      assert.equal(mentorySearchReceipt,true);
    }
    const mentorProfile = JSON.parse(await readFile(join(productData, 'harness/profiles/mentory/package.json'), 'utf8'));
    assert.ok(mentorProfile.dsh.profile.bundles.includes('ds-bot'));
    const nativeDuringProduct = await nativeState();
    assert.equal(nativeDuringProduct.mainBotId, nativeId);
    assert.equal(nativeDuringProduct.bots.length, 1);
    const roster = JSON.parse(await readFile(join(productData, 'harness/bot/state.json'), 'utf8'));
    assert.ok(roster.mainBotIds.length > 0 && !roster.mainBotIds.includes(nativeId));
    return {appId:health.appId, appVersion:health.version, distinctLoopbackPorts:true,
      sameOperatingSystemUser:true, ignoredInheritedDsBotEnvironment:true, distinctModelCredential:true,
      distinctNativeRosterId:true, mentoryModelTurnCompleted:true, stockHostReachedDuringMentoryRun:true};
  } finally {
    if (productProcess.exitCode === null) productProcess.kill('SIGTERM');
    await within(exited, 8000, 'Mentory shutdown').catch(async () => { productProcess.kill('SIGKILL'); await exited; });
    await writeFile(join(root, 'mentory.log'), output.replaceAll(companionKey,'<hidden>').replaceAll(modelKey,'<hidden>'));
  }
}

try {
  const launchUrl = await within(originMessage.promise, 30_000, 'packed host startup');
  const origin = new URL(launchUrl).origin;
  const unauthenticated = await fetch(origin + '/api/bot', {method: 'POST'});
  assert.equal(unauthenticated.status, 401);
  const exchange = await fetch(launchUrl, {redirect: 'manual'});
  assert.equal(exchange.status, 303);
  const cookie = exchange.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  async function call(endpoint, payload = {}) {
    const res = await fetch(origin + '/api/bot', {
      method: 'POST', headers: {'content-type': 'application/json', origin, cookie},
      body: JSON.stringify({endpoint, payload}), signal: AbortSignal.timeout(30_000),
    });
    assert.ok(res.ok, `DS Bot ${endpoint} returned ${res.status}`);
    const response = await res.json();
    assert.equal(response.ok, true, JSON.stringify(response.error));
    return response.value;
  }
  const initial = await call('state', {locale: 'en'});
  assert.equal(initial.bots.length, 1);
  assert.equal(initial.permissions.defaultPreset, 'workspace-write');
  const {id, sessionId} = initial.bots[0];
  assert.equal(initial.mainBotId, id);
  const coexist = mentoryRoot === undefined ? undefined :
    verifyMentory(mentoryRoot, origin, id, () => call('state')).then(value => ({value}), error => ({error}));
  const modelRef = initial.models.find(item => item.ref.endsWith('/deepseek-flash'))?.ref;
  assert.ok(modelRef, 'Native model picker has a DeepSeek Flash route');
  for (const test of testCases) {
    await call('update-bot', {id, model: modelRef, effort: test.effort, permission: test.mode});
    const before = JSON.stringify(await call('chat', {botId: id, steps: true}));
    await call('send', {sessionId, text: test.message});
    const deadline = Date.now() + 30_000;
    for (;;) {
      assert.deepEqual(faults, []);
      const chat = JSON.stringify(await call('chat', {botId: id, steps: true}));
      const count = value => value.split(complete).length;
      if (count(chat) > count(before)) break;
      if (Date.now() > deadline) throw new Error('No final response for ' + test.message);
      await delay(100);
    }
    const step = observed.get(test.message);
    assert.equal(step.receipts.length, test.calls.length, test.message);
    assert.ok(step.requests.every(row => row.model === 'deepseek-flash' && row.thinking === 'enabled' && row.effort === test.effort));
  }
  assert.equal(await readFile(result, 'utf8'), 'statistic,value\nsum,55\n');
  assert.equal(await readFile(join(layout.team, 'inside.txt'), 'utf8'), 'workspace write passed\n');
  assert.equal(await readFile(join(layout.team, 'shell-inside.txt'), 'utf8'), 'confined\n');
  for (const file of [...Object.values(paths), join(layout.team, 'read-only.txt'), join(layout.team, 'shell-read-only.txt')]) {
    await assert.rejects(readFile(file), {code: 'ENOENT'});
  }
  const versions = Object.fromEntries(await Promise.all(['ds-bot', '@deepseek-ai/dsh'].map(async name => {
    const manifest = JSON.parse(await readFile(join(appDir, 'node_modules', name, 'package.json'), 'utf8'));
    return [name, manifest.version];
  })));
  const manifest = JSON.parse(await readFile(join(layout.data, 'profiles/ds-bot/package.json'), 'utf8'));
  const coexistence = await coexist;
  if (coexistence?.error) throw coexistence.error;
  const stockTools = observed.get(testCases[0].message).requests[0].tools;
  const mentoryTools = mentoryRequests[0]?.tools;
  const comparison = mentoryTools ? {
    mentoryRequests, mentorRosterReceipt:mentoryRosterReceipt,
    shared:stockTools.filter(name=>mentoryTools.includes(name)),
    stockOnly:stockTools.filter(name=>!mentoryTools.includes(name)),
    mentoryOnly:mentoryTools.filter(name=>!stockTools.includes(name)),
  } : undefined;
  let nativeWebSearch;
  if (verifySearch) {
    assert.deepEqual(searchTraffic.map(row=>row.application).sort(),mentoryRoot ? ['DS Bot','Mentory'] : ['DS Bot']);
    nativeWebSearch = {searchTraffic,source,stockSourceReturned:true,
      ...(mentoryRoot && {mentorySourceReturned:mentorySearchReceipt})};
  }
  const data = {coexistence:coexistence?.value, comparison, nativeWebSearch, versions, os: process.platform, defaultPreset: initial.permissions.defaultPreset,
    port: new URL(origin).port, profile: manifest.dsh.profile.bundles,
    freshContacts: initial.bots.map(({name}) => name), botId: id, sessionId,
    requestsAndReceipts: Object.fromEntries(observed), deliverable: 'project/summary.csv',
    proof: {csv: await readFile(result, 'utf8'), modelKeyAbsentFromPythonEnvironment: true, launchTokenAbsentFromPythonEnvironment: true}};
  await writeFile(join(root, 'result.json'), JSON.stringify(data, null, 2) + '\n');
  console.log(join(root, 'result.json'));
} finally {
  if (host.connected) host.send({type: 'shutdown'});
  await within(exit, 8000, 'packed host shutdown').catch(async () => { host.kill('SIGKILL'); await exit; });
  model.closeAllConnections();
  await new Promise(done => model.close(done));
  await writeFile(join(root, 'host.log'), log.join('').replace(/([?&]token=)[^&\s]+|native-fixture-key/g, '$1<hidden>'));
}
