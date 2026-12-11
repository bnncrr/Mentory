import {AsyncLocalStorage} from 'node:async_hooks';
import {createRequire} from 'node:module';
import {existsSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {installAnchor, runtimeRequire} from '../package-paths.mjs';
export {runtimeRequire};
import {lstat, mkdir, writeFile} from 'node:fs/promises';
import {readConnectionKey, runtimeProvider} from '../connections.mjs';
import {courseOnlyAgentAccess, defaultAgentAccess} from '../agent-access.mjs';
import {modelRegistrations} from '../model-selection.mjs';
import {openMaicRuntimeRow} from './openmaic.mjs';
import {instructionRootMarker} from './workspace-discovery.mjs';
import {confineCourseCommand,installMaterialProtection} from './course-file-policy.mjs';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const pnpmEntry = join(dirname(runtimeRequire.resolve('pnpm')), 'bin', 'pnpm.mjs');
const anchors = [
  runtimeRequire,
  createRequire(runtimeRequire.resolve('@deepseek-ai/dsh/package.json')),
  createRequire(runtimeRequire.resolve('@deepseek-ai/dsh-base/package.json')),
  createRequire(runtimeRequire.resolve('@deepseek-ai/dsh-sdk-minimal/package.json')),
];

export function resolveUpstream(name) {
  for (const require of anchors) {
    try { return require.resolve(name); } catch {}
  }
  throw new Error('缺少上游运行依赖 ' + name);
}

export const upstreamImport = name => import(pathToFileURL(resolveUpstream(name)).href);

const profileName = 'mentory';
const applicationBundles = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-experimental-voice-input-bundle',
  'ds-bot',
];

export function nativeBaseURL(baseURL) {
  if (!baseURL) return undefined;
  const url = new URL(baseURL);
  if (url.origin === 'https://api.deepseek.com' && ['', '/', '/v1', '/v1/'].includes(url.pathname)) {
    return 'https://api.deepseek.com/anthropic';
  }
  return baseURL.replace(/\/$/,'');
}

async function ensureDirectory(directory) {
  await mkdir(directory, {recursive: true, mode: 0o700});
  if (!(await lstat(directory)).isDirectory()) {
    throw new Error(`Mentory 需要独立的运行目录，请检查 ${directory}。`);
  }
}

async function loadMentoryProfile(boot, home) {
  const dir = boot.resolveProfileDir(profileName, home);
  await ensureDirectory(dirname(dir));
  await ensureDirectory(dir);
  boot.initProfile(dir, applicationBundles);
  const manifest = boot.readProfileManifest('mentory', dir);
  const listed = manifest.dsh?.profile?.bundles ?? [];
  const bundles = [...applicationBundles, ...listed.filter(name => !applicationBundles.includes(name))];
  if (bundles.join('\n') !== listed.join('\n')) boot.writeProfileBundles(dir, manifest, bundles);
  const profile = boot.loadProfileDirectory('mentory', dir, installAnchor);
  const required = profile.skippedBundles.filter(({packageName}) => applicationBundles.includes(packageName));
  if (required.length) {
    throw new Error(required.map(({packageName, reason}) => `${packageName}: ${reason}`).join('\n'));
  }
  boot.reportSkippedBundles('mentory', profile);
  return profile;
}

export function providerRows(config, provider, apiKeyEnv) {
  const limits = {
    streamIdleTimeoutMs: config.streamIdleTimeoutMs ?? 180000,
  };
  const maxTokens = config.maxTokens===undefined?{}:{maxTokens:config.maxTokens};
  const models = modelRegistrations(config);
  const baseURL = config.baseURL ?? config.baseUrl;
  if (provider === 'deepseek-official') {
    return [{id: 'llm-deepseek', config: {apiKeyEnv, ...maxTokens, models, ...limits,
      ...(baseURL ? {baseURL: nativeBaseURL(baseURL)} : {}),
    }}];
  }
  return [{id: 'llm-pi-ai', config: {providers: {[provider]: {
    api: config.protocol, baseURL, apiKeyEnv, ...limits,
    models: models.map(model => ({...maxTokens, ...model})),
  }}}}];
}

