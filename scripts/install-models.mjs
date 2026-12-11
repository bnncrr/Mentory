import path from 'node:path';
import fs from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {ROOT, configuration, localSetting} from '../server/config.mjs';
import {assertVideoWorkspace} from '../server/video-workspace.mjs';
import {createClassroomTtsModels} from '../server/classroom-tts-models.mjs';
import {preflightClassroomTts, versionClassroomTts} from '../server/classroom-tts.mjs';

const TTS_MODEL = 'kokoro-multi-lang-v1_1';
const ASR_MODEL = 'fp32';
const fail = message => Object.assign(new Error(message), {exitCode: 1});

const entry = file => fs.lstat(file).catch(cause=>{if(cause.code!=='ENOENT')throw cause;});
const speechCache = config => path.resolve(config.root??ROOT,'.runtime/speech-cache');
const ttsCache = config => path.resolve(config.root??ROOT,'.runtime/tts-models');

async function checkManagedPath(config,directory) {
  const root=path.resolve(config.root??ROOT);
  if(await fs.realpath(root)!==root)throw fail('模型安装需要项目的实际目录。');
  let current=root;
  for(const part of path.relative(root,directory).split(path.sep)){
    current=path.join(current,part);
    const stat=await entry(current);
    if(stat&&!stat.isDirectory())throw fail('项目内模型目录必须是普通目录：'+current);
  }
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function assetReady(file, asset) {
  const stat = await entry(file);
  return stat?.isFile() && stat.size === asset.bytes && await sha256(file) === asset.sha256;
}

const transientHttp=new Set([408,429,500,502,503,504]);
const transientNetwork=new Set(['ECONNRESET','ECONNREFUSED','ECONNABORTED','EPIPE','ETIMEDOUT','EAI_AGAIN',
  'ENETUNREACH','EHOSTUNREACH','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_SOCKET']);
const retryDelay=[750,2000];

function networkFailure(error) {
  if(transientNetwork.has(error?.code))return error.code;
  if(error?.cause){
    const code=networkFailure(error.cause);
    if(code)return code;
  }
  for(const nested of error instanceof AggregateError ? error.errors : []){
    const code=networkFailure(nested);
    if(code)return code;
  }
}

export async function fetchModelAsset(url,options,{label,log,fetchImpl=fetch,pause=delay}) {
  for(let attempt=0;attempt<=retryDelay.length;attempt++){
    options.signal?.throwIfAborted();
    let detail;
    try {
      const response=await fetchImpl(url,options);
      if(!transientHttp.has(response.status))return response;
      detail='HTTP '+response.status;
      await response.body?.cancel().catch(()=>{});
    } catch(cause) {
      options.signal?.throwIfAborted();
      detail=networkFailure(cause);
      if(!detail)throw cause;
    }
    if(attempt===retryDelay.length)
      throw fail(label+'下载多次中断（'+detail+'）。请检查网络后重新运行 ./scripts/install.sh，已校验的文件会复用。');
    log(label+'下载暂时中断（'+detail+'），准备重试（'+(attempt+2)+'/'+(retryDelay.length+1)+'）。');
    await pause(retryDelay[attempt],undefined,{signal:options.signal});
  }
}

async function download(asset, file, label, log) {
  if (await assetReady(file, asset)) return;
  await fs.mkdir(path.dirname(file), {recursive: true, mode: 0o700});
  const temporary = `${file}.${randomUUID()}.part`;
  try {
    const response=await fetchModelAsset(asset.url,{redirect:'follow',signal:AbortSignal.timeout(30*60*1000)},{label,log});
    if (!response.ok || !response.body) throw fail(`${label} 下载失败（HTTP ${response.status}）。`);
    const handle = await fs.open(temporary, 'wx', 0o600);
    let received = 0;
    try {
      for await (const chunk of response.body) {
        received += chunk.length;
        if(received>asset.bytes)throw fail(label+'超过锁定大小。');
        await handle.writeFile(chunk);
      }
    } finally {
      await handle.close();
    }
    if (received !== asset.bytes) throw fail(`${label} 大小不完整：${received}/${asset.bytes} 字节。`);
    if (!await assetReady(temporary,asset)) throw fail(`${label} 校验失败，请重新安装。`);
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, {force: true});
  }
}

async function readAssets() {
  const runtimeRequire = createRequire(path.join(ROOT, '.runtime/package.json'));
  const bundle = createRequire(runtimeRequire.resolve('@deepseek-ai/dsh-experimental-voice-input-bundle/package.json'));
  const providerDir = path.dirname(bundle.resolve('@deepseek-ai/dsh-experimental-speech-to-text-sensevoice'));
  return JSON.parse(await fs.readFile(path.resolve(providerDir, '../runtime/assets.json'), 'utf8'));
}

