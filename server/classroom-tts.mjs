import path from 'node:path';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';

const require = createRequire(import.meta.url);
const fail = (message, code) => Object.assign(new Error(message), {code, status: 503});

const cache = new Map();
const loading = new Map();
let chain = Promise.resolve();

async function fileExists(file) {
  return fs.stat(file).then(stat => stat.isFile(), () => false);
}

export function ttsConfigFor(spec, directory) {
  const modelFile = path.join(directory, spec.modelFile || 'model.onnx');
  const tokens = path.join(directory, 'tokens.txt');
  const model = {provider: 'cpu', numThreads: 2};
  if (spec.engine === 'kokoro') {
    model.kokoro = {
      model: modelFile,
      voices: path.join(directory, 'voices.bin'),
      tokens,
      lexicon: [path.join(directory, 'lexicon-us-en.txt'), path.join(directory, 'lexicon-zh.txt')].join(','),
    };
  } else {
    model.vits = {model: modelFile, tokens, lexicon: path.join(directory, 'lexicon.txt')};
  }
  return {
    model,
    maxNumSentences: 1,
    ...(spec.ruleFiles?.length ? {ruleFsts: spec.ruleFiles.map(name => path.join(directory, name)).join(',')} : {}),
  };
}

async function loadSherpa() {
  try {
    return require('sherpa-onnx-node');
  } catch {
    throw fail('本地语音引擎尚未安装，视频课堂暂时不能生成音频。', 'CLASSROOM_TTS_UNAVAILABLE');
  }
}

export async function loadTts(spec, directory, {loadEngine = loadSherpa, version, source} = {}) {
  const model={spec,directory,source,version};
  await assertClassroomTtsVersion(model);
  const key=JSON.stringify([spec.id,directory,version,source]);
  if (cache.has(key)) return cache.get(key);
  if (loading.has(key)) return loading.get(key);
  const pending = (async () => {
    const sherpa = await loadEngine();
    for (const file of spec.requiredFiles || ['model.onnx', 'tokens.txt', 'lexicon.txt']) {
      if (!(await fileExists(path.join(directory, file))))
        throw fail(`本地语音模型缺少 ${path.basename(file)}，视频课堂暂时不能生成音频。`, 'CLASSROOM_TTS_UNAVAILABLE');
    }
    const resolved=version===undefined?directory:await fs.realpath(directory).catch(()=>{throw voiceChanged();});
    const directoryIdentity=version===undefined?null:await fileIdentity(resolved).catch(()=>{throw voiceChanged();});
    await assertClassroomTtsVersion(model);
    const config = ttsConfigFor(spec, resolved);
    let tts;
    try {
      tts = typeof sherpa.OfflineTts?.createAsync === 'function'
        ? await sherpa.OfflineTts.createAsync(config)
        : new sherpa.OfflineTts(config);
    } catch (cause) {
      throw fail(`本地语音模型无法加载：${String(cause.message || cause).slice(0, 180)}`, 'CLASSROOM_TTS_LOAD_FAILED');
    }
    if(directoryIdentity && (await fs.realpath(directory).catch(()=>null)!==resolved ||
      await fileIdentity(resolved).catch(()=>null)!==directoryIdentity))throw voiceChanged();
    await assertClassroomTtsVersion(model);
    const runtime = {sherpa, tts};
    cache.set(key, runtime);
    return runtime;
  })();
  loading.set(key, pending);
  try { return await pending; } finally { loading.delete(key); }
}

async function fileIdentity(filename){
  const stat=await fs.stat(filename,{bigint:true});
  return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
}

const voiceChanged=()=>Object.assign(fail('这段课堂原来的本地语音不可用。已录音频仍可播放。','CLASSROOM_TTS_CHANGED'),{status:409});

export async function assertClassroomTtsVersion(model){
  if(model.version===undefined)return;
  const current=await versionClassroomTts(model).catch(()=>null);
  if(current?.version!==model.version)throw voiceChanged();
}

export async function versionClassroomTts(model) {
  const {spec,directory,source}=model;
  const files=[...new Set([...spec.requiredFiles, ...(spec.ruleFiles ?? [])])];
  const identities=await Promise.all(files.map(async file=>{
    const stat=await fs.stat(path.join(directory,file),{bigint:true}).catch(()=>null);
    if (!stat?.isFile() || stat.size===0n)
      throw fail('本地语音模型缺少可用的 '+path.basename(file)+'。','CLASSROOM_TTS_UNAVAILABLE');
    return [file,...[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].map(String)];
  }));
  const version=createHash('sha256').update(JSON.stringify([spec.id,spec.archiveSha256,spec.voiceIds,
    directory,source,identities])).digest('hex');
  return {...model,version};
}

