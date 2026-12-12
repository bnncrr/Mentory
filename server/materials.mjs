import { normalizeDirectory } from '../public/material-index.js';
import { constants as fsFlags, promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import {runLocalTool as exec} from './local-tools.mjs';
import { manageMaterial } from './course-library.mjs';
import { isMaterialImage, materialMimeTypes, maxMaterialBytes as maxBytes, safeMaterialName } from './material-types.mjs';
import { spreadsheetText } from './spreadsheet-text.mjs';
import { atomicWrite } from './store.mjs';
import { readEvidenceBytes, verifyEvidenceFile } from './submission-evidence.mjs';
import { agentAccessSettings } from './agent-access.mjs';

const error = (message, status = 400, code) => Object.assign(new Error(message), { status, code });
const within = (filename, root) => filename === root || filename.startsWith(`${root}${path.sep}`);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export { safeMaterialName } from './material-types.mjs';

export function reservedMaterialName(name, depth = 0) {
  return /^agents\.md$/i.test(name) || depth === 0 && /^(?:index|learning)\.md$/i.test(name);
}
function assertMaterialName(name) {
  if (reservedMaterialName(name) || /^identity\.md$/i.test(name)) throw error('这是学习空间的保留文件。', 400, 'RESERVED_MATERIAL');
  return safeMaterialName(name);
}

export function resolveMaterialCourse(store, { courseId, teacherId } = {}) {
  if (teacherId) {
    const teacher = store.getTeacher(teacherId);
    if (courseId && teacher.courseId && teacher.courseId !== courseId) throw error('选取资料的老师属于另一门课。', 400, 'COURSE_MISMATCH');
    if (courseId) return store.getCourse(courseId);
    if (teacher.courseId) return store.getCourse(teacher.courseId);
    if (teacher.id === 'advisor') return { id: null, name: '班主任文件', workDir: path.join(store.dataDir, 'headteacher'), materials: store.getAdvisorFiles() };
  }
  if (courseId) return store.getCourse(courseId);
  throw error('请先选择这份材料所属的课程', 400, 'COURSE_REQUIRED');
}

async function extract(filename, ext, metadataOnly=false) {
  if (ext === '.pdf') {
    let pages = null;
    try {
      const result = await exec('pdfinfo', [filename], { timeout: 20000, maxBuffer: 2 * 1024 * 1024 });
      pages = Number(result.stdout.match(/^Pages:\s*(\d+)/m)?.[1]) || null;
    } catch {}
    if(metadataOnly)return {text:'',pages,extractionStatus:'原件已保存，可按需读取'};
    try {
      const result = await exec('pdftotext', ['-layout', '-enc', 'UTF-8', filename, '-'], { timeout: 60000, maxBuffer: 30 * 1024 * 1024 });
      const raw = result.stdout;
      const split = raw.split('\f');
      if (!split.at(-1)?.trim()) split.pop();
      const text = split.map((page, index) => `## PDF 第 ${index + 1} 页\n\n${page.trim()}`).join('\n\n');
      if (!raw.trim()) {
        const images = await exec('pdfimages', ['-list',filename], {timeout:20000,maxBuffer:2*1024*1024}).catch(()=>null);
        const scanned = /^\s*\d+\s+\d+\s+image\b/m.test(images?.stdout ?? '');
        return {pages,text:'',...(scanned && {extractionKind:'scanned-pdf'}),extractionStatus:scanned
          ? '扫描件：未发现可检索文字，请使用页面图像或 OCR 文本'
          : 'PDF 未发现可检索文字，原页可以打开'};
      }
      return { pages: pages || split.length, text, extractionStatus: '已按 PDF 物理页码提取；公式与图形需核对原页' };
    } catch (cause) {
      return { pages, text: '', extractionStatus: cause.code === 'ENOENT' ? '系统未安装 pdftotext，原件已保存' : 'PDF 文字提取失败，原件已保存，可使用图片或 OCR 文本' };
    }
  }
  if (['.txt', '.md', '.csv', '.tsv', '.py', '.json'].includes(ext)) {
    const text = await fs.readFile(filename, 'utf8');
    return {text:text.trim()?text:'',pages:null,extractionStatus:text.trim()?'已提取文本':'未发现可检索文字，原件已保存'};
  }
  if (ext === '.docx' || ext === '.pptx') {
    try {
      const { stdout: names } = await exec('unzip', ['-Z1', filename], { timeout: 10000, maxBuffer: 2 * 1024 * 1024 });
      const entries = names.trim().split('\n').filter(name => ext === '.docx' ? name === 'word/document.xml' : /^ppt\/slides\/slide\d+\.xml$/.test(name)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const parts = [];
      for (const [index, entry] of entries.entries()) {
        const { stdout } = await exec('unzip', ['-p', filename, entry], { timeout: 10000, maxBuffer: 5 * 1024 * 1024 });
        const text = stdout.replace(/<\/(?:w:p|a:p)>/g, '\n').replace(/<[^>]+>/g, '').replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'");
        if (text.trim()) parts.push(`${ext === '.pptx' ? `## 幻灯片 ${index + 1}\n\n` : ''}${text}`);
      }
      if (!parts.some(part => part.trim())) return {text:'', pages:ext === '.pptx' ? entries.length : null, extractionStatus:'未找到可检索正文，可查看原件或上传页面图片'};
      return { text: parts.join('\n\n'), pages: ext === '.pptx' ? entries.length : null, extractionStatus: '已提取文字，版式和公式请核对原件' };
    } catch {
      return { text: '', pages: null, extractionStatus: 'Office 文档提取失败，原件已保存；可另存 PDF 后导入' };
    }
  }
  if (ext === '.zip') return { text: '', pages: null, extractionStatus: '压缩包已按原件保存，可下载后查看其中的文件' };
  if (ext === '.xlsx') {
    try {
      return { text: await spreadsheetText(filename), pages: null, extractionStatus: '已按工作表提取单元格、公式与缓存值。日期可能显示为 Excel 序列数' };
    } catch {
      return { text: '', pages: null, extractionStatus: '工作表文字提取失败，已保存原件。可将所需工作表另存 CSV 后上传' };
    }
  }
  if (['.doc', '.ppt', '.xls'].includes(ext)) return { text: '', pages: null, extractionStatus: '已保存 Office 原件。如需逐段检索，可另存为 CSV、PDF 或文本后上传' };
  return { text: '', pages: null, extractionStatus:isMaterialImage(filename)?'图片：通过原生视觉输入读取':'已保留原件，可下载查看' };
}

async function archive(store, course, { name, bytes, source, sourcePath, description, originalPath, indexSection, upload, incoming, signal }) {
  name = assertMaterialName(name);
  const size=incoming?.size ?? bytes.length;
  if (!size || size > maxBytes && (!incoming || isMaterialImage(name))) throw error('材料大小应为 1 字节至 50 MB', 413, 'MATERIAL_SIZE');
  const digest = incoming?.sha256 ?? sha(bytes);
  const scopedMaterials = course.id ? store.getCourse(course.id).materials : store.getAdvisorFiles();
  const existing = scopedMaterials.find(m => m.source!=='directory' && m.sha256 === digest);
  const managedAdvisor=!course.id && typeof indexSection==='string';
  if (existing && !upload) {
    if(managedAdvisor && typeof existing.indexSection!=='string')return store.addMaterial(null,{...existing,indexSection});
    return { ...existing, duplicate: true };
  }
  const removed = store.getMaterialTrash(course.id).find(m => !m.url?.includes('/source-collections/') && m.sha256 === digest);
  if (removed && !upload && !incoming) {
    if (source === 'scan') return { ...removed, removed: true };
    if(managedAdvisor)return store.addMaterial(null,{...removed,source,indexSection});
    const restored = await manageMaterial(store, { courseId: course.id, materialId: removed.id, action: 'restore' }, true);
    return { ...restored, restored: true };
  }
  const basename = `${digest.slice(0, 12)}-${name}`;
  const target = originalPath || (upload || incoming
    ? path.join(course.workDir,'originals',digest+'-'+name)
    : path.join(course.workDir,'originals',basename));
  // Extract before taking the store lock. A rejected or concurrent upload must
  // never leave a new original behind that a later scan would silently import.
  if (indexSection!==undefined || upload || incoming) {
    const stage=incoming?.stage ?? await fs.mkdtemp(path.join(store.dataDir,'.upload-'));
    const sourceFile=path.join(stage,'source'), extractedFile=path.join(stage,'extracted.md');
    const created=[];
    try {
      if(!incoming)await fs.writeFile(sourceFile,bytes);
      const record=await indexOriginal(store,course,{name,target,digest,size,source,sourcePath,description,sourceFile,extractedFile,fullDigest:!!(upload || incoming)});
      if(upload && incoming && !isMaterialImage(name))record.directUpload=true;
      signal?.throwIfAborted();
      if (indexSection!==undefined) record.indexSection=indexSection;
      return await store.addMaterial(course.id,record,async()=>{
        signal?.throwIfAborted();
        if(managedAdvisor || upload || incoming){
          await fs.mkdir(path.dirname(target),{recursive:true});
          if(record.textPath)await fs.mkdir(path.dirname(record.textPath),{recursive:true});
        }
        if (upload || incoming) {
          // A restarted item can reuse the original written just before a crash.
          // Link only new originals and verify any already present bytes.
          try { await fs.link(sourceFile,target); created.push(target); }
          catch (cause) {
            if (cause.code!=='EEXIST') throw cause;
            const existing=await (incoming?verifyEvidenceFile(store.dataDir,target,digest):readEvidenceBytes(store.dataDir,target,digest));
            if (existing.problem) throw error('已保存的文件校验失败，请检查资料目录。',409,'UPLOAD_ORIGINAL_CHANGED');
          }
          if(record.textPath && incoming){
            try { await fs.link(extractedFile,record.textPath); created.push(record.textPath); }
            catch (cause) { if(cause.code!=='EEXIST')throw cause; }
          }else if(record.textPath)await fs.rename(extractedFile,record.textPath);
          return;
        }
        if(record.textPath)await fs.rename(extractedFile,record.textPath);
        await fs.rename(sourceFile,target);
      },upload,incoming && (async()=>{
        for(const filename of created)await fs.rm(filename,{force:true});
      }));
    } finally { if(!incoming)await fs.rm(stage,{recursive:true,force:true}); }
  }
  if (!originalPath) await atomicWrite(target, bytes);
  const record = await indexOriginal(store, course, {name, target, digest, size:bytes.length, source, sourcePath, description});
  return course.id ? store.addMaterial(course.id, record) : store.addAdvisorFile(record);
}

export async function indexOriginal(store, course, {name,target,digest,size,source,sourcePath,description,sourceFile=target,extractedFile,fullDigest=false,materialId}) {
  const ext = path.extname(name).toLowerCase();
  const extractionLimit = ext === '.pdf' ? 200 * 1024 ** 2 : maxBytes;
  const extracted = ext !== '.zip' && ext !== '.pdf' && size > extractionLimit
    ? {text:'',pages:null,extractionStatus:'原件已保存，可按需读取'} : await extract(sourceFile, ext, size > extractionLimit);
  const textPath = extracted.text ? path.join(course.workDir, 'extracted', `${materialId??(fullDigest?digest:digest.slice(0, 12))}.md`) : null;
  const extractedFileText = textPath ? `# ${name}\n\n原件：${path.relative(course.workDir, target)}\n来源：${sourcePath || '学生上传'}\n\n${extracted.text}` : null;
  if (extractedFileText) await atomicWrite(extractedFile||textPath, extractedFileText);
  const relativePath = path.relative(course.workDir, target).split(path.sep).join('/');
  const dataRelativePath = (course.id?'courses/'+course.id:'headteacher')+'/'+relativePath;
  return {
    id:materialId??`material-${digest.slice(0, 20)}`, courseId: course.id, name, mime:materialMimeTypes[ext]??'application/octet-stream', size, sha256: digest,
    path: target, relativePath, url: `/files/${dataRelativePath.split('/').map(encodeURIComponent).join('/')}`,
    source, sourcePath, description: description || '', createdAt: new Date().toISOString(),
    textPath, textRelativePath: textPath ? path.relative(course.workDir, textPath).split(path.sep).join('/') : null,
    pages: extracted.pages, ...(extractedFileText && {textSha256:sha(extractedFileText)}),
    extractionStatus: extracted.extractionStatus, ...(extracted.extractionKind && {extractionKind:extracted.extractionKind}),
  };
}

async function stageBytes(stream, target, {signal, expectedSize} = {}) {
  const digest=createHash('sha256');
  let size=0;
  async function* measure(chunks) {
    for await(const chunk of chunks){
      signal?.throwIfAborted();
      size+=chunk.length;
      if(expectedSize!==undefined && size>expectedSize)throw error('文件大小与记录不一致。',409,'UPLOAD_CONTENT_CHANGED');
      digest.update(chunk);
      yield chunk;
    }
  }
  await pipeline(stream,measure,createWriteStream(target,{flags:'wx',mode:0o600}),{signal});
  return {size,sha256:digest.digest('hex')};
}

async function archiveFile(store,course,{filename,root,sourcePath=filename,name=path.basename(filename),source,description,indexSection,signal}) {
  name=assertMaterialName(name);
  signal?.throwIfAborted();
  const realRoot=await fs.realpath(root);
  const relative=path.relative(root,filename);
  const expected=path.join(realRoot,relative);
  if(!within(expected,realRoot) || await fs.realpath(filename)!==expected)throw error('不允许跨目录链接。',403,'MATERIAL_LINK');
  const file=await fs.open(expected,fsFlags.O_RDONLY | fsFlags.O_NOFOLLOW | fsFlags.O_NONBLOCK);
  try {
    const stat=await file.stat();
    if(!stat.isFile() || !stat.size || isMaterialImage(name) && stat.size>maxBytes)
      throw error('请选择非空的普通文件，图片每份最多 50 MiB。',413,'MATERIAL_SIZE');
    const stage=await fs.mkdtemp(path.join(store.dataDir,'.upload-'));
    try {
      const incoming=await stageBytes(file.createReadStream({autoClose:false}),path.join(stage,'source'),{signal,expectedSize:stat.size});
      if(incoming.size!==stat.size)
        throw error('原件已变更。',409,'ORIGINAL_CHANGED');
      return await archive(store,course,{name,source,sourcePath,description,indexSection,signal,incoming:{...incoming,stage}});
    } finally {await fs.rm(stage,{recursive:true,force:true});}
  } finally {await file.close();}
}

export async function uploadMaterialStream(store, options, req, signal) {
  const name=assertMaterialName(options.name);
  const {target,size}=await store.prepareMaterialUpload(options);
  if(isMaterialImage(name) && size>maxBytes)throw error('图片超过 50 MB',413,'MATERIAL_SIZE');
  const course=resolveMaterialCourse(store,target);
  const stage=await fs.mkdtemp(path.join(store.dataDir,'.upload-'));
  const sourceFile=path.join(stage,'source');
  let upload;
  try {
    const incoming=await stageBytes(req.iterator({destroyOnReturn:false}),sourceFile,{signal,expectedSize:size});
    signal.throwIfAborted();
    if(incoming.size!==size || !req.complete)throw error('文件未完整上传。请重试这份文件。',409,'UPLOAD_CONTENT_CHANGED');
    upload={...options,...incoming};
    const {receipt}=await store.checkMaterialUpload(upload);
    if(receipt)return receipt;
    return await archive(store,course,{name,source:'upload',indexSection:target.folder,upload,signal,
      incoming:{...incoming,stage}});
  } catch(cause) {
    if(upload && !signal.aborted && cause.status!==403){
      const reason=cause.status>=400&&cause.status<500?cause.message:'暂时无法归档，请重试这份文件。';
      await store.noteMaterialUploadFailure(upload,reason).catch(()=>{});
    }
    throw cause;
  } finally {await fs.rm(stage,{recursive:true,force:true});}
}

export async function uploadMaterial(store, options) {
  const data = String(options.data || '').replace(/^data:[^;,]+;base64,/, '');
  if (!data || data.length > Math.ceil(maxBytes * 4 / 3) + 10 || !/^[a-zA-Z0-9+/]*={0,2}$/.test(data)) throw error('附件编码不正确或超过 50 MB', 400, 'INVALID_UPLOAD');
  const bytes = Buffer.from(data,'base64');
  if (options.batchId!==undefined || options.itemId!==undefined) {
    const upload = {batchId:options.batchId,itemId:options.itemId,name:options.name,sha256:sha(bytes),size:bytes.length};
    const {target,receipt} = await store.checkMaterialUpload(upload);
    if (['courseId','teacherId','folder'].some(key=>Object.hasOwn(options,key) && options[key]!==target[key]))
      throw error('重试须使用这次导入的原位置。',409,'UPLOAD_BATCH_CHANGED');
    if (receipt) return receipt;
    const course = resolveMaterialCourse(store,target);
    try {
      return await archive(store,course,{name:options.name,bytes,source:'upload',indexSection:target.folder,upload});
    } catch (cause) {
      if (cause.status!==403) {
        const reason = cause.status>=400 && cause.status<500 ? cause.message : '暂时无法归档，请重试这份文件。';
        await store.noteMaterialUploadFailure(upload,reason).catch(()=>{});
      }
      throw cause;
    }
  }
  const course = resolveMaterialCourse(store, options);
  return archive(store, course, {name:options.name,bytes,source:'upload',description:options.description,
    indexSection:options.folder===undefined?undefined:normalizeDirectory(options.folder)});
}

const activeRegistrations=new Set();

export async function registerCourseMaterials(store,teacher,{workPath,courseId,collectionId},{signal} = {}) {
  if(agentAccessSettings(store).mode==='read-only')
    throw error('当前权限只允许查看本机文件。请直接上传到课程。',403,'MATERIAL_READ_ONLY');
  const course=resolveMaterialCourse(store,{teacherId:teacher.id,courseId});
  if(!course.id)throw error('请先指定要登记的课程。',400,'COURSE_REQUIRED');
  if(course.archived)throw error('课程已归档，恢复后可以继续登记。',403,'UPLOAD_TARGET_UNAVAILABLE');
  if(typeof workPath!=='string' || !workPath.trim() ||
      workPath.split('/').includes('..') || /[\\:\u0000]/.test(workPath))
    throw error('请提供要登记的实际文件或目录路径。',400,'INVALID_MATERIAL_PATH');
  const workspace=await fs.realpath(store.dataDir);
  const teacherRoot=path.join(workspace,path.relative(store.dataDir,teacher.workDir));
  const courseRoot=path.join(workspace,path.relative(store.dataDir,course.workDir));
  const filename=path.resolve(teacherRoot,workPath);
  if(!within(filename,courseRoot) || filename===courseRoot || path.relative(courseRoot,filename).split(path.sep).some(part=>part.startsWith('.')))
    throw error('请选择目标课程目录中的文件或文件夹。',403,'MATERIAL_LINK');
  if(reservedMaterialName(path.basename(filename)))throw error('这是学习空间的保留文件。',400,'RESERVED_MATERIAL');
  if([...activeRegistrations].some(active=>within(active,filename)||within(filename,active)))
    throw error('这份资料正在登记，请稍后核对结果。',409,'REGISTRATION_BUSY');
  activeRegistrations.add(filename);
  try {
    const actual=await fs.realpath(filename).catch(cause=>{if(cause.code!=='ENOENT')throw cause;});
    if(!actual)throw error('没有找到要登记的文件或文件夹，请核对实际路径。',404,'MATERIAL_NOT_FOUND');
    if(actual!==filename)throw error('登记路径不能使用符号链接。',403,'MATERIAL_LINK');
    signal?.throwIfAborted();
    const stat=await fs.lstat(filename);
    if(stat.isDirectory()){
      const selected=collectionId && (course.collections||[]).find(source=>source.id===collectionId);
      if(collectionId && !selected)throw error('没有找到要更新的本课资料组。',404,'MATERIAL_NOT_FOUND');
      const identity=selected ? selected.identity??selected.id : JSON.stringify([course.id,path.relative(courseRoot,filename)]);
      const {archiveCollection,courseMaterialsDirectory}=await import('./source-collections.mjs');
      const snapshot=path.relative(courseRoot,filename)===courseMaterialsDirectory;
      const result=await archiveCollection(store,{courseId:course.id,directory:filename,identity,signal,preserveSource:true,snapshot});
      return {...result,registered:result.newDocuments,failed:0};
    }
    if(collectionId)throw error('更新已有资料组时请选择目录。',400,'INVALID_MATERIAL_PATH');
    if(!stat.isFile())throw error('请选择普通文件。',400,'INVALID_MATERIAL_PATH');
    const name=assertMaterialName(path.basename(filename));
    if(isMaterialImage(name) && stat.size>maxBytes)throw error('图片超过 50 MB',413,'MATERIAL_SIZE');
    const existing=course.materials.find(file=>file.path===filename);
    const digest=createHash('sha256');
    for await(const chunk of createReadStream(filename,{signal}))digest.update(chunk);
    const sha256=digest.digest('hex');
    const original=store.getCourseUploadedOriginalByPath(course.id,filename);
    if((existing && existing.sha256!==sha256) || (original && original.sha256!==sha256))
      throw error('登记文件的字节已变化，请核对原件后再登记。',409,'ORIGINAL_CHANGED');
    if(existing)return {...existing,duplicate:true,registered:0,skipped:0,failed:0};
    const materialId=original?.id ?? 'material-'+sha(path.relative(courseRoot,filename)+'\0'+sha256).slice(0,32);
    const record=await indexOriginal(store,course,{materialId,name:original?.name??name,target:filename,
      digest:sha256,size:stat.size,source:'work-directory',sourcePath:filename});
    if((await verifyEvidenceFile(store.dataDir,filename,sha256)).problem)
      throw error('登记期间文件已变化。',409,'ORIGINAL_CHANGED');
    const result=await store.addMaterial(course.id,record);
    return {...result,registered:result.duplicate?0:1,skipped:0,failed:0};
  } finally { activeRegistrations.delete(filename); }
}

// An Agent can hand over a stable copy of an ordinary result document. The
// normal archive owns the bytes, reading index, references and trash behavior.
export async function deliverMaterial(store, {teacher, filename, description, signal}) {
  const workDir = await fs.realpath(teacher.workDir ?? path.join(store.dataDir,'headteacher'));
  const dataDir = await fs.realpath(store.dataDir);
  const sourcePath = await fs.realpath(path.resolve(workDir,filename));
  if (within(sourcePath,dataDir) && !within(sourcePath,workDir)) throw error('请交付本课工作文件。本机运行档案和其他课堂资料需要从各自的入口查看。',403);
  const name = safeMaterialName(path.basename(sourcePath));
  const source = await fs.open(sourcePath, fsFlags.O_RDONLY | fsFlags.O_NOFOLLOW | fsFlags.O_NONBLOCK);
  let bytes;
  try {
    const stat = await source.stat();
    if (!stat.isFile() || !stat.size || stat.size > maxBytes) throw error('请选择不超过 50 MB 的普通文件。',413);
    const chunks = [];
    let length = 0;
    for await (const chunk of source.createReadStream({autoClose:false, signal})) {
      length += chunk.length;
      if (length > maxBytes) throw error('交付文件超过 50 MB。',413);
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks,length);
  } finally {
    await source.close();
  }
  signal?.throwIfAborted();
  const course = resolveMaterialCourse(store,{teacherId:teacher.id});
  return archive(store,course,{name,bytes,source:'agent-delivery',sourcePath,description});
}

export async function scanMaterials(store, options, {signal} = {}) {
  const course = resolveMaterialCourse(store, options);
  const originals = path.join(course.workDir, 'originals');
  const records = [];
  const skipped = [];
  await fs.mkdir(originals, { recursive: true });
  if(await fs.realpath(originals)!==path.join(await fs.realpath(course.workDir),'originals'))
    throw error('资料目录不能使用跨目录链接。',403,'MATERIAL_LINK');
  const entries = await fs.readdir(originals, { withFileTypes: true });
  const known = new Map(course.materials.filter(m => m.relativePath).map(m => [m.relativePath, m]));
  const removed = new Set(store.getMaterialTrash(course.id).map(m => m.sha256));
  const seen = new Set();
  const append = record => {
    if (!record.removed && !seen.has(record.id)) {
      records.push(record);
      seen.add(record.id);
    }
  };
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (entry.name.startsWith('.') || course.materials.some(file=>file.relativePath?.startsWith('originals/'+entry.name+'/')) || course.id && store.isUploadedOriginal(course.id,'originals/'+entry.name)) continue;
    const filename=path.join(originals,entry.name);
    try {
      if(entry.isDirectory() && course.id){
        const {archiveCollection}=await import('./source-collections.mjs');
        const receipt=await archiveCollection(store,{courseId:course.id,directory:filename,signal});
        const current=store.getCourse(course.id);
        for(const material of current.materials.filter(item=>item.locations?.some(location=>location.collection===receipt.id)))
          append({...material,duplicate:!!receipt.duplicate || known.has(material.relativePath)});
        continue;
      }
      if (!entry.isFile()) continue;
      const name = assertMaterialName(entry.name);
      const cached = known.get('originals/' + entry.name);
      if (cached) {
        append({...cached,duplicate:true});
        continue;
      }
      const record=await archiveFile(store,course,{filename,root:originals,name,source:'scan',signal});
      if(!removed.has(record.sha256))append(record);
    } catch (cause) {
      signal?.throwIfAborted();
      skipped.push({name:entry.name,reason:cause.message,...(cause.code==='RESERVED_MATERIAL' && {code:cause.code})});
    }
  }
  return { courseId: course.id, materials: records, imported: records.filter(r => !r.duplicate).length, skipped };
}

export async function routeMaterial(store, { materialId, courseId }, {signal} = {}) {
  const source=store.findUploadedOriginal(materialId);
  if(!source)throw error('班主任空间找不到这份文件。',404,'MATERIAL_NOT_FOUND');
  const course=store.getCourse(courseId);
  if(course.archived)throw error('课程已归档，恢复后可以继续移动文件。',403,'UPLOAD_TARGET_UNAVAILABLE');
  const result=await store.moveAdvisorFile(source,courseId,{signal,register:!source.directory});
  if(source.directory){
    const {archiveCollection}=await import('./source-collections.mjs');
    if(result.duplicate){
      const {verifyUploadedDirectory}=await import('./directory-attachments.mjs');
      await verifyUploadedDirectory(store.dataDir,result,signal);
    }
    const receipt=await archiveCollection(store,{courseId,directory:result.path,identity:JSON.stringify([courseId,result.relativePath]),
      preserveSource:true,signal});
    return {...result,...receipt,registered:receipt.newDocuments,failed:0};
  }
  return {...result,skipped:0,failed:0};
}

export async function readMaterialText(store, { courseId, materialId, query = '', maxChars = 16000, page } = {}) {
  const {materialText}=await import('./reader.mjs');
  const files=courseId==='advisor'?store.getAdvisorFiles():store.getCourse(courseId).materials;
  const materials=materialId?files.filter(file=>file.id===materialId):files;
  if(materialId&&!materials.length)throw error('课程中未找到这份材料',404);
  const needle=query.toLocaleLowerCase();
  const result=[];
  let total=0;
  for(const material of materials){
    const text=await materialText(material);
    const match=needle?text.toLocaleLowerCase().indexOf(needle):0;
    if(match<0)continue;
    const position=total++;
    if(page && (position<page.offset || position-page.offset>=page.limit))continue;
    const offset=Math.max(0,match-Math.floor(maxChars/4));
    let pdfPage;
    if(needle && material.mime==='application/pdf'){
      for(const hit of text.slice(0,match).matchAll(/^## PDF 第 (\d+) 页$/gm))pdfPage=Number(hit[1]);
    }
    const end=Math.min(text.length,offset+Math.min(maxChars,50000));
    result.push({id:material.id,name:material.name,url:material.url,pages:material.pages,page:pdfPage,offset,
      text:text.slice(offset,end),truncated:offset>0||end<text.length,
      ...(end<text.length?{nextOffset:end}:{}),sourcePath:material.sourcePath,extractionStatus:material.extractionStatus});
  }
  if(!page)return result;
  const next=page.offset+result.length;
  return {hits:result,total,nextOffset:next<total?next:null};
}
