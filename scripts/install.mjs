import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {Readable} from 'node:stream';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {ROOT, configuration} from '../server/config.mjs';
import {assertVideoWorkspace} from '../server/video-workspace.mjs';
import {findLocalTool,probeLocalTool,readerTools} from '../server/local-tools.mjs';
import {installNativeTools,nativeToolPlan} from './install-native.mjs';
import {packageLock,verifyPackages,verifyChromium,verifyOffice} from './install-verify.mjs';
import {seedDefaultModelSettings, verifyDefaultModels} from './install-models.mjs';

const exportAudio=path.join(ROOT,'.runtime','export-audio');
const exportPython=path.join(exportAudio,'.venv','bin','python');
const exportCli=path.join(exportAudio,'.venv','bin','edge-tts');
const exportLock=path.join(exportAudio,'requirements.txt');
const verifyExportAudio=async()=>{
  await exec(exportPython,['-I','-B','-c',
    "from importlib.metadata import version; assert version('edge-tts') == '7.4.1'; import edge_tts"],{timeout:5000});
  const {stdout}=await exec(exportCli,['--version'],{timeout:5000});
  if(stdout.trim()!=='edge-tts 7.4.1')throw Error('课堂导出配音命令版本无效。');
};
const stateFile = path.join(ROOT, '.runtime/install-state.json');
const logFile = path.join(ROOT, '.runtime/logs/install.log');
const options = new Set(process.argv.slice(2));
const known = new Set(['--skip-models', '--repair', '--dry-run', '--no-desktop', '--offline']);
for (const option of options) if (!known.has(option)) throw Error(`未知安装参数：${option}`);
const dryRun = options.has('--dry-run');
const skipModels = options.has('--skip-models');
const offline = options.has('--offline');

