import { createRequire, findPackageJSON } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(new URL('../.runtime/package.json', import.meta.url));
const baseRequire = createRequire(require.resolve('@deepseek-ai/dsh-base/package.json'));
const piPackage = findPackageJSON('@earendil-works/pi-ai', pathToFileURL(baseRequire.resolve('@deepseek-ai/dsh-llm-pi-ai')));
const piModels = name => import(new URL('./dist/providers/' + name + '.models.js', pathToFileURL(piPackage)));
const [{ OPENAI_MODELS }, { ANTHROPIC_MODELS }] = await Promise.all([piModels('openai'), piModels('anthropic')]);
const { DeepSeekAdapter, resolveAdapterOptions } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm-deepseek')).href);
const native = resolveAdapterOptions({});
const adapter = new DeepSeekAdapter({ options: () => native });
const deepseekModels = new Map(await Promise.all(native.models.map(async entry =>
  [entry.id, { entry, info: await adapter.resolveModel('deepseek-official', entry.id) }])));

const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const levelName = id => id[0].toUpperCase() + id.slice(1);
const invalid = message => Object.assign(new Error(message), { status: 400 });
const deepseekRoot = 'https://api.deepseek.com';
export function officialDeepSeekConnection(protocol = 'deepseek', baseUrl = deepseekRoot) {
  const base = baseUrl.replace(/\/+$/, '');
  if (base === deepseekRoot + '/anthropic') return protocol === 'deepseek' || protocol === 'anthropic-messages';
  return (base === deepseekRoot || base === deepseekRoot + '/v1') &&
    ['deepseek','openai-completions','openai-responses'].includes(protocol);
}
const flashAliases = new Set(['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']);
function nativeModelFor(id, official) {
  return deepseekModels.get(official && flashAliases.has(id) ? 'deepseek-flash' : id);
}
export function nativeImageSupport(id, baseUrl, protocol = 'deepseek') {
  const official = officialDeepSeekConnection(protocol, baseUrl);
  if (protocol !== 'deepseek' && !official) return undefined;
  return nativeModelFor(id, official)?.info.inputModalities.includes('image');
}

// pi-ai keys its built-in catalog by provider. Our isolated connection ids use the
// same metadata only for an exact protocol, endpoint and model match.
function piInfo(config, id, base) {
  const models = config.protocol === 'anthropic-messages' ? ANTHROPIC_MODELS : OPENAI_MODELS;
  const entry = Object.hasOwn(models, id) ? models[id] : undefined;
  return entry?.baseUrl === base && entry.api === config.protocol ? entry : undefined;
}

