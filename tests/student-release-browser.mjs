import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {promisify,parseArgs} from 'node:util';
import {writeFileSync} from 'node:fs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import { respond } from './fixtures/anthropic-wire.mjs';

// Run after packaging. Optional MENTORY_ACCEPTANCE_LEGACY_URL and
// MENTORY_ACCEPTANCE_LEGACY_UNIT add a read-only check of a running old app.
// MENTORY_ACCEPTANCE_REUSE_BROWSERS seeds Chromium for an offline install.
const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(await fs.readFile(path.join(repo, 'package.json'), 'utf8'));
const version = manifest.version;
const {values,positionals}=parseArgs({allowPositionals:true,options:{archive:{type:'string'},'full-install':{type:'boolean'}}});
assert.ok(positionals.length<=1 && !(values.archive&&positionals.length));
const fullInstall=values['full-install']===true;
const run=promisify(execFile);
const archive = path.resolve(values.archive || positionals[0] || path.join(repo, 'dist', 'Mentory-student-' + version + '.tar.gz'));
const resultRoot = path.join(repo, 'test-results');
await fs.mkdir(resultRoot, { recursive: true });
const trialDir = await fs.mkdtemp(path.join(resultRoot, 'student-release-'));
console.log('Student release acceptance', trialDir);
const trialArchive = path.join(trialDir, 'student.tgz');
await fs.copyFile(archive, trialArchive);
const tarListing = (await run('tar', ['-tvzf', trialArchive], { encoding:'utf8' })).stdout.trim().split('\n');
assert.ok(tarListing.every(entry => /^[-d]/.test(entry)), 'Release has links or special files');
const entries = (await run('tar', ['-tzf', trialArchive], { encoding:'utf8' })).stdout.trim().split('\n');
assert.ok(entries.every(entry => entry.startsWith('Mentory/') && !/(^|\/)\.\.(\/|$)/.test(entry)));
assert.ok(!entries.some(entry => /(^|\/)(runtime-data|local-workspaces|test-results|\.model-keys|\.env|\.credentials\.yaml|\.git|\.venv|node_modules)(\/|$)/.test(entry)));
await run('tar',['-xzf',trialArchive,'-C',trialDir]);
const root = path.join(trialDir, 'Mentory');
const data = path.join(root, 'runtime-data');
const markerDir = path.join(trialDir, 'unrelated-profile');
const marker = path.join(markerDir, 'sentinel.txt');
const fixtureKey = 'isolated-release-fixture-key';
const capture = {
  archive: createHash('sha256').update(await fs.readFile(trialArchive)).digest('hex'),
  files: tarListing.filter(entry => entry.startsWith('-')).length,
  directories: tarListing.filter(entry => entry.startsWith('d')).length,
  ok:false,fullInstall,checks:{},
};
process.on('exit',code=>{
  try {writeFileSync(path.join(trialDir,'acceptance.json'),JSON.stringify({...capture,exitCode:code},null,2)+'\n',{mode:0o600});}
  catch {process.exitCode=1;}
});
await fs.mkdir(markerDir);
await fs.writeFile(marker, 'unrelated app data');

const legacyUrl = process.env.MENTORY_ACCEPTANCE_LEGACY_URL;
const legacyUnit = process.env.MENTORY_ACCEPTANCE_LEGACY_UNIT;
const servicePid=async()=>legacyUnit
  ? (await run('systemctl',['--user','show','--property=MainPID','--value',legacyUnit],{encoding:'utf8'})).stdout.trim():null;
const oldHealth = async () => {
  if (!legacyUrl) return null;
  const response = await fetch(new URL('/api/health', legacyUrl));
  assert.ok(response.ok, response.status);
  const healthy = await response.json();
  assert.equal(healthy.appId, 'mindalong');
  return healthy;
};
const oldPid=await servicePid();
if (oldPid !== null) assert.match(oldPid, /^[1-9][0-9]+$/);
const legacyIdentity = await oldHealth();