const exec = promisify(execFile);
const error = message => Object.assign(new Error(message), {exitCode: 1});
const has = async (command) => {
  try {
    return await new Promise(resolve => {
      const child = spawn('sh', ['-c', `command -v ${command} >/dev/null 2>&1`], {stdio: 'ignore'});
      child.once('error', () => resolve(false));
      child.once('exit', code => resolve(code === 0));
    });
  } catch { return false; }
};
const digest = async file => {
  try { return createHash('sha256').update(await fs.readFile(file)).digest('hex'); }
  catch { return null; }
};
const writeState = async state => {
  await fs.mkdir(path.dirname(stateFile), {recursive: true, mode: 0o700});
  const temporary = `${stateFile}.${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(state, null, 2) + '\n', {mode: 0o600});
  await fs.rename(temporary, stateFile);
};
let logHandle;
const run = (command, args, extra = {}) => new Promise((resolve, reject) => {
  const child = spawn(command, args, {cwd: ROOT, stdio:['ignore',logHandle.fd,logHandle.fd], env: {...process.env, ...extra.env}});
  child.once('error', reject);
  child.once('exit', code => code === 0 ? resolve() : reject(error(`${command} 失败（退出码 ${code}）。`)));
});

async function servicesUsingRoot() {
  if (process.platform !== 'linux' || !(await has('systemctl'))) return [];
  let listing;
  try {
    listing = await exec('systemctl', ['--user', 'list-units', '--type=service', '--state=running', '--no-legend', '--plain'], {timeout: 5000});
  } catch { return []; }
  const rootReal = await fs.realpath(ROOT).catch(() => ROOT);
  const runtimeReal = await fs.realpath(path.join(ROOT, '.runtime')).catch(() => null);
  const found = [];
  for (const line of listing.stdout.split('\n')) {
    const unit = line.trim().split(/\s+/)[0];
    if (!unit?.endsWith('.service')) continue;
    try {
      const {stdout} = await exec('systemctl', ['--user', 'show', unit, '-p', 'WorkingDirectory', '--value'], {timeout: 3000});
      const directory = stdout.trim();
      if (!directory) continue;
      const real = await fs.realpath(directory).catch(() => directory);
      const runtime = await fs.realpath(path.join(real, '.runtime')).catch(() => null);
      if (real === rootReal || (runtimeReal && runtime === runtimeReal)) found.push(unit);
    } catch {}
  }
  return found;
}

async function preflight() {
  if (Number(process.versions.node.split('.')[0]) < 24)
    throw error('需要 Node.js 24 或更新版本；请使用 Node 24 重新运行 ./scripts/install.sh。');
  if (!(await has('npm'))) throw error('找不到 npm。请先安装 Node.js 24 的 npm。');
  const missing = [];
  for (const command of ['tar','bzip2','flock']) {
    if (!(await has(command))) missing.push(command);
  }
  if(missing.length)throw error('当前 Linux 环境缺少安装所需的基础工具：'+missing.join('、')+'。');
  const nativeMissing=await nativeToolPlan();
  const locks={};
  for(const [key,dir] of Object.entries({root:ROOT,runtime:path.join(ROOT,'.runtime'),tools:path.join(ROOT,'.tools')}))
    locks[key]=await packageLock(dir);
  const officeLock=await digest(path.join(ROOT,'.runtime/office/requirements.txt'));
  if(!officeLock)throw error('缺少 Office 依赖锁定清单。');
  const exportAudioLock=await digest(exportLock);
  if(!exportAudioLock)throw error('缺少视频导出语音依赖锁定清单。');
  const stat = await fs.statfs(ROOT);
  const free = Number(stat.bavail) * Number(stat.bsize);
  if (Number.isFinite(free) && free < 4 * 1024 ** 3)
    throw error(`安装空间不足：至少需要约 4 GB，当前可用 ${(free / 1024 ** 3).toFixed(1)} GB。`);
  const config = configuration();
  if (!dryRun) {
    const busy = await servicesUsingRoot();
    if (busy.length) throw error(`这些服务正在使用 ${ROOT}：${busy.join(', ')}。请先停止它们，再运行 ./scripts/install.sh。`);
    const health = await fetch(`http://127.0.0.1:${config.port}/api/health`, {signal: AbortSignal.timeout(1200)})
      .then(response => response.ok).catch(() => false);
    if (health) throw error(`端口 ${config.port} 已有 Mentory 在运行。请先停止现有服务，再运行 ./scripts/install.sh。`);
  }
  return {config,locks,officeLock,exportAudioLock,nativeMissing};
}

function fingerprint({config,locks,officeLock,exportAudioLock}) {
  return {
    root: ROOT,
    dataDir: config.dataDir,
    version: locks.root.manifest.version,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    locks: Object.fromEntries(Object.entries(locks).map(([name,value])=>[name,value.sha256])),
    officeLock,
    exportAudioLock,
    models: skipModels ? 'skipped' : {speech: 'sensevoice-fp32', classroom: 'kokoro-multi-lang-v1_1'},
    desktop: options.has('--no-desktop') ? 'skipped' : 'default',
  };
}

async function installLock() {
  const lock=await fs.open(path.join(ROOT,'.runtime','.install.lock'),
    constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);
  try{
    const child=spawn('flock',['-xn','3'],{stdio:['ignore','ignore','ignore',lock.fd]});
    const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
    if(code!==0)throw error('同一个 Mentory 目录已有安装正在进行。');
    return lock;
  }catch(cause){await lock.close();throw cause;}
}

function desktopEntries(config) {
  const launcher = path.join(ROOT, 'scripts', 'mentory');
  const installer = path.join(ROOT, 'scripts', 'install.sh');
  const icon = path.join(ROOT, 'public/brand/mentory-icon.png');
  const application = (name, pathValue, comment, args = '') => `[Desktop Entry]
Type=Application
Name=${name}
Comment=${comment}
Exec="${pathValue}"${args}
Path=${ROOT}
Icon=${icon}
Terminal=true
Categories=Education;
StartupNotify=true
`;
  return {
    start: application('Mentory', launcher, '打开 Mentory 学习空间'),
    install: application('Mentory 全量安装', installer, '安装或修复 Mentory 的全部本机能力', ' --repair'),
  };
}

