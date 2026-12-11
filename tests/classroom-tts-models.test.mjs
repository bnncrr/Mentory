import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createClassroomTtsModels} from '../server/classroom-tts-models.mjs';
import {versionClassroomTts} from '../server/classroom-tts.mjs';

async function archiveFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mentory-tts-archive-'));
  const staging = path.join(root, 'staging');
  const id = 'test-tts-model';
  const files = ['model.onnx', 'tokens.txt', 'lexicon.txt', 'voices.bin'];
  await fs.mkdir(path.join(staging, id), {recursive: true});
  for (const [index, file] of files.entries()) {
    await fs.writeFile(path.join(staging, id, file), Buffer.alloc(1024 * 1024 + index, 1));
  }
  const archive = path.join(root, 'model.tar.bz2');
  await promisify(execFile)('tar', ['-cjf', archive, '-C', staging, id]);
  const bytes = await fs.readFile(archive);
  const extractedBytes = (await Promise.all(files.map(file => fs.stat(path.join(staging, id, file))))).reduce((sum, stat) => sum + stat.size, 0);
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  return {id, bytes, archiveBytes: bytes.length, extractedBytes, sha256: createHash('sha256').update(bytes).digest('hex')};
}

test('课堂语音模型可以下载、校验、安装、选择和删除', async t => {
  const fixture = await archiveFixture(t);
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mentory-tts-data-'));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mentory-tts-root-'));
  t.after(() => Promise.all([fs.rm(dataDir, {recursive: true, force: true}), fs.rm(root, {recursive: true, force: true})]));
  const catalog = [{
    id: fixture.id, name: '测试模型', tier: '轻量', description: '测试', engine: 'vits',
    archiveBytes: fixture.archiveBytes, extractedBytes: fixture.extractedBytes, archiveSha256: fixture.sha256,
    modelFile: 'model.onnx', speakerCount: 4, sampleRate: 16000, voiceIds: [0, 2],
    requiredFiles: ['model.onnx', 'tokens.txt', 'lexicon.txt'], ruleFiles: [], url: 'https://github.com/example/model.tar.bz2',
  }];
  const models = createClassroomTtsModels({dataDir}, {
    root, catalog,
    fetchImpl: async () => new Response(fixture.bytes, {headers: {'content-length': String(fixture.archiveBytes)}}),
    statfsImpl: async () => ({bavail: 10_000_000, bsize: 4096}),
  });
  await models.initialize();
  let snap = await models.snapshot();
  assert.equal(snap.activeId, null);
  assert.equal(snap.models[0].phase, 'absent');
  await assert.rejects(models.pin(), {code:'CLASSROOM_TTS_UNAVAILABLE'});
  await models.select(fixture.id);
  snap = await models.snapshot();
  assert.equal(snap.selected, fixture.id);
  assert.equal(snap.activeId, null);
  await models.prepare(fixture.id);
  for (let i = 0; i < 80; i++) {
    snap = await models.snapshot();
    if (snap.models[0].phase === 'installed') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(snap.models[0].phase, 'installed');
  assert.equal(snap.activeId, fixture.id);
  const pinned = await models.pin();
  assert.equal(pinned.spec.id, fixture.id);
  assert.ok(await fs.stat(path.join(root, fixture.id, '.installed.json')));
  const exact=await versionClassroomTts(pinned);
  const external=path.join(dataDir,'external');
  await fs.mkdir(external);
  await fs.writeFile(path.join(external,pinned.spec.modelFile),'another set of weights');
  const previous=process.env.MENTORY_TTS_MODEL_DIR;
  let alsoExternal;
  try{
    process.env.MENTORY_TTS_MODEL_DIR=external;
    alsoExternal=createClassroomTtsModels({dataDir},{root,catalog,persistSelection:false});
  }finally{
    if(previous===undefined)delete process.env.MENTORY_TTS_MODEL_DIR;
    else process.env.MENTORY_TTS_MODEL_DIR=previous;
  }
  await alsoExternal.select(fixture.id);
  assert.equal((await alsoExternal.pin()).directory,pinned.directory);
  for(const file of pinned.spec.requiredFiles.filter(file=>file!==pinned.spec.modelFile))
    await fs.writeFile(path.join(external,file),'another set of weights');
  assert.equal((await alsoExternal.pin()).directory,external);
  assert.equal((await alsoExternal.snapshot()).external,true);
  await assert.rejects(alsoExternal.select(fixture.id),{code:'TTS_EXTERNAL'});
  assert.deepEqual(await alsoExternal.pinModel(fixture.id,exact.version),exact,
    '已发布版本仍能解析到确切的旧模型，而不是选中同编号的外置模型');
  const leased=await alsoExternal.leaseModel(fixture.id,exact.version);
  try{
    assert.deepEqual(leased.model,exact);
    await assert.rejects(models.remove(fixture.id),{code:'TTS_MODEL_BUSY'});
    assert.deepEqual(await versionClassroomTts(leased.model),exact);
  }finally{await leased.release();}
  snap = await models.remove(fixture.id);
  assert.equal(snap.models[0].phase, 'absent');
  assert.equal(snap.activeId, null);
  await models.close();
});

