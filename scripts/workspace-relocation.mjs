import fs from 'node:fs/promises';
import path from 'node:path';

export const within = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

// Student-facing text, sourcePath and frozen document bytes are provenance.
// Rebase only operational fields that can open a file or select a directory.
function rebaseProduct(state, move) {
  const material = record => fields(record, move, 'path', 'textPath');
  const capture = record => fields(record, move, 'imagePath');
  for (const teacher of state.teachers) fields(teacher, move, 'workDir');
  for (const course of state.courses) {
    fields(course, move, 'workDir');
    for (const record of course.materials ?? []) material(record);
    for (const record of course.materialHistory ?? []) material(record);
  }
  for (const record of state.advisorFiles ?? []) material(record);
  for (const records of Object.values(state.materialTrash ?? {})) {
    for (const record of records) material(record);
  }
  for (const messages of Object.values(state.messages)) {
    for (const message of messages) {
      capture(message.submission);
      for (const record of message.attachments ?? []) material(record);
      for (const record of message.references ?? []) capture(record);
    }
  }
  for (const run of Object.values(state.runs ?? {})) capture(run.submission);
  const credential = state.config?.credentialFile;
  if (typeof credential === 'string' && credential) {
    const moved = move(credential);
    if (moved === credential) delete state.config.credentialFile;
    else state.config.credentialFile = moved;
  }
}

function fields(record, move, ...names) {
  if (!record) return;
  for (const name of names) {
    if (typeof record[name] === 'string') record[name] = move(record[name]);
  }
}

function rebaseRoster(state, move) {
  for (const name of ['bots', 'rooms', 'agents', 'privateArchives']) {
    for (const entry of Object.values(state[name] ?? {})) fields(entry, move, 'workDir');
  }
  for (const room of Object.values(state.rooms ?? {})) {
    for (const [member, dir] of Object.entries(room.memberDirs ?? {})) {
      if (typeof dir === 'string') room.memberDirs[member] = move(dir);
    }
  }
}

async function rewriteJson(file, update, required = false) {
  const content = await fs.readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT' || required) throw error;
  });
  if (content === undefined) return;
  const value = JSON.parse(content);
  const before = JSON.stringify(value);
  update(value);
  if (JSON.stringify(value) !== before) await fs.writeFile(file, JSON.stringify(value, null, 2) + '\n');
}

