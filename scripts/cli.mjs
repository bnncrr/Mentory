#!/usr/bin/env node
import {execFile} from 'node:child_process';
import {homedir} from 'node:os';
import path from 'node:path';
import {parseArgs, promisify} from 'node:util';
import {appIdentity, configuration, localSetting, safeError} from '../server/config.mjs';
import {checkMentory, readWorkspaceId} from './service-health.mjs';

const exec = promisify(execFile);
const help = `Mentory ${appIdentity.version}

mentory [--port <0-65535>] [--data-dir <目录>] [--no-open] [--no-update-check]
mentory --help | --version

默认仅监听 127.0.0.1。端口 0 由系统分配。按 Ctrl+C 退出。
--no-update-check / MENTORY_NO_UPDATE_CHECK=1 关闭更新检查。`;

function userDataDirectory() {
  switch (process.platform) {
    case 'win32':
      return path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'Mentory');
    case 'darwin':
      return path.join(homedir(), 'Library', 'Application Support', 'Mentory');
    default: {
      const xdg = process.env.XDG_DATA_HOME;
      return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(homedir(), '.local', 'share'), 'mentory', 'workspace');
    }
  }
}

async function openBrowser(url, {signal} = {}) {
  const [command, ...args] = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
    : process.platform === 'darwin' ? ['open', url] : ['xdg-open', url];
  try {
    await exec(command, args, {timeout: 10000, signal, windowsHide: true});
  } catch {
    if (!signal?.aborted) console.log(`请在浏览器打开 ${url}`);
  }
}

try {
  const {values} = parseArgs({options:{
    port:{type:'string'}, 'data-dir':{type:'string'}, 'no-open':{type:'boolean'},
    'no-update-check':{type:'boolean'},
    help:{type:'boolean', short:'h'}, version:{type:'boolean', short:'v'},
  }});
  if (values.help) console.log(help);
  else if (values.version) console.log(appIdentity.version);
  else {
    const port = values.port ?? (localSetting('PORT') || String(appIdentity.port));
    if (!/^\d+$/.test(port) || Number(port)>65535) throw Error('--port 应为 0 至 65535 之间的整数。');
    if (values['data-dir'] === '') throw Error('--data-dir 需要目录。');
    const dataDir = path.resolve(values['data-dir'] ?? (localSetting('DATA_DIR') || userDataDirectory()));
    const config = configuration({
      port:Number(port), dataDir, noUpdateCheck:values['no-update-check'],
      speechDir:localSetting('SPEECH_DIR') || path.join(dataDir, '.cache', 'speech'),
      classroomTtsDir:localSetting('TTS_MODELS_DIR') || path.join(dataDir, '.cache', 'tts-models'),
    });
    const url = `http://${config.host}:${config.port}`;
    const expectedWorkspaceId = await readWorkspaceId(dataDir);
    const onReady = values['no-open'] ? undefined : openBrowser;
    if (config.port!==0 && expectedWorkspaceId && await checkMentory(url, {expectedWorkspaceId, workspaceDirectory:dataDir})) {
      console.log('Mentory 已在运行 · Mentory is already running');
      console.log('Mentory · ' + url);
      await onReady?.(url);
    } else {
      const {runMentory} = await import('../server/index.mjs');
      await runMentory(config, {onReady});
    }
  }
} catch (error) {
  console.error(`Mentory 未启动：${safeError(error)}`);
  process.exitCode = 1;
}