export const MENTORY_PERSONA = '你是 Mentory 的长期学习老师。用中文，根据学生的真实尝试与课程材料辅导。';
const presetPlugin = '@deepseek-ai/dsh-agent-preset';
const isInstructionDiscovery = row => row.id === 'agent-instructions' || row.name === '@deepseek-ai/dsh-agent-instructions';

function mapPluginRows(rows, transform) {
  return rows.flatMap(row => {
    const children = Array.isArray(row.config) ? {config:mapPluginRows(row.config, transform)}
      : Array.isArray(row.config?.plugins) ? {config:{...row.config,plugins:mapPluginRows(row.config.plugins, transform)}} : {};
    return transform({...row,...children});
  });
}

function dsBotPresetRows(entries, courseOnly) {
  return entries.filter(row => row.name === presetPlugin && Array.isArray(row.config?.plugins))
    .map(({id,name,config}) => ({id,name,config:{...config,plugins:mapPluginRows(config.plugins,row => {
      if (['@deepseek-ai/dsh-command-goal', '@deepseek-ai/dsh-tool-goal'].includes(row.name)) return [];
      if (isInstructionDiscovery(row)) return {id:'mentory-instructions',name:'cordis:group',group:true,
        isolate:{fs:true,workingDirectory:true},config:[
          {id:'mentory-instruction-filesystem',name:new URL('./workspace-discovery.mjs',import.meta.url).href},
          {...row,disabled:false,config:{...row.config,projectRootMarkers:[instructionRootMarker],
            instructionFileCandidates:['AGENTS.md'],localInstructionFileCandidates:[],maxBytes:65536,maxSourceBytes:131072}},
        ]};
      if (row.name === '@deepseek-ai/dsh-skill-filesystem') return {...row,config:{...row.config,includeDefaultRoots:false,customSkillDirs:[]}};
      if (courseOnly && row.name === '@deepseek-ai/dsh-tool-bash') return {...row,config:{...row.config,enableRunInBackground:false}};
      if (row.id === 'persona' || row.name === '@deepseek-ai/dsh-persona') return {...row,config:{...row.config,prefix:MENTORY_PERSONA}};
      return row;
    })}}));
}

function fallbackSearchRow(boot, profile, entries) {
  const web = entries.find(row => row.id === 'web');
  if (entries.find(row => row.id === 'web-search-auto')?.disabled !== true ||
      web?.config?.searchProvider !== 'auto') return [];
  const fallback = boot.composeEntries(profile.layers.filter(layer => layer.packageName !== 'ds-bot')
    .map(layer => layer.patches)).find(row => row.id === 'web');
  const search = fallback?.config?.searchProvider;
  return search && search !== 'auto' ? [{id: web.id, config: fallback.config}] : [];
}

function officeRows() {
  const root = join(projectRoot, '.runtime/office');
  const manifest = join(root, '.venv/mentory-office.json');
  const rows = [{id: 'skill-office', name: '@deepseek-ai/dsh-skill-office',
    config: {node: process.execPath, cli: join(root, 'cli.mjs')}}];
  if (existsSync(manifest)) {
    rows.push({id: 'workspace-dependencies', name: pathToFileURL(join(root, 'dependencies.mjs')).href,
      config: {manifest, pnpm: pnpmEntry, nodePackages: join(projectRoot, '.runtime/node_modules')}});
  }
  return rows;
}

