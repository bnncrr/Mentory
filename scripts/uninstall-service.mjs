import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT, configuration } from '../server/config.mjs';
import { desktop, maintenanceLease, servicePaths, systemctl, unit } from './service-control.mjs';

const installed = await systemctl('show', '--property=WorkingDirectory', '--value', unit);
if (!installed) {
  console.log('Mentory 用户服务当前未安装。');
  process.exit(0);
}
if (await fs.realpath(installed) !== await fs.realpath(ROOT)) {
  throw Error(`请从实际安装目录卸载 Mentory：${installed}`);
}

const {applications, unitDirectory, archives} = servicePaths();
const sources = [path.join(unitDirectory,unit), path.join(unitDirectory,unit+'.d'), path.join(applications,desktop)];
const actual = (await Promise.all(sources.map(async source => {
  try { await fs.lstat(source); return source; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}))).filter(Boolean);
if (!actual.includes(sources[0])) throw Error('Mentory 用户服务位于其他系统配置目录。');
const enabled = (await systemctl('show','--property=UnitFileState','--value',unit)).startsWith('enabled');
const pid = Number(await systemctl('show','--property=MainPID','--value',unit));
const base = `http://127.0.0.1:${configuration().port}`;
const lease = pid ? await maintenanceLease({base,pid}) : undefined;
const moved = [];
let archive;
try {
  await fs.mkdir(archives,{recursive:true,mode:0o700});
  archive = await fs.mkdtemp(path.join(archives,'uninstalled-'));
  await systemctl('stop',unit);
  if (enabled) await systemctl('disable',unit);
  for (const source of actual) {
    const target = path.join(archive,path.basename(source));
    await fs.rename(source,target);
    moved.push({source,target});
  }
  await systemctl('daemon-reload');
} catch (error) {
  for (const {source,target} of moved.reverse()) await fs.rename(target,source);
  await systemctl('daemon-reload');
  if (enabled) await systemctl('enable',unit);
  if (pid) await systemctl('start',unit);
  throw error;
} finally {
  await lease?.release();
}
console.log(`Mentory 的用户服务和应用菜单已移入私有归档 ${archive}\n学习空间仍在原目录。`);
