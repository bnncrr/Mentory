#!/usr/bin/env node
import {execFile as execute} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {parseArgs, promisify} from 'node:util';
import {PNG} from 'pngjs';
import {build} from 'esbuild';
import {showcaseKey} from '../public/showcase-mode.js';
import {createApp} from '../server/app.mjs';
import {widgetMathPath, widgetMathScript} from '../server/classroom-widget.mjs';
import {directoryState} from '../server/library-directory.mjs';
import {activityByDay} from '../server/planning.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const execFile = promisify(execute);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = async file => JSON.parse(await fs.readFile(file,'utf8'));
const pick = (value,keys) => Object.fromEntries(keys.split(' ').filter(key=>value?.[key]!==undefined).map(key=>[key,value[key]]));
const enc = encodeURIComponent;
const valueAt = (items,id) => items.find(item=>item.id===id);
const courseUrl = id => '/api/courses/'+enc(id);
const teacherUrl = id => '/api/teachers/'+enc(id);
const directoryUrl = id => (id==='advisor'?'/api/advisor':courseUrl(id))+'/library-directory';
const materialUrl = (operation,query) => '/api/materials/'+operation+'?'+new URLSearchParams(query);
const ensure = (result,message) => {if(!result)throw Error(message);};
const segment = value => typeof value==='string' && /^[\p{L}\p{N}_-]+$/u.test(value);
const contained = (base,file) => {
  const relative=path.relative(base,file);
  return relative==='' || (!path.isAbsolute(relative) && relative!=='..' && !relative.startsWith('..'+path.sep));
};
const nonPublicText = /\b(?:Bearer\s+[A-Za-z0-9_.-]{12,}|sk\x2d[A-Za-z0-9_-]{12,}|AKIA[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{20,}|BEGIN [A-Z ]*PRIVATE KEY)\b|(?:api[_ -]?key|access[_ -]?token|client[_ -]?secret|password)\s*[:=]\s*["']?[A-Za-z0-9_.-]{12,}|(?:^|[^a-z\d])(?:\/(?:home|Users|root|tmp|var|etc|proc|run|opt|mnt|private|srv|workspace|workspaces)\/|[A-Za-z]:\\|file:\/\/)|(?:\.model-keys|\.mindalong\.lock|\/api\/events\b)/iu;
const privateField = /^(?:accessCode|accessToken|apiKey|authorization|baseUrl|childRunId|commandOutput|connection(?:Id|s)|credential.*|evidence|hiddenEvidence|harness|instructionDir|modelSelection|modelRevision|native[A-Z].*|operationId|pending.*|rawOutput|requestId|runtime[A-Z].*|secret.*|textPath|toolCalls|trace|upstreamSessionId|usage|workDir)$/;

function inspectText(text,label) {
  ensure(!nonPublicText.test(text), '公开内容包含疑似凭据、本机路径或运行态入口（'+label+'）。');
}

function localRoute(value,base) {
  ensure(typeof value==='string' && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\'),
    '清单只能包含同源根路径。');
  const url = new URL(value,base);
  ensure(url.origin===base && !url.hash, '资源地址超出隔离站点。');
  return url;
}

function validateAllowlist(approval) {
  ensure(approval?.version===1 && approval.courses && approval.teachers && Array.isArray(approval.assets),
    '需要 version 1 公开白名单，包含 courses、teachers 和 assets。');
  for(const [id,config] of Object.entries(approval.courses)){
    ensure(segment(id) && Array.isArray(config.materials) && config.materials.every(segment) &&
      config.videos && typeof config.videos==='object','课程白名单无效。');
    for(const [video,versions] of Object.entries(config.videos))
      ensure(segment(video) && Array.isArray(versions) && versions.length &&
        versions.every(version=>/^[a-f0-9]{64}$/.test(version)), '课堂版本白名单无效。');
  }
  for(const [id,messages] of Object.entries(approval.teachers))
    ensure(segment(id) && Array.isArray(messages) && messages.every(segment) &&
      new Set(messages).size===messages.length, '消息白名单无效。');
  ensure(Object.hasOwn(approval.teachers,'advisor'),'请显式选择班主任消息。');
  for(const asset of approval.assets)
    ensure(typeof asset==='string' && /^\/files\/[^\s?#\\]+$/.test(asset) &&
      new URL(asset,'https://localhost').pathname.startsWith('/files/'),'原件外资源必须使用 /files/ 根路径。');
  const discussions = approval.discussions ?? {};
  const versions = new Set(Object.values(approval.courses).flatMap(course=>Object.values(course.videos).flat()));
  for(const [id,rounds] of Object.entries(discussions)){
    ensure(versions.has(id)&&Array.isArray(rounds),'讨论必须对应已批准的课堂版本。');
    for(const round of rounds)
      ensure(typeof round.question==='string' && round.question.trim() && Array.isArray(round.answers) &&
        round.answers.length && round.answers.every(answer=>typeof answer.speaker==='string' &&
        answer.speaker.trim() && typeof answer.text==='string' && answer.text.trim()),'讨论必须包含原问题、答复人和答复。');
  }
}

async function copySnapshot(input,snapshot) {
  const sourceFile=path.join(input,'state.json');
  ensure((await fs.lstat(sourceFile)).isFile(),'输入需要隔离数据目录中的 state.json。');
  const state=await readJson(sourceFile);
  ensure(Array.isArray(state.courses) && state.workspaceId,'无法识别隔离学习空间。');
  const allow = new Set(['headteacher','submissions',...state.courses.map(course=>course.directoryName)]);
  for (const name of allow) {
    ensure(typeof name==='string' && name===path.basename(name) && name!=='.' && name!=='..' && !name.startsWith('.'),
      '隔离数据含无效课程目录。');
    const from=path.join(input,name);
    if(!await fs.lstat(from).catch(error=>{if(error.code!=='ENOENT')throw error;}))continue;
    await fs.cp(from,path.join(snapshot,name),{recursive:true,filter:async file=>{
      const relative=path.relative(input,file).split(path.sep);
      if(relative.some(part=>part.startsWith('.')))return false;
      return !(await fs.lstat(file)).isSymbolicLink();
    }});
  }
  // The reader clone has no credential store, schedules, model configuration, or harness.
  state.config={};
  state.pendingCourseRemovals={};
  state.pendingTransfers={};
  state.scheduledTasks={};
  await fs.writeFile(path.join(snapshot,'state.json'),JSON.stringify(state),{mode:0o600});
}

async function copyApplication(output) {
  const {stdout}=await execFile('git',['ls-files','-z','--','LICENSE','public','docs/licenses'],{cwd:root});
  for(const source of stdout.split('\0').filter(Boolean)){
    const target=path.join(output,source.replace(/^(?:public|docs)\//,''));
    ensure((await fs.lstat(path.join(root,source))).isFile(),'公开前端资源必须是常规文件。');
    await fs.mkdir(path.dirname(target),{recursive:true});
    await fs.copyFile(path.join(root,source),target);
  }
  const directories = [
    ['node_modules/katex/dist','vendor/katex'],
    ['node_modules/markdown-it/dist','vendor/markdown-it'],
    ['.runtime/node_modules/deep-view/src/react','vendor/deep-view/react'],
    ['.runtime/node_modules/deep-view/src/core','vendor/deep-view/core'],
  ];
  for (const [source,dest] of directories) await fs.cp(path.join(root,source),path.join(output,dest),{recursive:true,dereference:true});
  const files = [
    ['node_modules/@highlightjs/cdn-assets/highlight.min.js','vendor/highlight/highlight.min.js'],
    ['node_modules/@highlightjs/cdn-assets/styles/github.min.css','vendor/highlight/styles/github.min.css'],
    ['node_modules/jsxgraph/distrib/jsxgraphcore.js','vendor/jsxgraph/jsxgraphcore.js'],
    ['node_modules/jsxgraph/distrib/jsxgraph.css','vendor/jsxgraph/jsxgraph.css'],
    ['node_modules/react/umd/react.production.min.js','vendor/openmaic/react.js'],
    ['node_modules/react-dom/umd/react-dom.production.min.js','vendor/openmaic/react-dom.js'],
    ['.runtime/openmaic/lib/client.js','vendor/openmaic/client.js'],
    ['node_modules/react/LICENSE','vendor/openmaic/React-LICENSE.txt'],
    ['node_modules/react-dom/LICENSE','vendor/openmaic/ReactDOM-LICENSE.txt'],
    ['.runtime/node_modules/deep-view/LICENSE','vendor/deep-view/LICENSE'],
    ...['markdown.js','text-utils.js','teaching-visuals.js','graph-widget.js','graph-widget.css'].map(file=>['public/'+file,'vendor/mentory/'+file]),
  ];
  for (const [source,dest] of files){
    await fs.mkdir(path.dirname(path.join(output,dest)),{recursive:true});
    await fs.copyFile(path.join(root,source),path.join(output,dest));
  }
  await fs.cp(path.join(output,'vendor/katex'),path.join(output,'vendor/interactive/katex@0.16.38/dist'),{recursive:true});
  await fs.writeFile(path.join(output,widgetMathPath),await widgetMathScript());
  const widgetVendor=path.join(output,'vendor/showcase');
  await fs.mkdir(widgetVendor,{recursive:true});
  await build({
    stdin:{contents:"import {renderWidget} from './public/widget-render.js'; import {typesetMathElement,installCodeCopy} from './public/markdown.js';renderWidget({typesetMathElement,installCodeCopy});",resolveDir:root},
    bundle:true,format:'iife',outfile:path.join(widgetVendor,'widget-render.js'),
  });
  const katex=path.join(root,'node_modules/katex/dist');
  const css=await fs.readFile(path.join(katex,'katex.min.css'),'utf8');
  const fonts=new Map();
  for(const match of css.matchAll(/url\((fonts\/[^)]+\.woff2)\)[^;}]*/g)){
    const [declaration,font]=match;
    fonts.set(declaration,'url(data:font/woff2;base64,'+(await fs.readFile(path.join(katex,font))).toString('base64')+') format("woff2")');
  }
  let inlineCss=css;
  for(const [declaration,replacement] of fonts)inlineCss=inlineCss.replaceAll(declaration,replacement);
  await fs.writeFile(path.join(widgetVendor,'widget-katex.css'),inlineCss);
  const notices=await fs.readFile(path.join(root,'docs/THIRD_PARTY_NOTICES.md'),'utf8');
  await fs.writeFile(path.join(output,'THIRD_PARTY_NOTICES.md'),notices.replaceAll('](../public/vendor/','](vendor/'));
  const index=path.join(output,'index.html');
  const html=(await fs.readFile(index,'utf8')).replace('<head>','<head>\n<meta name="mentory-showcase" content="/showcase-data/index.json">');
  await fs.writeFile(index,html);
}

async function exportShowcase({input,allowlist,output,ffmpeg,redactSourceFiles}) {
  input=await fs.realpath(path.resolve(input));
  const requested=path.resolve(output);
  output=path.join(await fs.realpath(path.dirname(requested)),path.basename(requested));
  ensure(!contained(input,output) && !contained(output,input) && !contained(root,output) && !contained(output,root),
    '输出需要独立于源码与隔离输入目录。');
  const previous=await fs.lstat(output).catch(error=>{if(error.code!=='ENOENT')throw error;});
  ensure(!previous || previous.isDirectory() && (await fs.readdir(output)).length===0,
    '输出目录必须不存在或为空。');
  const approval=await readJson(allowlist);
  validateAllowlist(approval);
  const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-showcase-'));
  let staging;
  let app;
  try {
    staging=await fs.mkdtemp(path.join(path.dirname(output),'.showcase-export-'));
    const snapshot=path.join(scratch,'snapshot');
    await fs.mkdir(snapshot,{mode:0o700});
    await copySnapshot(input,snapshot);
    app=await createApp({dataDir:snapshot,port:0,mock:true,keyFile:'',activationToken:undefined,openMaic:undefined});
    await new Promise((resolve,reject)=>app.server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const base='http://127.0.0.1:'+app.server.address().port;
    async function read(address,kind='json') {
      const url=localRoute(address,base);
      const result=await fetch(url,{redirect:'error'});
      ensure(result.ok,'一项已批准的 '+kind+' 资源读取失败（HTTP '+result.status+'）。');
      return kind==='json'?result.json():Buffer.from(await result.arrayBuffer());
    }
    await copyApplication(staging);
    await fs.mkdir(path.join(staging,'showcase-data/media'),{recursive:true});
    await fs.mkdir(path.join(staging,'showcase-data/json'),{recursive:true});
    const routes=Object.create(null), directories=Object.create(null), links=new Map(), originals=new Map();
    const audioCache=new Map(), measurements=[];
    const absoluteLinks=new Map();
    const redactedUrls=new Map();
    const approvedAssets=new Set(approval.assets.map(address=>localRoute(address,base).pathname));
    function protectedUrl(id,...addresses) {
      const target='/showcase-source/'+digest(String(id));
      for(const address of addresses.filter(Boolean))redactedUrls.set(address,target);
      return target;
    }
    function bind(address,target) {
      routes[showcaseKey(localRoute(address,base))]=target;
    }
    async function writeJson(address,value,{directory=false}={}) {
      const bytes=JSON.stringify(safe(value,'JSON '+address.split('?')[0]));
      const target='/showcase-data/json/'+digest(bytes)+'.json';
      await fs.writeFile(path.join(staging,target),bytes);
      if(directory)directories[address]=target;
      else bind(address,target);
      return target;
    }
    function safe(value,label) {
      if(typeof value==='string'){
        if(links.has(value))return links.get(value);
        if(redactedUrls.has(value))return redactedUrls.get(value);
        // Translate only absolute links to specifically approved source originals.
        let result=value;
        for(const [from,to] of absoluteLinks)result=result.replaceAll(from,to);
        if(redactSourceFiles){
          result=result.replaceAll(input+'/','资料目录/').replaceAll(snapshot+'/','资料目录/');
          result=result.replace(/!?\[([^\]\n]+)\]\((?:资料目录\/|\/api\/materials\/|https?:\/\/)[^\n)]*\)/g,(_link,label)=>label);
          result=result.replace(/!\[([^\]\n]*)\]\((\/files\/[^)\n]+)\)/g,(link,label,address)=>
            links.has(address)?link:label);
        }
        result=result.replace(/\/files\/[^\s<>"'()][^\s<>"'(),;]*/g,link=>{
          const [address,anchor]=link.split('#');
          const approved=links.get(address)??redactedUrls.get(address);
          if(redactSourceFiles && !approved)return protectedUrl(address);
          ensure(approved,'公开内容引用未批准的本地资源（'+label+'）。');
          return approved+(anchor?'#'+anchor:'');
        });
        inspectText(result,label);
        if(/<\s*(?:script|img|link|iframe|audio|video|source|object|embed)\b[^>]*(?:src|href)\s*=\s*['"]?(?:https?:)?\/\//i.test(result) ||
          /!\[[^\]]*\]\(\s*(?:https?:)?\/\//i.test(result) ||
          /(?:@import|url\()\s*['"]?(?:https?:)?\/\//i.test(result))
          throw Error('公开内容引用外部执行或媒体资源（'+label+'）。');
        return result;
      }
      if(Array.isArray(value))return value.map(item=>safe(item,label));
      if(!value || typeof value!=='object')return value;
      const result=Object.create(null);
      for(const [key,item] of Object.entries(value)){
        ensure(!privateField.test(key) && !['__proto__','prototype','constructor'].includes(key),
          '公开内容包含运行态字段（'+label+'）。');
        inspectText(key,label);
        result[key]=safe(item,label);
      }
      return result;
    }
    async function storeMedia(bytes,extension){
      const target='/showcase-data/media/'+digest(bytes)+'.'+extension;
      await fs.writeFile(path.join(staging,target),bytes);
      return target;
    }
    async function image(address){
      if(links.has(address))return links.get(address);
      const bytes=await read(address,'image');
      ensure(bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')),'公开图片只接受 PNG。');
      const png=PNG.sync.read(bytes);
      const target=await storeMedia(PNG.sync.write(png),'png');
      links.set(address,target);
      return target;
    }
    async function pdf(file){
      const key=file.sha256;
      ensure(/^[a-f0-9]{64}$/.test(key),'公开 PDF 缺少摘要。');
      let target=originals.get(key);
      if(!target){
        const bytes=await read(file.url,'PDF');
        ensure(bytes.subarray(0,5).toString()==='%PDF-' && digest(bytes)===key,'公开 PDF 与已登记摘要不符。');
        const temp=path.join(scratch,key+'.pdf');
        await fs.writeFile(temp,bytes);
        const [content,info,javascript,attachments,urls]=await Promise.all([
          execFile('pdftotext',[temp,'-'],{maxBuffer:25*1024*1024}),
          execFile('pdfinfo',[temp]),execFile('pdfinfo',['-js',temp]),execFile('pdfdetach',['-list',temp]),
          execFile('pdfinfo',['-url',temp]),
        ]);
        inspectText(content.stdout,'PDF 正文');
        inspectText(info.stdout,'PDF 元数据');
        ensure(/^JavaScript:\s+no$/im.test(info.stdout) && /^Form:\s+none$/im.test(info.stdout) && !javascript.stdout.trim() &&
          /^0 embedded files\b/m.test(attachments.stdout),'公开 PDF 不可包含表单、脚本或内嵌附件。');
        ensure(urls.stdout.trim().split('\n').length<=1 &&
          !/\/(?:Launch|SubmitForm|GoToR|RichMedia|URI)\b/.test(bytes.toString('latin1')),
          '公开 PDF 不可含活动动作或外部链接。');
        target=await storeMedia(bytes,'pdf');
        originals.set(key,target);
      }
      links.set(file.url,target);
      if(file.path && contained(snapshot,file.path))
        absoluteLinks.set(path.join(input,path.relative(snapshot,file.path)),target);
      return target;
    }
    async function mp3(address,expectedHash,originalSeconds){
      const wav=await read(address,'WAV');
      const sha=digest(wav);
      ensure(wav.subarray(0,4).toString()==='RIFF' && wav.subarray(8,12).toString()==='WAVE' &&
        (!expectedHash || expectedHash===sha),'课堂 WAV 与原归档不符。');
      if(!audioCache.has(sha)){
        const source=path.join(scratch,sha+'.wav'), target=path.join(scratch,sha+'.mp3');
        await fs.writeFile(source,wav);
        await execFile(ffmpeg,['-hide_banner','-loglevel','error','-i',source,'-map_metadata','-1','-ac','1','-codec:a','libmp3lame','-b:a','64k',target]);
        const {stdout}=await execFile(ffmpeg,['-hide_banner','-loglevel','error','-nostats','-progress','pipe:1',
          '-i',target,'-f','null','-']);
        const seconds=Number([...stdout.matchAll(/^out_time_us=(\d+)$/gm)].at(-1)?.[1])/1000000;
        ensure(seconds>0 && Math.abs(seconds-originalSeconds)<.15,'转码音频时长偏离原课堂。');
        const bytes=await fs.readFile(target);
        audioCache.set(sha,{url:await storeMedia(bytes,'mp3'),seconds,bytes:bytes.length});
      }
      return audioCache.get(sha);
    }
    const courseProjection=course=>pick(course,'id name description teacherId createdAt updatedAt accent archived archiveRevision');
    const teacherProjection=teacher=>pick(teacher,'id courseId name title subtitle avatar color createdAt role recentTopic');
    const materialProjection=file=>{
      const view=pick(file,'id courseId name mime size sha256 relativePath url source description createdAt pages extractionStatus directUpload locationCourseId');
      if(!redactSourceFiles||links.has(file.url))return view;
      const {sha256,description,...metadata}=view;
      return {...metadata,url:protectedUrl(file.id,file.url),redacted:true};
    };
    const directoryProjection=file=>{
      const view=pick(file,'id name path folder parts url size pages createdAt asset sourcePaths sourceUrls');
      if(!redactSourceFiles||links.has(file.url))return view;
      const {sourceUrls,...metadata}=view;
      return {...metadata,url:protectedUrl(file.id,file.url,...(sourceUrls??[])),redacted:true};
    };
    const boardProjection=board=>board && {
      ...pick(board,'version currentPageId updatedAt'),
      pages:(board.pages??[]).map(page=>({
        ...pick(page,'id title width height createdAt updatedAt teacherAppendOnly'),
        blocks:(page.blocks??[]).filter(block=>!redactSourceFiles || block.type!=='image' ||
          links.has(block.url||block.src)).map(block=>{
          const result=pick(block,'id type title markdown content html url src alt width height x y placedBy createdAt boardRole materialRefs references imageSha256');
          if(redactSourceFiles)for(const key of ['materialRefs','references'])if(Array.isArray(result[key]))
            result[key]=result[key].map(ref=>pick(ref,'materialId courseId name page scope offset'));
          if(block.widget)result.widget=pick(block.widget,'id title html state width height kind mode url');
          return result;
        }),
        ink:page.ink??[],notes:page.notes??[],
      })),
    };
    const messageProjection=message=>{
      const result=pick(message,'id role kind text status createdAt processingMs contextReferences courseReference courseLinks boardLinks boardReferences continuationOf canContinue exercise source teacherId');
      if(message.references)result.references=message.references.map(ref=>{
        if(!redactSourceFiles||links.has(ref.url))return pick(ref,'materialId courseId name url sha256 kind scope page offset quote quoteStart comment region');
        return {...pick(ref,'materialId courseId name kind scope page offset'),
          url:protectedUrl(ref.materialId,ref.url),redacted:true};
      });
      if(message.attachments)result.attachments=message.attachments.map(materialProjection);
      if(message.submission)result.submission=pick(message.submission,'id imageUrl createdAt pageTitle');
      return result;
    };
    const metadataProjection=metadata=>pick(metadata,'artifactId version title slideCount durationSeconds importedAt classroomId formatVersion sceneKinds coverTitle artifactUrl coverUrl courseId courseName teacherId createdAt firstPublishedAt');
    const historyProjection=history=>({...pick(history,'pageId imageUrl imageSha256 createdAt viewport captureScale snapshotWidgetMismatches'),
      ...(!redactSourceFiles&&pick(history,'boardImages')),board:boardProjection(history.board)});
    const workspace=app.store.getSnapshot();
    const publicMessages=Object.fromEntries(Object.entries(approval.teachers).map(([teacherId,ids])=>
      [teacherId,(workspace.messages[teacherId]??[]).filter(message=>ids.includes(message.id))]));
    const recordsFor=courseId=>redactSourceFiles?app.store.getLearningRecords(courseId)
      .filter(record=>publicMessages[record.teacherId]?.some(message=>message.id===record.messageId))
      .map(record=>({...pick(record,'id messageId teacherId title attempt summary hints unresolved nextStep createdAt'),
        ...(links.has(record.submissionUrl)&&pick(record,'submissionUrl')),
        sources:(record.sources??[]).map(source=>typeof source==='string'?source:pick(source,'name title fileName materialName page pageNumber pages')),
      })):[];
    const approvedCourses=[];
    for(const [id,selection] of Object.entries(approval.courses)){
      const source=app.store.getCourse(id);
      const files=redactSourceFiles ? source.materials : selection.materials.map(materialId=>{
        const file=valueAt(source.materials,materialId);
        ensure(file?.mime==='application/pdf','课程白名单中的资料不是当前已登记 PDF。');
        return file;
      });
      if(!redactSourceFiles)for(const file of files)await pdf(file);
      approvedCourses.push({source,files,selection});
    }
    const advisors=redactSourceFiles?workspace.advisorFiles.filter(file=>!file.locationCourseId):(approval.advisorMaterials??[]).map(id=>{
      const file=valueAt(workspace.advisorFiles,id);
      ensure(file?.mime==='application/pdf'&&!file.locationCourseId,'班主任资料白名单无效。');
      return file;
    });
    if(!redactSourceFiles)for(const file of advisors)await pdf(file);
    if(redactSourceFiles){
      const messages=Object.values(publicMessages).flat();
      const generated=new Set([...approvedCourses.flatMap(({source})=>source.materials),...advisors,
        ...messages.flatMap(message=>message.attachments??[])]
        .filter(file=>file.source==='agent-delivery'&&file.mime==='image/png').map(file=>file.url));
      for(const {submission} of messages){
        if(/^\/files\/submissions\/[\w-]+\.png$/.test(submission?.imageUrl??'')&&
          (submission.boardImages??[]).every(binding=>generated.has(binding.url)))generated.add(submission.imageUrl);
      }
      ensure([...approvedAssets].every(asset=>generated.has(asset)), '版权脱敏图片必须来自本次生成的诊断图或未嵌入原件的冻结板书。');
    }
    for(const asset of approvedAssets)await image(asset);

    async function pages(file,courseId,attachment){
      for(let page=1;page<=(file.pages??1);page++){
        const offset=0;
          const variants=attachment
            ? [attachment+'/page?'+new URLSearchParams({page}),attachment+'/page?'+new URLSearchParams({page,offset})]
            : [materialUrl('page',{courseId,id:file.id,page}),materialUrl('page',{courseId,id:file.id,page,offset})];
          const content=await read(variants[0]);
          if(content.image)await image(content.image);
          const projected=pick(content,'kind page pages image words text width height sha256 name mime size url');
          const target=await writeJson(variants[0],projected);
          for(const address of variants.slice(1))bind(address,target);
      }
    }
    async function directoryFor(id,source,files){
      const tree=await directoryState(source);
      const ids=new Set(files.map(file=>file.id));
      const entries=redactSourceFiles?tree.entries:tree.entries.filter(entry=>ids.has(entry.id));
      const folders=[...tree.folders.keys()].filter(Boolean)
        .map(folder=>({path:folder,name:folder.split('/').at(-1),count:entries.filter(entry=>entry.path.startsWith(folder+'/')).length}))
        .filter(folder=>redactSourceFiles||folder.count)
        .sort((a,b)=>a.path.localeCompare(b.path,'zh-CN',{numeric:true}));
      await writeJson(directoryUrl(id),{revision:tree.revision,folders,files:entries.map(directoryProjection)},{directory:true});
      return entries.length;
    }
    await directoryFor('advisor',app.store.getAdvisorDirectory(),advisors);
    if(!redactSourceFiles)for(const file of advisors)await pages(file,'advisor');
    const courses=[];
    for(const {source,files,selection} of approvedCourses){
      const id=source.id, endpoint=courseUrl(id);
      const images=source.materials.filter(file=>file.mime==='image/png'&&approvedAssets.has(file.url));
      const listed=redactSourceFiles?files:[...files,...images];
      const materials=(redactSourceFiles?images:listed).map(materialProjection), shelves=[{name:'课程资料',files:materials}];
      const mediaLinks=Object.fromEntries(images.flatMap(file=>{
        const roots=[source.workDir,path.join(input,source.directoryName)];
        const sourceRoot=file.sourcePath&&roots.find(directory=>contained(directory,file.sourcePath));
        return sourceRoot?[[path.relative(sourceRoot,file.sourcePath),file.url]]:[];
      }));
      const fileCount=await directoryFor(id,source,listed);
      const course={...courseProjection(source),materials,shelves,mediaLinks,
        ...(redactSourceFiles&&{showcaseFileCount:fileCount})};
      courses.push(course);
      await writeJson(endpoint,{...course,files:materials,records:recordsFor(id)});
      await writeJson(endpoint+'/library',{documents:[],trash:[],sections:[],shelves,directories:[]});
      for(const file of redactSourceFiles?images:listed)await pages(file,id);
      const listAddress='/api/video-classrooms?'+new URLSearchParams({courseId:id});
      const liveList=(await read(listAddress)).classrooms;
      const classrooms=[];
      for(const [videoId,allowedVersions] of Object.entries(selection.videos)){
        const videoAddress=endpoint+'/videos/'+enc(videoId);
        const detail=await read(videoAddress);
        const versions=[detail.classroom,...detail.room.versions].filter(item=>item&&allowedVersions.includes(item.artifactId))
          .sort((a,b)=>b.version-a.version);
        ensure(versions.length===allowedVersions.length,'某一批准的课堂版本不存在。');
        const published=[];
        for(const metadata of versions){
          const {artifactUrl,artifactId}=metadata;
          const manifest=await read(artifactUrl);
          const audio={};
          const unique=new Map();
          for(const [clip,item] of Object.entries(manifest.audio)){
            ensure(/^audio\/[\w-]+\.wav$/.test(item.path),'课堂音轨路径无效。');
            const url=localRoute(artifactUrl,base);
            url.pathname+='/'+item.path;
            const converted=await mp3(url.pathname+url.search,item.sha256,item.durationSeconds);
            unique.set(converted.url,converted);
            audio[clip]={path:item.path,durationSeconds:converted.seconds,showcaseUrl:converted.url};
            bind(url.pathname+url.search,converted.url);
          }
          const durationSeconds=manifest.scenes.flatMap(scene=>scene.actions).reduce((sum,action)=>
            sum+(action.type==='speech'?audio[action.audioId].durationSeconds:0),0);
          const rounds=(approval.discussions?.[artifactId]??[]).map(round=>({
            question:round.question,answers:round.answers.map(answer=>pick(answer,'speaker text')),
          }));
          await writeJson(artifactUrl,{
            ...pick(manifest,'formatVersion title courseId classroomId stage scenes agents'),audio,showcaseDiscussion:rounds,
          });
          if(metadata.coverUrl)await image(metadata.coverUrl);
          published.push({...metadataProjection(metadata),durationSeconds});
          measurements.push({title:metadata.title,version:metadata.version,seconds:durationSeconds,rounds:rounds.length,
            mp3Bytes:[...unique.values()].reduce((sum,item)=>sum+item.bytes,0)});
        }
        const [classroom,...history]=published;
        await writeJson(videoAddress,{teacherId:detail.teacherId,classroom,room:{
          ...pick(detail.room,'id classroomId title courseId teacherId createdAt firstPublishedAt'),status:'ready',versions:history,
        },jobs:[]});
        const liveMeta=liveList.find(item=>item.classroomId===videoId);
        classrooms.push({...pick(liveMeta,'courseId courseName teacherId createdAt firstPublishedAt'),...classroom,courseId:id});
      }
      await writeJson(listAddress,{classrooms});
    }

    const teachers=[];
    for(const [id,approvedMessages] of Object.entries(approval.teachers)){
      const address=teacherUrl(id)+'?summary=1&history=links';
      const detail=await read(address);
      const teacher=teacherProjection(detail.teacher);
      const course=courses.find(course=>course.id===teacher.courseId)??null;
      ensure(id==='advisor'||course,'某位老师所属课程未获批准。');
      teachers.push(teacher);
      const messages=detail.messages.filter(message=>approvedMessages.includes(message.id));
      ensure(messages.length===approvedMessages.length,'消息白名单与冻结对话不一致。');
      const results=[];
      for(const message of messages){
        const projected=messageProjection(message);
        for(const [index,file] of (message.attachments??[]).entries()){
          const original=teacherUrl(id)+'/messages/'+enc(message.id)+'/attachments/'+index;
          if(redactSourceFiles&&!links.has(file.url)){
            protectedUrl(file.id,file.url,original);
          }else if(file.mime==='application/pdf'){
            const target=originals.get(file.sha256);
            ensure(target,'原消息 PDF 未作为已批准资料登记。');
            links.set(file.url,target);
            links.set(original,target);
            bind(original,target);
            await pages(file,undefined,original);
          }else{
            ensure(links.has(file.url),'对话附件未获批准。');
            bind(original,links.get(file.url));
            links.set(original,links.get(file.url));
          }
        }
        if(message.submission?.id){
          const boardAddress=teacherUrl(id)+'/messages/'+enc(message.id)+'/board';
          const saved=await read(boardAddress);
          if(saved.imageUrl)ensure(links.has(saved.imageUrl),'圈画截图未获批准。');
          const target=await writeJson(boardAddress,historyProjection(saved));
          bind('/api/submissions/'+enc(message.submission.id)+'/board',target);
        }
        results.push(projected);
      }
      const videoJobs=(detail.videoJobs??[]).filter(job=>job.status==='published' &&
        approvedMessages.includes(job.proposalMessageId) &&
        Object.hasOwn(approval.courses[course?.id]?.videos??{},job.classroomId))
        .map(job=>pick(job,'id status proposalMessageId courseId classroomId'));
      await writeJson(address,{teacher,course,messages:results,board:boardProjection(detail.board),run:null,
        records:course?recordsFor(course.id):[],videoJobs});
    }
    const publicTask=item=>pick(item,'id title courseId courseLabel parentId done dateLabel scheduledDate dueDate duration');
    const plan=approval.plan?{...pick(workspace.plan,'updatedAt'),items:(workspace.plan?.items??[]).map(publicTask)}:{items:[]};
    const planTarget=await writeJson('/api/plan',plan);
    bind('/api/plan?download=1',planTarget);
    const state={workspace:{id:'showcase-'+digest(JSON.stringify([Boolean(redactSourceFiles),approval])).slice(0,24)},config:{configured:true},courses,teachers,
      advisorFiles:advisors.map(materialProjection),advisorLibrary:{},groups:[],
      activity:approval.plan?activityByDay({messages:publicMessages,runs:workspace.runs}):[],plan,running:[]};
    const stateTarget=await writeJson('/api/state?summary=1',state);
    bind('/api/state',stateTarget);
    for(const [address,target] of links){
      if(address.startsWith('/files/'))bind(address,target);
    }
    const media=Object.fromEntries([...links].map(([address,target])=>[showcaseKey(localRoute(address,base)),target]));
    await fs.writeFile(path.join(staging,'showcase-data/index.json'),JSON.stringify({routes,directories,media,
      ...(redactSourceFiles&&{redactSourceFiles:true})}));
    if(redactSourceFiles){
      const entries=await fs.readdir(staging,{recursive:true});
      ensure(!entries.some(name=>/\.(pdf|zip|docx?|xlsx?|pptx?|odt|ods|odp)$/i.test(name)),
        '版权脱敏包含有原件格式。');
      ensure(!Object.keys(routes).some(route=>/\/(?:page-image|attachments\/\d+\/page)(?:$|\?)/.test(route)),
        '版权脱敏包含有上传附件预览。');
    }
    await fs.chmod(staging,0o755);
    await fs.rename(staging,output);
    staging=undefined;
    const files=await fs.readdir(output,{recursive:true,withFileTypes:true});
    const stats=await Promise.all(files.filter(file=>file.isFile()).map(async file=>{
      const filename=path.join(file.parentPath,file.name);
      return {path:path.relative(output,filename),bytes:(await fs.stat(filename)).size};
    }));
    stats.sort((a,b)=>b.bytes-a.bytes);
    return {files:stats.length,bytes:stats.reduce((sum,file)=>sum+file.bytes,0),largest:stats[0],classrooms:measurements};
  } finally {
    try {await app?.close();}
    finally {
      if(staging)await fs.rm(staging,{recursive:true,force:true});
      await fs.rm(scratch,{recursive:true,force:true});
    }
  }
}

try {
  const {values}=parseArgs({options:{input:{type:'string'},allowlist:{type:'string'},output:{type:'string'},ffmpeg:{type:'string'},
    'redact-source-files':{type:'boolean'}}});
  ensure(values.input&&values.allowlist&&values.output,
    '用法：node scripts/export-showcase.mjs --input 隔离数据目录 --allowlist 公开清单.json --output 静态目录 [--ffmpeg 编码器路径]');
  const result=await exportShowcase({...values,redactSourceFiles:values['redact-source-files'],
    ffmpeg:values.ffmpeg?path.resolve(values.ffmpeg):path.join(root,'.tools/node_modules/ffmpeg-static/ffmpeg')});
  console.log(JSON.stringify(result,null,2));
} catch(error) {
  // Process errors can carry input bytes or argument lists. Never print those.
  console.error('展厅导出失败。'+(error instanceof Error &&
    !('cmd' in error) && !nonPublicText.test(error.message) ? error.message : '请检查隔离输入、依赖与公开清单。'));
  process.exitCode=1;
}
