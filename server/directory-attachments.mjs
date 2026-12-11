import path from 'node:path';
import {randomUUID, createHash} from 'node:crypto';
import {createWriteStream, promises as fs} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {isMaterialImage,maxMaterialBytes} from './material-types.mjs';
import {resolveMaterialCourse} from './materials.mjs';
import {verifyEvidenceFile} from './submission-evidence.mjs';

export const directoryUploadType='application/vnd.mentory.directory';
export const directoryMime='application/vnd.mentory.folder';
const invalid=(message,status=400)=>Object.assign(new Error(message),{status,code:'INVALID_DIRECTORY_ATTACHMENT'});
const parts=relative=>{
  if(typeof relative!=='string' || /[\\:\x00-\x1f\x7f]/.test(relative) ||
      relative.split('/').some(name=>!name || name==='.' || name==='..' || Buffer.byteLength(name)>255))
    throw invalid('文件夹中有无效的相对路径。');
  return relative.split('/');
};
const blocked=name=>/^(?:\.env(?:\.|$)|\.model-keys$|(?:credentials?|secrets?|api[-_ ]?key)(?:\.[^.]+)?$)|\.(?:pem|key)$/i.test(name);
function treeDigest(entries){
  const hash=createHash('sha256').update('mentory-directory-v1\n');
  for(const key of [...entries.keys()].sort())hash.update(JSON.stringify([key,entries.get(key)])+'\n');
  return hash.digest('hex');
}

// A bounded UTF-8 JSON header per entry, followed by exactly its declared bytes.
// A null size is an empty directory entry. A null header ends the tree.
async function receiveTree(req,root,expected,signal) {
  const input=req.iterator({destroyOnReturn:false});
  let chunk=Buffer.alloc(0), total=0, count=0;
  const entries=new Map();
  const next=async()=>{
    signal.throwIfAborted();
    const {done,value}=await input.next();
    chunk=done?Buffer.alloc(0):value;
    return !done;
  };
  async function header(){
    const chunks=[];
    let size=0;
    while(chunk.length || await next()){
      const end=chunk.indexOf(10);
      const text=end<0?chunk:chunk.subarray(0,end);
      size+=text.length;
      if(size>16384)throw invalid('文件夹条目的路径太长。');
      chunks.push(text);
      chunk=end<0?Buffer.alloc(0):chunk.subarray(end+1);
      if(end>=0){
        try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}
        catch{throw invalid('文件夹清单无法读取。');}
      }
    }
    throw invalid('文件夹未完整上传，请重新选择。',409);
  }
  async function* bytes(size,digest) {
    while(size){
      if(!chunk.length && !await next())throw invalid('文件夹中的文件未传完。',409);
      const data=chunk.subarray(0,Math.min(size,chunk.length));
      chunk=chunk.subarray(data.length);
      size-=data.length;
      digest.update(data);
      yield data;
    }
  }
  while(true){
    signal.throwIfAborted();
    const entry=await header();
    if(entry===null)break;
    if(!Array.isArray(entry) || entry.length!==2)throw invalid('文件夹条目只接受相对路径和文件大小。');
    const [relative,size]=entry;
    const names=parts(relative), filename=path.join(root,...names);
    if(names.some(blocked))throw invalid('文件夹中包含凭据文件，请移出后重新上传。');
    if(entries.has(relative))throw invalid('文件夹中存在重复的相对路径。',409);
    if(size===null){
      await fs.mkdir(filename,{recursive:true,mode:0o700});
      entries.set(relative,null);
      continue;
    }
    if(!Number.isSafeInteger(size) || size<0 || size>expected-total)
      throw invalid('文件夹大小与上传清单不一致。',409);
    if(isMaterialImage(names.at(-1)) && size>maxMaterialBytes)
      throw invalid('文件夹内每张图片最多 50 MiB。',413);
    const digest=createHash('sha256');
    await fs.mkdir(path.dirname(filename),{recursive:true,mode:0o700});
    try{await pipeline(bytes(size,digest),createWriteStream(filename,{flags:'wx',mode:0o400}),{signal});}
    catch(cause){
      if(['EISDIR','EEXIST','ENOTDIR'].includes(cause.code))throw invalid('文件与文件夹的相对路径冲突。',409);
      throw cause;
    }
    total+=size;count++;
    entries.set(relative,[size,digest.digest('hex')]);
  }
  if(chunk.length || await next() || !req.complete || total!==expected)
    throw invalid('文件夹大小与上传清单不一致。',409);
  // Normalize implicit parent directories so selection and drag produce the same digest.
  for(const relative of entries.keys()){
    for(let parent=path.posix.dirname(relative);parent!=='.'&&!entries.has(parent);parent=path.posix.dirname(parent))
      entries.set(parent,null);
  }
  return {size:total,sha256:treeDigest(entries),count,entries:[...entries]};
}

