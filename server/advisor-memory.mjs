import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {teacherBinding} from './runtime/native-ownership.mjs';
import {botHostUrl} from './package-paths.mjs';

const format = new URL('memory-entries.js', botHostUrl);
const day = new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit' });
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const descriptorPath = handle => handle.path ?? '/proc/self/fd/' + handle.fd;

async function openDirectory(directory) {
  if (process.platform === 'linux') return openOptional(directory, directoryFlags);
  // Other systems lack Linux's directory-descriptor paths. Verify the whole
  // resolved path at each traversal and check the open file against its entry.
  const stat = await optionalStat(directory);
  if (!stat?.isDirectory() || await realpath(directory) !== directory) return null;
  return {
    path: directory,
    stat: () => lstat(directory, {bigint:true}),
    [Symbol.asyncDispose]() {},
  };
}

async function openOptional(filename, flags) {
  try {
    return await open(filename, flags);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null;
    throw error;
  }
}

// Keep every Linux directory pinned while resolving its child. Even a symlink
// substituted after enumeration cannot redirect a read to another workspace.
async function childDirectory(parent, child, create) {
  if (!parent) return null;
  const path = join(descriptorPath(parent), child);
  if (create) await mkdir(path, {mode:0o700}).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  return openDirectory(path);
}

async function openWorkspaceDirectory(dataDir) {
  if (process.platform === 'linux') return openDirectory(dataDir);
  const directory = await realpath(resolve(dataDir)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  return directory ? openDirectory(directory) : null;
}

async function memoryRoot(dataDir, create = false) {
  await using space = await openWorkspaceDirectory(dataDir);
  await using harness = await childDirectory(space, 'harness', create);
  await using host = await childDirectory(harness, 'bot', create);
  return await childDirectory(host, 'memory', create);
}

// A document name is one directory entry, including names from older or
// manually maintained workspaces. No client-supplied name chooses a directory.
function isDocumentName(name) {
  return typeof name === 'string' && name.length > 3 && name.endsWith('.md') && !/[/\\\u0000-\u001f]/.test(name);
}

async function withDocument(directory, name, read) {
  if (!directory) return null;
  const path = join(descriptorPath(directory), name);
  const expected = directory.path ? await optionalStat(path) : null;
  if (directory.path && (!expected?.isFile() || await realpath(path) !== path)) return null;
  await using handle = await openOptional(path, fileFlags);
  if (!handle) return null;
  const stat = await handle.stat({bigint:true});
  if (!stat.isFile() || stat.nlink !== 1n || expected && (stat.dev !== expected.dev || stat.ino !== expected.ino)) return null;
  return await read(handle,stat);
}

async function documentsIn(directory, {main, includeContent}) {
  if (!directory) return [];
  const files = (await readdir(descriptorPath(directory), {withFileTypes:true}))
    .filter(entry => entry.isFile() && isDocumentName(entry.name))
    .map(entry => entry.name)
    .sort((a,b) => a === main ? -1 : b === main ? 1 : a.localeCompare(b, 'zh-CN'));
  const result = [];
  for (const name of files) {
    if (includeContent==='main' && name!==main) { result.push({name}); continue; }
    const file = await withDocument(directory, name, async (handle,stat) => {
      const text = await handle.readFile('utf8');
      if (includeContent) return {name, text};
      // The native empty index is boilerplate. Preserve every other Markdown
      // document, including handwritten prose and old entries without metadata.
      const body = text.trim();
      if (!body || (name === main && /^# Memory\s+## Index$/.test(body))) return null;
      return {name, revision:[stat.ino,stat.mtimeNs,stat.ctimeNs,stat.size].join('-')};
    });
    if (file) result.push(file);
  }
  return result;
}

export async function readNativeRoster(dataDir) {
  await using space = await openWorkspaceDirectory(dataDir);
  await using harness = await childDirectory(space,'harness');
  await using host = await childDirectory(harness,'bot');
  if (!host) return null;
  try {
    const roster = await withDocument(host,'state.json',async handle=>JSON.parse(await handle.readFile('utf8')));
    if (roster?.bots && typeof roster.bots === 'object' && !Array.isArray(roster.bots)) return roster;
    if (!roster && !await optionalStat(join(descriptorPath(host),'state.json'))) return null;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw Object.assign(new Error('无法读取原生老师的设置。请稍后重试。'),{status:503});
}

async function scopeOwners(store, courseId) {
  const roster = await readNativeRoster(store.dataDir);
  // An archive with no native roster can still expose its original documents
  // under the saved classroom scope. A present roster is authoritative.
  const botId = teacher => roster ? teacherBinding(roster,teacher).bot?.id : teacher.runtimeBotId;
  if (!courseId) return [{scope:'personal',botId:botId(store.getTeacher('advisor'))}, {scope:'team',team:true}];
  return store.getCourseTeachers(courseId).map(teacher => ({
    scope:teacher.id, ownerName:teacher.name, botId:botId(teacher),
  }));
}

async function openScope(root, owner, create = false) {
  if (!root) return null;
  if (owner.team) return childDirectory(root,'team',create);
  const id = owner.roomId ?? owner.botId;
  if (typeof id !== 'string' || !id) return null;
  // Match the pinned host's scope folder for nonstandard session IDs.
  const safeId = /^[\w-]{1,128}$/.test(id) ? id : createHash('sha256').update(id).digest('hex').slice(0, 32);
  await using scopes = await childDirectory(root,owner.roomId?'groups':'bots',create);
  return await childDirectory(scopes,safeId,create);
}

const optionalStat = file => lstat(file,{bigint:true}).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});
const seedFile = /^\.mindalong-empty-memory-[a-f0-9-]{36}\.tmp$/;

async function initializeMain(directory, name, template) {
  if (!directory) return;
  const path = descriptorPath(directory), main = join(path,name);
  const existing = await optionalStat(main);
  // The store serializes initialization and native identity binding. A crash
  // can leave our temporary link behind, even after the complete Markdown
  // was published. Remove just those reserved staging names on the next pass.
  if (!existing || existing.nlink > 1n) {
    for (const staged of await readdir(path,{withFileTypes:true})) {
      if (staged.isFile() && seedFile.test(staged.name)) await unlink(join(path,staged.name));
    }
  }
  if (existing) return;
  const staging = join(path,'.mindalong-empty-memory-'+randomUUID()+'.tmp');
  await using handle = await open(staging,'wx',0o600);
  try {
    await handle.writeFile(template);
    await handle.sync();
    // link(2) publishes the complete file only if the destination still does
    // not exist. A simultaneous upstream remember always keeps its contents.
    await link(staging,main).catch(error => { if (error.code !== 'EEXIST') throw error; });
  } finally {
    await unlink(staging);
  }
}

export async function ensureMemoryMainFiles(dataDir, {botIds = []}) {
  const owners = [...new Set(botIds.filter(id=>typeof id==='string' && id))].map(botId=>({botId}));
  if (!owners.length) return;
  await using root = await memoryRoot(dataDir,true);
  if (!root) return;
  // Upstream alone owns recovery of interrupted writes.
  if (await optionalStat(join(descriptorPath(root),'pending.json'))) return;
  const {MAIN,EMPTY_MAIN} = await import(format);
  for (const owner of owners) {
    await using directory = await openScope(root,owner,true);
    await initializeMain(directory,MAIN,EMPTY_MAIN);
  }
}

const saving = () => Object.assign(new Error('长期记忆的保存尚未完成，请稍后重新打开。'), {status:503});
const missing = () => Object.assign(new Error('没有找到这份记忆文件。'), {status:404});

async function withSnapshot(store, read) {
  await using root = await memoryRoot(store.dataDir);
  if (!root) return read(null);
  // DS Bot creates pending.json before a multi-file change and removes it
  // after commit. Detect changes during reads too; never repair or mix commits.
  const before = await root.stat({bigint:true});
  const pending = await optionalStat(join(descriptorPath(root), 'pending.json'));
  if (pending) throw saving();
  const result = await read(root);
  if ((await root.stat({bigint:true})).ctimeNs !== before.ctimeNs) throw saving();
  return result;
}

export async function readScopedMemoryDocuments(dataDir, owner, {indexOnly=false}={}) {
  const {MAIN} = await import(format);
  return withSnapshot({dataDir}, async root => {
    await using directory = await openScope(root, owner);
    return await documentsIn(directory, {main:MAIN, includeContent:indexOnly?'main':true});
  });
}

const studentPointer = /^student-message:([\p{L}\p{N}_-]+):([\w-]{1,128})$/u;
export const directStudentMessage = message => message?.role==='user' && !message.source && !message.continuationOf;
export const memoryStudentPointer = (teacherId,messageId) => 'student-message:'+teacherId+':'+messageId;

function memoryOrigin(store,pointer) {
  const match=studentPointer.exec(pointer);
  if(!match)return null;
  const [,teacherId,messageId]=match;
  try {
    const message=store.getMessage?.(teacherId,messageId);
    return directStudentMessage(message)?{teacherId,message}:null;
  } catch(error) {
    if (error.status===404)return null;
    throw error;
  }
}

export function activeTeamEntry(store,entry) {
  return /^student-message:advisor:/.test(entry.meta.source??'') &&
    memoryOrigin(store,entry.meta.source)?.teacherId==='advisor';
}


export async function readAdvisorMemory(store) {
  const {MAIN, parseMemory, isExpired} = await import(format);
  const today = day.format(Date.now());
  const result = {personal:[], team:[]};
  const [personal,team] = await scopeOwners(store);
  for(const [kind,owner] of [['personal',personal],['team',team]]){
    const files=await readScopedMemoryDocuments(store.dataDir,owner);
    for(const {name,text} of files){
      const topic=name===MAIN?null:name.slice(0,-3);
      for(const entry of parseMemory(text).entries){
        if(!isExpired(entry,today) && (kind!=='team'||activeTeamEntry(store,entry)))
          result[kind].push({text:entry.text,topic,source:entry.meta.source||null});
      }
    }
  }
  return result;
}

export async function listMemoryFiles(store, courseId) {
  const {MAIN,parseMemory} = await import(format);
  const route = courseId ? '/api/courses/'+encodeURIComponent(courseId) : '/api/advisor';
  const workspace = store.getWorkspace().id;
  return withSnapshot(store, async root => {
    const files = [];
    for (const owner of await scopeOwners(store,courseId)) {
      await using directory = await openScope(root,owner);
      for (const {name,revision} of await documentsIn(directory,{main:MAIN,includeContent:false})) {
        const url = route + '/memory/file?' + new URLSearchParams({scope:owner.scope, name, workspace});
        const shared=owner.team && await withDocument(directory,name,async handle=>
          parseMemory(await handle.readFile('utf8')).entries.some(entry=>activeTeamEntry(store,entry)));
        if (owner.team && !shared) continue;
        files.push({scope:owner.scope, ownerName:owner.ownerName, name, exists:true, revision, url});
      }
    }
    return {files};
  });
}

export async function readMemoryFile(store, courseId, scope, name) {
  const owner = (await scopeOwners(store, courseId)).find(owner => owner.scope === scope);
  if (!owner || !isDocumentName(name)) throw missing();
  const {parseMemory} = await import(format);
  const bytes = await withSnapshot(store, async root => {
    await using directory = await openScope(root, owner);
    return await withDocument(directory, name, async handle => {
      const data = await handle.readFile();
      return owner.team && !parseMemory(data.toString('utf8')).entries.some(entry => activeTeamEntry(store, entry))
        ? null : data;
    });
  });
  if (bytes === null) throw missing();
  return bytes;
}

export async function readMemorySource(store, courseId, scope, name, pointer) {
  const bytes=await readMemoryFile(store,courseId,scope,name);
  const teacherId=courseId ? scope : 'advisor';
  const {parseMemory}=await import(format);
  const matching=parseMemory(bytes.toString('utf8')).entries.filter(entry=>
    entry.meta.source===pointer);
  if(!matching.length)throw missing();
  const origin=memoryOrigin(store,pointer);
  if(origin){
    const selected=origin.message.contextReferences?.some(ref=>ref.type==='teacher' && ref.id===teacherId);
    if(scope==='team'?origin.teacherId==='advisor':origin.teacherId===teacherId || origin.teacherId==='advisor' && selected)
      return {teacherId:origin.teacherId,messageId:origin.message.id};
  }
  throw Object.assign(new Error('这条记忆的原聊天消息无法核对。'),{status:404});
}