const env = { ...process.env };
for (const name of Object.keys(env)) {
  if (/^(MENTORY|MINDALONG|DSH|DS_BOT|DSBOT|XDG|DBUS|NPM_CONFIG)_/i.test(name)) delete env[name];
}
Object.assign(env, {
  MENTORY_PORT:'0',MENTORY_PREVIOUS_PORT:'0',DSH_HOME:markerDir,DS_BOT_HOME:markerDir,
  HOME:path.join(trialDir,'home'),XDG_CONFIG_HOME:path.join(trialDir,'home','config'),
  XDG_DATA_HOME:path.join(trialDir,'home','data'),XDG_CACHE_HOME:path.join(trialDir,'home','cache'),
  DEEPSEEK_API_KEY: 'unrelated-credential-fixture',
  PLAYWRIGHT_BROWSERS_PATH: path.join(root, '.tools/browsers'),
});
await fs.mkdir(env.HOME,{mode:0o700});
const installArgs=fullInstall?[]:['--skip-models'];
async function install(logFile,overrides={}){
  const log=await fs.open(path.join(trialDir,logFile),'w');
  try{
    const child=spawn('./scripts/install.sh',installArgs,{cwd:root,env:{...env,...overrides},stdio:['ignore',log.fd,log.fd]});
    const [code,signal]=await once(child,'exit');
    assert.equal(code,0,'正式安装失败，请查看 '+path.join(trialDir,logFile)+' ('+(signal||code)+')');
  }finally{await log.close();}
}
const installationReceipt=()=>fs.readFile(path.join(root,'.runtime/install-state.json'),'utf8').then(JSON.parse);
{
  assert.deepEqual(await fs.readdir(root).then(names => names.filter(name => name === 'node_modules' || name === 'runtime-data')), []);
  const cachedBrowsers = process.env.MENTORY_ACCEPTANCE_REUSE_BROWSERS;
  if (fullInstall)assert.ok(!cachedBrowsers,'完整冷装使用空的浏览器缓存。');
  if (cachedBrowsers) {
    const browserDir = env.PLAYWRIGHT_BROWSERS_PATH;
    await fs.mkdir(browserDir, { recursive: true });
    for (const name of await fs.readdir(cachedBrowsers)) {
      if (/^(chromium|chromium_headless_shell|ffmpeg)-\d+$/.test(name)) {
        await fs.cp(path.join(cachedBrowsers, name), path.join(browserDir, name), { recursive: true });
      }
    }
  }
  await install('setup.log');
  const installed=await installationReceipt();
  assert.equal(installed.state,'installed');
  capture.checks.setup={installed:true,browserCacheSeeded:Boolean(cachedBrowsers),log:'setup.log',
    locks:installed.fingerprint.locks,models:installed.steps.models?.details};
  if(fullInstall){
    assert.equal(installed.steps.models?.details?.speech,'sensevoice-fp32');
    assert.equal(installed.steps.models?.details?.tts,'kokoro-multi-lang-v1_1');
    const missing=path.join(root,'.runtime/speech-cache/models/sensevoice-onnx/tokens.txt');
    const before=await fs.readFile(missing);
    const ttsSelection=path.join(data,'classroom-tts.json');
    const priorSelection='{ "modelId": "kokoro-multi-lang-v1_1", "fixture": "preserve-on-repair" }\n';
    await fs.writeFile(ttsSelection,priorSelection);
    await fs.rm(missing);
    await install('repair.log');
    assert.deepEqual(await fs.readFile(missing),before);
    assert.equal(await fs.readFile(ttsSelection,'utf8'),priorSelection);
    const repaired=await installationReceipt();
    assert.equal(repaired.steps.base.finishedAt,installed.steps.base.finishedAt);
    assert.equal(repaired.steps.runtime.finishedAt,installed.steps.runtime.finishedAt);
    const secondData=path.join(trialDir,'fresh-model-profile');
    await install('fresh-profile.log',{MENTORY_DATA_DIR:secondData});
    const fresh=await installationReceipt();
    assert.equal(fresh.fingerprint.dataDir,secondData);
    assert.equal(fresh.steps.models.finishedAt,repaired.steps.models.finishedAt);
    const saved=async name=>JSON.parse(await fs.readFile(path.join(secondData,name),'utf8'));
    assert.equal((await saved('speech-settings.json')).providerId,'sensevoice-fp32');
    assert.equal((await saved('classroom-tts.json')).modelId,'kokoro-multi-lang-v1_1');
    capture.checks.repair={sameCommand:true,priorSelectionPreserved:true,freshProfileSeeded:true,
      tokenSha256:createHash('sha256').update(before).digest('hex')};
  }
}

