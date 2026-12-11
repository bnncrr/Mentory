import { materialIndex } from './material-index.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { collectionFilePath, hasCollectionFile } from './source-collections.mjs';
import { materialText } from './reader.mjs';
import { materialMimeTypes, materialRename } from './material-types.mjs';

const failure = (message, status = 400) => Object.assign(new Error(message), { status });
const docTitles = { 'AGENTS.md': '授课约定', 'LEARNING.md': '学习进度与记录', 'INDEX.md': '资料索引' };
const isCourseNote = name => /^[^.\/][^\/]*\.md$/iu.test(name);

function metadata(file) {
  if (!file || typeof file !== 'object') return file;
  const {text, ...rest} = file;
  return rest;
}
export function librarySummary(value) {
  for (const course of value.courses || (value.course ? [value.course] : [])) {
    course.shelves = materialIndex(course).shelves;
    course.materials = (course.materials || course.files || []).map(metadata);
    delete course.files;
  }
  if (value.advisorFiles) value.advisorFiles = value.advisorFiles.map(metadata);
  for (const message of value.messages || []) {
    if (Array.isArray(message.attachments)) message.attachments = message.attachments.map(metadata);
  }
  return value;
}
export async function materialExcerpt(store, courseId, materialId) {
  const course = courseId && courseId!=='advisor' && store.getCourse(courseId);
  const file = course ? [...course.materials, ...(course.materialHistory || [])].find(f=>f.id===materialId) : store.getAdvisorMaterial(materialId,{includeTrash:true});
  if (!file) throw failure('当前文件夹中找不到这份资料',404);
  const source = await materialText(file);
  return {text:source.slice(0,50000), truncated:source.length > 50000};
}

export function directoryTrash(course,materialTrash) {
  const current=new Set((course.collections||[]).map(c=>c.id));
  const assets=Object.entries(course.assetEdits||{}).filter(([id,edit])=>current.has(id.split(':',2)[1]) && edit.removedAt&&!edit.removedIn);
  return [
    ...(course.trashedFolders||[]).map(({id,path,removedAt})=>({id,name:path,removedAt,folder:true})),
    ...materialTrash.filter(file=>!file.removedIn),
    ...assets.map(([id,edit])=>({id,name:edit.name||path.posix.basename(id.split(':').slice(2).join(':')),removedAt:edit.removedAt})),
  ];
}

export async function courseLibrary(store, courseId) {
  const course = store.getCourse(courseId);
  const folder = await fs.readdir(course.workDir, { withFileTypes: true });
  const order = Object.keys(docTitles);
  const notes = folder.filter(item => item.isFile() && isCourseNote(item.name));
  const documents = (await Promise.all(notes.map(async ({name}) => {
    const stat = await fs.lstat(path.join(course.workDir,name),{bigint:true}).catch(error=>{
      if(error.code!=='ENOENT')throw error;
    });
    if(!stat?.isFile())return null;
    return {name, title:docTitles[name] || name.slice(0,-3), revision:String(stat.mtimeNs),
      url:`/files/courses/${encodeURIComponent(course.id)}/${encodeURIComponent(name)}`};
  }))).filter(Boolean);
  documents.sort((a, b) => (order.includes(a.name) ? order.indexOf(a.name) : order.length) - (order.includes(b.name) ? order.indexOf(b.name) : order.length) || a.name.localeCompare(b.name, 'zh-CN'));
  return { documents, trash: directoryTrash(course,store.getMaterialTrash(courseId)), ...materialIndex(course) };
}

