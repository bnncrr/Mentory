import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { collectionImage } from './source-collections.mjs';

import {runLocalTool} from './local-tools.mjs';
import MarkdownIt from 'markdown-it';
import { SaxesParser } from 'saxes';
import { atomicWrite } from './store.mjs';
import {evidenceHash,readPreviewEvidence,verifyEvidenceFile} from './submission-evidence.mjs';

const runtimeRequire=createRequire(new URL('../.runtime/package.json',import.meta.url));
const chunkSize=6500;
const failure=(message,status=400)=>Object.assign(new Error(message),{status});
const images=new Map();
const plainText=/\.(md|txt|csv|tsv)$/i;
// The native Harness read tool returns at most 50 KiB and reports a next offset.
const readOutputBytes=50*1024;
export function readTextWindow(source,offset=0,limit=source.length){
  let end=offset,bytes=0;
  for(const character of source.slice(offset)){
    const count=Buffer.byteLength(character);
    if(bytes+count>readOutputBytes || end>offset && end-offset+character.length>limit)break;
    bytes+=count;
    end+=character.length;
  }
  return {text:source.slice(offset,end),offset,total:source.length,nextOffset:end<source.length?end:null};
}
async function find(store,courseId,id) {
  const course=store.getCourse(courseId);
  const file=course.materials.find(m=>m.id===id) || course.materialHistory?.find(m=>m.id===id) || await collectionImage(store,course,id);
  if (!file) throw failure('本课没有这份资料，或已移入回收站。',404);
  return {course,file};
}
async function findForPreview(store,courseId,id,{historical=false}={}) {
  if (courseId && courseId!=='advisor'){
    const {course,file}=await find(store,courseId,id);
    if(file.mime==='application/pdf')return verifiedPreview(store,course,file);
    if(file.source==='directory' && !file.relativePath.startsWith('source-collections/')){
      const {problem,status}=await verifyEvidenceFile(store.dataDir,file.path,file.sha256);
      if(problem)throw failure(problem,status);
    }
    return {course,file};
  }
  const file = store.getAdvisorMaterial(id,{includeTrash:courseId==='advisor'}) ??
    (historical && courseId==='advisor' ? store.findUploadedOriginal(id) : undefined);
  if (!file || !courseId&&file.mime!=='application/pdf')throw failure('当前空间没有这份资料。',404);
  const workDir=file.locationCourseId ? store.getCourse(file.locationCourseId).workDir : path.join(store.dataDir,'headteacher');
  return verifiedPreview(store,{workDir},file);
}
async function verifiedPreview(store,course,file){
  const {bytes,stat,problem,status}=await readPreviewEvidence(store.dataDir,file);
  if(problem)throw failure(problem,status);
  return {course,file:stat?{...file,verifiedStat:stat}:file,bytes};
}
function physical(file,page) {
  if (!Number.isSafeInteger(page)||page<1||file.pages && page>file.pages) throw failure('请填写原 PDF 范围内的物理页码。');
  return page;
}
export async function pdfPageImage(store,{courseId,id,page}) {
  const {course,file,bytes}=await findForPreview(store,courseId,id,{historical:true});
  return cachedPageImage(course,file,page,bytes);
}
async function cachedPageImage(course,file,page,bytes) {
  if (file.mime!=='application/pdf') throw failure('仅 PDF 有原页图。');
  physical(file,page);
  // Preserve old frozen references but never reuse pages or crops produced
  // before the source digest was checked.
  const target=path.join(course.workDir,'reading-cache','verified-'+file.sha256+'-'+page+'.png');
  if(await fs.stat(target).then(s=>s.isFile(),()=>false))return target;
  if(!images.has(target)) {
    images.set(target,(async()=>{
      const image=await savedAttachmentPageImage(file,bytes,page);
      await atomicWrite(target,image);return target;
    })().finally(()=>images.delete(target)));
  }
  return images.get(target);
}
async function readPdf(file,command,args,options,bytes) {
  const result=await runLocalTool(command,args,{...options,input:bytes});
  // Large originals are hashed in a stream. Discard the page if the file
  // changed while Poppler was reading it, before publishing any cache entry.
  if(file.verifiedStat){
    const current=await fs.lstat(file.path);
    if(['dev','ino','size','ctimeMs'].some(key=>current[key]!==file.verifiedStat[key]))
      throw failure('原件已变更，请重新核对。',409);
  }
  return result;
}
async function pdfText(file,page,bytes) {
  const {stdout}=await readPdf(file,'pdftotext',['-cropbox','-f',String(page),'-l',String(page),'-bbox-layout',bytes?'-':file.path,'-'],
    {timeout:25000,maxBuffer:6*1024*1024},bytes);
  const parser=new SaxesParser(),words=[];let width=0,height=0,word=null,text='',newLine=false;
  parser.on('opentag',({name,attributes:a})=>{
    if(name==='page'){width=Number(a.width);height=Number(a.height);}
    if(name==='line')newLine=true;
    if(name==='word')word={x:+a.xMin,y:+a.yMin,w:+a.xMax-a.xMin,h:+a.yMax-a.yMin,text:''};
  });
  parser.on('text',t=>{if(word)word.text+=t;});
  parser.on('closetag',({name})=>{
    if(name!=='word'||!word)return;
    if(text)text+=newLine?'\n':' ';
    words.push({...word,start:text.length});text+=word.text;word=null;newLine=false;
  });
  // A PDF font can map a glyph to a control character that Poppler writes verbatim.
  // Keep the page and its word coordinates readable even when that glyph has no XML representation.
  const xml=stdout.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu,'\uFFFD');
  parser.write(xml).close();
  const {stdout:info}=await readPdf(file,'pdfinfo',['-f',String(page),'-l',String(page),'-box',bytes?'-':file.path],
    {timeout:20000,maxBuffer:2*1024*1024},bytes);
  const rotation=Number(info.match(/^Page(?:\s+\d+)?\s+rot:\s*(-?\d+)/mi)?.[1]);
  if(Math.abs(rotation)%180===90)[width,height]=[height,width];
  const pages=Number(info.match(/^Pages:\s*(\d+)/m)?.[1])||file.pages||page;
  return {words,text,width,height,pages};
}
export async function materialText(file) {
  if (plainText.test(file.name)) return fs.readFile(file.path,'utf8');
  if (file.textPath) {
    const raw=await fs.readFile(file.textPath,'utf8');
    return raw.replace(/^#[^\n]*\n\n原件：[^\n]*\n来源：[^\n]*\n\n/,'');
  }
  return file.text || '';
}
export async function readPage(store,{courseId,id,page=1,offset=0}) {
  const {file,bytes}=await findForPreview(store,courseId,id,{historical:true});
  return readFilePage(file,{courseId:courseId||'',id,page,offset,bytes});
}
export function readSavedAttachmentPage(file,bytes,{url,page,offset}) {
  return readFilePage(file,{page,offset,bytes,originalUrl:url});
}
export async function savedAttachmentPageImage(file,bytes,page) {
  if(file.mime!=='application/pdf')throw failure('仅 PDF 有原页图。');
  physical(file,page);
  const {stdout}=await readPdf(file,'pdftoppm',['-cropbox','-f',String(page),'-l',String(page),'-scale-to','1350','-singlefile','-png',bytes?'-':file.path],
    {encoding:'buffer',timeout:45000,maxBuffer:14*1024*1024},bytes);
  if(!stdout.length)throw failure('此页暂时无法生成预览，可打开原 PDF 查看。',422);
  return stdout;
}
async function readFilePage(file,{courseId,id,page,offset,bytes,originalUrl}) {
  if(file.mime==='application/pdf') {
    physical(file,page);
    const data=await pdfText(file,page,bytes);
    const params=new URLSearchParams({courseId,id,page});
    return {kind:'pdf',page,image:originalUrl ? originalUrl+'/page-image?page='+page : '/api/materials/page-image?'+params,...data};
  }
  if(file.mime?.startsWith('image/'))return {kind:'image',image:originalUrl??file.url,text:''};
  const source=bytes && plainText.test(file.name) ? bytes.toString('utf8')
    : originalUrl && typeof file.text==='string' ? file.text : await materialText(file);
  if(!source)return {kind:'binary',text:''};
  if(!Number.isSafeInteger(offset)||offset<0||offset>=source.length)throw failure('此段落已超出资料范围。');
  const begin=Math.floor(offset/chunkSize)*chunkSize;
  const end=Math.min(source.length,begin+chunkSize);
  return {kind:/\.md$/i.test(file.name)?'markdown':'text',text:source.slice(begin,end),offset:begin,next:end<source.length?end:null,previous:begin?Math.max(0,begin-chunkSize):null,total:source.length,baseUrl:file.locations?.at(-1)?.url||file.url};
}
const normalized=s=>s.normalize('NFKC').replace(/\s+/g,'');
const markdown=new MarkdownIt({html:false});
function matchesQuote(data,quote) {
  const selection=normalized(quote);
  if(normalized(data.text).includes(selection))return true;
  if(data.kind!=='markdown')return false;
  const visible=markdown.parse(data.text,{}).flatMap(token=>token.children || [token]).map(token=>{
    if(['text','code_inline','code_block','fence'].includes(token.type))return token.content;
    return '';
  }).join(' ');
  return normalized(visible).includes(selection);
}
function checkedRegion(value,kind) {
  if(value===undefined || value===null)return;
  if(!['pdf','image'].includes(kind))throw failure('请在 PDF 原页或图片上框选。');
  const coordinates=['x','y','width','height'];
  if(typeof value!=='object' || !coordinates.every(key=>Number.isFinite(value[key])))throw failure('框选位置无效，请重新选择。');
  const {x,y,width,height}=value;
  if(x<0 || y<0 || width<=0 || height<=0 || x>=1 || y>=1 || x+width>1+1e-8 || y+height>1+1e-8)throw failure('框选位置超出了原图。');
  return {x,y,width:Math.min(width,1-x),height:Math.min(height,1-y)};
}
function regionText(data,region) {
  if(!data.words)return '';
  const {x,y,width,height}=region;
  const picked=data.words.filter(word=>{
    const cx=(word.x+word.w/2)/data.width,cy=(word.y+word.h/2)/data.height;
    return cx>=x && cx<=x+width && cy>=y && cy<=y+height;
  });
  return picked.map((word,i)=>{
    const prev=picked[i-1];
    return (prev && prev.y!==word.y?'\n':i?' ':'')+word.text;
  }).join('');
}
async function cropImage(course,file,original,page,region) {
  const key=createHash('sha256').update(JSON.stringify([file.sha256,page,region])).digest('hex');
  const target=path.join(course.workDir,'reading-cache', (file.mime==='application/pdf'?'verified-region-':'region-')+key+'.png');
  if(await fs.stat(target).then(s=>s.isFile(),()=>false))return target;
  if(!images.has(target))images.set(target,(async()=>{
    const sharp=runtimeRequire('sharp');
    // Browser previews honor EXIF orientation. Dimensions and crop use the same orientation.
    const source=sharp(original),metadata=await source.metadata();
    const {width,height}=metadata.autoOrient || metadata;
    const left=Math.min(width-1,Math.floor(region.x*width)),top=Math.min(height-1,Math.floor(region.y*height));
    const right=Math.min(width,Math.ceil((region.x+region.width)*width)),bottom=Math.min(height,Math.ceil((region.y+region.height)*height));
    const image=await source.autoOrient().extract({left,top,width:Math.max(1,right-left),height:Math.max(1,bottom-top)}).resize({width:1600,height:1600,fit:'inside',withoutEnlargement:true}).png().toBuffer();
    await atomicWrite(target,image);
    return target;
  })().finally(()=>images.delete(target)));
  return images.get(target);
}
export function referencePrompt(ref,supportsImages,{frozenOnly=false}={}) {
  if(ref.scope==='file'){
    const pages=ref.pages?'，共 '+ref.pages+' 页':'';
    const contents=ref.kind==='image'
      ? (supportsImages?'整张原图随消息提供。':'当前模型仅接收文字，图像细节需要学生描述或支持图片的模型确认。')
      : [ref.context?'正文摘录：\n'+ref.context:'这份文件没有可提取的正文。',
        !frozenOnly && '可用 read_course_material，以 fileId='+ref.materialId+' 配合 query 检索题号或关键词'+(ref.nextOffset!=null?'，用 offset='+ref.nextOffset+' 接着读':'，也可用 offset 续读')+(ref.kind==='pdf'?'，定位后用 page 核对原页':'')+'。',
        !ref.context&&ref.kind==='pdf'?'若需辨认扫描题面，可以请学生翻到题目后点「引用本页」或提供题目文字。':''].filter(Boolean).join('\n');
    return '学生引用了整份资料《'+ref.name+'》（'+ref.materialId+pages+'）。\n'+contents;
  }
  const loc=ref.page?'，PDF 物理第 '+ref.page+' 页':ref.offset!=null?'，正文从字符 '+(ref.offset+1)+' 起':'';
  const region=ref.region?'，已框选局部':'';
  const text=(ref.region?'框内文字':ref.quote?'选文':'原页文字')+'：'+(ref.context||ref.quote||'没有可提取文字');
  const imageNote=ref.imagePath && !supportsImages?'当前模型仅接收文字，图中的内容需要学生或支持图片的模型确认。':'';
  return ['学生引用'+(ref.courseId==='advisor'?'班主任文件':'本课资料')+'《'+ref.name+'》（'+ref.materialId+loc+region+'）',text,ref.comment?'学生批注：'+ref.comment:'',imageNote].filter(Boolean).join('\n');
}
export async function sourceReferences(store,courseId,refs=[],{renderImages=true}={}) {
  if(!Array.isArray(refs)||refs.length && !courseId)throw failure('请引用当前学习空间内的资料。');
  const scope=courseId==='advisor'?{courseId}:{};
  const result=[];
  for(const ref of refs){
    const {course,file,bytes}=await findForPreview(store,courseId,ref?.materialId);
    const page=ref.page??1,offset=ref.offset??0,quote=String(ref.quote||'').trim(),comment=String(ref.comment||'').trim();
    const located=ref.page!=null||ref.offset!=null||ref.quoteStart!=null||ref.region!=null||!!quote||!!comment;
    if(ref.scope!=null&&(ref.scope!=='file'||located))throw failure('整份引用和选页、选段或批注需要分别添加。');
    if(!located){
      if(result.some(existing=>existing.scope==='file'&&existing.materialId===file.id))continue;
      const image=file.mime?.startsWith('image/');
      const source=image?'':bytes&&plainText.test(file.name)?bytes.toString('utf8'):await materialText(file);
      const {text:context,nextOffset}=readTextWindow(source);
      const kind=image?'image':file.mime==='application/pdf'?'pdf':/\.md$/i.test(file.name)?'markdown':source?'text':'binary';
      result.push({scope:'file',...scope,materialId:file.id,name:file.name,url:file.url,sha256:file.sha256,kind,context,
        ...(nextOffset!=null?{nextOffset}:{}),
        ...(file.pages?{pages:file.pages}:{}),...(image&&renderImages?{imagePath:file.path,imageMime:file.mime}:{})});
      continue;
    }
    const data=await readFilePage(file,{courseId,id:file.id,page,offset,bytes});
    const region=checkedRegion(ref.region,data.kind);
    const context=region?regionText(data,region):data.text;
    const {quoteStart}=ref;
    if(quoteStart!=null && (!Number.isSafeInteger(quoteStart) || quoteStart<0 || !quote || data.text.slice(quoteStart,quoteStart+quote.length)!==quote))throw failure('选文位置与原文不符，请重新选取。',409);
    if(quote&&!matchesQuote({...data,text:context},quote))throw failure('这段选文与原文不符，请重新选择，或引用整页。',409);
    let imagePath=!renderImages?null:data.kind==='pdf'?await cachedPageImage(course,file,page,bytes):data.kind==='image'?file.path:null;
    if(region && imagePath)imagePath=await cropImage(course,file,data.kind==='image'&&bytes||imagePath,page,region);
    const derivedImage=imagePath && (region||data.kind==='pdf');
    const imageSha256=derivedImage ? evidenceHash(await fs.readFile(imagePath)) : undefined;
    result.push({...scope,materialId:file.id,name:file.name,url:file.url,sha256:file.sha256,kind:data.kind,...(data.kind==='pdf'?{page}:data.offset!=null?{offset:data.offset}:{}),...(region?{region}:{}),...(quoteStart!=null?{quoteStart}:{}),quote,comment,context:quote||context,...(imagePath?{imagePath,imageMime:derivedImage?'image/png':file.mime,...(derivedImage?{imageSha256}:{})}:{})});
  }
  return result;
}

export async function saveAnnotation(store,{courseId,reference}) {
  const [validated]=await sourceReferences(store,courseId,[reference],{renderImages:false});
  const {materialId,name,sha256,page,offset,quote,comment,region,quoteStart}=validated;
  if(!quote&&!comment&&!region)throw failure('请写下批注或选取原文。');
  return store.mutate(state=>{
    const advisor=courseId==='advisor';
    const course=advisor?(state.advisorLibrary ||= {}):state.courses.find(c=>c.id===courseId);
    const files=advisor?state.advisorFiles:course.materials;
    if(!materialId.startsWith('entry:')&&!files.some(file=>file.id===materialId))throw failure('此资料已移入回收站。',404);
    course.annotations ||= [];
    const existing=course.annotations.find(n=>n.materialId===materialId&&n.page===page&&n.offset===offset&&n.quoteStart===quoteStart&&JSON.stringify(n.region)===JSON.stringify(region)&&n.quote===quote&&n.comment===comment);
    if(existing)return existing;
    const entry={id:randomUUID(),materialId,name,sha256,page,offset,quote,comment,...(quoteStart!=null?{quoteStart}:{}),...(region?{region}:{}),createdAt:new Date().toISOString()};
    course.annotations.push(entry);return entry;
  });
}