test('下载中可以取消并清理临时目录', async t => {
  const fixture = await archiveFixture(t);
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mentory-tts-cancel-data-'));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mentory-tts-cancel-root-'));
  t.after(() => Promise.all([fs.rm(dataDir, {recursive: true, force: true}), fs.rm(root, {recursive: true, force: true})]));
  const catalog = [{
    id: fixture.id, name: '测试模型', tier: '轻量', description: '测试', engine: 'vits',
    archiveBytes: fixture.archiveBytes, extractedBytes: fixture.extractedBytes, archiveSha256: fixture.sha256,
    modelFile: 'model.onnx', speakerCount: 4, sampleRate: 16000, voiceIds: [0, 2],
    requiredFiles: ['model.onnx', 'tokens.txt', 'lexicon.txt'], ruleFiles: [], url: 'https://github.com/example/model.tar.bz2',
  }];
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(fixture.bytes.subarray(0, 100));
      // Keep the download open so cancel has to abort it.
    },
  });
  const models = createClassroomTtsModels({dataDir}, {
    root, catalog,
    fetchImpl: async () => new Response(stream, {headers: {'content-length': String(fixture.archiveBytes)}}),
    statfsImpl: async () => ({bavail: 10_000_000, bsize: 4096}),
  });
  await models.prepare(fixture.id);
  await new Promise(resolve => setTimeout(resolve, 30));
  await models.cancel(fixture.id);
  let snap;
  for (let i = 0; i < 40; i++) {
    snap = await models.snapshot();
    if (snap.models[0].phase === 'absent') break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(snap.models[0].phase, 'absent');
  assert.deepEqual((await fs.readdir(root)).filter(name => name.startsWith('.tmp-')), []);
  await models.close();
});

test('严格修复保留旧模型和设置，且缓存写入互斥', {timeout:10000}, async t=>{
  const fixture=await archiveFixture(t);
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-tts-repair-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const root=path.join(directory,'cache');
  const dataDir=path.join(directory,'data');
  const spec={
    id:fixture.id,engine:'vits',modelFile:'model.onnx',
    requiredFiles:['model.onnx','tokens.txt','lexicon.txt'],ruleFiles:['voices.bin'],
    archiveBytes:fixture.archiveBytes,extractedBytes:fixture.extractedBytes,archiveSha256:fixture.sha256,
    url:'https://github.com/example/model.tar.bz2',
  };
  let payload=fixture.bytes;
  const options={root,catalog:[spec],persistSelection:false,  fetchImpl:async()=>new Response(payload)};
  const models=createClassroomTtsModels({dataDir},options);
  const concurrent=createClassroomTtsModels({dataDir},options);
  const signal=AbortSignal.timeout(8000);
  t.after(async()=>{await models.close();await concurrent.close();});
  await fs.mkdir(dataDir);
  const selection='{ "modelId": "older-selection", "keep": true }\n';
  await fs.writeFile(models.settingsFile,selection);
  const original=await models.installCached(spec.id,{signal,validate:async()=>{}});
  const markerFile=path.join(original.directory,'.installed.json');
  const marker=JSON.parse(await fs.readFile(markerFile,'utf8'));
  assert.match(marker.fileHashes['voices.bin'],/^[a-f\d]{64}$/);
  delete marker.fileHashes;
  await fs.writeFile(markerFile,JSON.stringify(marker));
  assert.ok(await models.verifyCached(spec.id,{strict:false}));
  assert.equal(await models.verifyCached(spec.id),null);
  const backup=path.join(root,'.backup-'+spec.id);
  await fs.rename(original.directory,backup);
  payload=Buffer.from(fixture.bytes);
  payload[0]^=1;
  await assert.rejects(()=>models.installCached(spec.id,{signal,validate:async()=>{}}),{code:'TTS_ARCHIVE'});
  assert.ok(await models.verifyCached(spec.id,{strict:false}));
  assert.equal(await models.verifyCached(spec.id),null);
  await assert.rejects(fs.lstat(backup),{code:'ENOENT'});
  payload=fixture.bytes;
  await assert.rejects(()=>models.installCached(spec.id,{signal,validate:async()=>{
    throw Object.assign(Error('fixture cannot load'),{code:'CLASSROOM_TTS_LOAD_FAILED'});
  }}),{code:'CLASSROOM_TTS_LOAD_FAILED'});
  assert.ok(await models.verifyCached(spec.id,{strict:false}));
  assert.equal(await models.verifyCached(spec.id),null);

  const validating=Promise.withResolvers();
  const finish=Promise.withResolvers();
  const repair=models.installCached(spec.id,{signal,validate:async model=>{
    validating.resolve(model.directory);
    await finish.promise;
  }});
  try{
    const staging=await Promise.race([validating.promise,repair]);
    await assert.rejects(()=>concurrent.remove(spec.id),{code:'TTS_MODEL_BUSY'});
    assert.ok((await fs.stat(staging)).isDirectory());
  }finally{finish.resolve();}
  assert.ok((await repair).fileHashesVerified);
  assert.equal(await fs.readFile(models.settingsFile,'utf8'),selection);
  const rule=path.join(original.directory,'voices.bin');
  const ruleBytes=await fs.readFile(rule);
  ruleBytes[0]^=1;
  await fs.writeFile(rule,ruleBytes);
  assert.equal(await models.verifyCached(spec.id),null);
  assert.deepEqual((await fs.readdir(root)).sort(),['.model-install.lock',spec.id].sort());
});
