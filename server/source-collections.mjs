import fs from 'node:fs/promises';
import { createReadStream, constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import MarkdownIt from 'markdown-it';
import { indexOriginal } from './materials.mjs';
import { isCredentialMaterialName, isMaterialImage, materialExtraction, materialMimeTypes, maxMaterialBytes } from './material-types.mjs';
import { normalizeDirectory } from '../public/material-index.js';
import { atomicWrite } from './store.mjs';
import {collectionChanges, replaceSource} from './source-revisions.mjs';

const invalid = (message,status=400,code) => Object.assign(new Error(message),{status,code});
const compare = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const encodePath = value => value.split('/').map(encodeURIComponent).join('/');
const pending = new Map();
const markdown=new MarkdownIt({html:false});
const collectionOrigin='https://collection.invalid';
function referencedImage(source,reference){
  if(!reference || /^(?:[a-z][a-z\d+.-]*:|\/|\\)/i.test(reference))return;
  try {
    const url=new URL(reference,collectionOrigin+'/tree/'+encodePath(source));
    if(url.origin!==collectionOrigin || !url.pathname.startsWith('/tree/'))return;
    const parts=url.pathname.slice(6).split('/').map(decodeURIComponent);
    if(parts.some(part=>!part || /[\/\\\0]/.test(part)))return;
    return parts.join('/');
  } catch { return; }
}
async function markAssets(root,files){
  const images=new Map(files.filter(file=>isMaterialImage(file.relative)).map(file=>[file.relative,file]));
  for(const file of files){
    file.asset=false;
  }
  if(!images.size)return;
  for(const file of files){
    if(!/\.md$/i.test(file.relative) || file.size>maxMaterialBytes)continue;
    const text=await fs.readFile(path.join(root,file.relative),'utf8');
    if(!text.includes('![') || text.includes('\0'))continue;
    for(const token of markdown.parse(text,{}).flatMap(row=>row.children??[])){
      if(token.type!=='image')continue;
      const image=images.get(referencedImage(file.relative,token.attrGet('src')));
      if(image)image.asset=true;
    }
  }
}
const archiveDocumentId=(manifest,file)=>'material-'+createHash('sha256')
  .update(JSON.stringify([manifest.identity??manifest.root,file.relative,file.sha256])).digest('hex').slice(0,32);
async function hashFile(name) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(name)) hash.update(bytes);
  return hash.digest('hex');
}
export async function inspectCollection(directory,{identity,signal,preserveSource,groupAssets=true} = {}) {
  const root = await fs.realpath(directory), files = [], skipped = [], emptyDirectories=[];
  async function visit(dir, reason) {
    const entries=await fs.readdir(dir,{withFileTypes:true});
    if(dir!==root && !entries.length){
      const relative=path.relative(root,dir).split(path.sep).join('/');
      if(reason)skipped.push({relative,reason});
      else emptyDirectories.push(relative);
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      const filename=path.join(dir,entry.name), relative=path.relative(root,filename).split(path.sep).join('/');
      const skip = reason || (entry.name.startsWith('.') || entry.name.startsWith('~$') ? '隐藏或临时项' : !preserveSource && entry.isDirectory() && /^(tmp|temp|__pycache__|node_modules)$/i.test(entry.name) ? '临时或工具目录' : '');
      if (entry.isDirectory()) { if (skip && entry.name.startsWith('.')) { skipped.push({relative,reason:skip}); continue; } await visit(filename,skip); continue; }
      if (skip || !entry.isFile()) { skipped.push({relative,reason:skip || '非普通文件'}); continue; }
      if(isCredentialMaterialName(entry.name)){skipped.push({relative,reason:'凭据文件不能导入'});continue;}
      const size=(await fs.stat(filename)).size;
      if (isMaterialImage(entry.name) && size>maxMaterialBytes) {
        skipped.push({relative,reason:'图片超过 50 MiB'});
        continue;
      }
      files.push({relative,size,sha256:await hashFile(filename)});
    }
  }
  await visit(root,'');
  files.sort((a,b)=>compare(a.relative,b.relative)); skipped.sort((a,b)=>compare(a.relative,b.relative));
  if(groupAssets)await markAssets(root,files);
  emptyDirectories.sort(compare);
  const ids=[2,identity??root,files.map(f=>[f.relative,f.sha256])];
  if(emptyDirectories.length)ids.push(emptyDirectories);
  const fingerprint=createHash('sha256').update(JSON.stringify(ids)).digest('hex');
  return {id:fingerprint,recordLayout:2,root,name:path.basename(root),...(identity && {identity}),files,skipped,
    ...(emptyDirectories.length && {emptyDirectories})};
}
function summary(manifest) {
  const {id,root,name,identity,files,skipped}=manifest;
  return {id,recordLayout:manifest.recordLayout,root,name,...(identity && {identity}),count:files.length,documents:files.filter(f=>!f.asset).length,uniqueDocuments:new Set(files.filter(f=>!f.asset).map(f=>f.sha256)).size,assets:files.filter(f=>f.asset).length,bytes:files.reduce((n,f)=>n+f.size,0),skipped:skipped.length,
    ...(manifest.emptyDirectories && {emptyDirectories:manifest.emptyDirectories})};
}
function importFingerprint(store,courseId,folder,manifest) {
  return createHash('sha256').update(JSON.stringify([store.getWorkspace().id,courseId,folder,manifest.id,
    manifest.skipped,manifest.files.map(file=>[file.relative,file.size,file.asset])])).digest('hex');
}
function importCounts(course,manifest,records) {
  const documents=manifest.files.filter(file=>!file.asset);
  const known=new Set(course.materials.map(file=>file.id));
  const added=documents.filter(file=>!known.has(archiveDocumentId(manifest,file))).length;
  const counts={newDocuments:added,duplicateDocuments:documents.length-added};
  if (records) {
    const unique=documents.map(file=>records.get(archiveDocumentId(manifest,file)));
    const kinds=unique.map(record=>record ? materialExtraction(record) : 'no-text');
    Object.assign(counts,{searchable:kinds.filter(kind=>kind==='searchable').length,
      scannedPdfs:kinds.filter(kind=>kind==='scanned-pdf').length,otherWithoutText:kinds.filter(kind=>kind==='no-text').length});
  }
  return counts;
}
const changed = () => invalid('源目录已变化，请重新盘点后同步。',409,'IMPORT_SOURCE_CHANGED');
function assertDestination(course,source,folder) {
  if (course.archived) throw invalid('课程已归档，恢复后可以继续导入。',403,'UPLOAD_TARGET_UNAVAILABLE');
  const mounted = source && course.collectionParents?.[source.id] || '';
  if (source && folder!==undefined && folder!==mounted)
    throw invalid('这个资料目录已在本课的另一个文件夹。请从原位置同步。',409,'IMPORT_TARGET_CHANGED');
}
const collectionDir = (course,id) => {
  const record=[...course.collections??[],...course.collectionHistory??[]].find(entry=>entry.id===id);
  return path.join(course.workDir,record?.mount??'source-collections/'+id);
};
export function collectionFilePath(course,id,relative){
  return path.join(collectionDir(course,id),relative);
}
const relativeUrl = (course,id,relative) => `/files/courses/${encodeURIComponent(course.id)}/source-collections/${id}/${encodePath(relative)}`;
export async function collectionManifest(store,courseId,id) {
  const course=store.getCourse(courseId);
  if (![...(course.collections || []),...(course.collectionHistory || [])].some(c=>c.id === id)) throw invalid('这个资料目录未在本课归档',404);
  const manifest=JSON.parse(await fs.readFile(path.join(course.workDir,'source-collections',id+'.json'),'utf8'));
  // Earlier importers guessed a category. Relative paths and content hashes are the archive identity.
  for (const file of manifest.files) delete file.group;
  return manifest;
}
// The snapshot can contain several paths with identical content. Preserve paths in
// the directory, while opening an existing indexed document with its usual ID.
export async function collectionCatalog(store,courseId,id) {
  const manifest=await collectionManifest(store,courseId,id);
  const indexed=new Map();
  const course=store.getCourse(courseId);
  const all=[...course.materials,...course.materialHistory || [],...store.getMaterialTrash(courseId)];
  const ids=new Set(all.map(file=>file.id));
  for(const file of all) {
    for(const location of file.locations || []) if(location.collection===id)indexed.set(location.relative,file.id);
  }
  for(const file of manifest.files)file.materialId=indexed.get(file.relative) || (file.asset?'entry:'+id+':'+file.relative:
    (ids.has(file.materialId)?file.materialId:null));
  return manifest;
}
export async function collectionImage(store,course,id) {
  const match=typeof id==='string' && /^entry:([a-f0-9]{64}):(.+)$/s.exec(id);
  if(!match)return null;
  const [,collection,relative]=match;
  const manifest=await collectionManifest(store,course.id,collection);
  const entry=manifest.files.find(file=>file.asset && file.relative===relative);
  if(!entry)return null;
  const dir=collectionDir(course,collection),filename=path.resolve(dir,entry.relative);
  if(!filename.startsWith(dir+path.sep) || await fs.realpath(filename)!==filename)throw invalid('这份归档资料的路径已改变。',409);
  return {id,name:course.assetEdits?.[id]?.name || path.basename(relative),path:filename,url:relativeUrl(course,collection,relative),mime:materialMimeTypes[path.extname(relative).toLowerCase()],sha256:entry.sha256};
}
const manifestPaths = new Map();
export async function hasCollectionFile(store,courseId,id,relative) {
  if (!store.hasSourceCollection(courseId,id))return false;
  const key=JSON.stringify([store.dataDir,courseId,id]);
  if (!manifestPaths.has(key)) {
    const result=collectionManifest(store,courseId,id).then(m=>new Map(m.files.map(f=>[f.relative,f.sha256])));
    manifestPaths.set(key,result);
    result.catch(()=>manifestPaths.delete(key));
  }
  const digest=(await manifestPaths.get(key)).get(relative);
  if(!digest)return false;
  const course=store.getCourse(courseId);
  if([...course.collections??[],...course.collectionHistory??[]].some(entry=>entry.id===id && entry.mount)){
    const {verifyEvidenceFile}=await import('./submission-evidence.mjs');
    const {problem,status}=await verifyEvidenceFile(store.dataDir,collectionFilePath(course,id,relative),digest);
    if(problem)throw invalid(problem+'，请核对归档原件。',status,'ORIGINAL_CHANGED');
  }
  return true;
}
async function importTree(store,courseId,root,folder,expectedId,expectedFingerprint,{identity,signal,preserveSource,snapshot}) {
  const inspect=(location=root)=>inspectCollection(location,{identity,signal,preserveSource,groupAssets:!snapshot});
  const manifest=await inspect(), info=summary(manifest);
  const fingerprint=importFingerprint(store,courseId,folder,manifest);
  if(expectedId && expectedId!==info.id || expectedFingerprint && expectedFingerprint!==fingerprint)throw changed();
  let course=store.getCourse(courseId);
  const matches=c=>identity ? (c.identity??c.id)===identity : c.root===root;
  const sources=(course.collections || []).filter(matches);
  const previous=sources.at(-1);
  assertDestination(course,previous,folder);
  const relativeRoot=path.relative(course.workDir,root).split(path.sep).join('/');
  const inPlace=!snapshot && store.isUploadedOriginal(courseId,relativeRoot);
  if(inPlace)info.mount=relativeRoot;
  // Re-registering a legacy writable mount must freeze its bytes even when
  // the manifest has not changed yet.
  const unchanged=entries=>entries.length===1 && entries[0].id===info.id && entries[0].mount===info.mount;
  if (unchanged(sources)) {
    const materials=new Map([...(course.materialHistory||[]),...course.materials].map(file=>[file.id,file]));
    return {...info,...importCounts(course,manifest,materials),duplicate:true,previewFingerprint:fingerprint};
  }
  if (!manifest.files.length && !sources.length) throw invalid('目录中没有可归档的课程文件',400,'EMPTY_COLLECTION');
  const base=path.join(course.workDir,'source-collections'), dest=inPlace?root:path.join(base,info.id);
  await fs.mkdir(base,{recursive:true});
  const before=previous && await collectionManifest(store,courseId,previous.id);
  const changes=before && collectionChanges(before,manifest);
  const previousByHash=new Map((previous?.mount ? [] : before?.files||[]).map(file=>[file.sha256,path.join(collectionDir(course,previous.id),file.relative)]));
  const stage=inPlace?null:path.join(base,'.staging-'+randomUUID());
  let published=false,committed=false;
  try {
    if(stage){
      await fs.mkdir(stage);
      const byHash=new Map();
      for (const file of manifest.files) {
        signal?.throwIfAborted();
        const target=path.join(stage,file.relative), source=path.join(root,file.relative);
        const [real,sourceStat]=await Promise.all([fs.realpath(source),fs.lstat(source)]);
        if (real !== source || !sourceStat.isFile() || sourceStat.size !== file.size) throw changed();
        await fs.mkdir(path.dirname(target),{recursive:true});
        if (byHash.has(file.sha256)) await fs.link(byHash.get(file.sha256),target);
        else {
          const archived=previousByHash.get(file.sha256);
          // Link only verified, read-only bytes from our own immutable snapshots.
          // A writable source must remain independent.
          const stat=archived && await fs.lstat(archived).catch(error=>{if(error.code!=='ENOENT')throw error;});
          if(stat?.isFile() && !(stat.mode & 0o222) && await fs.realpath(archived)===archived && await hashFile(archived)===file.sha256){
            await fs.link(archived,target);
          }else{
            await fs.copyFile(real,target,constants.COPYFILE_FICLONE);
            if (await hashFile(target)!==file.sha256) throw changed();
            await fs.chmod(target,0o400);
          }
          byHash.set(file.sha256,target);
        }
      }
      for(const relative of manifest.emptyDirectories||[])await fs.mkdir(path.join(stage,relative),{recursive:true});
      if(importFingerprint(store,courseId,folder,await inspect())!==fingerprint)throw changed();
      signal?.throwIfAborted();
      try { await fs.rename(stage,dest);published=true; } catch (error) {
        if (!['EEXIST','ENOTEMPTY'].includes(error.code)) throw error;
        // A reverted source or an interrupted import may already own this
        // fingerprint. Validate it before publishing metadata that points to it.
        for(const file of manifest.files){
          const original=path.join(dest,file.relative);
          if(await fs.realpath(original)!==original || await hashFile(original)!==file.sha256)throw invalid('已有快照与来源校验不符，请先核对归档原件。',409);
        }
      }
    }
    const records=new Map([...store.getMaterialTrash(courseId),...(course.materialHistory||[]),...course.materials].map(f=>[f.id,f]));
    const entries=[];
    for (const file of manifest.files.filter(f=>!f.asset)) {
      signal?.throwIfAborted();
      const materialId=archiveDocumentId(manifest,file);
      file.materialId=materialId;
      let record=records.get(materialId);
      if (!record || !Object.hasOwn(record,'textPath') && record.removedAt) {
        record=await indexOriginal(store,course,{materialId,name:path.basename(file.relative),target:path.join(dest,file.relative),digest:file.sha256,size:file.size,source:'directory',sourcePath:path.join(root,file.relative)});
        records.set(materialId,record);
      }
      entries.push({file,record});
    }
    if(importFingerprint(store,courseId,folder,await inspect())!==fingerprint)throw changed();
    await atomicWrite(path.join(base,info.id+'.json'),JSON.stringify(manifest,null,2));
    const result=await store.mutate(async draft=>{
      signal?.throwIfAborted();
      course=draft.courses.find(c=>c.id===courseId);
      course.collections ||= [];
      const retiring=course.collections.filter(matches);
      assertDestination(course,retiring.at(-1),folder);
      const receipt = {...info,...importCounts(course,manifest,records),previewFingerprint:fingerprint};
      if(unchanged(retiring))return {...receipt,duplicate:true};
      if(retiring.length){
        const trash=(draft.materialTrash ||= {})[courseId] ||= [];
        replaceSource(course,trash,retiring,info,entries,manifest.files.filter(file=>file.asset).map(file=>file.relative),relativeUrl,{keepRemoved:snapshot});
        course.updatedAt=new Date().toISOString();
        return {...receipt,duplicate:false,updated:true,changes};
      }
      if(folder){
        const {assertDirectoryPlacement}=await import('./library-directory.mjs');
        await assertDirectoryPlacement(course,folder,info.name);
        (course.collectionParents ||= {})[info.id]=folder;
      }
      course.collections.push(info);
      for (const {file,record} of entries) {
        let material=course.materials.find(m=>m.id===record.id) || draft.materialTrash?.[courseId]?.find(m=>m.id===record.id);
        if (!material) {material=record;course.materials.push(material);}
        material.locations ||= [];
        material.locations.push({collection:info.id,relative:file.relative,url:relativeUrl(course,info.id,file.relative)});
      }
      course.updatedAt=new Date().toISOString();
      return {...receipt,duplicate:false};
    });
    committed=true;
    return result;
  } finally {
    if(stage)await fs.rm(stage,{force:true,recursive:true});
    if(published && !committed){
      await fs.rm(dest,{force:true,recursive:true});
      if(previous?.id!==info.id)await fs.rm(path.join(base,info.id+'.json'),{force:true});
    }
  }
}
export async function archiveCollection(store,{courseId,directory,preview,folder,expectedId,expectedFingerprint,identity,signal,preserveSource,snapshot}) {
  if(folder!==undefined)folder=normalizeDirectory(folder);
  const root=await fs.realpath(directory);
  if(root!==directory || !(await fs.stat(root)).isDirectory())throw invalid('请选择实际资料目录。',403,'MATERIAL_LINK');
  const course=store.getCourse(courseId);
  const previous=course.collections?.filter(source=>identity ? (source.identity??source.id)===identity : source.root===root).at(-1);
  assertDestination(course,previous,folder);
  if (preview) {
    const manifest=await inspectCollection(root,{identity,signal});
    return {...summary(manifest),...importCounts(course,manifest),previewFingerprint:importFingerprint(store,courseId,folder,manifest),
      ...(previous && {previousId:previous.id,changes:collectionChanges(await collectionManifest(store,courseId,previous.id),manifest)})};
  }
  const key=JSON.stringify([store.dataDir,courseId,identity??root]);
  const active=pending.get(key);
  if (active) {
    if(active.root!==root || active.folder!==folder ||
      active.expectedId && expectedId && active.expectedId!==expectedId ||
      active.expectedFingerprint && expectedFingerprint && active.expectedFingerprint!==expectedFingerprint)
      throw invalid('此目录正在按另一份盘点导入，请稍后重新盘点。',409,'IMPORT_TARGET_CHANGED');
    const receipt=await active.promise;
    signal?.throwIfAborted();
    if(expectedId && receipt.id!==expectedId || expectedFingerprint && receipt.previewFingerprint!==expectedFingerprint)throw changed();
    return receipt;
  }
  const promise=importTree(store,courseId,root,folder,expectedId,expectedFingerprint,{identity,signal,preserveSource,snapshot}).finally(()=>pending.delete(key));
  pending.set(key,{root,folder,expectedId,expectedFingerprint,promise});return promise;
}
export async function verifyCollection(store,courseId,id) {
  const manifest=await collectionManifest(store,courseId,id),course=store.getCourse(courseId),errors=[];
  for (const file of manifest.files) {
    const target=path.join(collectionDir(course,id),file.relative);
    try { if (await hashFile(target)!==file.sha256) errors.push(file.relative); } catch { errors.push(file.relative); }
  }
  return {...summary(manifest),verified:manifest.files.length-errors.length,errors};
}


// Native file tools write to a designated course directory. Publish through
// the existing immutable collection index so older references keep their bytes.
export const courseMaterialsDirectory='materials';
export async function indexCourseWorkspace(store,courseId,signal){
  const course=store.getCourse(courseId);
  if(course.archived)return;
  const directory=path.join(course.workDir,courseMaterialsDirectory);
  const info=await fs.lstat(directory).catch(error=>{if(error.code!=='ENOENT')throw error;});
  if(!info?.isDirectory())return;
  const identity=JSON.stringify([courseId,courseMaterialsDirectory]);
  try {
    return await archiveCollection(store,{courseId,directory,identity,signal,preserveSource:true,snapshot:true});
  } catch (error) {
    if(error.code!=='EMPTY_COLLECTION')throw error;
  }
}