async function writeDesktop(config) {
  const applications = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'applications');
  await fs.mkdir(applications, {recursive: true, mode: 0o755});
  const entries = desktopEntries(config);
  await fs.writeFile(path.join(ROOT, 'Mentory.desktop'), entries.start, {mode: 0o755});
  await fs.writeFile(path.join(ROOT, 'install.desktop'), entries.install, {mode: 0o755});
  await fs.chmod(path.join(ROOT, 'Mentory.desktop'), 0o755).catch(() => {});
  await fs.chmod(path.join(ROOT, 'install.desktop'), 0o755).catch(() => {});
  for(const [name,entry] of [['mentory.desktop',entries.start],['mentory-install.desktop',entries.install]]){
    const file=path.join(applications,name);
    const old=await fs.readFile(file,'utf8').catch(cause=>{if(cause.code!=='ENOENT')throw cause;return '';});
    if(old && !old.includes('\nPath='+ROOT+'\n'))continue;
    await fs.writeFile(file,entry,{mode:0o644});
  }
}

async function verify() {
  const {createApp} = await import('../server/app.mjs');
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'mentory-install-verify-'));
  let app;
  try {
    app=await createApp({port:0,dataDir:temp,mock:true,activationToken:undefined,previousPort:0,openMaic:undefined,draftRecoveryOnDemand:false});
    const result=await new Promise(resolve=>{
      const req=Object.assign(Readable.from([]),{method:'GET',url:'/api/health',headers:{host:'127.0.0.1'}});
      let status;
      app.handleRequest(req,{setHeader(){},writeHead(code){status=code;},end(body){resolve({status,body:JSON.parse(body)});}});
    });
    if(result.status!==200 || !result.body.ok || result.body.appId!=='mentory')throw error('安装后应用自检未通过。');
  } finally {
    await app?.close?.();
    await fs.rm(temp, {recursive: true, force: true});
  }
}

