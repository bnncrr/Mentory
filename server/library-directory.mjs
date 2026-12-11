import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {collectionNames,directoryEntries,directoryFolders,joinDirectory,normalizeDirectory,parentDirectory,pathParts,sortEntries,withinDirectory} from '../public/material-index.js';
import {changeMaterial} from './course-library.mjs';
export {directoryTrash} from './course-library.mjs';
import {materialRename} from './material-types.mjs';

const failure=(message,status=400)=>Object.assign(new Error(message),{status});
const pageSize=60;

export function advisorDirectory(library,materials,workDir){
  return {...library,id:'advisor',name:'班主任空间',workDir,
    materials:materials.filter(file=>!file.locationCourseId)};
}

// Manifests are immutable and content-addressed. Cache only their companion image metadata.
const catalogs=new Map();
export async function directoryState(course) {
  const sources=await Promise.all((course.collections||[]).filter(c=>c.assets).map(c=>{
    const file=path.join(course.workDir,'source-collections',c.id+'.json');
    if(!catalogs.has(file)){
      if(catalogs.size>=24)catalogs.delete(catalogs.keys().next().value);
      const pending=fs.readFile(file,'utf8').then(raw=>({id:c.id,name:c.name,
        files:JSON.parse(raw).files.filter(f=>f.asset).map(({relative,size,asset})=>({relative,size,asset}))}));
      catalogs.set(file,pending);pending.catch(()=>catalogs.delete(file));
    }
    return catalogs.get(file);
  }));
  const entries=directoryEntries(course,sources), folders=directoryFolders(course,entries);
  const hash=createHash('sha256');
  for(const row of entries)hash.update(JSON.stringify([row.id,row.path]));
  hash.update(JSON.stringify(course.libraryFolders||[]));
  for(const source of course.collections||[]){
    if(source.emptyDirectories?.length)hash.update(JSON.stringify([source.id,source.emptyDirectories]));
  }
  return {entries,folders,revision:hash.digest('hex')};
}

// Validate against the current course inside the caller's write transaction.
export async function assertDirectoryPlacement(course,folder,name){
  const {entries,folders}=await directoryState(course);
  if(!folders.has(folder))throw failure('目标文件夹已移动或移除。请重新选择位置。',409);
  const dest=joinDirectory(folder,name);
  if(folders.has(dest)||entries.some(entry=>entry.path===dest))throw failure('这个位置已经有同名文件或文件夹。',409);
}

export async function browseDirectory(store,courseId,{path:current='',query='',offset=0}={}) {
  const course=courseId==='advisor'?store.getAdvisorDirectory():store.getCourse(courseId), tree=await directoryState(course);
  // A reader may reopen the folder it bookmarked before the archive was lifted.
  if(current && !tree.folders.has(current)){
    const names=collectionNames(course);
    for(const source of course.collections||[]){
      if(!source.contentsOnly)continue;
      const parent=course.collectionParents?.[source.id] || '', oldRoot=joinDirectory(parent,names.get(source.id));
      if(!withinDirectory(current,oldRoot))continue;
      const next=joinDirectory(parent,current.slice(oldRoot.length+1));
      if(tree.folders.has(next)){current=next;break;}
    }
  }
  // Another teacher can move the open folder while its page is visible.
  while(current && !tree.folders.has(current))current=parentDirectory(current);
  const directories=[...tree.folders.keys()].sort((a,b)=>a.localeCompare(b,'zh-CN',{numeric:true}));
  const needle=String(query).trim().toLocaleLowerCase();
  const matches=value=>value.toLocaleLowerCase().includes(needle);
  const folders=directories.filter(dir=>dir&&(needle?matches(dir):parentDirectory(dir)===current)).map(dir=>({name:pathParts(dir).at(-1),path:dir,count:tree.folders.get(dir)}));
  const files=tree.entries.filter(entry=>needle?matches(entry.path)||entry.sourcePaths.some(matches):entry.folder===current).sort(sortEntries);
  const total=folders.length+files.length;
  const start=Math.min(total,Math.max(0,Number(offset)||0)), end=start+pageSize;
  return {path:current,revision:tree.revision,directories,folders:folders.slice(start,end),files:files.slice(Math.max(0,start-folders.length),Math.max(0,end-folders.length)),total,more:end<total};
}

export function directoryAction(store,courseId,input) {
  return store.mutate(draft=>applyDirectoryAction(draft,store.dataDir,courseId,input));
}

