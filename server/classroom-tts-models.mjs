import path from 'node:path';
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {ROOT, localSetting} from './config.mjs';
import {acquireFileLock} from './data-lock.mjs';
import {versionClassroomTts} from './classroom-tts.mjs';

const execFileAsync = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, options, (error, stdout, stderr) => error
    ? reject(Object.assign(error, {stdout, stderr}))
    : resolve({stdout, stderr}));
});

export const CLASSROOM_TTS_CATALOG = [
  {
    id: 'kokoro-multi-lang-v1_1',
    name: 'Kokoro 高质量',
    tier: '高质量',
    description: '中文最自然，适合正式讲解；占用大，CPU 合成较慢。',
    engine: 'kokoro',
    archiveBytes: 364_855_331,
    extractedBytes: 426_584_734,
    archiveSha256: 'b78e1ac42b852e839cceaafbe88f66806bf5860992d1d7b9a3f2ad1198427aed',
    modelFile: 'model.onnx',
    speakerCount: 103,
    sampleRate: 24000,
    voiceIds: [45, 58],
    requiredFiles: ['model.onnx', 'voices.bin', 'tokens.txt', 'lexicon-us-en.txt', 'lexicon-zh.txt', 'date-zh.fst', 'number-zh.fst', 'phone-zh.fst'],
    ruleFiles: ['date-zh.fst', 'number-zh.fst', 'phone-zh.fst'],
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_1.tar.bz2',
  },
  {
    id: 'kokoro-int8-multi-lang-v1_1',
    name: 'Kokoro 省磁盘',
    tier: '省磁盘',
    description: '与高质量版同一套 103 个音色，体积更小；CPU 合成反而更慢。',
    engine: 'kokoro',
    archiveBytes: 147_052_523,
    extractedBytes: 215_227_172,
    archiveSha256: '259c9c8bc906d6078e4e0570421885dabb68b539c2f970fcbb890a58eeaf3e9c',
    modelFile: 'model.int8.onnx',
    speakerCount: 103,
    sampleRate: 24000,
    voiceIds: [45, 58],
    requiredFiles: ['model.int8.onnx', 'voices.bin', 'tokens.txt', 'lexicon-us-en.txt', 'lexicon-zh.txt', 'date-zh.fst', 'number-zh.fst', 'phone-zh.fst'],
    ruleFiles: ['date-zh.fst', 'number-zh.fst', 'phone-zh.fst'],
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_1.tar.bz2',
  },
  {
    id: 'sherpa-onnx-vits-zh-ll',
    name: '轻量中文',
    tier: '轻量',
    description: '占用最小、合成最快；只有 5 个音色，音质低于 Kokoro。',
    engine: 'vits',
    archiveBytes: 118_810_709,
    extractedBytes: 135_457_418,
    archiveSha256: 'f7393d1bbc59709d5f52ea76cd5bceeec62f6a29f9c1f79ff64b4c15ec841f3a',
    modelFile: 'model.onnx',
    speakerCount: 5,
    sampleRate: 16000,
    voiceIds: [0, 2],
    requiredFiles: ['model.onnx', 'tokens.txt', 'lexicon.txt'],
    ruleFiles: ['date.fst', 'phone.fst', 'number.fst'],
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-vits-zh-ll.tar.bz2',
  },
];

const ALLOWED_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const COPY_CHUNK = 1024 * 1024;

const error = (message, code = 'TTS_FAILED', status = 500, retryable = true) =>
  Object.assign(new Error(message), {code, status, retryable});

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (cause) {
    if (cause.code === 'ENOENT') return null;
    throw error('课堂语音设置文件损坏，请在设置中重新选择模型。', 'TTS_SETTINGS', 500);
  }
}

async function writeJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(file), {recursive: true, mode: 0o700});
  try {
    await fs.writeFile(temporary, JSON.stringify(value) + '\n', {flag: 'wx', mode: 0o600});
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, {force: true});
  }
}

function markerValid(marker, spec) {
  return marker?.id === spec.id && marker.archiveSha256 === spec.archiveSha256 &&
    marker.files && typeof marker.files === 'object';
}

const modelFiles=spec=>[...new Set([...spec.requiredFiles,...(spec.ruleFiles??[])])];

async function fileHash(file) {
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(file))hash.update(chunk);
  return hash.digest('hex');
}

