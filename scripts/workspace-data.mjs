import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { pathRelocation, relocateWorkspace, within } from './workspace-relocation.mjs';

const requireRuntime = createRequire(new URL('../.runtime/package.json', import.meta.url));
const exec = promisify(execFile);
const format = 'mentory-workspace-backup-v1';
const missing = error => { if (error.code !== 'ENOENT') throw error; };

async function destination(filename) {
  const absolute = path.resolve(filename);
  const target = path.join(await fs.realpath(path.dirname(absolute)), path.basename(absolute));
  if (await fs.lstat(target).catch(missing)) throw Error(`目标已经存在，请选择新路径：${target}`);
  return target;
}

async function stageAndPublish(target, prepare) {
  const parent = path.dirname(target);
  const stage = await fs.mkdtemp(path.join(parent, '.mentory-workspace-'));
  try {
    const result = await prepare(stage);
    // Both paths share a parent. GNU mv's no-clobber mode publishes by rename
    // and declines even an empty destination created while copying.
    await exec('mv', ['-T', '--no-clobber', '--', stage, target]);
    if (await fs.lstat(stage).catch(missing)) throw Error(`复制期间目标出现，请使用新路径：${target}`);
    return { ...result, destination: target };
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

async function getSourceLock(source) {
  const filename = path.join(source, '.mindalong.lock');
  const lock = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(missing);
  if (!lock) return;
  try {
    if (!(await lock.stat()).isFile()) throw Error('学习空间的锁不是普通文件。');
    const addon = requireRuntime.resolve('@deepseek-ai/node-addon-system/flock');
    const { tryLockExclusive } = await import(pathToFileURL(addon).href);
    await tryLockExclusive(lock.fd);
    return lock;
  } catch (error) {
    await lock.close();
    if (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK') {
      throw Error('来源学习空间正在使用。请先停止该实例，待写入结束后再备份。');
    }
    throw error;
  }
}

async function tree(root, relative = '', list = []) {
  const dir = path.join(root, relative);
  for (const name of (await fs.readdir(dir)).sort()) {
    const rel = path.join(relative, name);
    const full = path.join(root, rel);
    const stat = await fs.lstat(full, { bigint: true });
    const mode = Number(stat.mode & 0o777n);
    const stamp = `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
    if (stat.isDirectory()) {
      list.push({ path: rel, kind: 'directory', mode, stamp });
      await tree(root, rel, list);
    } else if (stat.isFile()) list.push({ path: rel, kind: 'file', mode, stamp });
    else if (stat.isSymbolicLink()) list.push({ path: rel, kind: 'symlink', target: await fs.readlink(full), stamp });
    else throw Error(`学习空间包含无法复制的特殊文件：${rel}`);
  }
  return list;
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })) hash.update(chunk);
  return hash.digest('hex');
}

async function inventory(root, entries) {
  const listed = [];
  for (const { stamp, ...entry } of entries) {
    listed.push(entry.kind === 'file' ? { ...entry, sha256: await digest(path.join(root, entry.path)) } : entry);
  }
  return listed;
}

async function copyTree(source, stage, list) {
  for (const entry of list) {
    const file = path.join(stage, entry.path);
    if (entry.kind === 'directory') await fs.mkdir(file, { mode: 0o700 });
    if (entry.kind === 'file') {
      await fs.copyFile(path.join(source, entry.path), file, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      await fs.chmod(file, entry.mode);
    }
  }
}

async function finishTree(stage, list, sources, target) {
  const source = sources[0];
  const move = pathRelocation(sources, target);
  for (const entry of list.filter(entry => entry.kind === 'symlink')) {
    let link = entry.target;
    if (source !== target) {
      const origin = path.dirname(path.join(source, entry.path));
      const resolved = path.resolve(origin, link);
      if (!sources.some(root => within(root, resolved))) throw Error(`迁移前请核对链接指向的资料位置：${entry.path}`);
      if (path.isAbsolute(link)) link = move(resolved);
    }
    await fs.symlink(link, path.join(stage, entry.path));
  }
  for (const entry of [...list].reverse()) {
    if (entry.kind === 'directory') await fs.chmod(path.join(stage, entry.path), entry.mode).catch(missing);
  }
}

function same(actual, expected, message) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error(message);
}

async function checkState(root, list) {
  if (!list.some(entry => entry.path === 'state.json' && entry.kind === 'file')) {
    throw Error('找不到普通文件 state.json。请指定完整的 Mentory 学习空间目录。');
  }
  const state = JSON.parse(await fs.readFile(path.join(root, 'state.json'), 'utf8'));
  if (state.schemaVersion !== 3) throw Error('备份和恢复只支持当前学习空间格式。');
  if (!Array.isArray(state.teachers) || !state.teachers.some(teacher => teacher.id === 'advisor' && teacher.role === 'advisor') ||
      !Array.isArray(state.courses) || !Array.isArray(state.messages?.advisor) || !state.boards?.advisor) {
    throw Error('学习空间缺少班主任、课程、消息或黑板状态。');
  }
  return state;
}

export async function backupWorkspace(sourceName, backupName) {
  const source = await fs.realpath(sourceName);
  const target = await destination(backupName);
  if (within(source, target)) throw Error('请把备份放在学习空间之外。');
  const lock = await getSourceLock(source);
  try {
    return await stageAndPublish(target, async stage => {
      const list = await tree(source);
      const state = await checkState(source, list);
      const { workspaceId } = state;
      const advisorDir = state.teachers.find(teacher => teacher.id === 'advisor').workDir;
      const aliases = new Set([source, path.resolve(sourceName)]);
      if (typeof advisorDir === 'string' && path.isAbsolute(advisorDir) && path.basename(advisorDir) === 'headteacher' &&
          await fs.realpath(path.dirname(advisorDir)).catch(missing) === source) aliases.add(path.dirname(advisorDir));
      const sourceRoots = [...aliases];
      if (list.some(entry => entry.path === path.join('harness', 'bot', 'state.lock'))) {
        throw Error('DS Bot 仍有运行锁。请确认 Mentory 已正常退出后再备份。');
      }
      const payload = path.join(stage, 'workspace');
      await fs.mkdir(payload, { mode: 0o700 });
      await copyTree(source, payload, list);
      await finishTree(payload, list, sourceRoots, source);
      const entries = await inventory(source, list);
      same(await tree(source), list, '备份期间来源发生变化，请关闭该实例并重试。');
      same(await inventory(payload, await tree(payload)), entries, '备份副本与来源的文件或校验值不一致。');
      const manifest = { format, originalRoot: source, sourceRoots, workspaceId, createdAt: new Date().toISOString(), entries };
      await fs.writeFile(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
      return { workspaceId, entries: entries.length };
    });
  } finally {
    await lock?.close();
  }
}

async function verifiedBackup(name) {
  const root = await fs.realpath(name);
  const payload = path.join(root, 'workspace');
  const manifestFile = path.join(root, 'manifest.json');
  if (!(await fs.lstat(payload)).isDirectory() || !(await fs.lstat(manifestFile)).isFile()) throw Error('备份结构无效。');
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
  const roots = manifest.sourceRoots;
  if (manifest.format !== format || !Array.isArray(roots) || !roots.length || roots[0] !== manifest.originalRoot ||
      roots.some(root => typeof root !== 'string' || !path.isAbsolute(root) || path.dirname(root) === root)) {
    throw Error('备份格式或原始目录无效。');
  }
  const list = await tree(payload);
  same(await inventory(payload, list), manifest.entries, '备份清单校验失败。请检查文件或换用另一份备份。');
  const { workspaceId } = await checkState(payload, list);
  if (workspaceId !== manifest.workspaceId) throw Error('备份与学习空间编号不一致。');
  return { root, payload, manifest, list, roots };
}

export async function verifyWorkspaceBackup(name) {
  const { manifest } = await verifiedBackup(name);
  return { workspaceId: manifest.workspaceId, entries: manifest.entries.length };
}

export async function restoreWorkspace(backupName, targetName) {
  const { root, payload, manifest, list, roots } = await verifiedBackup(backupName);
  const target = await destination(targetName);
  const source = manifest.originalRoot;
  if (within(root, target) || target !== source && within(source, target)) {
    throw Error('请在备份和原学习空间之外选一个新目录。');
  }
  return stageAndPublish(target, async stage => {
    await copyTree(payload, stage, list);
    const copied = await inventory(stage, await tree(stage));
    const files = manifest.entries.filter(entry => entry.kind === 'file');
    same(copied.filter(entry => entry.kind === 'file'), files, '恢复副本与备份中的文件或校验值不一致。');
    const relocated = await relocateWorkspace(stage, roots, target);
    await finishTree(stage, list, roots, target);
    return { workspaceId: manifest.workspaceId, ...relocated };
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [command, ...args] = process.argv.slice(2);
    const action = new Map([['backup', backupWorkspace], ['verify', verifyWorkspaceBackup], ['restore', restoreWorkspace]]).get(command);
    if (!action || args.length !== action.length) {
      throw Error('用法：node scripts/workspace-data.mjs backup 来源目录 备份目录 | verify 备份目录 | restore 备份目录 新工作区目录');
    }
    console.log(JSON.stringify(await action(...args)));
  } catch (error) {
    console.error(`学习空间备份或恢复失败。${error.message}`);
    process.exitCode = 1;
  }
}