let child;
let app;
let browser;
const providerCalls = [];
const lessonName = '合成观察与平均数';
const lessonQuestion = '请用这张合成讲义建立合成观察与平均数这门课，先做两项观测的均值。';
const answer = '已建立合成观察与平均数课程，第一项安排是核对两项观测的均值。';
const tutorQuestion = '请在这间新课堂核对两项合成观测 17 和 23 的均值。';
const tutorAnswer = '把 17 和 23 相加得到 40，再除以 2 得到 20。';
let madeCourse = false, plannedCourse = false;
const provider = http.createServer(async (req, res) => {
  const validKey = req.headers['x-api-key'] === fixtureKey || req.headers.authorization === 'Bearer ' + fixtureKey;
  if (!validKey) { res.writeHead(401).end(); return; }
  if (req.method === 'GET' && req.url.endsWith('/models')) {
    res.writeHead(200, { 'content-type':'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }));
    return;
  }
  if (req.method !== 'POST' || !req.url.endsWith('/messages')) { res.writeHead(404).end(); return; }
  const request = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
  const conversation = JSON.stringify(request.messages);
  const lesson = conversation.includes(lessonQuestion);
  const tutor = conversation.includes(tutorQuestion);
  const tools = request.tools?.map(tool => tool.name) ?? [];
  const receipt = request.messages.some(message => Array.isArray(message.content) &&
    message.content.some(block => block.type === 'tool_result' && JSON.stringify(block).includes(lessonName)));
  const images = request.messages.reduce((count, message) => count + (Array.isArray(message.content) ?
    message.content.filter(block => block.type === 'image').length : 0), 0);
  providerCalls.push({ model: request.model, effort: request.output_config?.effort, lesson, tutor, images,
    hasCreateCourse: tools.includes('create_course'), receipt });
  if (!madeCourse && lesson && tools.includes('create_course')) {
    madeCourse = true;
    respond(res, { tool: 'create_course', input: { name: lessonName } });
    return;
  }
  if(lesson && receipt && !plannedCourse && tools.includes('update_plan')){
    const blocks=request.messages.flatMap(message=>Array.isArray(message.content)?message.content:[]);
    const call=blocks.findLast(block=>block.type==='tool_use'&&block.name==='create_course');
    const result=blocks.findLast(block=>block.type==='tool_result'&&block.tool_use_id===call?.id);
    const value=typeof result?.content==='string'?result.content:result?.content?.find(block=>block.type==='text')?.text;
    if(value){
      const {course}=JSON.parse(value);
      plannedCourse=true;
      respond(res,{tool:'update_plan',input:{items:[{title:'核对两项观测的均值',courseId:course.id}]}});
      return;
    }
  }
  respond(res, { text: tutor ? tutorAnswer : lesson ? answer : '课堂。' });
});
await new Promise((resolve,reject)=>provider.once('error',reject).listen(0,'127.0.0.1',resolve));

async function stop() {
  if (!child || child.exitCode !== null) return;
  const exit = once(child, 'exit');
  child.kill('SIGTERM');
  await exit;
}

async function start() {
  const logfile=path.join(trialDir,'launch-'+Date.now()+'.log');
  const outputFile=await fs.open(logfile,'w');
  child=spawn('./scripts/mentory',[],{cwd:root,env,stdio:['ignore',outputFile.fd,outputFile.fd]});
  await outputFile.close();
  const timer = AbortSignal.timeout(15000);
  while (!timer.aborted && child.exitCode === null) {
    const output=await fs.readFile(logfile,'utf8');
    const url = output.match(/Mentory · (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (url) {
      app=url;
      capture.checks.process={pid:child.pid,executable:path.basename(await fs.readlink('/proc/'+child.pid+'/exe'))};
      assert.match(capture.checks.process.executable,/^node(?:js)?$/);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error('发行启动失败，请查看 '+logfile);
}

const get = async route => {
  const response = await fetch(app + route);
  assert.ok(response.ok, response.status);
  return response.json();
};

async function checkDefaultAudio(page,courseId){
  const classroomId=randomUUID();
  const ttsSettings=await get('/api/settings/classroom-tts');
  assert.equal(ttsSettings.activeId,'kokoro-multi-lang-v1_1');
  const settings=await get('/api/speech/settings');
  assert.equal(settings.selection.providerId,'sensevoice-fp32');

  const voiceRoot=await fs.mkdtemp(path.join(trialDir,'voice-'));
  const fromRelease=file=>import(pathToFileURL(path.join(root,file)).href);
  const {synthesizeClassroom}=await fromRelease('server/classroom-tts.mjs');
  const {createClassroomTtsModels}=await fromRelease('server/classroom-tts-models.mjs');
  const models=createClassroomTtsModels({dataDir:data});
  const model=await models.verifyCached('kokoro-multi-lang-v1_1');
  assert.ok(model?.fileHashesVerified);
  const artifact=JSON.parse(await fs.readFile(path.join(repo,'tests/fixtures/classroom-player/classroom.json'),'utf8'));
  Object.assign(artifact,{courseId,classroomId});
  artifact.stage.id=classroomId;
  for(const scene of artifact.scenes)scene.stageId=classroomId;
  const first=artifact.scenes[0].actions.find(action=>action.type==='speech');
  first.text='这是今天的课堂。我们一起观察实验。';
  try{await synthesizeClassroom(artifact,voiceRoot,{model});}
  finally{await models.close();}
  const firstAudio=path.join(voiceRoot,artifact.audio[first.audioId].path);
  const require=createRequire(path.join(root,'package.json'));
  const {readWave,writeWave}=require('sherpa-onnx-node');
  const wave=readWave(firstAudio);
  assert.equal(wave.sampleRate,24000);
  assert.ok(wave.samples.length>24000);
  const rate=16000;
  const samples=Float32Array.from({length:Math.floor(wave.samples.length*rate/wave.sampleRate)},(_,index)=>{
    const point=index*wave.sampleRate/rate;
    const left=Math.floor(point),right=Math.min(wave.samples.length-1,left+1);
    return wave.samples[left]+(wave.samples[right]-wave.samples[left])*(point-left);
  });
  const forAsr=path.join(voiceRoot,'asr-16k.wav');
  assert.equal(writeWave(forAsr,{samples,sampleRate:rate}),true);
  const deadline=Date.now()+30000;
  let asrStatus;
  do{
    asrStatus=await get('/api/speech/status');
    if(asrStatus.phase!=='checking')break;
    await delay(100);
  }while(Date.now()<deadline);
  assert.equal(asrStatus.providerId,'sensevoice-fp32');
  assert.ok(['waking','ready','standby'].includes(asrStatus.phase),'缺少可用的本地 FP32 模型：'+asrStatus.phase);
  const asr=await fetch(app+'/api/speech/transcribe',{method:'POST',headers:{'content-type':'audio/wav'},
    body:await fs.readFile(forAsr),signal:AbortSignal.timeout(60000)});
  assert.ok(asr.ok,'本地 FP32 识别失败 '+asr.status);
  const recognized=await asr.json();
  assert.match(recognized.text,/课堂|实验/);
  const endpoint='/api/courses/'+encodeURIComponent(courseId)+'/videos/'+classroomId;
  const manifest=path.join(voiceRoot,'classroom.json');
  await fs.writeFile(manifest,JSON.stringify(artifact));
  await stop();
  const {createStore}=await fromRelease('server/store.mjs');
  const {prepareClassroomArtifact,saveClassroomArtifact,readClassroomArchive}=await fromRelease('server/classroom-artifact.mjs');
  const store=createStore({dataDir:data});
  await store.init();
  const prepared=await prepareClassroomArtifact(manifest,{courseId,classroomId,strict:true});
  const room={id:classroomId,kind:'video',courseId,courseDirectoryName:store.getCourse(courseId).directoryName,teacherId:store.getCourse(courseId).teacherId,
    createdAt:new Date().toISOString(),title:prepared.manifest.title,status:'ready',versions:[],playback:null};
  await store.mutate(async state=>{
    state.videoClassrooms.rooms[classroomId]={...room,artifact:await saveClassroomArtifact(data,room,prepared)};
  });
  await start();
  const detail=await get(endpoint);
  assert.ok(detail.classroom?.artifactId);
  const iframe=page.locator('#video-classroom iframe[data-engine=openmaic-stage][data-ready=true]');
  await page.goto(app+'/#video/'+encodeURIComponent(courseId)+'/'+classroomId);
  await iframe.waitFor();
  await page.reload();
  await iframe.waitFor();
  const player=iframe.contentFrame();
  await player.locator('.mentory-startup-audio').waitFor({state:'hidden'});
  await player.getByRole('button',{name:'播放',exact:true}).click();
  const audio=player.locator('#mentory-narration');
  const end=Date.now()+10000;
  let played=0;
  while(Date.now()<end){
    played=await audio.evaluate(node=>node.readyState>=2&&!node.paused?node.currentTime:0);
    if(played>.15)break;
    await delay(50);
  }
  assert.ok(played>.15);
  await player.getByRole('button',{name:'暂停',exact:true}).click();
  const wav=await fs.readFile(firstAudio);
  const fetchArchive=summary=>fetch(app+summary.artifactUrl).then(res=>res.arrayBuffer()).then(bytes=>Buffer.from(bytes));
  const snapshotOwner=async()=>JSON.parse(await fs.readFile(path.join(data,'state.json'))).videoClassrooms.rooms[classroomId];
  const originalOwner=await snapshotOwner();
  const archive=summary=>readClassroomArchive(data,originalOwner,new URL(summary.artifactUrl,app).searchParams);
  const old=await archive(detail.classroom);
  assert.equal(old.manifest.formatVersion,4);
  assert.equal(old.manifest.classroomId,classroomId);
  assert.equal(createHash('sha256').update(old.bytes).digest('hex'),detail.classroom.artifactId);
  await player.getByRole('switch').click();
  await player.locator('.editable-element-text').first().dblclick();
  const input=player.locator('[contenteditable=true]').first();
  await input.press('Control+a');
  await page.keyboard.insertText('当前课堂修订验收');
  await input.press('Tab');
  const response=page.waitForResponse(result=>new URL(result.url()).pathname.endsWith('/edit') &&
    result.request().method()==='POST');
  await player.getByRole('button',{name:'保存新版本'}).click();
  const saved=await response;
  assert.equal(saved.status(),200,await saved.text());
  const {classroom:updated}=await saved.json();
  assert.equal(updated.formatVersion,4);
  assert.equal(updated.classroomId,detail.classroom.classroomId);
  assert.equal(updated.version,detail.classroom.version+1);
  const current=await snapshotOwner();
  const revised=await readClassroomArchive(data,current,new URL(updated.artifactUrl,app).searchParams,updated.classroomId);
  assert.deepEqual(revised.files,old.files);
  assert.deepEqual(await fetchArchive(detail.classroom),old.bytes);
  await page.reload();
  await page.locator('#video-classroom iframe[data-engine=openmaic-stage][data-ready=true][data-artifact*="'+updated.artifactId+'"]').waitFor();
  await player.getByTestId('scene-item').first().click();
  await player.locator('[id^="screen-element-"]').getByText('当前课堂修订验收',{exact:true}).waitFor();
  capture.checks.nativeEdit={original:detail.classroom.artifactId,revised:updated.artifactId,reloaded:true};
  capture.checks.voice={asr:{model:settings.selection.providerId,recognizedKeyword:true,audioSeconds:recognized.audioSeconds},
    tts:{model:model.spec.id,sampleRate:wave.sampleRate,audioBytes:wav.byteLength,
      sha256:createHash('sha256').update(wav).digest('hex'),playedSeconds:played,artifactId:detail.classroom.artifactId}};
}

try {
  await fs.mkdir(data, { recursive:true });
  const beforeData=(await fs.readdir(data)).sort();
  assert.deepEqual(beforeData,fullInstall?['classroom-tts.json','speech-settings.json']:[]);
  await start();
  const health = await get('/api/health');
  assert.deepEqual(health, { ok:true, appId:'mentory', name:'Mentory', version, mock:false });
  const initial = await get('/api/state');
  assert.deepEqual(initial.teachers.map(teacher => teacher.id), ['advisor']);
  assert.equal(initial.teachers[0].workDir,path.join(data,'headteacher'));
  assert.deepEqual(initial.courses, []);
  assert.deepEqual(initial.groups, []);
  assert.deepEqual(initial.advisorFiles, []);
  assert.deepEqual(initial.plan.items, []);
  assert.equal(initial.preferencesVersion, 0);
  assert.equal(initial.config.configured, false);
  assert.ok(initial.config.connections.every(connection => !connection.hasCredential));
  const agentAccess = await get('/api/settings/agent-access');
  assert.equal(agentAccess.mode, 'workspace-write');
  assert.deepEqual((await get('/api/teachers/advisor')).messages, []);
  await assert.rejects(fs.stat(path.join(data, '.model-keys')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(data, 'harness')), { code: 'ENOENT' });
  capture.checks.cleanFirstStart = { brand: health.name, workspaceId: initial.workspace.id, teachers: 1, courses: 0, groups: 0, plan: 0, initialMessages: 0, savedKeys: 0, modelConfigured: false, agentAccess: agentAccess.mode };

  process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(root, '.tools/browsers');
  const { chromium } = createRequire(import.meta.url)(path.join(root, '.tools/node_modules/playwright'));
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  let sent = 0;
  page.on('pageerror', err => errors.push(err.message));
  page.on('request', req => { if (req.url() === app + '/api/messages' && req.method() === 'POST') sent++; });
  await page.goto(app);
  assert.match(await page.title(),/Mentory/);
  assert.doesNotMatch(await page.locator('body').ariaSnapshot(),/MindAlong|伴知班主任/);
  await page.getByRole('heading', { name: '开始安排学习' }).waitFor();
  await page.getByRole('button', { name: '连接我的模型' }).waitFor();
  await page.screenshot({ path: path.join(trialDir, 'first-start.png') });
  await page.locator('#file-input').setInputFiles({ name: '合成讲义.md', mimeType: 'text/markdown', buffer: Buffer.from('观察值：17 与 23。') });
  await page.locator('.attachment-chip').waitFor();
  await page.getByLabel('给老师发消息').fill(lessonQuestion);
  await page.getByRole('button', { name: '发送消息' }).click();
  const form = page.locator('#settings-form');
  await form.waitFor();
  assert.equal(sent, 0);
  await page.locator('[data-provider=custom]').click();
  await form.locator('[name="protocol"]').selectOption('deepseek');
  await form.locator('[name="baseUrl"]').fill('http://127.0.0.1:' + provider.address().port);
  await form.locator('[name="apiKey"]').fill(fixtureKey);
  await form.locator('[name="model"]').fill('deepseek-flash');
  await form.getByRole('button', { name: '保存并使用' }).click();
  await page.locator('#settings-page').waitFor({ state: 'hidden' });
  assert.equal(await page.getByLabel('给老师发消息').inputValue(), lessonQuestion);
  assert.match(await page.locator('.attachment-chip').innerText(), /合成讲义/);
  assert.equal(providerCalls.length, 0);
  assert.deepEqual((await get('/api/teachers/advisor')).messages, []);
  const firstPost = page.waitForResponse(response=>response.url()===app+'/api/messages' && response.request().method()==='POST');
  await page.getByRole('button', { name: '发送消息' }).click();
  const first = await (await firstPost).json();
  await page.locator('#messages').getByText(answer, { exact: true }).waitFor({ timeout: 30000 });
  await page.locator('#message-input:enabled').waitFor();
  assert.equal(sent, 1);
  const state = await get('/api/state');
  const advisor = await get('/api/teachers/advisor');
  assert.deepEqual(advisor.messages.map(message=>[message.role,message.runId]),[['user',first.runId],['assistant',first.runId]]);
  assert.equal(advisor.messages[0].id,first.message.id);
  assert.equal(advisor.messages.at(-1).courseLinks.length,1);
  assert.deepEqual(state.courses.map(course => course.name), [lessonName]);
  assert.equal(state.teachers.length, 2);
  assert.deepEqual(state.plan.items.map(task=>task.title),['核对两项观测的均值']);
  assert.equal(state.advisorFiles.length, 1);
  const original = await fetch(app + state.advisorFiles[0].url);
  assert.equal(await original.text(), '观察值：17 与 23。');
  assert.ok(providerCalls.some(call => call.hasCreateCourse && call.lesson && call.effort === 'max'));
  assert.ok(providerCalls.some(call => call.receipt));
  assert.equal(errors.length, 0);
  const keyDir = path.join(data, '.model-keys');
  const keys = (await fs.readdir(keyDir)).filter(name=>name.endsWith('.key'));
  assert.equal(keys.length, 1);
  assert.equal(await fs.readFile(path.join(keyDir, keys[0]), 'utf8'), fixtureKey);
  assert.equal((await fs.stat(path.join(keyDir, keys[0]))).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.join(keyDir, 'classroom-scope'))).mode & 0o777, 0o600);
  assert.ok(!(await fs.readFile(path.join(data, 'state.json'), 'utf8')).includes(fixtureKey));
  assert.deepEqual(await fs.readdir(markerDir), ['sentinel.txt']);
  assert.equal(await fs.readFile(marker, 'utf8'), 'unrelated app data');
  const { id: courseId, teacherId } = state.courses[0];
  capture.checks.firstUse = { advisorSends: sent, nativeToolReceipt: true, course: courseId, teacher: teacherId,
    attachment: state.advisorFiles[0].id, keyFileMode: '0600', runId:first.runId, messageIds:advisor.messages.map(message=>message.id) };

  const tutorRow = page.locator('[data-teacher="' + teacherId + '"]');
  if (!await tutorRow.isVisible()) await page.locator('[data-space="' + courseId + '"]').click();
  await tutorRow.click();
  await page.locator('#board-viewport').waitFor();
  const tutorInput = page.locator('#workspace:not([inert]) #message-input:enabled');
  await tutorInput.waitFor();
  await tutorInput.fill(tutorQuestion);
  assert.equal(await tutorInput.inputValue(), tutorQuestion);
  await page.getByRole('button', { name: '发送消息' }).click();
  await page.locator('#messages').getByText(tutorAnswer, { exact: true }).waitFor({ timeout: 30000 });
  await page.locator('#message-input:enabled').waitFor();
  assert.equal(sent, 2);
  const submitted = (await get('/api/teachers/' + teacherId)).messages.find(message => message.text === tutorQuestion).submission;
  assert.match(submitted.imageUrl, /^\/files\/submissions\//);
  const image = await fetch(app + submitted.imageUrl);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.ok(providerCalls.some(call => call.tutor && call.images >= 1));
  assert.equal(errors.length, 0);
  capture.checks.tutor = { messagesSent: 1, submittedBoard: submitted.id, wireImage: true, appErrors: errors };
  await page.locator('#toast').waitFor({ state: 'hidden' });
  await page.screenshot({ path: path.join(trialDir, 'first-course.png') });
  if(fullInstall)await checkDefaultAudio(page,courseId);
  await browser.close();
  browser = undefined;
  await stop();

  await start();
  const restarted = await get('/api/state');
  assert.equal(restarted.workspace.id, state.workspace.id);
  assert.deepEqual(restarted.teachers.map(teacher => teacher.id), state.teachers.map(teacher => teacher.id));
  assert.deepEqual(restarted.plan, state.plan);
  assert.equal(restarted.config.configured, true);
  assert.equal((await get('/api/settings/agent-access')).mode, agentAccess.mode);
  assert.equal(await servicePid(),oldPid);
  assert.deepEqual(await oldHealth(), legacyIdentity);
  assert.equal((await get('/api/health')).appId, 'mentory');
  capture.checks.restart = { studentPort: new URL(app).port, stableIdentity: true };
  if (legacyIdentity) capture.checks.coexistence = { originalServicePid: oldPid, originalLegacyPort: new URL(legacyUrl).port, bothHealthy: true };
  capture.providerCalls = providerCalls;
  capture.ok=true;
} finally {
  await browser?.close();
  await stop();
  provider.closeAllConnections();
  await new Promise(resolve => provider.close(resolve));
}
console.log(JSON.stringify(capture));