async function installedAt(directory, spec, source, {strict=false}={}) {
  if (source === 'env') {
    const installed = (await Promise.all(modelFiles(spec).map(async file=>{
      const stat=await fs.stat(path.join(directory,file)).catch(()=>null);
      return Boolean(stat?.isFile() && stat.size>0);
    }))).every(Boolean);
    return {installed,marker:null};
  }
  if(!(await fs.lstat(directory).catch(()=>null))?.isDirectory())return {installed:false,marker:null};
  const marker = await readJson(path.join(directory, '.installed.json')).catch(()=>null);
  if (!markerValid(marker, spec)) return {installed: false, marker: null};
  if(strict&&!marker.fileHashes)return {installed:false,marker:null};
  for (const file of strict?modelFiles(spec):spec.requiredFiles) {
    const filename=path.join(directory,file);
    const stat=await fs.lstat(filename).catch(()=>null);
    if(!stat?.isFile() || stat.size<=0 || stat.size!==marker.files[file])
      return {installed:false,marker:null};
    if(strict && (!/^[a-f\d]{64}$/.test(marker.fileHashes[file]??'') ||
      await fileHash(filename).catch(()=>null)!==marker.fileHashes[file]))return {installed:false,marker:null};
  }
  return {installed: true, marker};
}

function parseTarListing(output, spec) {
  const entries = String(output).trim().split('\n').filter(Boolean);
  if (entries.length > 20000) throw error('安装包文件数量异常，已拒绝解压。', 'TTS_ARCHIVE');
  let total = 0;
  for (const line of entries) {
    const match = /^([-dlh])[rwxStTs-]{9}\s+\S+\s+(\d+)\s+\S+\s+\S+\s+(.+)$/.exec(line.trim());
    if (!match) throw error('安装包目录格式无法识别，已拒绝解压。', 'TTS_ARCHIVE');
    const mode = match[1];
    if (!['-', 'd'].includes(mode)) throw error('安装包包含链接或特殊文件，已拒绝解压。', 'TTS_ARCHIVE');
    const size = Number(match[2]);
    const name = match[3];
    if (!Number.isSafeInteger(size) || size < 0) throw error('安装包目录大小无效。', 'TTS_ARCHIVE');
    const normalized = name.replace(/^\.\/+/, '');
    if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..'))
      throw error('安装包包含不安全路径，已拒绝解压。', 'TTS_ARCHIVE');
    if (normalized.split('/')[0] !== spec.id)
      throw error('安装包目录与模型不一致，已拒绝解压。', 'TTS_ARCHIVE');
    total += size;
  }
  if (total > spec.extractedBytes * 1.1 + 10_000_000)
    throw error('安装包解压后超过预期大小，已拒绝解压。', 'TTS_ARCHIVE');
  return entries.length;
}

async function assertSpace(directory, bytes, statfsImpl) {
  try {
    await fs.mkdir(directory, {recursive: true, mode: 0o700});
    const stat = await (statfsImpl || fs.statfs)(directory);
    const free = Number(stat.bavail) * Number(stat.bsize);
    if (Number.isFinite(free) && free < bytes)
      throw error(`磁盘空间不足：需要约 ${Math.ceil(bytes / 1e6)} MB，当前可用 ${Math.floor(free / 1e6)} MB。`, 'TTS_NO_SPACE', 507, false);
  } catch (cause) {
    if (cause.code === 'TTS_NO_SPACE') throw cause;
    // statfs is not available on every platform; the install still fails safely on write.
  }
}