export async function applyDirectoryAction(draft,dataDir,courseId,input){
  const advisor=courseId==='advisor', advisorLibrary=advisor?(draft.advisorLibrary ||= {}):null;
  const course=advisor?advisorDirectory(advisorLibrary,draft.advisorFiles,path.join(dataDir,'headteacher')):draft.courses.find(c=>c.id===courseId);
  if(!course)throw failure('没有找到这门课。',404);
  const {entries,folders,revision}=await directoryState(course);
  if(input.expectedRevision && input.expectedRevision!==revision)throw failure('目录已被更新，请重新打开后再整理。',409);
  const byId=new Map(entries.map(f=>[f.id,f])), byPath=new Set(entries.map(f=>f.path));
  const active=new Map(course.materials.map(f=>[f.id,f])), actions=input.action;
  const existingFolders=new Set(course.libraryFolders||[]);
  const needParent=dir=>{if(!folders.has(dir))throw failure('目标文件夹已移动或移除。',409);};
  const collided=(dir,except)=>byPath.has(dir)&&dir!==except;
  function assetEdit(id){
    course.assetEdits ||= {};
    return course.assetEdits[id] ||= {};
  }
  function changeFolder(entry,folder){
    if(entry.asset)assetEdit(entry.id).section=folder;
    else active.get(entry.id).indexSection=folder;
  }
  function remove(entry,group){
    if(entry.asset){
      const edit=assetEdit(entry.id);edit.removedAt=new Date().toISOString();
      if(group)edit.removedIn=group;
    }else{
      const removed=changeMaterial(draft,dataDir,{courseId:advisor?null:courseId,materialId:entry.id,action:'trash'});
      if(group)draft.materialTrash[courseId].find(item=>item.id===removed.id).removedIn=group;
    }
  }
  function restore(id,group){
    if(id.startsWith('entry:')){
      const edit=course.assetEdits?.[id];
      if(!edit?.removedAt || group && edit.removedIn!==group)return;
      delete edit.removedAt;delete edit.removedIn;
      if(!Object.keys(edit).length)delete course.assetEdits[id];
    }else{
      const removed=draft.materialTrash?.[courseId]?.find(item=>item.id===id);
      if(!removed || group && removed.removedIn!==group)return;
      delete removed.removedIn;changeMaterial(draft,dataDir,{courseId:advisor?null:courseId,materialId:id,action:'restore'});
      if(advisor)course.materials.push(removed);
    }
  }
  if(actions==='mkdir'){
    const dir=normalizeDirectory(input.path);needParent(parentDirectory(dir));
    if(!dir || folders.has(dir)||byPath.has(dir))throw failure('这个位置已经有同名文件或文件夹。',409);
    existingFolders.add(dir);
  }else if(actions==='liftFolder'){
    if(advisor)throw failure('班主任空间的文件夹可以移动和改名。');
    const from=input.path;
    if(!from || !folders.has(from))throw failure('原文件夹已移动或移除。',409);
    const parent=parentDirectory(from);
    const lifted=dir=>joinDirectory(parent,dir.slice(from.length+1));
    // Check all immediate children before changing anything. A same-named
    // directory at the destination may belong to a different import.
    const children=[...folders.keys()].filter(dir=>dir && parentDirectory(dir)===from);
    for(const row of entries)if(row.folder===from)children.push(row.path);
    for(const child of children){
      const dest=lifted(child);
      if(folders.has(dest)||byPath.has(dest))throw failure('上一级已有同名文件或文件夹：'+dest,409);
    }
    const names=collectionNames(course);
    for(const collection of course.collections||[]){
      const mount=course.collectionParents?.[collection.id] || '';
      if(!collection.contentsOnly && joinDirectory(mount,names.get(collection.id))===from){
        collection.contentsOnly=true;
      }else if(withinDirectory(mount,from)){
        course.collectionParents[collection.id]=lifted(mount);
      }
    }
    // Imported books and figures inherit their new location from one source.
    // Only explicitly organized files that still need moving get overrides.
    const inherited=new Map((await directoryState(course)).entries.map(row=>[row.id,row.folder]));
    for(const row of entries){
      if(!withinDirectory(row.folder,from))continue;
      const dest=lifted(row.folder);
      if(inherited.get(row.id)!==dest)changeFolder(row,dest);
    }
    const nested=[...existingFolders].filter(dir=>withinDirectory(dir,from));
    for(const dir of nested)existingFolders.delete(dir);
    for(const dir of nested)if(dir!==from)existingFolders.add(lifted(dir));
    if(parent)existingFolders.add(parent);
  }else if(actions==='moveFolder'||actions==='trashFolder'){
    const from=folders.has(input.path)?input.path:normalizeDirectory(input.path);
    if(!from || !folders.has(from))throw failure('原文件夹已移动或移除。',409);
    const members=entries.filter(entry=>withinDirectory(entry.folder,from));
    const nested=[...existingFolders].filter(dir=>withinDirectory(dir,from));
    if(actions==='moveFolder'){
      const to=normalizeDirectory(input.to);if(from===to)return {path:to};
      if(!to || withinDirectory(to,from))throw failure('请选择原文件夹以外的位置。');
      needParent(parentDirectory(to));
      if(folders.has(to)||byPath.has(to))throw failure('目标位置已有同名文件或文件夹。',409);
      for(const entry of members)changeFolder(entry,to+entry.folder.slice(from.length));
      for(const dir of nested){existingFolders.delete(dir);existingFolders.add(to+dir.slice(from.length));}
      existingFolders.add(to);
    }else{
      const id=randomUUID(), removedAt=new Date().toISOString();
      for(const entry of members)remove(entry,id);
      for(const dir of nested)existingFolders.delete(dir);
      (course.trashedFolders ||= []).push({id,path:from,folders:nested,ids:members.map(e=>e.id),removedAt});
    }
    if(parentDirectory(from))existingFolders.add(parentDirectory(from));
  }else if(actions==='restoreFolder'){
    const group=course.trashedFolders?.find(g=>g.id===input.id);
    if(!group)throw failure('该文件夹已经恢复，或不在回收站中。',409);
    if(byPath.has(group.path)||folders.has(group.path))throw failure('原位置已有同名文件或文件夹。请先改名或移开，再恢复。',409);
    for(const id of group.ids)restore(id,group.id);
    for(const dir of [group.path,...group.folders])existingFolders.add(dir);
    course.trashedFolders=course.trashedFolders.filter(g=>g!==group);
  }else if(actions==='restoreFile'){
    if(!byId.has(input.id) && !course.assetEdits?.[input.id]?.removedAt && !draft.materialTrash?.[courseId]?.some(f=>f.id===input.id))throw failure('这份文件不在回收站。',404);
    if(course.assetEdits?.[input.id]?.removedIn || draft.materialTrash?.[courseId]?.some(f=>f.id===input.id&&f.removedIn))throw failure('请在回收站中恢复包含这份文件的文件夹。',409);
    restore(input.id);
  }else{
    const entry=byId.get(input.id);
    if(!entry)throw failure('这份文件已移除，请刷新目录。',409);
    if(input.expectedFolder!=null&&input.expectedFolder!==entry.folder)throw failure('文件位置已经改变。',409);
    if(actions==='trashFile'){
      remove(entry);if(entry.folder)existingFolders.add(entry.folder);
    }else if(actions==='moveFile'){
      const dest=folders.has(input.to)?input.to:normalizeDirectory(input.to);needParent(dest);
      const next=joinDirectory(dest,entry.name);
      if(folders.has(next)||collided(next,entry.path))throw failure('目标位置已有同名文件或文件夹。',409);
      changeFolder(entry,dest);
      if(entry.folder)existingFolders.add(entry.folder);
    }else if(actions==='renameFile'){
      const next=materialRename(input.name,entry.name),destination=joinDirectory(entry.folder,next);
      if(folders.has(destination)||collided(destination,entry.path))throw failure('这个位置已经有同名文件或文件夹。',409);
      if(entry.asset)assetEdit(entry.id).name=next;
      else active.get(entry.id).name=next;
    }else throw failure('不支持的目录操作。');
  }
  course.libraryFolders=[...existingFolders];
  if(actions==='restoreFile'||actions==='restoreFolder'){
    const restored=await directoryState(course);
    const conflict=restored.entries.some(f=>!byId.has(f.id)&&(byPath.has(f.path)||folders.has(f.path)))
      || [...restored.folders.keys()].some(dir=>!folders.has(dir)&&byPath.has(dir));
    if(conflict)throw failure('原位置已有同名文件或文件夹。请先改名或移开，再恢复。',409);
  }
  course.updatedAt=new Date().toISOString();
  if(advisor)Object.assign(advisorLibrary,{libraryFolders:course.libraryFolders,trashedFolders:course.trashedFolders,updatedAt:course.updatedAt});
  return {action:actions};
}
