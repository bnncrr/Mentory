import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { atomicWrite } from './store.mjs';
import { modelRegistrations, nativeImageSupport } from './model-selection.mjs';
import {appIdentity, localSetting} from './config.mjs';
import {environmentKey, matchedProvider, providerResponse, probe} from './model-providers.mjs';

const protocols = new Set(['deepseek', 'openai-completions', 'openai-responses', 'anthropic-messages']);
// Reading settings must not reconfigure a running lesson. Stage the
// tested list until Save, scoped to this app instance, endpoint and credential.
const pendingLists = new WeakMap();
const externalCredentialFingerprints = new WeakMap();
const credentialScopes = new WeakMap();
const discoveryScope = (input, config, profile, key) => createHash('sha256').update(JSON.stringify([
  input.id ?? config.id, input.draftId, profile.protocol, profile.baseUrl, profile.environmentKey, key,
])).digest('hex');
const invalid = message => Object.assign(new Error(message), { status: 400 });
const isLocal = url => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
const secretPath = (config, ref) => {
  if (!/^[a-f\d-]{36}$/.test(ref)) throw invalid('连接凭据记录无效，请重新粘贴 API Key。');
  return path.join(config.dataDir, '.model-keys', ref + '.key');
};
function endpoint(value, protocol) {
  let url;
  try { url = new URL(value); } catch { throw invalid('请填写完整的 API 根地址。'); }
  if (url.username || url.password || /[?#]/.test(url.href) || /\/(?:sk\x2d|key=|token=)/i.test(url.pathname) ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && isLocal(url))) {
    throw invalid('请使用 HTTPS 根地址，本机服务也可用 HTTP。地址中不能包含密钥、查询或片段。');
  }
  const base = url.href.replace(/\/+$/, '');
  return protocol === 'anthropic-messages' ? base.replace(/\/v1$/, '') : base;
}
export function restoreConnections(config, saved = {}) {
  config.keyFile = saved.credentialFile || config.keyFile;
  const model = saved.model || config.model;
  config.profiles = saved.modelConnections?.length ? saved.modelConnections : [{
    id: 'default', protocol: 'deepseek', model, baseUrl: saved.baseUrl || config.baseUrl,
    supportsImages: nativeImageSupport(model, saved.baseUrl || config.baseUrl) === true, externalCredential: true,
  }];
  Object.assign(config, config.profiles.find(p => p.id === saved.activeConnectionId) || config.profiles[0]);
  config.savedConnections = new Set(config.profiles.filter(profile =>
    profile.id === saved.activeConnectionId || (!profile.externalCredential && saved.modelConnections?.length)
  ).map(profile => profile.id));
  config.pendingConnectionConsent = saved.pendingConnectionConsent;
  config.pendingConnectionReason = saved.pendingConnectionReason;
  // An external key file or environment credential may change at restart.
  config.externalInferenceEpoch = randomUUID();
}
export function runtimeProvider(config) {
  return !config.protocol || config.protocol === 'deepseek' ? 'deepseek-official' : 'mindalong-' + (config.id || 'custom');
}
export async function readExternalConnectionKey(keyFile) {
  const configuredKey = localSetting('API_KEY')?.trim();
  if (configuredKey) return configuredKey;
  if (!keyFile) return '';
  const contents = await fs.readFile(keyFile, 'utf8').catch(() => '');
  return contents.match(/sk\x2d[A-Za-z0-9_-]+/)?.[0] || contents.trim();
}
export function observeExternalConnectionKey(config, key, legacy = true) {
  const fingerprint = createHash('sha256').update(key ?? '').digest('hex');
  const previous = externalCredentialFingerprints.get(config);
  if (previous && previous !== fingerprint) config.externalInferenceEpoch = randomUUID();
  externalCredentialFingerprints.set(config, fingerprint);
  if (legacy) config.externalConfigured = !!key;
}
export async function readConnectionKey(config) {
  if (config.environmentKey) return environmentKey(config);
  let key;
  if (config.secretRef) {
    key = (await fs.readFile(secretPath(config, config.secretRef), 'utf8').catch(() => '')).trim();
    if (!key) throw invalid('已保存的密钥文件缺失或为空，请重新粘贴 API Key。');
  } else if (config.externalCredential || !config.protocol) {
    key = await readExternalConnectionKey(config.keyFile);
  }
  if (key) return key;
  if (config.baseUrl && isLocal(config.baseUrl)) return '';
  throw invalid('请为这个连接粘贴 API Key。');
}
export function activeConnectionKey(config) {
  return credentialScopes.get(config)?.key;
}
async function credentialScope(config, profile, key) {
  if (config.mock || key === undefined) return;
  let seed = credentialScopes.get(config)?.seed;
  if (!seed) {
    const directory = path.join(config.dataDir, '.model-keys');
    const filename = path.join(directory, 'classroom-scope');
    try { seed = await fs.readFile(filename); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      seed = randomBytes(32);
      await fs.mkdir(directory, {mode:0o700, recursive:true});
      await atomicWrite(filename, seed);
    }
    if (seed.length !== 32) throw Error('无法核对本机课堂连接记录，请恢复学习空间中的连接范围文件。');
  }
  const credentialIdentity = createHmac('sha256', seed).update(key).digest('hex');
  const connectionId = connectionIdentity(profile);
  const id = createHash('sha256').update(JSON.stringify([connectionId,credentialIdentity])).digest('hex');
  const destination = {connectionId,id};
  return {seed,key,credentialIdentity,destination};
}
const needsConsent = (config,store) => !config.mock && (store.hasModelRun() ||
  (config.configured || config.savedConnections.size) && store.hasClassroomHistory());

export async function initializeClassroomConnection(config,store,saved,key) {
  const scope = await credentialScope(config,config,key);
  if (!scope) return;
  const changed = Boolean(saved.classroomDestination && saved.classroomDestination.id !== scope.destination.id);
  if (changed && needsConsent(config,store)) {
    config.pendingConnectionConsent = randomUUID();
    config.pendingConnectionReason = saved.classroomDestination.connectionId === scope.destination.connectionId ? 'credential' : null;
  }
  if (scope.destination.id !== saved.classroomDestination?.id) {
    await store.updateConfig({classroomDestination:scope.destination, pendingConnectionConsent:config.pendingConnectionConsent,
      pendingConnectionReason:config.pendingConnectionReason});
  }
  credentialScopes.set(config,scope);
}

export const runCredentialIdentity = config => credentialScopes.get(config)?.credentialIdentity;
export function classroomModelRevision(config) {
  const revision = connectionModelRevision(config);
  const credential = runCredentialIdentity(config);
  return credential ? createHash('sha256').update(JSON.stringify([revision,credential])).digest('hex') : revision;
}
export function connectionDraft(config, input, { requireModel = true } = {}) {
  const id = input.id ?? config.id;
  const previous = id === 'new' ? undefined : config.profiles.find(p => p.id === id);
  if (!previous && id !== 'new') throw invalid('这个模型连接已不存在，请重新打开设置。');
  if (previous && input.profileRevision != null && input.profileRevision !== connectionModelRevision(previous)) {
    throw Object.assign(new Error('这个连接已在另一处修改，请重新打开设置。'), { status: 409 });
  }
  const protocol = input.protocol ?? previous?.protocol;
  if (!protocols.has(protocol)) throw invalid('请先选择模型服务使用的协议。');
  const baseUrl = endpoint(input.baseURL ?? input.baseUrl ?? previous?.baseUrl, protocol);
  const model = String(input.model ?? previous?.model ?? '').trim();
  if ((requireModel && !model) || model.length > 240 || /[\s\u0000-\u001f\u007f]/u.test(model)) {
    throw invalid('请填写服务提供的模型 ID，确保没有空格。');
  }
  const match = previous && previous.protocol === protocol && endpoint(previous.baseUrl, protocol) === baseUrl;
  const knownImages = nativeImageSupport(model, baseUrl, protocol);
  const supportsImages = knownImages ?? (input.supportsImages ?? (match && previous.model === model && previous.supportsImages)) === true;
  const profile = { id: previous?.id || randomUUID(), protocol, baseUrl, model, supportsImages };
  const displayName=String(input.displayName ?? previous?.displayName ?? '').trim();
  if (displayName) profile.displayName=displayName;
  profile.presetId=input.presetId ?? previous?.presetId;
  if (!matchedProvider(profile)) profile.presetId='custom';
  if (match && previous.secretRef) profile.secretRef = previous.secretRef;
  if (match && previous.externalCredential) profile.externalCredential = true;
  const apiKey = String(input.apiKey ?? '').trim();
  const source=input.environmentKey ?? (match && !apiKey ? previous?.environmentKey : undefined);
  if (source) {
    if (apiKey) throw invalid('请选择一种凭据来源。');
    profile.environmentKey=source;
    environmentKey(profile);
    delete profile.secretRef;
    delete profile.externalCredential;
  }
  if (apiKey && (!/^[!-~]+$/.test(apiKey) || apiKey.length > 8192)) throw invalid('API Key 包含无效字符，请重新粘贴。');
  return { profile, previous, apiKey };
}
export function pendingConnectionNotice(config) {
  if (config.pendingConnectionConsent) {
    return {id:config.pendingConnectionConsent, baseUrl:config.baseUrl, protocol:config.protocol,
      ...(config.pendingConnectionReason ? {reason:config.pendingConnectionReason} : {})};
  }
}
function inferenceTargetRevision(config, profile, registration) {
  const credential = profile.externalCredential || profile.environmentKey ? config.externalInferenceEpoch : profile.secretRef;
  return createHash('sha256').update(JSON.stringify([
    'inference', connectionIdentity(profile), profile.model, credential, registration,
  ])).digest('hex');
}
export function inferenceRevision(config, model = config.model, profile = config) {
  const registration = modelRegistrations({ ...profile, maxTokens:config.maxTokens }).find(entry => entry.id === model);
  if (registration) return inferenceTargetRevision(config, profile, registration);
}
export function connectionView(config, store, details=false) {
  const view = profile => {
    const { id, protocol, model, baseUrl, supportsImages, secretRef, externalCredential } = profile;
    return { id, protocol, model, baseUrl, supportsImages, modelRevision: connectionModelRevision(profile),
      displayName:profile.displayName, presetId:profile.presetId, environmentKey:profile.environmentKey,
      ...(details && {modelIds:profile.discoveredModels?.map(entry=>entry.id??entry), enabledModels:profile.enabledModels}),
      saved:config.savedConnections.has(id), modelListRead:!!profile.discoveredModels?.length,
      inferenceStatus:store.latestConnectionInference(inferenceRevision(config, model, profile), model) ?? 'unverified',
      hasCredential: !!secretRef && (id !== config.id || config.configured) || !!externalCredential && config.externalConfigured ||
        !!profile.environmentKey && !!process.env[profile.environmentKey]?.trim() };
  };
  return { ...view(config), connections: config.profiles.map(view), configured: config.configured, mock: config.mock,
    mode: config.mock ? 'mock' : 'live', version: appIdentity.version,
    pendingConnectionConsent:pendingConnectionNotice(config) };
}
export function connectionIdentity(profile) {
  return createHash('sha256').update(JSON.stringify([profile.id, profile.protocol, profile.baseUrl.replace(/\/+$/, '')])).digest('hex');
}
export function connectionModelRevision(config) {
  return createHash('sha256').update(JSON.stringify([config.id, config.protocol, config.baseUrl, config.model,
    config.supportsImages, config.secretRef, config.discoveredModels,
    ...(config.environmentKey || config.enabledModels || config.displayName ? [config.environmentKey,config.enabledModels,config.displayName] : [])])).digest('hex');
}
const writes = new WeakMap();
export function saveConnection(config, store, input) {
  const write=(writes.get(config)??Promise.resolve()).then(()=>commitConnection(config,store,input));
  writes.set(config,write.catch(()=>{}));
  return write;
}
async function commitConnection(config, store, input) {
  const standby=input.activate===false;
  const { profile, previous, apiKey } = connectionDraft(config, input);
  if (standby && profile.id===config.id) throw invalid('当前连接只能保存并应用，或另存为新连接。');
  const keyConfig = { ...profile, dataDir: config.dataDir, keyFile: config.keyFile };
  const key = apiKey || await readConnectionKey(keyConfig);
  const replacingKey = apiKey && (!profile.secretRef || apiKey !== await readConnectionKey(keyConfig).catch(() => undefined));
  const scope = discoveryScope(input,config,profile,key);
  const staged = pendingLists.get(config)?.get(scope);
  const sameService=!replacingKey && previous?.environmentKey===profile.environmentKey &&
    previous?.baseUrl === profile.baseUrl && previous.protocol === profile.protocol;
  if (staged) profile.discoveredModels = staged;
  else if (sameService && !previous.externalCredential && previous.discoveredModels) {
    profile.discoveredModels = previous.discoveredModels;
  }
  const enabled=input.enabledModels ?? (sameService && previous.enabledModels);
  if (Array.isArray(enabled)) {
    const choices=new Set(enabled);
    const catalog=profile.discoveredModels ?? (sameService ? previous.enabledModels : undefined)
      ?? matchedProvider(profile)?.suggestedModels ?? [];
    profile.enabledModels=[...new Set([profile.model,...catalog.map(m=>m.id??m).filter(id=>choices.has(id))])];
  }
  const scopeBefore = credentialScopes.get(config);
  const classroomScope = standby ? scopeBefore : await credentialScope(config,profile,key);
  const changedEndpoint = connectionIdentity(config) !== connectionIdentity(profile);
  const changedDestination = !standby && (changedEndpoint || scopeBefore?.credentialIdentity !== classroomScope?.credentialIdentity);
  const pendingConnectionConsent = changedDestination
    ? (needsConsent(config,store) ? randomUUID() : null)
    : config.pendingConnectionConsent;
  const pendingConnectionReason = changedDestination
    ? (pendingConnectionConsent && !changedEndpoint ? 'credential' : null)
    : config.pendingConnectionReason;
  if (replacingKey) {
    profile.secretRef = randomUUID();
    delete profile.externalCredential;
    await fs.mkdir(path.join(config.dataDir, '.model-keys'), {mode: 0o700, recursive: true});
    await fs.chmod(path.join(config.dataDir, '.model-keys'),0o700);
    await atomicWrite(secretPath(config, profile.secretRef), apiKey);
  }
  const profiles = previous ? config.profiles.map(p => p.id === previous.id ? profile : p) : [...config.profiles, profile];
  try {
    // An external credential can change in an environment variable or external key
    // file between launches. Its tested permissions are valid only this session.
    const persisted = profiles.map(candidate => {
      if ((!candidate.externalCredential && !candidate.environmentKey) || !candidate.discoveredModels) return candidate;
      const {discoveredModels, ...publicFields} = candidate;
      return publicFields;
    });
    await store.updateConfig(standby ? {modelConnections:persisted} : {modelConnections: persisted, activeConnectionId: profile.id, model: profile.model,
      baseUrl: profile.baseUrl, classroomDestination:classroomScope?.destination, pendingConnectionConsent, pendingConnectionReason});
  } catch (error) {
    if (replacingKey) await fs.unlink(secretPath(config, profile.secretRef)).catch(() => {});
    throw error;
  }
  pendingLists.get(config)?.delete(scope);
  config.profiles=profiles;
  if (!standby) {
    for (const field of ['externalCredential','environmentKey','secretRef','discoveredModels','enabledModels','displayName']) delete config[field];
    Object.assign(config, profile, {configured: true, pendingConnectionConsent, pendingConnectionReason});
    if (classroomScope) credentialScopes.set(config,classroomScope);
    if (profile.externalCredential || profile.environmentKey) observeExternalConnectionKey(config, key, !profile.environmentKey);
  }
  config.savedConnections.add(profile.id);
  if (previous?.secretRef && !profiles.some(p=>p.secretRef===previous.secretRef)) await fs.unlink(secretPath(config, previous.secretRef)).catch(() => {});
  return {...connectionView(config, store,true),savedId:profile.id};
}

// Anthropic Messages can return the specific adaptive effort levels as part
// of /models. An OpenAI-style id alone does not declare any reasoning dial.
function discoveredModel(row, anthropic) {
  const id = row?.id;
  if (typeof id !== 'string' || !id || id.length > 240 || /[\s\u0000-\u001f\u007f]/u.test(id)) return;
  if (!anthropic) return id;
  if (row.lifecycle === 'retired') return;
  const caps = row.capabilities;
  if (!caps) return id;
  const entry = { id };
  if (typeof caps.image_input?.supported === 'boolean') entry.supportsImages = caps.image_input.supported;
  if (caps.thinking?.supported === false || caps.effort?.supported === false) entry.efforts = [];
  else if (caps.thinking?.types?.adaptive?.supported === true && caps.effort?.supported === true) {
    entry.adaptiveThinking = true;
    entry.efforts = ['low', 'medium', 'high', 'xhigh', 'max'].filter(level => caps.effort[level]?.supported === true);
  }
  return entry;
}

export async function discoverModels(config,input,cancel) {
  const testing = input.mode==='probe';
  const { profile, apiKey } = connectionDraft(config,input,{requireModel:testing});
  const key = apiKey || await readConnectionKey({...profile,dataDir:config.dataDir,keyFile:config.keyFile});
  const timeout=AbortSignal.timeout(testing?30000:15000);
  const signal=cancel?AbortSignal.any([timeout,cancel]):timeout;
  if (testing) return probe(profile,key,signal);
  const anthropic = profile.protocol==='anthropic-messages';
  const headers = anthropic ? {'anthropic-version':'2023-06-01', ...(key && {'x-api-key':key})}
    : key ? {Authorization:'Bearer '+key} : {};
  const read = url => providerResponse(url,{headers,signal},response=>response.json());
  const entries=new Map();
  const add = row => {
    const model=discoveredModel(row,anthropic);
    if(model && (!key || !row.id.includes(key)))entries.set(row.id,model);
  };
  if (matchedProvider(profile)?.id==='ollama') {
    const tags=await read(new URL('/api/tags',profile.baseUrl)).catch(()=>null);
    if (Array.isArray(tags?.models)) for(const entry of tags.models)add({id:entry.name??entry.model});
  }
  if (!entries.size) {
    const url=new URL(profile.baseUrl+(anthropic?'/v1/models?limit=1000':'/models'));
    const cursors=new Set();
    while (true) {
      const result=await read(url);
      const candidates=Array.isArray(result?.data)?result.data:
        Array.isArray(result?.models)?result.models.map(row=>({id:row?.name??row?.model??row?.id})):
        Object.keys(result?.models??{}).map(id=>({id}));
      for(const row of candidates)add(row);
      if (!anthropic || !result.has_more)break;
      if (!result.last_id || cursors.has(result.last_id))throw invalid('列表分页异常，请重试或手填模型 ID。');
      cursors.add(result.last_id);
      url.searchParams.set('after_id',result.last_id);
    }
  }
  const models=[...entries.keys()].sort();
  if(!models.length)throw invalid('服务未返回模型 ID，可以手动填写。');
  if(!pendingLists.has(config))pendingLists.set(config,new Map());
  const lists=pendingLists.get(config);
  const scope=discoveryScope(input,config,profile,key);
  lists.delete(scope);
  lists.set(scope,models.map(id=>entries.get(id)));
  if(lists.size>32)lists.delete(lists.keys().next().value);
  return {ok:true,models,message:'已读取 '+models.length+' 个模型。列表不代表推理权限。'};
}