export function createClassroomTtsModels(config = {}, options = {}) {
  const catalog = options.catalog || CLASSROOM_TTS_CATALOG;
  const root = path.resolve(options.root || config.classroomTtsDir || localSetting('TTS_MODELS_DIR') ||
    path.join(ROOT, '.runtime', 'tts-models'));
  const settingsFile = path.join(path.resolve(config.dataDir || path.join(ROOT, 'runtime-data')), 'classroom-tts.json');
  const fetchImpl = options.fetchImpl || fetch;
  const statfsImpl = options.statfsImpl;
  const tar = localSetting('TTS_TAR') || (process.platform==='darwin' ? 'gtar' : 'tar');
  const listImpl = options.listImpl || ((archive, signal) => execFileAsync(tar, ['-tvjf', archive], {signal, maxBuffer: 16 * 1024 * 1024}).then(result => result.stdout));
  const extractImpl = options.extractImpl || ((archive, destination, signal) => execFileAsync(tar, ['--strip-components=1', '--no-same-owner', '--no-same-permissions', '-xjf', archive, '-C', destination], {signal, maxBuffer: 8 * 1024 * 1024}).then(() => {}));
  const onChange = options.onChange || (() => {});
  const envDir = options.ignoreExternal ? undefined : localSetting('TTS_MODEL_DIR');
  const verifyCached = async (id,{strict=true}={}) => {
    const spec=catalog.find(item=>item.id===id);
    if(!spec)return null;
    const directory=path.join(root,id);
    const result=await installedAt(directory,spec,'cache',{strict});
    return result.installed?{spec,directory,source:'cache',fileHashesVerified:Boolean(result.marker.fileHashes&&strict)}:null;
  };
  let initialized, selected = null, revision = 0, active = null;
  const failures = new Map();
  const byId = id => catalog.find(model => model.id === id);

  function fallbackOrder() {
    const order = ['kokoro-multi-lang-v1_1', 'kokoro-int8-multi-lang-v1_1', 'sherpa-onnx-vits-zh-ll'];
    return order.map(id => byId(id)).filter(Boolean);
  }

  async function initialize() {
    if (initialized) return initialized;
    initialized = (async () => {
      await fs.mkdir(root, {recursive: true, mode: 0o700}).catch(() => {});
      if(options.persistSelection===false)return;
      const saved = await readJson(settingsFile).catch(() => null);
      selected = byId(saved?.modelId)?.id || null;
      if (!selected) {
        for (const spec of fallbackOrder()) {
          if (await resolveSource(spec)) { selected = spec.id; break; }
        }
      }
      if (selected) await writeJson(settingsFile, {modelId: selected}).catch(() => {});
    })();
    return initialized;
  }

  async function modelLock() {
    try{return await acquireFileLock(path.join(root,'.model-install.lock'));}
    catch(cause){
      if(['EAGAIN','EWOULDBLOCK'].includes(cause.code))throw error('另一处正在安装或清理课堂语音模型，请稍后重试。','TTS_MODEL_BUSY',409);
      throw cause;
    }
  }

  async function recoverCache(spec,target) {
    const backup=path.join(root,'.backup-'+spec.id);
    if(await fs.lstat(backup).catch(cause=>{if(cause.code!=='ENOENT')throw cause;})){
      if(await fs.lstat(target).catch(cause=>{if(cause.code!=='ENOENT')throw cause;}))
        await fs.rm(backup,{recursive:true,force:true});
      else if((await installedAt(backup,spec,'cache')).installed)await fs.rename(backup,target);
      else await fs.rm(backup,{recursive:true,force:true});
    }
    return backup;
  }

  function* modelSources(spec) {
    if (envDir && spec.engine === 'vits') {
      yield {source:'env',directory:path.resolve(envDir)};
    }
    yield {source:'cache',directory:path.join(root,spec.id)};
  }

  async function resolveSource(spec) {
    for(const found of modelSources(spec))
      if((await installedAt(found.directory,spec,found.source)).installed)return found;
    return null;
  }

  async function installedFor(spec) {
    const found = await resolveSource(spec);
    const activeHere = active?.modelId === spec.id;
    return {
      ...spec,
      installed: Boolean(found),
      usable: Boolean(found),
      source: found?.source || null,
      deleteAllowed: found?.source === 'cache',
      phase: activeHere ? active.phase : found ? 'installed' : failures.has(spec.id) ? 'failed' : 'absent',
      completedBytes: activeHere ? active.completedBytes : 0,
      totalBytes: activeHere ? active.totalBytes || spec.archiveBytes : 0,
      error: activeHere ? active.error : failures.get(spec.id) || null,
    };
  }

  async function snapshot() {
    await initialize();
    const models = [];
    for (const spec of catalog) models.push(await installedFor(spec));
    const external = models.find(model=>model.source==='env');
    let activeId = external?.id ?? (selected && models.find(model => model.id === selected)?.usable ? selected : null);
    if (!activeId) {
      for (const spec of fallbackOrder()) {
        if (models.find(model => model.id === spec.id)?.usable) { activeId = spec.id; break; }
      }
    }
    return {
      revision,
      selected,
      activeId,
      external: Boolean(external),
      models,
      job: active ? {modelId: active.modelId, phase: active.phase, completedBytes: active.completedBytes, totalBytes: active.totalBytes, error: active.error} : null,
    };
  }

  function checkRevision(expected) {
    if (expected !== undefined && Number(expected) !== revision)
      throw error('课堂语音设置已在另一处更新，请重新读取。', 'TTS_REVISION', 409, false);
  }

  async function select(modelId, input = {}) {
    await initialize();
    checkRevision(input.expectedRevision);
    const spec = byId(modelId);
    if (!spec) throw error('请选择列表中的课堂语音模型。', 'TTS_UNKNOWN', 422, false);
    if (envDir && (await snapshot()).external) throw error('当前由环境变量指定课堂语音模型，不能在界面切换。', 'TTS_EXTERNAL', 409, false);
    if (selected !== spec.id) {
      selected = spec.id;
      revision++;
      await writeJson(settingsFile, {modelId: selected});
      onChange();
    }
    return snapshot();
  }

  async function fetchFile(url, destination, spec, controller) {
    const response = await fetchImpl(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {'user-agent': 'Mentory classroom TTS installer'},
    });
    if (!response.ok) throw error(`下载地址暂时不可用（HTTP ${response.status}）。`, 'TTS_HTTP', 502);
    const final = new URL(response.url || url);
    if (!ALLOWED_HOSTS.has(final.hostname)) throw error('下载地址不是受信任的模型源。', 'TTS_HTTP', 502, false);
    const total = Number(response.headers.get('content-length')) || spec.archiveBytes;
    if (!response.body) throw error('下载源没有返回文件内容。', 'TTS_NETWORK');
    const handle = await fs.open(destination, 'w', 0o600);
    const hash = createHash('sha256');
    let completed = 0;
    let idle;
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => controller.abort(error('下载超过 30 秒没有收到数据。', 'TTS_NETWORK')), 30_000);
      idle.unref?.();
    };
    const iterator = response.body[Symbol.asyncIterator]();
    const aborted = new Promise((_, reject) => {
      const stop = () => reject(controller.signal.reason || error('下载已取消。', 'TTS_CANCELLED', 409, false));
      if (controller.signal.aborted) stop();
      else controller.signal.addEventListener('abort', stop, {once: true});
    });
    try {
      arm();
      while (true) {
        const next = await Promise.race([iterator.next(), aborted]);
        if (next.done) break;
        controller.signal.throwIfAborted();
        arm();
        const chunk = next.value;
        completed += chunk.length;
        if (completed > spec.archiveBytes + 1_000_000)
          throw error('下载文件超过预期大小。', 'TTS_ARCHIVE');
        hash.update(chunk);
        await handle.writeFile(chunk);
        if (active) active.completedBytes = completed;
        onChange({progress: true});
      }
    } finally {
      clearTimeout(idle);
      await handle.close();
      Promise.resolve(iterator.return?.()).catch(() => {});
    }
    if (completed !== spec.archiveBytes)
      throw error(`安装包大小不对：收到 ${completed} 字节，预期 ${spec.archiveBytes} 字节。`, 'TTS_ARCHIVE');
    const digest = hash.digest('hex');
    if (digest !== spec.archiveSha256)
      throw error('安装包校验失败，文件不完整或已损坏。', 'TTS_ARCHIVE');
    return {size: completed};
  }

  async function install(spec, job) {
    const temp = path.join(root, `.tmp-${spec.id}-${randomUUID()}`);
    const archive = path.join(temp, 'model.tar.bz2');
    const extractDir = path.join(temp, 'extract');
    const target = path.join(root, spec.id);
    let lock;
    try {
      await initialize();
      lock=await modelLock();
      const backup=await recoverCache(spec,target);
      const prefix='.tmp-'+spec.id+'-';
      for(const name of await fs.readdir(root)){
        if(name.startsWith(prefix))await fs.rm(path.join(root,name),{recursive:true,force:true});
      }
      job.controller.signal.throwIfAborted();
      if(!options.listImpl || !options.extractImpl){
        const signal=job.controller.signal;
        const version=await execFileAsync(tar,['--version'],{signal,timeout:5000}).then(result=>result.stdout,()=>null);
        signal.throwIfAborted();
        if(!version?.includes('GNU tar'))throw error('下载课堂语音模型需要 GNU tar。可使用 MENTORY_TTS_TAR 指定程序，或直接连接已解压的模型目录。','TTS_TAR_UNAVAILABLE',503);
      }
      await fs.mkdir(temp, {recursive: true, mode: 0o700});
      await assertSpace(root, spec.archiveBytes + spec.extractedBytes + Math.ceil(spec.extractedBytes * 0.1), statfsImpl);
      job.phase = 'downloading'; job.totalBytes = spec.archiveBytes; revision++; onChange();
      await fetchFile(spec.url, archive, spec, job.controller);
      job.phase = 'verifying'; revision++; onChange();
      const listing = await listImpl(archive, job.controller.signal);
      parseTarListing(listing, spec);
      job.phase = 'extracting'; revision++; onChange();
      await fs.mkdir(extractDir, {recursive: true, mode: 0o700});
      await extractImpl(archive, extractDir, job.controller.signal);
      for (const file of modelFiles(spec)) {
        const stat = await fs.lstat(path.join(extractDir, file)).catch(() => null);
        if (!stat?.isFile()) throw error(`安装包缺少 ${file}，请重新下载。`, 'TTS_FILES');
        if (file === spec.modelFile && stat.size < 1_000_000)
          throw error('模型文件不完整，请重新下载。', 'TTS_FILES');
      }
      const files = {}, fileHashes={};
      for (const file of modelFiles(spec)) {
        const stat = await fs.stat(path.join(extractDir, file));
        files[file] = stat.size;
        fileHashes[file]=await fileHash(path.join(extractDir,file));
      }
      await writeJson(path.join(extractDir, '.installed.json'), {
        id: spec.id, archiveSha256: spec.archiveSha256, installedAt: new Date().toISOString(), files, fileHashes,
      });
      await job.validate?.({spec,directory:extractDir,source:'cache'});
      job.controller.signal.throwIfAborted();
      job.phase = 'installing'; revision++; onChange();
      let had = false;
      try {
        await fs.rename(target, backup);
        had = true;
      } catch (cause) {
        if (cause.code !== 'ENOENT') throw cause;
      }
      try {
        await fs.rename(extractDir, target);
      } catch (cause) {
        if (had) await fs.rename(backup, target).catch(() => {});
        throw cause;
      }
      if (had) await fs.rm(backup, {recursive: true, force: true});
      job.phase = 'installed'; failures.delete(spec.id); revision++; onChange();
    } catch (cause) {
      if (job.cancelled || cause?.name === 'AbortError' || cause?.code === 'ABORT_ERR') {
        job.phase = 'cancelled';
        failures.delete(spec.id);
      } else {
        job.phase = 'failed';
        job.error = {code: cause.code || 'TTS_FAILED', message: clean(cause.message), retryable: cause.retryable !== false};
        failures.set(spec.id, job.error);
      }
      revision++;
    } finally {
      await fs.rm(temp, {recursive: true, force: true}).catch(() => {});
      await lock?.close();
      active = null;
      onChange();
    }
  }

  async function startPreparation(modelId,input,{validate}={}) {
    await initialize();
    checkRevision(input.expectedRevision);
    const spec = byId(modelId);
    if (!spec) throw error('请选择列表中的课堂语音模型。', 'TTS_UNKNOWN', 422, false);
    if (envDir && (await snapshot()).external) throw error('当前由环境变量指定课堂语音模型，不能在界面安装。', 'TTS_EXTERNAL', 409, false);
    const installed=!validate&&(await installedFor(spec)).installed;
    if (active) {
      if (active.modelId === modelId&&!validate) return active;
      throw error(`「${byId(active.modelId)?.name || '另一个模型'}」正在下载，完成或取消后再试。`, 'TTS_MODEL_BUSY', 409, false);
    }
    if (installed) return null;
    failures.delete(modelId);
    const job = {
      modelId, phase: 'downloading', completedBytes: 0, totalBytes: spec.archiveBytes,
      error: null, controller: new AbortController(), cancelled: false, validate,
    };
    active = job; revision++; onChange();
    job.promise = install(spec, job).catch(cause => {
      job.phase = 'failed';
      job.error = {code: cause.code || 'TTS_FAILED', message: clean(cause.message), retryable: true};
      revision++; onChange();
    });
    return job;
  }

  async function prepare(modelId,input={}) {
    await startPreparation(modelId,input);
    return snapshot();
  }

  async function installCached(modelId,{validate,signal}) {
    signal.throwIfAborted();
    const job=await startPreparation(modelId,{}, {validate});
    const abort=()=>job.controller.abort(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    if(signal.aborted)abort();
    try{await job.promise;}
    finally{signal.removeEventListener('abort',abort);}
    signal.throwIfAborted();
    if(job.error)throw error(job.error.message,job.error.code);
    const ready=await verifyCached(modelId);
    if(job.phase!=='installed'||!ready)throw error('默认课堂语音模型安装后校验失败。','TTS_FILES');
    return ready;
  }

  async function cancel(modelId, input = {}) {
    await initialize();
    if (!active || (modelId && active.modelId !== modelId)) return snapshot();
    active.cancelled = true;
    active.phase = 'cancelling';
    revision++; onChange();
    active.controller.abort(error('用户取消下载。', 'TTS_CANCELLED', 409, false));
    return snapshot();
  }

  async function remove(modelId, input = {}) {
    await initialize();
    checkRevision(input.expectedRevision);
    if (active?.modelId === modelId) throw error('这个模型正在安装，不能删除。', 'TTS_DELETE_BUSY', 409, false);
    if (input.isBusy?.()) throw error('视频课堂正在生成，完成后再删除模型。', 'TTS_DELETE_BUSY', 409, false);
    const spec = byId(modelId);
    if (!spec) throw error('找不到这个课堂语音模型。', 'TTS_UNKNOWN', 404, false);
    const lock=await modelLock();
    try{
      await recoverCache(spec,path.join(root,spec.id));
      const found = await resolveSource(spec);
      if (!found) return snapshot();
      if (found.source !== 'cache') throw error('这个模型不在应用缓存中，不能在界面删除。', 'TTS_EXTERNAL', 409, false);
      const trash = `${found.directory}.trash-${randomUUID()}`;
      await fs.rename(found.directory, trash);
      await fs.rm(trash, {recursive: true, force: true});
      failures.delete(modelId);
      if (selected === modelId) {
        selected = null;
        const fallback = [];
        for (const item of fallbackOrder()) if (await resolveSource(item)) fallback.push(item.id);
        selected = fallback[0] || null;
        await writeJson(settingsFile, selected ? {modelId: selected} : {});
      }
      revision++; onChange();
      return snapshot();
    }finally{await lock.close();}
  }

  async function pinKokoro() {
    const candidates=fallbackOrder().filter(spec=>spec.engine==='kokoro');
    for(const spec of candidates){
      const found=await resolveSource(spec);
      if(found)return {spec,directory:found.directory,source:found.source};
    }
    throw error('还没有可用的 Kokoro 语音。', 'CLASSROOM_TTS_UNAVAILABLE', 409, false);
  }

  async function pinModel(id,version) {
    const spec=byId(id);
    if(!spec)return null;
    if(version===undefined){
      const found=await resolveSource(spec);
      return found?{spec,...found}:null;
    }
    for(const found of modelSources(spec)){
      if(!(await installedAt(found.directory,spec,found.source)).installed)continue;
      const model=await versionClassroomTts({spec,...found}).catch(()=>null);
      if(model?.version===version)return model;
    }
    return null;
  }

  async function leaseModel(id,version){
    const initial=await pinModel(id,version);
    if(!initial)return null;
    // Only cache files can be replaced by the app. External paths are checked
    // by fingerprint at load and at commit, never written by this manager.
    if(initial.source!=='cache')return {model:initial,release:async()=>{}};
    const lock=await modelLock();
    try{
      const model=await pinModel(id,version);
      if(model)return {model,release:()=>lock.close()};
      await lock.close();
      return null;
    }catch(cause){await lock.close();throw cause;}
  }

  async function pin() {
    const {activeId}=await snapshot();
    const model=await pinModel(activeId);
    if (!model) throw error('还没有可用的课堂语音。请打开 设置 → 课堂语音 安装模型后再生成。', 'CLASSROOM_TTS_UNAVAILABLE', 409, false);
    return model;
  }

  async function close() {
    if (active) {
      active.cancelled = true;
      active.controller.abort(error('服务正在关闭。', 'TTS_CANCELLED', 409, false));
      await active.promise?.catch(() => {});
    }
  }

  return {catalog, root, settingsFile, initialize, snapshot, select, prepare, cancel, remove, pin,pinModel,leaseModel,pinKokoro, close, verifyCached, installCached,
    get activeModelId() { return active?.modelId || null; }};
}
