import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ROOT, configuration } from '../server/config.mjs';
import {assertVideoWorkspace} from '../server/video-workspace.mjs';
import {isMentoryHealth} from './service-health.mjs';

const unit = 'mentory.service';
const command = promisify(execFile);
const requireRuntime = createRequire(path.join(ROOT, '.runtime/package.json'));
const { tryLockExclusive } = await import(pathToFileURL(requireRuntime.resolve('@deepseek-ai/node-addon-system/flock')).href);
const systemctl = async (...args) => (await command('systemctl', ['--user', ...args], { timeout: 45000 })).stdout.trim();
const marker = '# Mentory workspace switch v1 ';

function dropIn(record) {
  for (const directory of [record.personal, record.target]) {
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || /[\x00-\x1f\x7f]/.test(directory)) throw Error('工作区需要使用不含控制字符的绝对路径。');
  }
  const value = JSON.stringify(`MENTORY_DATA_DIR=${record.target}`).replaceAll('%', '%%');
  return `${marker}${JSON.stringify(record)}\n[Service]\nEnvironment=${value}\n`;
}

async function currentDropIn(file) {
  const stat = await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!stat) return null;
  if (stat.isFile()) {
    const content = await fs.readFile(file, 'utf8');
    if (content.startsWith(marker)) {
      const record = JSON.parse(content.split('\n', 1)[0].slice(marker.length));
      if (Object.keys(record).sort().join(',') === 'personal,target' && dropIn(record) === content) return record;
    }
  }
  throw Error(`同名配置已由其他工具创建或修改，请先核对 ${file}`);
}

async function replaceDropIn(file, expected, next) {
  const current = await currentDropIn(file);
  if (JSON.stringify(expected) !== JSON.stringify(current)) throw Error(`切换期间配置已改变，请核对 ${file}`);
  if (!next) return fs.unlink(file);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, dropIn(next), { flag: 'wx', mode: 0o600 });
    if (current) await fs.rename(temp, file);
    else await fs.link(temp, file); // Refuse to replace a file created since the read above.
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function lock(handle, message) {
  try { await tryLockExclusive(handle.fd); }
  catch (error) { if (['EAGAIN','EWOULDBLOCK'].includes(error.code)) throw Error(message); throw error; }
}

async function validateTarget(directory) {
  await assertVideoWorkspace(directory);
  const state = JSON.parse(await fs.readFile(path.join(directory, 'state.json'), 'utf8'));
  const advisor = Array.isArray(state.teachers) && state.teachers.find(t => t.role === 'advisor' && t.id === 'advisor');
  if (!advisor || !Array.isArray(state.courses) || !Array.isArray(state.groups) ||
      !Array.isArray(state.messages?.advisor) || !state.boards?.advisor || !state.runs)
    throw Error('目标目录缺少有效的 Mentory 学习状态。');
  const resolved = file => typeof file==='string' && path.isAbsolute(file)
    ? fs.realpath(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;}) : null;
  const advisorDir=path.join(directory,'headteacher');
  if (await resolved(advisorDir)!==advisorDir || await resolved(advisor.workDir)!==advisorDir)
    throw Error('目标空间的班主任工作目录不一致，请先核对目录。');
  const segment=value=>typeof value==='string' && value!=='.' && value!=='..' && /^[^/\\:\x00-\x1f\x7f]+$/.test(value);
  const courseIds=new Set(), courseDirs=new Set([advisorDir]);
  for (const course of state.courses) {
    const members = state.teachers.filter(t => t.courseId === course.id);
    if (!segment(course.id) || !segment(course.directoryName) || courseIds.has(course.id) ||
        !members.some(t => t.id === course.teacherId))
      throw Error('目标空间的课程和老师资料不一致，请先核对目录。');
    const courseDir=path.join(directory,course.directoryName);
    if (courseDirs.has(courseDir) || await resolved(courseDir)!==courseDir || await resolved(course.workDir)!==courseDir)
      throw Error('目标空间的课程工作目录不一致，请先核对目录。');
    courseIds.add(course.id);
    courseDirs.add(courseDir);
    for (const member of members) {
      if (!Array.isArray(state.messages[member.id]) || !state.boards[member.id] || await resolved(member.workDir)!==courseDir)
        throw Error('目标空间的老师缺少原课堂或工作目录不一致，请先核对目录。');
    }
  }
  for (const group of state.groups) {
    const course=state.courses.find(c=>c.id===group.courseId);
    if(!course || !Array.isArray(group.teacherIds) || !Array.isArray(state.messages[group.id]) ||
      group.teacherIds.some(id=>!state.teachers.some(t=>t.id===id&&t.courseId===course.id))) {
      throw Error('目标空间的群聊与课程名册不一致，请先核对群记录。');
    }
  }
  const handle = await fs.open(path.join(directory, '.mindalong.lock'), 'r').catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (handle) {
    try { await lock(handle, '目标学习空间已被另一项服务使用，请先关闭那个实例。'); }
    finally { await handle.close(); }
  }
}

