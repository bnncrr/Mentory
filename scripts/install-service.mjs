import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT, appIdentity, configuration } from '../server/config.mjs';
import {assertVideoWorkspace} from '../server/video-workspace.mjs';
import { checkMentory, waitForMentory } from './service-health.mjs';
import { desktop, servicePaths, systemctl, unit } from './service-control.mjs';

const options = process.argv.slice(2);
if (options.some(option => option !== '--enable')) throw Error('用法：./scripts/install-service.sh [--enable]');
if (/[\r\n]/.test(ROOT)) throw Error('项目路径不能包含换行。');
const {port,dataDir} = configuration();
await assertVideoWorkspace(dataDir);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw Error('安装本机入口需要固定端口。');
const url = `http://127.0.0.1:${port}`;
await checkMentory(url);
const installed = await systemctl('show', '--property=WorkingDirectory', '--value', unit);
if (installed && await fs.realpath(installed) !== await fs.realpath(ROOT)) {
  throw Error(`Mentory 已安装在 ${installed}。请从原安装目录卸载后再添加这个入口。`);
}

const q = value => JSON.stringify(value).replaceAll('%','%%');
const service = `[Unit]
Description=Mentory
After=network.target

[Service]
Type=simple
WorkingDirectory=${ROOT.replaceAll('%','%%')}
ExecStart=${q(process.execPath)} ${q(path.join(ROOT,'server/index.mjs'))}
Restart=on-failure
RestartSec=3
TimeoutStopSec=30
Environment=NODE_ENV=production
UMask=0077

[Install]
WantedBy=default.target
`;
const launcher = `[Desktop Entry]
Type=Application
Name=${appIdentity.name}
Comment=打开学习空间
Exec=${q(process.execPath)} ${q(path.join(ROOT,'scripts/open.mjs'))}
Icon=${path.join(ROOT,'public/brand/mentory-icon.png')}
Terminal=false
Categories=Education;
StartupNotify=true
`;
const {unitDirectory, applications} = servicePaths();
await fs.mkdir(unitDirectory,{recursive:true});
await fs.mkdir(applications,{recursive:true});
await fs.writeFile(path.join(unitDirectory,unit),service,{mode:0o600});
await fs.writeFile(path.join(applications,desktop),launcher,{mode:0o644});
await systemctl('daemon-reload');
await systemctl('start',unit);
await waitForMentory(url);
if (options.includes('--enable')) await systemctl('enable',unit);
console.log(`已安装并启动 Mentory\n地址 ${url}\n应用菜单 Mentory`);
