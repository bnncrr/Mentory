import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import {ROOT,localSetting} from './config.mjs';
import {readClassroomWave} from './classroom-artifact.mjs';
import {synthesizeClassroom,versionClassroomTts} from './classroom-tts.mjs';
import {classroomFailure} from './classroom-budget.mjs';
import {atomicWrite} from './store.mjs';

const run=promisify(execFile);
const edgeVoice='zh-CN-XiaoxiaoNeural';
const edgeCommand=()=>localSetting('EDGE_TTS') || path.join(ROOT,'.runtime','export-audio','.venv',
  ...(process.platform==='win32' ? ['Scripts','edge-tts.exe'] : ['bin','edge-tts']));
const edgeConcurrency=3;

async function fromCache(cache,key) {
  try {
    const digest=(await fs.readFile(path.join(cache,key+'.sha256'),'utf8')).trim();
    if(!/^[a-f0-9]{64}$/.test(digest))return null;
    const file=path.join(cache,'wav',digest+'.wav');
    const wav=await readClassroomWave(file);
    return digest===wav.sha256?wav:null;
  } catch {
    return null;
  }
}

async function saveCache(cache,key,wav) {
  const directory=path.join(cache,'wav');
  await fs.mkdir(directory,{recursive:true,mode:0o700});
  // Publish the key only after its checksum-addressed WAV can be read.
  await atomicWrite(path.join(directory,wav.sha256+'.wav'),wav.bytes);
  await atomicWrite(path.join(cache,key+'.sha256'),wav.sha256+'\n');
}

async function edgeClip(spoken,{directory,ffmpeg,signal,edgeExecutable}) {
  const scratch=await fs.mkdtemp(path.join(directory,'edge-'));
  try {
    const text=path.join(scratch,'speech.txt'), mp3=path.join(scratch,'speech.mp3'), wav=path.join(scratch,'speech.wav');
    await fs.writeFile(text,spoken,{mode:0o600});
    await run(edgeExecutable,['--voice',edgeVoice,'--file',text,'--write-media',mp3],
      {signal,maxBuffer:65_536});
    await run(ffmpeg,['-nostdin','-loglevel','error','-y','-i',mp3,'-ac','1','-ar','24000','-c:a','pcm_s16le',wav],
      {signal,maxBuffer:65_536});
    return await readClassroomWave(wav);
  } finally {
    await fs.rm(scratch,{recursive:true,force:true}).catch(()=>{});
  }
}

const speechActions=manifest=>manifest.scenes.flatMap(({actions})=>actions.filter(action=>action.type==='speech'));

async function completeEdgeTrack(actions,{cacheRoot,directory,ffmpeg,signal,edgeExecutable}) {
  const cache=path.join(cacheRoot,'edge-v2');
  const texts=actions.map(action=>action.text.normalize('NFKC').trim().replace(/\s+/g,' '));
  const clips=new Map(), missing=[];
  for(const text of new Set(texts)){
    signal.throwIfAborted();
    const key=createHash('sha256').update(JSON.stringify([edgeVoice,'edge-tts-7.4.1','pcm-mono-24000',text])).digest('hex');
    const cached=await fromCache(cache,key);
    if(cached)clips.set(text,cached);
    else missing.push({text,key});
  }
  if(missing.length){
    if(!await fs.access(edgeExecutable,constants.X_OK).then(()=>true,()=>false))return null;
    const stop=new AbortController();
    const edgeSignal=AbortSignal.any([signal,stop.signal]);
    let pending=missing;
    for(let pass=0;pass<2 && pending.length && !edgeSignal.aborted;pass++){
      let cursor=0;
      const worker=async()=>{
        while(!edgeSignal.aborted && cursor<pending.length){
          const {text,key}=pending[cursor++];
          let clip;
          try{
            clip=await edgeClip(text,{directory,ffmpeg,signal:edgeSignal,edgeExecutable});
          }catch(error){
            if(error.code==='ENOENT' && error.path===edgeExecutable)stop.abort();
            continue;
          }
          clips.set(text,clip);
          await saveCache(cache,key,clip).catch(()=>{});
        }
      };
      await Promise.all(Array.from({length:Math.min(pending.length,edgeConcurrency)},worker));
      pending=pending.filter(({text})=>!clips.has(text));
      if(pass===0 && pending.length && !edgeSignal.aborted)
        await delay(250,undefined,{signal:edgeSignal}).catch(()=>{});
    }
    if(pending.length)return null;
  }
  return texts.map(text=>clips.get(text));
}

// Select one complete narration before rendering the video. An interrupted Edge
// export may leave verified clips in the cache for a future export.
export async function renderExportNarration(manifest,{dataDir,directory,ffmpeg,signal,getKokoro,edgeExecutable=edgeCommand()}) {
  const actions=speechActions(manifest);
  const cacheRoot=path.join(dataDir,'classroom-export-cache');
  const edge=await completeEdgeTrack(actions,{cacheRoot,directory,ffmpeg,signal,edgeExecutable});
  signal.throwIfAborted();
  if(edge)return {provider:'edge',clips:edge};
  try {
    const fallback=structuredClone(manifest);
    const cache=path.join(cacheRoot,'kokoro-v1');
    const kokoro=await versionClassroomTts(await getKokoro());
    await synthesizeClassroom(fallback,directory,{
      signal,model:kokoro,singleVoice:true,
      async restoreAudio(_phase,filename,key){
        const clip=await fromCache(cache,key);
        signal.throwIfAborted();
        if(!clip)return false;
        await fs.writeFile(filename,clip.bytes,{mode:0o600});
        return true;
      },
      async saveAudio(_phase,filename,key){
        const clip=await readClassroomWave(filename);
        await saveCache(cache,key,clip).catch(()=>{});
      },
    });
    const clips=[];
    for(const act of speechActions(fallback))clips.push(await readClassroomWave(path.join(directory,fallback.audio[act.audioId].path)));
    return {provider:'kokoro',clips};
  } catch(error) {
    signal.throwIfAborted();
    throw classroomFailure('导出配音需要 Edge 连接或可用的本地 Kokoro。','CLASSROOM_MP4_NARRATION',503);
  }
}