export async function useWorkspace(choice, {
  ctl = systemctl,
  userUnits = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd/user'),
  base = `http://127.0.0.1:${configuration().port}`,
  waitMs = 20000,
  expectedSource,
} = {}) {
  if (!choice || (choice !== 'personal' && !path.isAbsolute(choice))) throw Error('用法：node scripts/use-workspace.mjs personal 或 node scripts/use-workspace.mjs /已有工作区的绝对路径');
  const workingDirectory = await ctl('show', '--property=WorkingDirectory', '--value', unit);
  if (!workingDirectory || await fs.realpath(workingDirectory) !== await fs.realpath(ROOT)) throw Error('当前项目与用户服务的工作目录不一致。');
  const directory = path.join(userUnits, unit + '.d');
  const file = path.join(directory, '90-mentory-workspace.conf');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const guard = await fs.open(directory, 'r');
  const token = randomUUID();
  let proofFile;
  let paused = false;
  async function request(route, action) {
    const response = await fetch(base + route, { signal: AbortSignal.timeout(2500), redirect: 'error', ...(action && { method:'POST', headers:{'x-mentory-switch':token, 'x-mentory-action':action} }) });
    const value = await response.json();
    if (!response.ok) throw Error(action && response.status === 404 ? '当前服务尚未加载工作区切换功能，请在空闲时先重启 Mentory。' : value.error || `本机服务返回 ${response.status}`);
    return value;
  }
  async function activeWorkspace() {
    const health = await request('/api/health');
    if (!isMentoryHealth(health)) throw Error('端口上未找到健康的 Mentory 服务。');
    const view = await request('/api/state?summary=1');
    const advisor = view.teachers.find(t => t.id === 'advisor');
    const data = await fs.realpath(path.dirname(advisor.workDir));
    const owner = JSON.parse(await fs.readFile(path.join(data, '.mindalong.lock'), 'utf8'));
    if (owner.pid !== Number(await ctl('show', '--property=MainPID', '--value', unit))) throw Error('本机端口和用户服务的进程不一致。');
    return data;
  }
  async function waitFor(expected) {
    const until = Date.now() + waitMs;
    do {
      try { if (await activeWorkspace() === expected) return; } catch { /* The process may still be starting. */ }
      await delay(150);
    } while (Date.now() < until);
    throw Error(`启动后未能确认服务已打开 ${expected}`);
  }
  try {
    await lock(guard, '另一个切换命令正在运行。');
    const previous = await currentDropIn(file);
    const active = await activeWorkspace();
    await assertVideoWorkspace(active);
    const personal = previous?.personal || active;
    const target = choice === 'personal' ? personal : await fs.realpath(choice);
    // A killed command can leave a new override on disk before the first reload.
    const undoUnapplied = previous && target === personal && active === personal;
    if (previous && previous.target !== active && !undoUnapplied) throw Error('配置与运行中的工作区不一致，请先检查服务覆盖配置。');
    if (target === active && !undoUnapplied) return active;
    if (target !== active) await validateTarget(target);
    const next = target === personal ? null : { personal, target };
    const proof = path.join(active, '.switch-' + token);
    await fs.writeFile(proof, '', { flag: 'wx', mode: 0o600 });
    proofFile = proof;
    paused = true;
    await request('/api/local/workspace-switch', 'acquire');
    if(expectedSource){
      const digest=createHash('sha256').update(await fs.readFile(path.join(active,'state.json'))).digest('hex');
      if(active!==expectedSource.directory || digest!==expectedSource.digest)throw Error('原学习空间已更新，请同步新增内容后再切换。');
    }
    await replaceDropIn(file, previous, next);
    try {
      await ctl('daemon-reload');
      if (target !== active) await ctl('restart', unit);
      await waitFor(target);
      if (target !== active) paused = false;
    } catch (failure) {
      try {
        await replaceDropIn(file, next, previous);
        await ctl('daemon-reload');
        if (await activeWorkspace().catch(() => null) !== active) await ctl('restart', unit);
        await waitFor(active);
      } catch (rollback) {
        throw Error(`切换失败，原配置恢复也需要检查。${failure.message}。${rollback.message}。配置位于 ${file}`);
      }
      throw Error(`切换失败，已恢复原工作区。${failure.message}`);
    }
    return target;
  } finally {
    if (proofFile) {
      if (paused) await request('/api/local/workspace-switch', 'release').catch(() => {});
      await fs.rm(proofFile, { force:true });
    }
    await guard.close();
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length !== 3) throw Error('用法：node scripts/use-workspace.mjs personal 或 node scripts/use-workspace.mjs /已有工作区的绝对路径');
    console.log('当前学习空间', await useWorkspace(process.argv[2]));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
