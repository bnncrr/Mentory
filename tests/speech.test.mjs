import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createApp} from '../server/app.mjs';

test('an empty speech cache reports missing models without downloading or starting a lesson',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-speech-api-'));
  const app=await createApp({mock:true,port:0,dataDir:path.join(dir,'data'),keyFile:path.join(dir,'none'),speechDir:path.join(dir,'models')});
  const url=await app.listen();
  t.after(async()=>{await app.close();await fs.rm(dir,{recursive:true,force:true});});
  let status;
  for(let i=0;i<100;i++){
    status=await(await fetch(url+'/api/speech/status')).json();
    if(status.phase==='unprepared')break;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.equal(status.phase,'unprepared');
  const request=(type,origin)=>fetch(url+'/api/speech/transcribe',{method:'POST',headers:{'content-type':type,...(origin?{origin}:{})},body:'sample'});
  assert.equal((await request('audio/wav')).status,409);
  assert.equal((await request('audio/wav','https://external.invalid')).status,403);
  assert.equal((await request('text/plain')).status,415);
  assert.equal(app.store.getState().running.length,0);
  assert.equal(app.store.getTeacherView('advisor').messages.some(m=>m.role==='user'),false);
  assert.deepEqual(await fs.readdir(path.join(dir,'models')).catch(()=>[]),[]);
});

test('speech keeps existing weights, detaches old links and ignores a separate Harness installation', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mindalong-speech-isolation-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const externalHome = path.join(dir, 'stock-harness');
  const appRoot = path.join(dir, 'learning-app');
  const external = path.join(externalHome, 'speech-to-text/sensevoice/models/sensevoice-onnx');
  const own = path.join(appRoot, '.runtime/speech-cache/models/sensevoice-onnx');
  await fs.mkdir(external, {recursive:true});
  await fs.mkdir(own, {recursive:true});
  const privateWeight = path.join(own, 'model.int8.onnx');
  const externalWeight = path.join(external, 'model.int8.onnx');
  await fs.writeFile(externalWeight, 'previously installed fixture');
  await fs.link(externalWeight, privateWeight);
  await fs.writeFile(path.join(external, 'tokens.txt'), 'available only to the other application');

  const script = `
    import {createSpeechService} from ${JSON.stringify(new URL('../server/speech.mjs', import.meta.url).href)};
    const speech = createSpeechService({root:process.argv[1]});
    try { await speech.status(); } finally { await speech.close(); }
  `;
  const env = {...process.env, DSH_HOME:externalHome};
  delete env.MINDALONG_SPEECH_DIR;
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, appRoot], {env});
  assert.equal(await fs.readFile(privateWeight, 'utf8'), 'previously installed fixture');
  assert.notEqual((await fs.stat(privateWeight)).ino, (await fs.stat(externalWeight)).ino);
  await assert.rejects(fs.access(path.join(own, 'tokens.txt')), {code:'ENOENT'});
  await fs.writeFile(privateWeight, 'only the learning app changes');
  assert.equal(await fs.readFile(externalWeight, 'utf8'), 'previously installed fixture');
});

test('两套本地识别权重、语言与下载源可切换，准备使用选中的镜像并支持取消',async t=>{
  const {createSpeechService}=await import('../server/speech.mjs');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-speech-selection-'));
  const config={dataDir:path.join(dir,'data'),speechDir:path.join(dir,'models')};
  let speech=createSpeechService(config);
  t.after(async()=>{await speech.close();await fs.rm(dir,{recursive:true,force:true});});
  const initial=await speech.settings();
  assert.deepEqual(initial.providers.map(p=>p.name),['SenseVoiceSmall (INT8)','SenseVoiceSmall (FP32)']);
  assert.deepEqual(initial.providers.map(p=>p.preparation.phase),['unprepared','unprepared']);
  assert.equal(initial.selection.providerId,'sensevoice-local');
  const selected={providerId:'sensevoice-fp32',downloadSource:'https://hf-mirror.com',language:'zh'};
  const changed=await speech.configure(selected);
  assert.deepEqual(changed.selection,selected);
  assert.ok(changed.providers[1].downloadBytes>900e6);
  await assert.rejects(speech.configure({downloadSource:'https://example.com'}),{status:400});
  await assert.rejects(speech.configure({language:'de'}),{status:400});
  await assert.rejects(speech.configure({providerId:'unregistered'}),{status:400});
  assert.deepEqual(await fs.readdir(config.speechDir).catch(()=>[]),[]);
  await speech.close();speech=createSpeechService(config);
  assert.deepEqual((await speech.settings()).selection,selected);
  await assert.rejects(speech.prepare({providerId:'sensevoice-local'}),{status:409});
  const calls=[], started=Promise.withResolvers();
  const fake=t.mock.method(globalThis,'fetch',(url,options)=>{
    calls.push(String(url));started.resolve();
    return new Promise((resolve,reject)=>{
      options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true});
    });
  });
  await speech.prepare(selected);
  await Promise.race([started.promise,new Promise((_,reject)=>AbortSignal.timeout(5000).addEventListener('abort',()=>reject(Error('download not requested')),{once:true}))]);
  assert.ok(calls.length);assert.ok(calls.every(url=>url.startsWith(selected.downloadSource+'/')));
  assert.ok(calls.some(url=>url.endsWith('/model.onnx')));
  await assert.rejects(speech.configure({providerId:'sensevoice-local'}),{status:409});
  const stop=await speech.cancelPreparation(selected);
  assert.equal(stop.phase,'cancelled');
  fake.mock.restore();
  const reset=await speech.configure({providerId:'sensevoice-local',language:'auto'});
  assert.equal(reset.selection.downloadSource,selected.downloadSource);
});