async function speechModelFiles(config) {
  const root = speechCache(config);
  await Promise.all(['sensevoice-onnx','silero'].map(name=>checkManagedPath(config,path.join(root,'models',name))));
  const assets = await readAssets();
  const model = assets.models[ASR_MODEL];
  const target = {
    model: path.join(root, 'models/sensevoice-onnx', model.name),
    tokens: path.join(root, 'models/sensevoice-onnx', assets.tokens.name),
    vad: path.join(root, 'models/silero', assets.vad.name),
  };
  return {root,target,files:[[model,target.model,'语音识别模型'],[assets.tokens,target.tokens,'语音识别 tokens'],[assets.vad,target.vad,'语音活动检测模型']]};
}

export async function verifyDefaultModels(config=configuration()) {
  const {files}=await speechModelFiles(config);
  for(const [asset,file,label] of files){
    if(!await assetReady(file,asset))throw fail(label+'缺失或内容不完整。');
  }
  const tts=await managedTts(config);
  try{
    const ready=await tts.verifyCached(TTS_MODEL);
    if(!ready)throw fail('默认课堂语音模型缺失或内容不完整。');
    await validateTts(ready);
    return {speech:'sensevoice-fp32',tts:TTS_MODEL,ttsFileHashesVerified:ready.fileHashesVerified};
  }finally{await tts.close();}
}

export async function installSpeechModel({config = configuration(), quiet = false, log = console.log} = {}) {
  const {root,target,files}=await speechModelFiles(config);
  if (!quiet) log('语音识别：准备 SenseVoice FP32（约 938 MB）');
  const report=quiet?()=>{}:log;
  for (const [asset,file,label] of files)await download(asset,file,label,report);
  return {root, model:target.model, tokens:target.tokens, vad:target.vad};
}

async function managedTts(config,fetchImpl) {
  const root=ttsCache(config);
  await checkManagedPath(config,root);
  return createClassroomTtsModels(config,{root,ignoreExternal:true,persistSelection:false,fetchImpl});
}
const validateTts=async model=>preflightClassroomTts(await versionClassroomTts(model));

export async function installClassroomTts({config = configuration(), quiet = false, log = console.log, timeoutMs = 30 * 60 * 1000} = {}) {
  const report=quiet?()=>{}:log;
  const models=await managedTts(config,(url,options)=>fetchModelAsset(url,options,{label:'课堂语音模型',log:report}));
  try {
    if (!quiet) log('视频课堂语音：准备 Kokoro v1.1 高质量（约 365 MB）');
    let ready=await models.verifyCached(TTS_MODEL);
    if(ready){
      try{await validateTts(ready);}
      catch(cause){
        if(!['CLASSROOM_TTS_LOAD_FAILED','CLASSROOM_TTS_VOICES'].includes(cause.code))throw cause;
        ready=null;
      }
    }
    ready??=await models.installCached(TTS_MODEL,{validate:validateTts,signal:AbortSignal.timeout(timeoutMs)});
    return {model:TTS_MODEL,directory:ready.directory,source:ready.source};
  } finally {
    await models.close();
  }
}

export async function seedDefaultModelSettings(config=configuration()) {
  const speech=config.speechDir||localSetting('SPEECH_DIR');
  const tts=config.classroomTtsDir||localSetting('TTS_MODELS_DIR');
  const dataDir=path.resolve(config.dataDir);
  await assertVideoWorkspace(dataDir);
  const settings=[];
  if(!speech||path.resolve(speech)===speechCache(config))
    settings.push(['speech-settings.json',{providerId:'sensevoice-fp32',language:'auto',downloadSource:'auto'}]);
  if(!localSetting('TTS_MODEL_DIR')&&(!tts||path.resolve(tts)===ttsCache(config)))
    settings.push(['classroom-tts.json',{modelId:TTS_MODEL}]);
  for(const [name,value] of settings){
    const file=path.join(dataDir,name);
    if(await entry(file))continue;
    const temporary=file+'.'+randomUUID()+'.tmp';
    await fs.mkdir(dataDir,{recursive:true,mode:0o700});
    try{
      await fs.writeFile(temporary,JSON.stringify(value)+'\n',{flag:'wx',mode:0o600});
      await fs.link(temporary,file).catch(cause=>{if(cause.code!=='EEXIST')throw cause;});
    }finally{
      await fs.rm(temporary,{force:true});
    }
  }
}

export async function installDefaultModels({config = configuration(), quiet = false, log = console.log} = {}) {
  const speech = await installSpeechModel({config, quiet, log});
  const tts = await installClassroomTts({config, quiet, log});
  return {speech, tts};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await installDefaultModels({});
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode || 1;
  }
}
