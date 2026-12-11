import path from 'node:path';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {setImmediate as nextTick} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {projectRoot, runtimeRequire, resolveUpstream, upstreamImport} from './runtime/bootstrap.mjs';
import {installAnchor} from './package-paths.mjs';

const models = [
  {id:'sensevoice-local',precision:'int8'},
  {id:'sensevoice-fp32',precision:'fp32'},
];
const defaults = {providerId:models[0].id,language:'auto',downloadSource:'auto'};
const modelFiles = ['models/sensevoice-onnx/model.int8.onnx','models/sensevoice-onnx/tokens.txt','models/silero/silero_vad.onnx'];
const maxAudioBytes = 16000 * 2 * 120 + 44;
const fail = (message,status=400) => Object.assign(new Error(message),{status});

async function detachLegacyModelLinks(root) {
  for (const file of modelFiles) {
    const localFile = path.join(root, file);
    const stat = await fs.lstat(localFile).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!stat?.isFile() || stat.nlink < 2) continue;
    // Older releases hard-linked these three weights. Replace only our directory
    // entry, atomically, so an interrupted migration leaves a usable model.
    const temporary = await fs.mkdtemp(path.join(path.dirname(localFile), '.mindalong-model-'));
    try {
      const copy = path.join(temporary, 'weight');
      await fs.copyFile(localFile, copy, fs.constants.COPYFILE_FICLONE);
      await fs.rename(copy, localFile);
    } finally {
      await fs.rm(temporary, {recursive:true, force:true});
    }
  }
}