let lock,state;
try {
  const setup=await preflight();
  const {config,locks,nativeMissing}=setup;
  await assertVideoWorkspace(config.dataDir);
  if(dryRun){
    console.log('已通过 preflight；将核对根依赖、.runtime、.tools、Chromium、Office 和视频导出语音'+
      (skipModels?'。':'，以及默认本地语音模型。'));
    if(nativeMissing.length)console.log('将安装到项目内：'+nativeMissing.join('、'));
  }else{
    lock=await installLock();
    const previous=await fs.readFile(stateFile,'utf8').then(JSON.parse).catch(()=>null);
    await fs.mkdir(path.dirname(logFile),{recursive:true,mode:0o700});
    logHandle=await fs.open(logFile,'a',0o600);
    const current=fingerprint(setup);
    if(skipModels && previous?.steps?.models?.status==='done')current.models=previous.fingerprint?.models??current.models;
    state={state:'installing',startedAt:new Date().toISOString(),fingerprint:current,steps:{}};
    const packages=[
      ['base',ROOT,locks.root,[]],
      ['runtime',path.join(ROOT,'.runtime'),locks.runtime,['--prefix','.runtime']],
      ['tools',path.join(ROOT,'.tools'),locks.tools,['--prefix','.tools']],
    ];
    const steps=[
      ...packages.map(([name,dir,expected,opts])=>[name,expected.sha256,()=>verifyPackages(dir,expected),
        ()=>run('npm',[...opts,'ci','--no-audit','--no-fund'])]),
      ['native','1',async()=>{for(const name of [...readerTools,'uv'])await probeLocalTool(name);},installNativeTools],
      ['chromium',locks.tools.sha256,()=>verifyChromium(),async()=>{
        try{await verifyChromium();}
        catch(cause){
          if(cause.code!=='CHROMIUM_PAYLOAD_MISSING')throw cause;
          await run(process.execPath,['.tools/node_modules/playwright/cli.js','install','--force','chromium'],
            {env:{PLAYWRIGHT_BROWSERS_PATH:path.join(ROOT,'.tools/browsers')}});
        }
      }],
      ['office',current.officeLock,()=>verifyOffice(),async()=>run('bash',['scripts/setup-office.sh'],
        {env:{MENTORY_LOCAL_UV:(await findLocalTool('uv',{verify:true})).file}})],
      ['export-audio',current.exportAudioLock,async()=>{await verifyExportAudio();},async()=>{
        const uv=(await findLocalTool('uv',{verify:true})).file;
        await run(uv,['venv','--allow-existing','--python','3.12',path.join(exportAudio,'.venv')]);
        await run(uv,['pip','sync','--python',exportPython,'--require-hashes','--only-binary',':all:',
          '--reinstall-package','edge-tts',exportLock]);
      }],
      ...(!skipModels?[['models',locks.runtime.sha256,()=>verifyDefaultModels(config),
        ()=>run(process.execPath,['scripts/install-models.mjs'])]]:[]),
      ...(!options.has('--no-desktop')?[['desktop','1',async()=>{
        const expected=desktopEntries(config);
        for(const [file,body] of [['Mentory.desktop',expected.start],['install.desktop',expected.install]]){
          if(await fs.readFile(path.join(ROOT,file),'utf8')!==body)throw Error('启动图标内容已变化。');
        }
      },()=>writeDesktop(config)]]:[]),
    ];
    if(skipModels&&previous?.steps?.models?.status==='done')state.steps.models=previous.steps.models;
    let repaired=false;
    for(const [name,revision,validate,action] of steps){
      const installed=previous?.steps?.[name];
      if(!options.has('--repair') && installed?.status==='done' && installed.revision===revision){
        try{
          const details=await validate();
          state.steps[name]={...installed,details};
          continue;
        }catch{}
      }
      repaired=true;
      const startedAt=new Date().toISOString();
      state.steps[name]={status:'running',startedAt,revision};
      await writeState(state);
      console.log('正在准备 '+name+'。');
      await logHandle.appendFile('['+startedAt+'] '+name+'\n');
      try {
        if(!offline || name==='desktop')await action();
        let details;
        try { details=await validate(); }
        catch(cause) {
          if(offline && name!=='desktop')
            throw error(name+' 离线校验失败。请使用含完整本机依赖的安装目录，或联网运行 ./scripts/install.sh。'+cause.message);
          throw cause;
        }
        state.steps[name]={status:'done',revision,details,startedAt,finishedAt:new Date().toISOString()};
        await writeState(state);
      }catch(cause){
        state.steps[name]={...state.steps[name],status:'failed',finishedAt:new Date().toISOString()};
        throw cause;
      }
    }
    if(repaired||previous?.state!=='installed'||previous?.fingerprint?.dataDir!==current.dataDir){
      await verify();
      state.steps.verify={status:'done',finishedAt:new Date().toISOString()};
    }else state.steps.verify=previous.steps.verify;
    if(!skipModels)await seedDefaultModelSettings(config);
    state.state='installed';
    state.finishedAt=new Date().toISOString();
    await writeState(state);
    console.log(repaired?'Mentory 安装完成。运行 ./scripts/mentory 启动。':'Mentory 安装已验证。运行 ./scripts/mentory 启动。');
  }
} catch (cause) {
  if(state){
    state.state='failed';
    state.error=String(cause.message).slice(0,1000);
    await writeState(state).catch(()=>{});
    await logHandle?.appendFile(state.error+'\n').catch(()=>{});
  }
  console.error(cause.message);
  if(logHandle)console.error('安装过程见 '+logFile);
  process.exitCode=cause.exitCode||1;
} finally {
  await logHandle?.close();
  await lock?.close();
}