export async function preflightClassroomTts({spec,directory,version,source}) {
  const {tts} = await loadTts(spec,directory,{version,source});
  const ids = spec.voiceIds;
  if (!(tts.sampleRate > 0) || !ids.length ||
      ids.some(id=>!Number.isSafeInteger(id)||id<0||id>=tts.numSpeakers))
    throw fail('本地语音模型没有可用的课堂音色。','CLASSROOM_TTS_VOICES');
}

function withLock(task, signal) {
  const previous = chain;
  let release;
  chain = new Promise(resolve => { release = resolve; });
  return (async () => {
    await previous;
    try {
      signal?.throwIfAborted();
      return await task();
    } finally {
      release();
    }
  })();
}

// Speak technical initials independently of the transcript and its archive identity.
const pronunciationVersion = 3;
const initials = 'eh bee sea dee e eff gee aitch eye jay kay el em en oh pee cue are ess tee you vee double-you ex why zee'.split(' ');
const greekNames='alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega'.split(' ');
const lowerGreek='αβγδεζηθικλμνξοπρστυφχψω';
const greek=new Map([...lowerGreek].flatMap((letter,index)=>[
  [letter,{name:greekNames[index],capital:false}],
  [letter.toUpperCase(),{name:greekNames[index],capital:true}],
]));
for(const [variant,letter] of Object.entries({µ:'μ',ς:'σ',ϵ:'ε',ϑ:'θ',ϱ:'ρ',ϕ:'φ',ϖ:'π',ϰ:'κ'}))
  greek.set(variant,greek.get(letter));