function catalogEntries(config) {
  const isNative = !config.protocol || config.protocol === 'deepseek';
  const base = (config.baseUrl ?? config.baseURL ?? 'https://api.deepseek.com').replace(/\/+$/, '');
  const official = officialDeepSeekConnection(config.protocol, base);
  const primary = config.model || (isNative ? 'deepseek-flash' : '');
  const discovered = new Map((config.discoveredModels ?? []).map(entry =>
    typeof entry === 'string' ? [entry, {}] : [entry.id, entry]));
  const known = official && !discovered.size ? [...deepseekModels.keys()] : [];
  // The official Flash aliases are still accepted by existing saved profiles.
  // Keep a single Flash row when the provider's discovery returns its old ids.
  const candidates = [...known, ...discovered.keys(), ...(config.enabledModels ?? [])].map(id => official && flashAliases.has(id) ? 'deepseek-flash' : id);
  const ids = new Set([primary, ...candidates.filter(id => !(official && flashAliases.has(primary) && id === 'deepseek-flash'))].filter(Boolean));
  const enabled = config.enabledModels && new Set(config.enabledModels.map(id => official && flashAliases.has(id) ? 'deepseek-flash' : id));
  return [...ids].filter(id => id === primary || !enabled || enabled.has(id)).map(id => {
    const nativeModel = isNative || official ? nativeModelFor(id, official) : undefined;
    const pi = isNative ? undefined : piInfo(config, id, base);
    const listed = discovered.get(id);
    const adaptive = listed?.adaptiveThinking ?? pi?.compat?.forceAdaptiveThinking;
    let efforts = [];
    let reasoningEfforts;
    if (nativeModel) {
      efforts = nativeModel.info.reasoning.efforts.filter(option => option.id !== 'off')
        .map(option => ({ id: option.id, label: option.name }));
      reasoningEfforts = Object.fromEntries(efforts.map(option => [option.id, option.id]));
    } else if (listed?.efforts) {
      efforts = listed.efforts.filter(level => levels.includes(level)).map(level => ({id: level, label: levelName(level)}));
      reasoningEfforts = Object.fromEntries(efforts.map(option => [option.id, option.id]));
    } else if (pi?.reasoning) {
      // Keep the wire spellings in the pinned catalog. pi-ai treats absent base
      // levels as supported, while xhigh/max require an explicit mapping.
      reasoningEfforts = {};
      for (const level of levels) {
        const wire = pi.thinkingLevelMap?.[level];
        if (wire === null || (wire === undefined && (['xhigh', 'max'].includes(level) || (adaptive && level === 'minimal')))) continue;
        reasoningEfforts[level] = wire ?? level;
        efforts.push({ id: level, label: levelName(level) });
      }
    }
    const imageCapability = nativeModel?.info.inputModalities.includes('image') ?? listed?.supportsImages ?? pi?.input.includes('image');
    const imageSetting = id === primary ? config.supportsImages : undefined;
    const supportsImages = imageSetting !== false && (imageCapability ?? imageSetting === true);
    const model = { id, label: nativeModel?.info.name ?? pi?.name ?? id, efforts,
      defaultEffort: efforts.at(-1)?.id ?? null, supportsImages };
    const input = supportsImages ? ['text', 'image'] : ['text'];
    if (isNative) {
      const registration = { ...nativeModel?.entry, id, inputModalities: input };
      // The output budget includes both reasoning and the answer to the student.
      if(config.maxTokens!==undefined)registration.maxTokens=config.maxTokens;
      return { model, registration };
    }
    const registration = { id, input, ...(reasoningEfforts && efforts.length ? { reasoningEfforts } : {}) };
    if (official && nativeModel) {
      registration.contextWindow = nativeModel.info.context.contextWindow;
      registration.maxTokens = config.maxTokens ?? nativeModel.info.defaultMaxTokens;
      if (config.protocol === 'openai-completions') {
        registration.compat = { thinkingFormat:'deepseek', supportsReasoningEffort:true,
          requiresReasoningContentOnAssistantMessages:true, supportsDeveloperRole:false,
          supportsStore:false, maxTokensField:'max_tokens' };
      } else if (config.protocol === 'anthropic-messages') {
        // DeepSeek's Messages API treats adaptive as enabled and accepts output_config.effort.
        registration.compat = { forceAdaptiveThinking:true };
      } else if (config.protocol === 'openai-responses') {
        registration.compat = { supportsDeveloperRole:false };
      }
    } else if (adaptive) registration.compat = { forceAdaptiveThinking: true };
    return { model, registration };
  });
}

export function modelCatalog(config) {
  return catalogEntries(config).map(entry => entry.model);
}

export function modelRegistrations(config) {
  return catalogEntries(config).map(entry => entry.registration);
}

function providerLimits(config){
  const base=(config.baseUrl??config.baseURL??'https://api.deepseek.com').replace(/\/+$/,'');
  const official=officialDeepSeekConnection(config.protocol,base);
  if(official || config.protocol==='deepseek'){
    const info=nativeModelFor(config.model,official)?.info;
    return {contextWindow:info?.context.contextWindow,maxTokens:info?.defaultMaxTokens};
  }
  return piInfo(config,config.model,base);
}

export const providerModelOutput=config=>providerLimits(config)?.maxTokens;
export const providerModelContext=config=>providerLimits(config)?.contextWindow;

export function resolveModelSelection(config, selection = {}, { fallback = false } = {}) {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) throw invalid('模型选择格式无效。');
  const models = modelCatalog(config);
  const defaultModel = models.find(item => item.id === config.model) ?? models[0];
  if (!defaultModel) throw invalid('请先配置模型连接。');
  const model = selection.model === undefined ? defaultModel : models.find(item => item.id === selection.model);
  if (!model && !fallback) throw invalid('这个模型不在当前连接的列表里，请重新选择。');
  if (!model) return { model: defaultModel.id, effort: defaultModel.defaultEffort };
  if (selection.effort === undefined || (model.defaultEffort === null && selection.effort === null)) {
    return { model: model.id, effort: model.defaultEffort };
  }
  if (model.efforts.some(item => item.id === selection.effort)) return { model: model.id, effort: selection.effort };
  if (!fallback) throw invalid('当前模型不支持这个思考强度，请重新选择。');
  return { model: model.id, effort: model.defaultEffort };
}