export function createSpeechService(config) {
  let pending, selection, preparingId;
  let writes = Promise.resolve();
  const lifetime = new AbortController();
  const appRoot = config.root ?? projectRoot;
  const privateCache = path.resolve(appRoot, '.runtime', 'speech-cache');
  const root = path.resolve(config.speechDir || process.env.MENTORY_SPEECH_DIR || privateCache);
  const home = path.resolve(config.dataDir ?? path.join(appRoot, 'runtime-data'), 'harness');
  const settingsFile = path.join(path.dirname(home), 'speech-settings.json');
  async function start() {
    let saved;
    try {saved=JSON.parse(await fs.readFile(settingsFile,'utf8'));} catch(error) {
      if(error.code!=='ENOENT') throw fail('无法读取已保存的语音设置，请检查学习空间中的 speech-settings.json。',500);
    }
    if (root === privateCache) await detachLegacyModelLinks(root);
    const {boot} = await upstreamImport('@deepseek-ai/dsh-app-boot');
    const bundle = createRequire(runtimeRequire.resolve('@deepseek-ai/dsh-experimental-voice-input-bundle/package.json'));
    const installed = id=>pathToFileURL(bundle.resolve('@deepseek-ai/dsh-experimental-'+id)).href;
    const providerDir = path.dirname(bundle.resolve('@deepseek-ai/dsh-experimental-speech-to-text-sensevoice'));
    const assets = JSON.parse(await fs.readFile(path.resolve(providerDir, '../runtime/assets.json'), 'utf8'));
    const entries = [
      {id:'subprocess',name:pathToFileURL(resolveUpstream('@deepseek-ai/dsh-subprocess-local')).href},
      {id:'speech-to-text',name:installed('speech-to-text'),config:{defaultProvider:defaults.providerId,language:'auto'}},
      ...models.map(({id,precision})=>({id,name:installed('speech-to-text-sensevoice'),config:{providerId:id,precision,dataRoot:root,maxAudioBytes}})),
    ];
    const ctx = await boot('mentory-speech',path.join(projectRoot,'server/speech.yml'),[{insert:entries}],ctx=>{
      ctx.dshHomePath = (...parts) => path.join(home, ...parts);
    },pathToFileURL(installAnchor).href);
    try {selection=validated(ctx.speechToText,{...defaults,...saved});}
    catch(error) {await ctx.fiber.dispose();throw error;}
    const service=ctx.speechToText;
    if(service.snapshot().providers.some(item=>item.preparation.phase==='checking')){
      const signal=AbortSignal.any([lifetime.signal,AbortSignal.timeout(1500)]);
      try{
        for await(const state of service.follow(signal)){
          if(state.providers.every(item=>item.preparation.phase!=='checking'))break;
        }
      }catch(error){
        if(!signal.aborted){await ctx.fiber.dispose();throw error;}
      }
    }
    return {ctx,service,assets};
  }
  const host = () => pending ||= start().catch(err=>{pending=null;throw err;});
  function provider(service,id) {
    const item=service.snapshot().providers.find(candidate=>candidate.id===id);
    if(!item)throw fail('请选择列表中的本地语音模型。');
    return item;
  }
  function validated(service,input) {
    const item=provider(service,input.providerId);
    if(!item.languages.includes(input.language))throw fail('这个语音模型不支持所选的语言。');
    if(input.downloadSource!=='auto'&&!item.downloadSources.includes(input.downloadSource))throw fail('请选择列表中的模型下载源。');
    return {providerId:item.id,language:input.language,downloadSource:input.downloadSource};
  }
  function currentStatus(service,id) {
    const item=provider(service,id);
    return {...item.preparation,providerId:item.id,language:selection.language};
  }
  function catalog({service,assets}) {
    const providers=service.snapshot().providers.map(item=>{
      const {precision}=models.find(model=>model.id===item.id);
      return {...item,precision,downloadBytes:assets.models[precision].bytes+assets.tokens.bytes+assets.vad.bytes};
    });
    return {selection:{...selection},providers,preparing:activeJob(service)?.id||null};
  }
  function serialize(operation) {
    const job=writes.then(operation);
    writes=job.catch(()=>{});
    return job;
  }
  function activeJob(service) {
    if(!preparingId)return null;
    const active=provider(service,preparingId);
    if(['checking','downloading','loading','cancelling'].includes(active.preparation.phase))return active;
    preparingId=undefined;
    return null;
  }
  // Keep two student tabs from preparing a different model than the one shown.
  function checkSelection(input) {
    if((input.providerId!==undefined && input.providerId!==selection.providerId)||
       (input.downloadSource!==undefined && input.downloadSource!==selection.downloadSource)) {
      throw fail('语音设置已在另一处更新，请核对当前模型和下载源。',409);
    }
  }
  return {
    async status() { const {service}=await host();return currentStatus(service,selection.providerId); },
    async settings() {return catalog(await host());},
    configure(patch={}) {
      return serialize(async()=>{
        const runtime=await host();
        const next=validated(runtime.service,{...selection,...patch});
        if((next.providerId!==selection.providerId||next.downloadSource!==selection.downloadSource)&&activeJob(runtime.service)) {
          throw fail('请先取消当前模型的准备，或等它完成后再切换。',409);
        }
        const temporary=settingsFile+'.'+randomUUID()+'.tmp';
        try{
          await fs.mkdir(path.dirname(settingsFile),{recursive:true});
          await fs.writeFile(temporary,JSON.stringify(next)+'\n',{flag:'wx',mode:0o600});
          await fs.rename(temporary,settingsFile);
        }finally{await fs.rm(temporary,{force:true});}
        selection=next;return catalog(runtime);
      });
    },
    prepare(input={}) {
      return serialize(async()=>{
        const {service}=await host();checkSelection(input);
        let initial=currentStatus(service,selection.providerId);
        if(activeJob(service))return initial;
        if(initial.phase==='checking') {
          // On a cold start the upstream provider first inspects its disk cache.
          for await(const state of service.follow(lifetime.signal)) {
            initial=state.providers.find(p=>p.id===selection.providerId).preparation;
            if(initial.phase!=='checking')break;
          }
          await nextTick();
        }
        if(['waking','ready','standby'].includes(initial.phase))return currentStatus(service,selection.providerId);
        const source=selection.downloadSource;
        service.prepare(selection.providerId,source==='auto'?{}:{downloadSource:source});
        preparingId=selection.providerId;
        return currentStatus(service,selection.providerId);
      });
    },
    cancelPreparation(input={}) {
      return serialize(async()=>{
        const {service}=await host();checkSelection(input);
        await service.cancelPreparation(selection.providerId);preparingId=undefined;
        return currentStatus(service,selection.providerId);
      });
    },
    async transcribe(req,res) {
      if(req.headers['content-type']?.split(';')[0]!=='audio/wav')throw fail('请提交 16 kHz 单声道 WAV 录音。',415);
      if(Number(req.headers['content-length'])>maxAudioBytes)throw fail('请将每段录音控制在两分钟内。',413);
      const {service}=await host();
      const providerId=req.headers['x-mindalong-speech-model']??selection.providerId;
      const language=req.headers['x-mindalong-speech-language']??selection.language;
      const selected=provider(service,providerId);
      if(!selected.languages.includes(language))throw fail('这个语音模型不支持所选的语言。');
      if(!['ready','standby','waking'].includes(selected.preparation.phase))throw fail('本地语音模型尚未就绪。',409);
      let length=0;
      const chunks=[];
      for await(const part of req) {
        length+=part.length;if(length>maxAudioBytes)throw fail('请将每段录音控制在两分钟内。',413);
        chunks.push(part);
      }
      if(!length)throw fail('没有收到录音，请重新录制。');
      const controller=new AbortController();
      const cancel=()=>controller.abort();res.once('close',cancel);
      if(res.destroyed || req.aborted)cancel();
      try {
        const spec=service.resolve({providerId,language,audio:Buffer.concat(chunks)});
        const result=await service.transcribe(spec,AbortSignal.any([controller.signal,lifetime.signal]));
        return {text:result.text,audioSeconds:result.audioSeconds,inferenceSeconds:result.inferenceSeconds};
      } catch(error) {throw fail('本地语音识别未完成，请重新录制。'+(error.code?'（'+error.code+'）':''));}
      finally {res.off('close',cancel);}
    },
    async close(){lifetime.abort();await writes;const runtime=await pending?.catch(()=>null);await runtime?.ctx.fiber.dispose();},
  };
}