function profileRows(config, boot, profile, paths, provider, apiKeyEnv) {
  const {home, botHome, workspace} = paths;
  const entries = boot.composeEntries([...profile.layers.map(layer => layer.patches), profile.patches]);
  const agentAccess = config.agentAccess ?? defaultAgentAccess;
  const courseOnly = agentAccess === courseOnlyAgentAccess;
  const presets = Object.fromEntries(['read-only', 'workspace-write', 'danger-full-access']
    .map(sandbox => [sandbox, {sandbox, approval: 'never'}]));
  const botConfig = {
    home: botHome, workspace, updateCheck: false,
    mainName: '班主任', mainRole: '学习班主任', timeZone: 'Asia/Shanghai',
    memory: !config.teacherOnlyMemory, memoryReview: false, memoryTidy: false,
    ...(config.checkTokens!==undefined && {checkTokens:config.checkTokens}),
    classroomRecoveryPaused: config.requiresClassroomConsent?.() === true,
  };
  return [
    ...dsBotPresetRows(entries, courseOnly),
    ...fallbackSearchRow(boot, profile, entries),
    ...providerRows(config, provider, apiKeyEnv),
    {id: 'bot', disabled: true},
    {insert: [
      {id: 'mentory-bot', name: new URL('./ds-bot-host.mjs', import.meta.url).href, config: botConfig},
      openMaicRuntimeRow(config),
      ...officeRows(),
    ]},
    {id: 'ui-settings-models', config: {credentialOnboarding: false}},
    {id: 'web-runtime', config: {openBrowser: false, printUrl: false, surfaceContext: false}},
    {id: 'agent-default-model', config: {provider, model: config.model ?? 'deepseek-flash'}},
    {id: 'session-title-llm', disabled: true},
    {id: 'image-offload', disabled: true},
    {id: 'harness-dev-context', disabled: true},
    {id: 'session-persistence-jsonl', config: {root: join(home, 'sessions'), compression: 'none'}},
    {id: 'storage-json', config: {root: join(home, 'storages')}},
    {id: 'working-directory', config: {defaultDirectory: workspace}},
    {id: 'sandbox-policy', config: {mode: courseOnly ? 'workspace-write' : agentAccess, workspaceRoot: workspace}},
    {id: 'permission', config: {defaultPreset: agentAccess, presets: {
      ...presets, [courseOnlyAgentAccess]:presets['workspace-write'],
    }}},
    {id: 'approval', config: {policy: 'never'}},
    ...(config.managedSchedule ? [{id: 'schedule', disabled: true}] : []),
    {id: 'compaction-basic', ...(config.retainTokens!==undefined && {config:{retainTokens:config.retainTokens}})},
    {id: 'system-prompt', config: {
      includeHarnessIdentity: false,
      includeRuntimeContext: false,
      personaPrefix: MENTORY_PERSONA,
    }},
  ];
}

// runProfile owns the signals in a stand-alone DSH process. Mentory already
// drains product requests before shutdown and also reloads profiles on model
// changes, so retire just the listeners attached for that launch.
async function runEmbedded(options) {
  const {runProfile} = await upstreamImport('@deepseek-ai/dsh/profile-boot');
  const signals = ['SIGINT', 'SIGTERM'];
  const events = [...signals, 'unhandledRejection', 'uncaughtException'];
  const prior = new Map(events.map(event => [event, new Set(process.rawListeners(event))]));
  const added = new Map();
  const separate = names => {
    for (const event of names) {
      for (const listener of added.get(event) ?? []) process.removeListener(event, listener);
    }
  };
  let app;
  try {
    app = await runProfile(options);
  } finally {
    for (const event of events) {
      added.set(event, process.rawListeners(event).filter(listener => !prior.get(event).has(listener)));
    }
    separate(app ? signals : events);
  }
  return {ctx: app.ctx, async close() {
    try { await app.shutdown.shutdown(0); }
    finally { separate(events); }
  }};
}

