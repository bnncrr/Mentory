import {constants} from 'node:fs';
import {open,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {materialMimeTypes} from './material-types.mjs';

export const maxOriginalBytes=50*1024*1024;

export const evidenceHash=bytes=>createHash('sha256').update(bytes).digest('hex');
export const fileImageMime=file=>{
  const name=file.name||file.originalName||file.path||file.url||file.href||'';
  const mime=file.mime ?? materialMimeTypes[path.extname(name.split(/[?#]/,1)[0]).toLowerCase()];
  return mime?.startsWith('image/') ? mime : undefined;
};

// Stored URLs are relative to the workspace and still resolve after a restore
// to a different data directory. A saved digest is required in either case.
export function evidencePath(dataDir,url,filename) {
  if(typeof url==='string')url=url.replace(/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?=\/files\/)/i,'');
  if(typeof filename==='string')return filename;
  if(typeof url==='string' && url.startsWith('/files/')){
    try {return path.resolve(dataDir,decodeURIComponent(url.slice('/files/'.length).split(/[?#]/,1)[0]));}
    catch {return undefined;}
  }
  return filename;
}

export const verifyEvidenceFile = (dataDir,filename,sha256) => readEvidence(dataDir,filename,sha256,false);
export const readEvidenceBytes = (dataDir,filename,sha256) => readEvidence(dataDir,filename,sha256,true);

export const readPreviewEvidence = (dataDir,file) =>
  readEvidence(dataDir,file.path,file.sha256,file.mime==='application/pdf'?'page':true);

export const openEvidenceFile = (dataDir,filename,sha256) => readEvidence(dataDir,filename,sha256,false,true);

async function readEvidence(dataDir,filename,sha256,retain,transfer=false) {
  if(typeof sha256!=='string' || !/^[a-f0-9]{64}$/i.test(sha256))return {problem:'没有保存可校验的原件版本',status:409};
  let handle;
  try {
    if(typeof filename!=='string')return {problem:'原件已缺失',status:404};
    const relative=path.relative(dataDir,filename);
    if(!relative || relative==='..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative))
      return {problem:'原件已缺失',status:404};
    const expected=path.join(await realpath(dataDir),relative);
    if(await realpath(expected)!==expected)return {problem:'原件路径已变更',status:409};
    handle=await open(expected,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=await handle.stat();
    const preview=retain==='page';
    if(preview)retain=stat.size<=maxOriginalBytes;
    if(!stat.isFile() || retain && stat.size>maxOriginalBytes)return {problem:'原件无法读取',status:409};
    if(!retain){
      const digest=createHash('sha256');
      let size=0;
      for await(const chunk of handle.createReadStream({start:0,autoClose:false})){
        digest.update(chunk);
        size+=chunk.length;
      }
      if(size!==stat.size || digest.digest('hex')!==sha256.toLowerCase())
        return {problem:'原件已变更',status:409};
      if(!transfer)return preview?{size,stat}:{size};
      const result={size,handle};
      handle=undefined;
      return result;
    }
    const bytes=await handle.readFile();
    if(bytes.length>maxOriginalBytes || evidenceHash(bytes)!==sha256.toLowerCase())
      return {problem:'原件已变更',status:409};
    return {bytes};
  } catch (error) {
    return error.code==='ENOENT' ? {problem:'原件已缺失',status:404} : {problem:'原件无法读取',status:409};
  } finally {await handle?.close();}
}

export function materialEvidencePath(dataDir,file) {
  return file.path;
}

export async function frozenAttachmentText(dataDir,file) {
  if(file.directUpload || !file.textSha256 || !file.textPath)return '';
  const {bytes,problem}=await readEvidenceBytes(dataDir,file.textPath,file.textSha256);
  if(problem)throw Error('原附件《'+file.name+'》的提取正文：'+problem+'。');
  return bytes.toString('utf8').replace(/^#[^\n]*\n\n原件：[^\n]*\n来源：[^\n]*\n\n/,'');
}

function imageEvidence(dataDir,message,submission) {
  const images=[];
  if(submission?.imagePath || submission?.imageUrl)images.push({
    filename:evidencePath(dataDir,submission.imageUrl,submission.imagePath),sha256:submission.imageSha256,
    mime:'image/png',name:'发送时的黑板.png',label:'板书截图',source:'viewport',
  });
  for(const ref of message.references??[]){
    const rawImage=ref.kind==='image' && !ref.region;
    if(!ref.imagePath && ref.kind!=='image')continue;
    const name=ref.name||'资料';
    const extension=path.extname(ref.imagePath||name).toLowerCase();
    images.push({filename:rawImage ? evidencePath(dataDir,ref.url,ref.imagePath) : ref.imagePath,
      sha256:ref.imageSha256??(rawImage ? ref.sha256 : undefined),mime:ref.imageMime??materialMimeTypes[extension]??'image/png',
      name:name+(ref.page?' · 第 '+ref.page+' 页':''),label:'原资料引用《'+name+'》的图片',
      source:'reference',forReview:ref.scope!=='file' || ref.kind==='image'});
  }
  for(const file of message.attachments??[]){
    const mime=fileImageMime(file);
    if(mime)images.push({filename:materialEvidencePath(dataDir,file),sha256:file.sha256,mime,
      name:file.name??file.originalName??'原附件图片',label:'原附件《'+(file.name??file.originalName??'图片')+'》',source:'attachment',forReview:true});
  }
  return images;
}

export async function frozenImages(dataDir,message,submission,{retain=false}={}) {
  const images=[];
  for(const {filename,sha256,label,...image} of imageEvidence(dataDir,message,submission)){
    const {bytes,problem}=await readEvidenceBytes(dataDir,filename,sha256);
    if(problem)return {blocked:label+'：'+problem+'。请返回原问题查看仍可用的证据。'};
    if(retain)images.push({data:bytes,...image});
  }
  return {images};
}