export async function uploadDirectory(store,options,req,signal){
  const {name}=options;
  if(parts(name).length!==1 || blocked(name))throw invalid('请选择有效的文件夹名称。');
  const {target,size}=await store.prepareMaterialUpload(options);
  const course=resolveMaterialCourse(store,target), id=randomUUID();
  if(await fs.realpath(course.workDir)!==course.workDir)throw invalid('资料位置不能使用符号链接。',409);
  const stage=await fs.mkdtemp(path.join(store.dataDir,'.upload-'));
  const tree=path.join(stage,name);
  const relativePath=path.join('originals',id,name), filename=path.join(course.workDir,relativePath);
  let published=false;
  try{
    await fs.mkdir(tree,{mode:0o700});
    let received;
    try{received=await receiveTree(req,tree,size,signal);}
    catch(cause){
      if(['EISDIR','EEXIST','ENOTDIR','ENAMETOOLONG'].includes(cause.code))throw invalid('文件夹中有冲突或过长的相对路径。');
      throw cause;
    }
    const {entries,...contents}=received;
    const upload={...options,...contents};
    const {receipt}=await store.checkMaterialUpload(upload);
    if(receipt)return receipt;
    const url='/api/materials/directory?'+new URLSearchParams({id,...(course.id&&{courseId:course.id})});
    const record={id,name,path:filename,relativePath,url,mime:directoryMime,directory:true,directUpload:true,
      courseId:course.id,source:'upload',...contents,
      ...(target.folder!==undefined && {indexSection:target.folder})};
    const manifest=path.join(stage,'manifest');
    await fs.writeFile(manifest,JSON.stringify(entries),{mode:0o400});
    return await store.addMaterial(course.id,record,async()=>{
      signal.throwIfAborted();
      const uploads=path.dirname(path.dirname(filename));
      for(const directory of [course.workDir,path.dirname(uploads),uploads]){
        if(directory!==course.workDir)await fs.mkdir(directory).catch(cause=>{if(cause.code!=='EEXIST')throw cause;});
        if(await fs.realpath(directory)!==directory)throw invalid('资料位置不能使用符号链接。',409);
      }
      await fs.mkdir(path.dirname(filename),{mode:0o700});
      published=true;
      await fs.rename(tree,filename);
      await fs.rename(manifest,path.dirname(filename)+'.json');
    },upload,async()=>{
      if(published){
        await fs.rm(path.dirname(filename),{recursive:true,force:true});
        await fs.rm(path.dirname(filename)+'.json',{force:true});
      }
    });
  } finally {await fs.rm(stage,{recursive:true,force:true});}
}

async function uploadedManifest(record){
  if(!record?.directory || !record.path)throw invalid('找不到这个附件文件夹。',404);
  const manifestPath=path.dirname(record.path)+'.json';
  if(await fs.realpath(manifestPath).catch(()=>null)!==manifestPath)throw invalid('找不到附件文件夹清单。',404);
  const manifest=new Map(JSON.parse(await fs.readFile(manifestPath,'utf8')));
  if(treeDigest(manifest)!==record.sha256)throw invalid('附件文件夹清单已变更。',409);
  return manifest;
}

export async function verifyUploadedDirectory(dataDir,record,signal){
  const manifest=await uploadedManifest(record);
  const changed=()=>invalid('附件文件夹原件已变更。',409);
  let count=0;
  async function visit(relative){
    signal?.throwIfAborted();
    const filename=path.join(record.path,relative);
    if(!relative || manifest.get(relative)===null){
      if(await fs.realpath(filename).catch(()=>null)!==filename)throw changed();
      const children=await fs.readdir(filename,{withFileTypes:true}).catch(()=>null);
      if(!children)throw changed();
      for(const item of children){
        const child=relative?relative+'/'+item.name:item.name;
        if(!manifest.has(child) || item.isSymbolicLink() || item.isDirectory()!==(manifest.get(child)===null))throw changed();
        count++;
        await visit(child);
      }
    }else{
      const [size,digest]=manifest.get(relative);
      const verified=await verifyEvidenceFile(dataDir,filename,digest);
      if(verified.problem || verified.size!==size)throw changed();
    }
  }
  await visit('');
  if(count!==manifest.size)throw changed();
  return manifest;
}

export async function directoryEntry(record,relative=''){
  const manifest=await uploadedManifest(record);
  const filename=relative?path.join(record.path,...parts(relative)):record.path;
  if(relative && !manifest.has(relative))throw invalid('找不到这个文件夹条目。',404);
  let info;
  try{
    if(await fs.realpath(filename)!==filename)throw invalid('文件夹条目不能使用符号链接。',403);
    info=await fs.lstat(filename);
  }catch(cause){if(cause.code==='ENOENT')throw invalid('找不到这个文件夹条目。',404);throw cause;}
  const stored=manifest.get(relative);
  if(stored && info.isFile())return {filename,sha256:stored[1]};
  if(stored || !info.isDirectory())throw invalid('无法打开这个文件夹条目。',403);
  const prefix=relative?relative+'/':'';
  const entries=[...manifest].filter(([key])=>key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
    .map(([key,file])=>({name:key.slice(prefix.length),directory:!file}));
  return {name:record.name,relative,entries};
}