const superscriptDigits='⁰¹²³⁴⁵⁶⁷⁸⁹';
const operand=String.raw`A-Za-z0-9\p{Script=Greek}µ`;
const compactNotation=String.raw`${operand}.+\-=*−×÷·±≈≠≤≥∫√^{}\[\]′″‴⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻%％`;
const notationRuns=new RegExp(String.raw`(?:\([${compactNotation} \t]+\)|[${compactNotation}()]|[ \t]+(?=[+=*·])|(?<=[+=*·])[ \t]+)+`,'gu');
const binaryNotation=new RegExp(String.raw`(?<=[${operand})\]}′″‴])\s*([+=*·])\s*(?=[${operand}([{−\-])`,'gu');
const notationClue=/[\p{Script=Greek}µ−×÷±≈≠≤≥∫√^⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]|[A-Za-z\p{Script=Greek})\]}][′″‴]/u;
const protectedSpeechSpans=/(```[\s\S]*?```|`[^`\n]*`|(?:[a-z]+:\/\/|www\.)[^\s，。！？；]+|(?<!\S)(?:\.{1,2}\/|\/[a-z0-9_-]+\/)[^\s，。！？；]+|(?<!\S)--[\w-]+=[^\s，。！？；]+)/giu;
const spokenSymbols={
  '+':['加','plus'],'=':['等于','equals'],'*':['乘','times'],'·':['乘','times'],
  '−':['减号','minus'],'×':['乘','times'],'÷':['除以','divided by'],'±':['正负','plus or minus'],
  '≈':['约等于','approximately equals'],'≠':['不等于','does not equal'],
  '≤':['小于等于','less than or equal to'],'≥':['大于等于','greater than or equal to'],
  '∫':['积分号','integral sign'],'√':['根号','radical sign'],'^':['上标','superscript'],
  '(':['左括号','open parenthesis'],')':['右括号','close parenthesis'],
  '[':['左方括号','open bracket'],']':['右方括号','close bracket'],
  '{':['左花括号','open brace'],'}':['右花括号','close brace'],
  '′':['撇','prime'],'″':['双撇','double prime'],'‴':['三撇','triple prime'],
};

function describeClassroomNotation(text) {
  const chinese=/\p{Script=Han}/u.test(text);
  const speechIndex=chinese?0:1;
  const speak=symbol=>' '+spokenSymbols[symbol][speechIndex]+' ';
  return text.split(protectedSpeechSpans).map((span,index)=>{
    if(index%2)return span;
    return span.replace(notationRuns,run=>{
      const withOperators=run.replace(binaryNotation,(_,operator)=>speak(operator));
      if(withOperators===run && !notationClue.test(run))return run;
      return withOperators.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]+/gu,digits=>{
        const parts=[...digits].map(digit=>digit==='⁺'?(chinese?'正':'positive'):
          digit==='⁻'?(chinese?'负':'negative'):String(superscriptDigits.indexOf(digit)));
        return (chinese?' 上标 ':' superscript ')+parts.join(' ')+(chinese?' 上标结束 ':' end superscript ');
      }).replace(/[\p{Script=Greek}µ−×÷±≈≠≤≥∫√^()[\]{}′″‴-]/gu,symbol=>{
        if(symbol==='-')return speak('−');
        const letter=greek.get(symbol);
        if(letter)return ' '+(letter.capital?(chinese?'大写 ':'capital '):'')+letter.name+' ';
        return spokenSymbols[symbol]?speak(symbol):symbol;
      });
    }).replace(/(?<![A-Za-z0-9._+\-−–—%％])([+−-]?)(\d+(?:\.\d+)?)[%％](?![A-Za-z0-9+\-−–—%％]|\.\d)/gu,
      (_,sign,number)=>{
        const polarity=sign==='+'?(chinese?'正 ':'positive '):sign?(chinese?'负 ':'negative '):'';
        return chinese?' '+polarity+'百分之 '+number+' ':' '+polarity+number+' percent ';
      });
  }).join('');
}

export function normalizeClassroomSpeech(text, vocabulary = new Set()) {
  return describeClassroomNotation(text).replace(/[《》()（）]/g, ' ').replace(/—+/g, '，')
    .replace(/(?<=[A-Za-z0-9])\/(?=[A-Za-z0-9])/g, ' 斜杠 ')
    .replace(/[A-Za-z]+/g, (word, offset, source) => {
    const lower = word.toLowerCase();
    const initialism = /^[A-Z]+$/.test(word);
    const differential = /^d[A-Z]$/.test(word);
    if (!initialism && !differential && (vocabulary.has(lower) || greekNames.includes(lower))) return word;
    const before = /[\p{L}\p{N}]/u.test(source[offset - 1] ?? '') ? ' ' : '';
    const after = /[\p{L}\p{N}]/u.test(source[offset + word.length] ?? '') ? ' ' : '';
    return before + Array.from(lower, letter => initials[letter.charCodeAt(0) - 97]).join(' ') + after;
  });
}

async function spokenText(text, runtime, spec, directory) {
  if (spec.engine !== 'kokoro') return text;
  runtime.vocabulary ??= fs.readFile(path.join(directory, 'lexicon-us-en.txt'), 'utf8').then(contents =>
    new Set(contents.split('\n').map(line => line.split(/\s/, 1)[0].toLowerCase())));
  return normalizeClassroomSpeech(text, await runtime.vocabulary);
}

function savedVoice(agent,voices,fallback){
  const match=typeof agent?.voice==='string' && /^sid:(\d+)$/.exec(agent.voice);
  const id=match?Number(match[1]):undefined;
  return voices.includes(id)?id:fallback;
}

export function classroomSpeaker(text,agentId,agents,limit=600) {
  const agent=agents.find(agent=>agent.id===agentId);
  if (!agent || typeof text!=='string' || !text.trim() || text.length>limit)
    throw Object.assign(new Error('这段课堂发言无法朗读。'), {status:422,code:'CLASSROOM_DISCUSSION_SPEECH'});
  return agent;
}

export async function synthesizeDiscussionSpeech(text,agentId,agents,model,signal,{loadEngine}={}) {
  const agent=classroomSpeaker(text,agentId,agents);
  const bytes=await recordClassroomSpeech(text,agent,model,signal,{loadEngine});
  return {base64:bytes.toString('base64'),format:'wav'};
}

export async function recordClassroomSpeech(text,agent,model,signal,{loadEngine}={}) {
  const {spec,directory,version,source}=model;
  const voice=savedVoice(agent,spec.voiceIds);
  if(voice===undefined)throw fail('这个课堂角色的原音色不可用。','CLASSROOM_TTS_VOICE');
  const runtime=await loadTts(spec,directory,{loadEngine,version,source});
  if(voice>=runtime.tts.numSpeakers)throw fail('这个课堂角色的原音色不可用。','CLASSROOM_TTS_VOICE');
  const spoken = await spokenText(text, runtime, spec, directory);
  await assertClassroomTtsVersion(model);
  let wav;
  try{wav=await withLock(()=>generateOne(runtime.tts,runtime.sherpa,spoken,voice,signal),signal);}
  catch(error){
    signal?.throwIfAborted();
    throw fail('这段课堂讲稿未能生成语音。','CLASSROOM_TTS_FAILED');
  }
  signal?.throwIfAborted();
  await assertClassroomTtsVersion(model);
  if (!wav.samples.some(sample=>Math.abs(sample)>.001) || !wav.sampleRate)
    throw fail('这段课堂讲稿没有生成可播放的语音。','CLASSROOM_TTS_FAILED');
  const bytes = Buffer.alloc(44 + wav.samples.length * 2);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(wav.sampleRate, 24);
  bytes.writeUInt32LE(wav.sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  for (const [index, sample] of wav.samples.entries())
    bytes.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32767), 44 + index * 2);
  return bytes;
}

async function generateOne(tts, sherpa, text, sid, signal) {
  const generationConfig = new sherpa.GenerationConfig({sid, speed: 1});
  if (typeof tts.generateAsync === 'function') {
    let stopped = false;
    const wav = await tts.generateAsync({
      text,
      generationConfig,
      onProgress: () => {
        if (signal?.aborted) { stopped = true; return false; }
        return true;
      },
    });
    if (stopped || signal?.aborted) signal?.throwIfAborted();
    return wav;
  }
  return tts.generate({text, generationConfig});
}

export async function synthesizeClassroom(classroom, directory, {signal,model,loadEngine,restoreAudio,saveAudio,singleVoice=false,useSavedVoices=false} = {}) {
  const {spec,directory:modelDir,version,source}=model;
  const runtime = await loadTts(spec, modelDir, {loadEngine,version,source});
  const {sherpa, tts} = runtime;
  const actors = classroom.agents;
  const speeches = classroom.scenes.flatMap(scene => scene.actions.filter(action => action.type === 'speech'));
  if (!speeches.length) throw fail('视频课堂没有可朗读的讲稿。', 'CLASSROOM_TTS_EMPTY');
  const voices = new Map();
  const ids=[...new Set(spec.voiceIds)];
  if (!ids.length) throw fail('本地语音模型没有可用的课堂音色。','CLASSROOM_TTS_VOICES');
  for(const [index,agent] of actors.entries()){
    const fallback=singleVoice ? ids[0] : ids[index%ids.length];
    voices.set(agent.id,useSavedVoices?savedVoice(agent,ids,fallback):fallback);
  }
  const voiceOf=action=>voices.get(action.agentId);
  const distinct = new Set(speeches.map(voiceOf));
  for (const sid of distinct) {
    if (!Number.isSafeInteger(sid) || sid<0 || sid >= tts.numSpeakers)
      throw fail('视频课堂的说话角色没有有效的本地音色。', 'CLASSROOM_TTS_VOICE');
  }
  await fs.mkdir(path.join(directory, 'audio'), {recursive: true, mode: 0o700});
  classroom.audio = {};
  classroom.tts = {engine: 'sherpa-onnx-node', model: spec.id, provider: 'cpu'};
  for (const agent of actors) agent.voice = `sid:${voices.get(agent.id)}`;
  await withLock(async () => {
    for (const [index, action] of speeches.entries()) {
      signal?.throwIfAborted();
      const voice = voiceOf(action);
      if (voice === undefined) throw fail('视频课堂的说话角色没有有效的本地音色。', 'CLASSROOM_TTS_VOICE');
      const audioId = `speech-${String(index + 1).padStart(2, '0')}`;
      const file = `${audioId}.wav`;
      const filename=path.join(directory,'audio',file);
      const phase='audio-'+(index+1);
      const spoken=await spokenText(action.text,runtime,spec,modelDir);
      const key=createHash('sha256').update(JSON.stringify([action.id,action.text,spoken,voice,version,pronunciationVersion])).digest('hex');
      action.audioId=audioId;
      action.voice=`sid:${voice}`;
      if (await restoreAudio?.(phase,filename,key)) {
        classroom.audio[audioId]={path:'audio/'+file,mimeType:'audio/wav'};
        continue;
      }
      let wav;
      try {
        wav = await generateOne(tts, sherpa, spoken, voice, signal);
      } catch (error) {
        if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
        throw fail(`第 ${index + 1} 段讲稿没有生成音频：${String(error.message || error).slice(0, 180)}`, 'CLASSROOM_TTS_FAILED');
      }
      const durationSeconds = wav.samples.length / wav.sampleRate;
      if (!(durationSeconds > 0) || !wav.samples.some(sample => Math.abs(sample) > 0.001))
        throw fail(`第 ${index + 1} 段讲稿的音频为空。`, 'CLASSROOM_TTS_FAILED');
      signal?.throwIfAborted();
      if (!sherpa.writeWave(filename, wav))
        throw fail(`第 ${index + 1} 段讲稿的音频无法写入。`, 'CLASSROOM_TTS_WRITE');
      await saveAudio?.(phase,filename,key);
      classroom.audio[audioId] = {path: `audio/${file}`, mimeType: 'audio/wav', durationSeconds};
    }
  }, signal);
  return classroom;
}
