import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const command = promisify(execFile);
export const unit = 'mentory.service';
export const desktop = 'mentory.desktop';

export function servicePaths() {
  return {
    unitDirectory: path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd/user'),
    applications: path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'applications'),
    archives: path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'mentory/launcher-archives'),
  };
}

export async function systemctl(...args) {
  const { stdout } = await command('systemctl', ['--user', ...args], { timeout: 45000 });
  return stdout.trim();
}

export async function maintenanceLease({ base, pid, application = 'mentory' }) {
  const origin = new URL(base).origin;
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('维护操作需要本机地址。');
  async function request(route, action) {
    const response = await fetch(origin + route, {
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
      ...(action && { method:'POST', headers:{
        'x-mentory-switch': token, 'x-mentory-action': action,
        'x-mindalong-switch': token, 'x-mindalong-action': action,
      }}),
    });
    const value = await response.json();
    if (!response.ok) throw Error(value.error || '学习空间暂时无法暂停保存。');
    return value;
  }

  const health = await request('/api/health');
  if (health.appId !== application || health.ok !== true) throw Error('本机端口未返回预期应用。');
  const state = await request('/api/state?summary=1');
  const advisor = state.teachers.find(teacher => teacher.id === 'advisor');
  const directory = await fs.realpath(path.dirname(advisor.workDir));
  const holder = JSON.parse(await fs.readFile(path.join(directory, '.mindalong.lock'), 'utf8'));
  if (!Number.isSafeInteger(pid) || pid < 1 || holder.pid !== pid) throw Error('运行中的学习空间与服务进程不一致。');

  const token = randomUUID();
  const proof = path.join(directory, '.switch-' + token);
  await fs.writeFile(proof, '', {flag:'wx',mode:0o600});
  async function release() {
    await request('/api/local/workspace-switch', 'release').catch(() => {});
    await fs.rm(proof, {force:true});
  }
  try {
    const lease = await request('/api/local/workspace-switch', 'acquire');
    if (lease.pid !== pid) throw Error('学习空间在准备维护时已重启。');
    return {directory, workspaceId:state.workspace.id, release};
  } catch (error) {
    await release();
    throw error;
  }
}