export async function bootUpstream(config = {}, pinnedKey) {
  const home = resolve(config.home ?? join(projectRoot, 'runtime-data/harness'));
  const botHome = join(home, 'bot');
  const workspace = join(botHome, 'workspace');
  for (const name of Object.keys(process.env)) {
    if (/^(?:DS_BOT|DSBOT|DSH)_/.test(name)) delete process.env[name];
  }
  process.env.DSH_HOME = home;
  process.env.DSH_TELEMETRY_DISABLED = '1';
  for (const directory of [home, botHome, workspace]) await ensureDirectory(directory);

  const keyFile = config.keyFile ?? process.env.MENTORY_API_KEY_FILE;
  const apiKey = pinnedKey ?? await readConnectionKey({...config, keyFile});
  const apiKeyEnv = 'MENTORY_ACTIVE_CONNECTION_KEY';
  const provider = runtimeProvider(config);
  const {createLaunchEnvironmentSnapshot} = await upstreamImport('@deepseek-ai/dsh-launch-environment');
  const environment = createLaunchEnvironmentSnapshot([{source: 'process', values: {
    [apiKeyEnv]: apiKey || 'local-no-auth',
  }}]);
  const boot = await upstreamImport('@deepseek-ai/dsh-app-boot');
  const profile = await loadMentoryProfile(boot, home);
  const {dump} = runtimeRequire('js-yaml');
  const {entryListSchema} = await upstreamImport('@deepseek-ai/cordis-plugin-include');
  const patchFile = join(dirname(profile.dir), 'mentory-app.patch.yml');
  const rows = profileRows(config, boot, profile, {home, botHome, workspace}, provider, apiKeyEnv);
  await writeFile(patchFile, dump(rows, {schema: entryListSchema}), {mode: 0o600});

  const app = await runEmbedded({
    environment, profile: profileName, resolvedProfile: {profile, installAnchor},
    packageManager: {command: process.execPath, args: ['--expose-internals', pnpmEntry]},
    patchFiles: [patchFile], args: ['--no-open', '--host', '127.0.0.1', '--port', '0'],
  });
  try {
    const {ctx} = app;
    const bots = ctx.get('mentoryBots');
    const required = ['connection', 'sessionController', 'workspaceRegistry', 'permissionPresets', 'sandboxPolicy'];
    if (!bots || required.some(service => ctx.get(service) === undefined)) {
      throw new Error('Mentory 的 DS Bot 宿主没有启动完整。缺少 ' + [...(bots ? [] : ['mentoryBots']), ...required.filter(service => ctx.get(service) === undefined)].join(', '));
    }
    const workspaceRoots = new WeakMap();
    const toolWorkspace = new AsyncLocalStorage();
    const sandbox = ctx.sandboxPolicy;
    const resolvePolicy = sandbox.resolve.bind(sandbox);
    const courseOnly = config.agentAccess === courseOnlyAgentAccess;
    sandbox.resolve = request => {
      const policy = resolvePolicy(request);
      const local = toolWorkspace.getStore();
      const boundary = local && local.session===request?.session
        ? local : workspaceRoots.get(request?.session);
      if (boundary && (courseOnly || boundary.readOnlyFiles)) return {...policy, workspaceRoot:boundary.directory,
        mode:policy.mode === 'read-only' ? 'read-only' : 'workspace-write', courseOnly:true,
        readOnlyFiles:boundary.readOnlyFiles};
      return boundary ? {...policy, workspaceRoot:boundary.directory} : policy;
    };
    {
      const {SandboxUnavailableError} = await upstreamImport('@deepseek-ai/dsh-sandbox');
      const confine = ctx.sandbox.confine.bind(ctx.sandbox);
      ctx.sandbox.confine = async (argv, policy, signal) => {
        signal?.throwIfAborted();
        return policy.courseOnly
          ? confineCourseCommand(argv,policy,SandboxUnavailableError)
          : confine(argv,policy,signal);
      };
    }
    installMaterialProtection(ctx,config.dataDir,config.ownedWorkspaceDocuments);
    return {ctx, bots, home, close: app.close,
      setWorkspaceBoundary(session, directory, readOnlyFiles) { workspaceRoots.set(session, {directory,readOnlyFiles}); },
      withWorkspaceBoundary(session, directory, readOnlyFiles, next) {
        return toolWorkspace.run({session,directory,readOnlyFiles},next);
      },
      redact(message) { return apiKey ? String(message).replaceAll(apiKey, '[已隐藏凭据]') : String(message); },
    };
  } catch (error) {
    await app.close();
    throw error;
  }
}