export async function libraryFileInfo(store, relativePath) {
  if (relativePath === 'AGENTS.md') return { name: relativePath };
  if (/^submissions\/[a-z\d-]+\.png$/i.test(relativePath)) return {};
  const match = /^(?:courses\/([^/]+)|headteacher)\/(.+)$/.exec(relativePath);
  if (!match) return false;
  const [, courseId, file] = match;
  if(file.split('/').some(segment=>!segment||segment.startsWith('.')))return null;
  const course=courseId && store.getCourse(courseId);
  const filename=path.join(course ? course.workDir : path.join(store.dataDir,'headteacher'),file);
  if (courseId && (isCourseNote(file) || ['boards/current.json', 'skills/onboarding/SKILL.md', 'skills/teaching/SKILL.md'].includes(file))) {
    return {filename};
  }
  const collection = /^source-collections\/([0-9a-f]{64})\/(.+)$/.exec(file);
  if (courseId && collection && !collection[2].split('/').some(s=>!s||s.startsWith('.')) && await hasCollectionFile(store,courseId,collection[1],collection[2]))
    return {filename:collectionFilePath(course,collection[1],collection[2]),name:path.basename(file),
      download:!Object.hasOwn(materialMimeTypes,path.extname(file).toLowerCase())};
  for(const group of course?.collections??[]){
    if(group.mount && file.startsWith(group.mount+'/') &&
      await hasCollectionFile(store,courseId,group.id,file.slice(group.mount.length+1)))
      return {filename,name:path.basename(file)};
  }
  const metadata=store.materialFileInfo(courseId,file);
  return metadata && {...metadata,filename};
}

export function changeMaterial(draft, dataDir, { courseId, materialId, action, name }) {
  const course = courseId ? draft.courses.find(c => c.id === courseId) : null;
  if (courseId && !course) throw failure('没有找到这门课程', 404);
  const materials = course ? course.materials : draft.advisorFiles;
  const allTrash = draft.materialTrash ||= {};
  const trash = allTrash[courseId || 'advisor'] ||= [];
  const active = materials.find(m => m.id === materialId && (courseId || !m.locationCourseId));
  const removed = trash.find(m => m.id === materialId);
  if (!active && !removed) throw failure('这份资料不在当前文件夹中', 404);
  if (action === 'rename') {
    if (!active) throw failure('先恢复这份资料，再修改名称', 409);
    active.name=materialRename(name,active.name);
  } else if (action === 'trash') {
    if (!active) return removed;
    trash.push({ ...active, removedAt: new Date().toISOString() });
    materials.splice(materials.indexOf(active), 1);
  } else if (action === 'restore') {
    if (active) return active;
    const dir = course?.workDir || path.join(dataDir, 'headteacher');
    if (removed.relativePath) removed.path = path.join(dir, removed.relativePath);
    if (removed.textRelativePath) removed.textPath = path.join(dir, removed.textRelativePath);
    delete removed.removedAt;
    delete removed.removedIn;
    materials.push(removed);
    trash.splice(trash.indexOf(removed), 1);
  } else throw failure('不支持的资料操作');
  if (course) course.updatedAt = new Date().toISOString();
  return active || removed;
}

export function manageMaterial(store, args, includeFile = false) {
  return store.mutate(async draft => {
    let file;
    const course=args.courseId && draft.courses.find(c=>c.id===args.courseId);
    const materials=args.courseId?course?.materials:draft.advisorFiles, scope=args.courseId||'advisor';
    const active=materials?.find(f=>f.id===args.materialId && (args.courseId || !f.locationCourseId));
    const removed=draft.materialTrash?.[scope]?.find(f=>f.id===args.materialId);
    if((args.courseId || typeof (active||removed)?.indexSection==='string') && ['rename','restore','trash'].includes(args.action)){
      if(args.action==='restore' && active || args.action==='trash' && removed)file=active||removed;
      else {
        const {applyDirectoryAction}=await import('./library-directory.mjs');
        const action={rename:'renameFile',restore:'restoreFile',trash:'trashFile'}[args.action];
        await applyDirectoryAction(draft,store.dataDir,scope,{action,id:args.materialId,name:args.name});
        file=materials.find(f=>f.id===args.materialId) || draft.materialTrash?.[scope]?.find(f=>f.id===args.materialId);
      }
    }else file=changeMaterial(draft, store.dataDir, args);
    return includeFile ? file : {id:file.id,action:args.action};
  });
}