// The persisted layout comes from DSH 0.2.2-rc.1's JSONL plugin (MIT, see
// licenses/DeepSeek-Harness-LICENSE.txt). Escape UTF-16 code units individually
// and keep its exact component limit for sessions stored under long paths.
function projectKey(cwd) {
  if (cwd === undefined) return '_no-cwd';
  const visible = cwd.replace(/[/\\:]+/g, '-').replace(/[^A-Za-z0-9._-]/g, character =>
    '~' + character.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'));
  return `--${(visible.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

async function rebaseLog(file, project, move) {
  const text = await fs.readFile(file, 'utf8');
  const lines = text.split('\n');
  const header = JSON.parse(lines[0]);
  if (header.type !== 'session' || typeof header.id !== 'string' || projectKey(header.cwd) !== project) {
    throw Error(`会话的目录与 DSH 日志头不符：${path.basename(path.dirname(file))}`);
  }
  const previous = header.cwd;
  fields(header, move, 'cwd');
  if (header.cwd !== previous) lines[0] = JSON.stringify(header);
  // An interrupted trailing record belongs to the JSONL backend's recovery.
  // Keep its bytes and ending intact, and change only complete cwd events.
  for (let i = 1; i < lines.length - 1; i++) {
    if (!lines[i].includes('working-directory/change')) continue;
    const event = JSON.parse(lines[i]);
    if (event.type !== 'working-directory/change') continue;
    const old = event.data.cwd;
    fields(event.data, move, 'cwd');
    if (old !== event.data.cwd) lines[i] = JSON.stringify(event);
  }
  const content = lines.join('\n');
  if (content !== text) await fs.writeFile(file, content);
  return { id: header.id, group: projectKey(header.cwd) };
}

async function entries(dir) {
  return fs.readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
}

async function rebaseSessions(root, move) {
  const planned = [];
  const seen = new Set();
  for (const project of (await entries(root)).filter(entry => entry.isDirectory())) {
    const dir = path.join(root, project.name);
    for (const session of (await entries(dir)).filter(entry => entry.isDirectory())) {
      const sessionDir = path.join(dir, session.name);
      const logs = (await entries(sessionDir)).filter(entry => /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(entry.name));
      let sessionMeta;
      for (const log of logs) {
        if (!log.isFile() || log.name.endsWith('.zstd')) throw Error(`跨目录恢复要求 Mentory 使用的无压缩 DSH 会话：${session.name}`);
        const result = await rebaseLog(path.join(sessionDir, log.name), project.name, move);
        if (sessionMeta && (result.id !== sessionMeta.id || result.group !== sessionMeta.group)) {
          throw Error(`同一会话的历史版本身份或目录不一致：${session.name}`);
        }
        sessionMeta = result;
      }
      if (!sessionMeta) continue;
      if (seen.has(sessionMeta.id)) throw Error(`发现重复的 DSH 会话：${session.name}`);
      seen.add(sessionMeta.id);
      if (sessionMeta.group !== project.name) {
        planned.push({ source: sessionDir, target: path.join(root, sessionMeta.group, session.name) });
      }
    }
  }
  if (!planned.length) return seen.size;
  const moving = await fs.mkdtemp(path.join(root, '.relocation-'));
  for (const [i, record] of planned.entries()) await fs.rename(record.source, path.join(moving, String(i)));
  for (const [i, record] of planned.entries()) {
    await fs.mkdir(path.dirname(record.target), { recursive: true, mode: 0o700 });
    // A target could contain an unfinished or foreign session. Preserve it by
    // failing the staged recovery instead of replacing an existing directory.
    if (await fs.lstat(record.target).catch(error => { if (error.code !== 'ENOENT') throw error; })) {
      throw Error(`迁移目标已有同名 DSH 会话目录：${path.basename(record.target)}`);
    }
    await fs.rename(path.join(moving, String(i)), record.target);
  }
  await fs.rmdir(moving);
  for (const dir of new Set(planned.map(record => path.dirname(record.source)))) {
    await fs.rmdir(dir).catch(error => { if (error.code !== 'ENOTEMPTY') throw error; });
  }
  return seen.size;
}

export function pathRelocation(sources, to) {
  const roots = [...sources].sort((left, right) => right.length - left.length);
  return value => {
    if (!path.isAbsolute(value)) return value;
    const match = roots.find(root => within(root, value));
    return match === undefined ? value : path.join(to, path.relative(match, value));
  };
}

export async function relocateWorkspace(stage, sources, to) {
  if (sources[0] === to) return { relocated: false };
  const move = pathRelocation(sources, to);
  await rewriteJson(path.join(stage, 'state.json'), state => rebaseProduct(state, move), true);
  const submissions = path.join(stage, 'submissions');
  for (const entry of await entries(submissions)) {
    if (entry.isFile() && entry.name.endsWith('.json')) {
      await rewriteJson(path.join(submissions, entry.name), state => fields(state, move, 'imagePath'));
    }
  }
  await rewriteJson(path.join(stage, 'harness', 'bot', 'state.json'), state => rebaseRoster(state, move));
  await rewriteJson(path.join(stage, 'harness', 'storages', 'workspace.json'), state => {
    for (const entry of Object.values(state.tables?.workspaces ?? {})) fields(entry, move, 'path');
  });
  const sessions = await rebaseSessions(path.join(stage, 'harness', 'sessions'), move);
  return { relocated: true, sessions };
}
