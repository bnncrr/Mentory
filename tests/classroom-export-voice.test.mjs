import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {renderExportNarration} from '../server/classroom-export-voice.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const waves=['speech-03.wav','speech-09.wav'].map(name=>path.resolve('tests/fixtures/classroom-player/audio-MbNYPQ',name));

async function fixtures(t){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'mentory-export-voice-'));
  t.after(()=>fs.rm(dataDir,{recursive:true,force:true}));
  const edgeExecutable=path.join(dataDir,'edge'), ffmpeg=path.join(dataDir,'ffmpeg');
  const calls=path.join(dataDir,'calls'), settings=path.join(dataDir,'settings');
  const script=source=>'#!'+process.execPath+'\nconst fs=require("node:fs");\n'+source;
  await fs.writeFile(edgeExecutable,script(`
    const args=process.argv.slice(2);
    const value=key=>args[args.indexOf(key)+1];
    if(value('--voice')!=='zh-CN-XiaoxiaoNeural')process.exit(2);
    const text=fs.readFileSync(value('--file'),'utf8');
    fs.appendFileSync(${JSON.stringify(calls)},text+'\\n');
    const counts=fs.readFileSync(${JSON.stringify(calls)},'utf8').split('\\n');
    const settings=JSON.parse(fs.readFileSync(${JSON.stringify(settings)},'utf8'));
    if(settings.permanent===text || settings.transient===text && counts.filter(call=>call===text).length===1)process.exit(1);
    fs.copyFileSync(${JSON.stringify(waves)}[text==='A'?0:1],value('--write-media'));
  `),{mode:0o700});
  await fs.writeFile(ffmpeg,script(`
    const args=process.argv.slice(2);
    fs.copyFileSync(args[args.indexOf('-i')+1],args.at(-1));
  `),{mode:0o700});
  const configure=values=>fs.writeFile(settings,JSON.stringify(values));
  await configure({});
  const run=async(texts,overrides={})=>{
    const directory=await fs.mkdtemp(path.join(dataDir,'render-'));
    return renderExportNarration({scenes:[{actions:texts.map(text=>({type:'speech',text}))}]},{
      dataDir,directory,edgeExecutable,ffmpeg,signal:new AbortController().signal,
      getKokoro(){throw Error('test deliberately makes Kokoro unavailable');},
      ...overrides,
    });
  };
  const history=async()=>(await fs.readFile(calls,'utf8').catch(()=>'' )).split('\n').filter(Boolean);
  return {dataDir,configure,run,history};
}

test('批量 Edge 在单段失败后保留后续缓存，按讲稿顺序接续并修复损坏缓存',async t=>{
  const f=await fixtures(t);
  await f.configure({permanent:'B',transient:'C'});
  let fallbacks=0;
  let observedCalls;
  const texts=['A','B','C','Ａ'];
  await assert.rejects(f.run(texts,{async getKokoro(){
    fallbacks++;
    observedCalls=await f.history();
    throw Error('intentional failure after proving fallback selection');
  }}),{code:'CLASSROOM_MP4_NARRATION'});
  assert.equal(fallbacks,1);
  assert.deepEqual(new Set(observedCalls.slice(0,3)),new Set(['A','B','C']));
  assert.deepEqual(observedCalls.slice(3).sort(),['B','C']);

  await f.configure({});
  const repaired=await f.run(texts);
  assert.equal(repaired.provider,'edge');
  assert.deepEqual((await f.history()).slice(observedCalls.length),['B']);
  const digests=await Promise.all(waves.map(async file=>hash(await fs.readFile(file))));
  assert.deepEqual(repaired.clips.map(item=>item.sha256),[digests[0],digests[1],digests[1],digests[0]]);

  const cache=path.join(f.dataDir,'classroom-export-cache');
  await fs.writeFile(path.join(cache,'edge-v2','wav',digests[0]+'.wav'),'corrupted');
  const cached=await f.run(texts);
  assert.deepEqual(cached.clips.map(item=>item.sha256),repaired.clips.map(item=>item.sha256));
  assert.equal((await f.history()).at(-1),'A');
  await fs.writeFile(path.join(cache,'edge-v2','wav',digests[1]+'.wav'),'corrupted');
  const renewed=await f.run(texts);
  assert.equal(renewed.provider,'edge');
  assert.deepEqual(renewed.clips.map(item=>item.sha256),repaired.clips.map(item=>item.sha256));
  assert.deepEqual((await f.history()).slice(-2).sort(),['B','C']);
});

test('缓存写入失败仍可完成当前音轨，取消导出时不启动回退',async t=>{
  const f=await fixtures(t);
  const cache=path.join(f.dataDir,'classroom-export-cache');
  await fs.mkdir(cache);
  await fs.writeFile(path.join(cache,'edge-v2'),'directory is unavailable');
  const result=await f.run(['A','Ａ','C']);
  assert.equal(result.provider,'edge');
  assert.equal(result.clips[0].sha256,result.clips[1].sha256);
  assert.deepEqual((await f.history()).sort(),['A','C']);
  const controller=new AbortController();
  controller.abort();
  await assert.rejects(f.run(['A'],{signal:controller.signal,getKokoro:()=>assert.fail('取消后不应合成')}),{name:'AbortError'});
});
