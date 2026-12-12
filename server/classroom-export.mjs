import {canRecordClassroomStage,recordClassroomStage} from './classroom-cover.mjs';
import {renderExportNarration} from './classroom-export-voice.mjs';
import {createClassroomTtsModels} from './classroom-tts-models.mjs';
import {randomBytes} from 'node:crypto';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {ROOT,localSetting} from './config.mjs';
import {launchLocalChromium} from './local-browser.mjs';
import {classroomFailure} from './classroom-budget.mjs';
import {zipSync} from 'fflate';
import pptxgen from 'pptxgenjs';
import {parseFragment} from 'parse5';
import {classroomRenderView,currentClassroomArchiveMetadata,readClassroomArchive} from './classroom-artifact.mjs';
import {classroomForDisplay,reflowSlideCanvas} from '../public/classroom-player/slide-layout.js';
import {classroomInlineMath,widgetMathScript} from './classroom-widget.mjs';

const playerDirectory=new URL('../public/classroom-player/',import.meta.url);
const require=createRequire(import.meta.url);
let offlineAssets;

async function loadOfflineAssets() {
  const katexDirectory=path.dirname(require.resolve('katex/dist/katex.min.js'));
  const [template,style,script,katex,katexLicense]=await Promise.all([
    ...['index.html','player.css','player.js'].map(file=>fs.readFile(new URL(file,playerDirectory),'utf8')),
    classroomInlineMath(),
    fs.readFile(path.join(katexDirectory,'..','LICENSE'),'utf8'),
  ]);
  if (/url\((?!data:)/.test(style))throw Error('离线播放器样式含有未内联资源。');
  return {template,style:katex.css+'\n'+style,script:[katex.script,script],license:katexLicense};
}

async function archiveFor(dataDir,lesson,metadata,audioFiles) {
  const query=new URLSearchParams({artifactId:metadata.artifactId,version:metadata.version});
  currentClassroomArchiveMetadata(lesson,query,metadata.classroomId);
  return readClassroomArchive(dataDir,lesson,query,metadata.classroomId,{audioFiles});
}

const asScript=value=>value.replace(/<\/script/gi,'<\\/script');
const asData=value=>JSON.stringify(value).replaceAll('<','\\u003c');
const hasWidgetMath=manifest=>manifest.scenes.some(scene=>scene.type==='interactive' &&
  (scene.content.html??scene.content.widget?.document)?.includes('data-mentory-widget-math="1"'));

async function offlineHtml(archive,{embeddedAudio}) {
  const assets=await (offlineAssets ??= loadOfflineAssets().catch(error=>{offlineAssets=undefined;throw error;}));
  const nonce=randomBytes(18).toString('base64');
  const csp=`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; font-src data:; img-src data:; media-src ${embeddedAudio?'data:':'file: data:'}; frame-src about:; connect-src 'none'; base-uri 'none'; form-action 'none'`;
  const {manifest,files}=archive;
  const payload={manifest:classroomForDisplay(classroomRenderView(manifest)),...(embeddedAudio && {audio:Object.fromEntries([...files].map(([name,bytes])=>
    ['audio/'+name,'data:audio/wav;base64,'+bytes.toString('base64')]))})};
  const scripts=hasWidgetMath(payload.manifest)?[await widgetMathScript(),...assets.script]:assets.script;
  return Buffer.from(assets.template
    .replace('<head>',()=>'<head><meta http-equiv="Content-Security-Policy" content="'+csp+'">')
    .replace(/<link\b[^>]*>\s*|<script\b[^>]*><\/script>\s*/g,'')
    .replace('</head>',()=>'<style>'+assets.style+'</style><!--\n'+assets.license.replaceAll('--','- -')+'\n--></head>')
    .replace('</body>',()=>'<script type="application/json" id="classroom-data">'+asData(payload)+'</script>\n'+
      scripts.map(script=>'<script nonce="'+nonce+'">'+asScript(script)+'</script>').join('\n')+'\n</body>'));
}

const standaloneDirectory=new URL('../public/vendor/openmaic-standalone/',import.meta.url);
let standaloneAssets;

async function loadStandaloneAssets() {
  const katexDir=path.dirname(require.resolve('katex/dist/katex.min.js'));
  const [template,sharedHelpers,content,host,player,charts,style,fontCss,katex,licenses,katexLicense,primer]=await Promise.all([
    ...['openmaic.html','player.js','openmaic-content.js','openmaic.js'].map(file=>fs.readFile(new URL(file,playerDirectory),'utf8')),
    ...['player.min.js','player-charts.min.js','player.min.css','katex-fonts-linked.css'].map(file=>fs.readFile(new URL(file,standaloneDirectory),'utf8')),
    fs.readFile(path.join(katexDir,'katex.min.js'),'utf8'),
    fs.readFile(new URL('LICENSES.txt',standaloneDirectory),'utf8'),
    fs.readFile(path.join(katexDir,'..','LICENSE'),'utf8'),
    fs.readFile(new URL('primer.wav',standaloneDirectory)),
  ]);
  const fontNames=[...new Set([...fontCss.matchAll(/url\(fonts\/([\w-]+\.woff2)\)/g)].map(match=>match[1]))];
  const fonts=new Map(await Promise.all(fontNames.map(async name=>
    [name,(await fs.readFile(new URL('fonts/'+name,standaloneDirectory))).toString('base64')])));
  const primerRef='/vendor/openmaic-standalone/primer.wav';
  if(!player.includes(primerRef))throw Error('OpenMAIC standalone primer reference changed');
  return {template,sharedHelpers,content,host,player:player.replace(primerRef,'data:audio/wav;base64,'+primer.toString('base64')),charts,katex,
    license:licenses+'\n'+katexLicense,
    style:style+'\n'+fontCss.replace(/url\(fonts\/([\w-]+\.woff2)\)/g,(_match,name)=>'url(data:font/woff2;base64,'+fonts.get(name)+')')};
}

function supportsStandalone(manifest) {
  const actions=new Set(['speech','spotlight','laser','discussion','widget_highlight','widget_setState','widget_annotation','widget_reveal']);
  return manifest.scenes.every(scene=>!scene.content.projectV3 && !scene.content.canvas?.elements.some(element=>element.type==='video') &&
    scene.actions.every(action=>actions.has(action.type)));
}

async function portableHtml(archive,{embeddedAudio}) {
  const {files}=archive;
  const {manifest}=archive;
  if(manifest.scenes.some(scene=>scene.content.canvas?.elements.some(element=>element.type==='video') ||
      scene.actions.some(action=>action.type.startsWith('wb_') || action.type==='play_video')))
    throw classroomFailure('离线回放暂不支持白板动作或内嵌视频，请在原课堂中播放。','CLASSROOM_EXPORT_UNSUPPORTED',422);
  if(!supportsStandalone(manifest))return offlineHtml(archive,{embeddedAudio});
  const assets=await (standaloneAssets ??= loadStandaloneAssets().catch(error=>{standaloneAssets=undefined;throw error;}));
  const nonce=randomBytes(18).toString('base64');
  const csp=`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; font-src data:; img-src data: blob:; media-src ${embeddedAudio?'data: blob:':'file: data: blob:'}; frame-src about:; connect-src 'none'; base-uri 'none'; form-action 'none'`;
  const payload={manifest:manifest,...(embeddedAudio && {audio:Object.fromEntries([...files].map(([name,bytes])=>
    ['audio/'+name,'data:audio/wav;base64,'+bytes.toString('base64')]))})};
  const charts=manifest.scenes.some(scene=>scene.content.canvas?.elements.some(element=>element.type==='chart'));
  const scripts=[...(hasWidgetMath(manifest)?[await widgetMathScript()]:[]),
    assets.katex,...(charts?[assets.charts]:[]),assets.sharedHelpers,assets.content,assets.host];
  return Buffer.from(assets.template
    .replace('<head>',()=>'<head><meta http-equiv="Content-Security-Policy" content="'+csp+'">')
    .replace(/<script defer\b[^>]*><\/script>\s*/g,'')
    .replace('</head>',()=>'<style>'+assets.style+'</style><!--\n'+assets.license.replaceAll('--','- -')+'\n--></head>')
    .replace('</body>',()=>'<script type="application/json" id="classroom-export-data">'+asData(payload)+'</script>\n'+
      '<script type="application/json" id="standalone-runtime">'+asData(assets.player)+'</script>\n'+
      scripts.map(script=>'<script nonce="'+nonce+'">'+asScript(script)+'</script>').join('\n')+'\n</body>'));
}

export async function exportClassroomHtml(dataDir,lesson,metadata,audioFiles) {
  const archive=await archiveFor(dataDir,lesson,metadata,audioFiles);
  return portableHtml(archive,{embeddedAudio:true});
}

export async function exportClassroomZip(dataDir,lesson,metadata,audioFiles) {
  const archive=await archiveFor(dataDir,lesson,metadata,audioFiles);
  return Buffer.from(zipSync({
    'classroom.json':archive.bytes,
    'index.html':await portableHtml(archive,{embeddedAudio:false}),
    ...Object.fromEntries([...archive.files].map(([name,bytes])=>['audio/'+name,bytes])),
  },{level:0}));
}

const executeEncoder=promisify(execFile);
async function runEncoder(file,args,options) {
  // An aborted execFile promise can reject before its child closes.
  const execution=executeEncoder(file,args,{...options,killSignal:'SIGKILL'});
  const closed=new Promise(resolve=>execution.child.once('close',resolve));
  try{return await execution;}
  finally{await closed;}
}

async function recordLegacyClassroom(archive,directory,signal,fail,browserType) {
  let browser;
  let duration=0;
  const playback=archive.manifest.scenes.flatMap(scene=>scene.actions.filter(action=>action.type==='speech').map(action=>{
    const audio=archive.manifest.audio[action.audioId];
    const clip={offset:duration,duration:audio.durationSeconds,file:audio.path};
    duration+=clip.duration;
    return clip;
  }));
  await fs.mkdir(path.join(directory,'audio'));
  const entry=path.join(directory,'index.html');
  await fs.writeFile(entry,await offlineHtml(archive,{embeddedAudio:false}));
  for(const [name,content] of archive.files)await fs.writeFile(path.join(directory,'audio',name),content);
  try{
    browser=await launchLocalChromium({timeout:15000,
      args:['--disable-dev-shm-usage','--disable-background-networking']},{browserType});
  }catch(error){
    throw fail(error.message,'BROWSER');
  }
  let stopped;
  const close=()=>stopped??=browser.close().catch(()=>{});
  const stop=()=>{void close();};
  signal.addEventListener('abort',stop,{once:true});
  try {
    signal.throwIfAborted();
    const page=await browser.newPage({viewport:{width:1440,height:900},serviceWorkers:'block'});
    await page.route('**/*',route=>{
      const url=new URL(route.request().url());
      return url.protocol==='file:' && (fileURLToPath(url)===entry ||
        path.dirname(fileURLToPath(url))===path.join(directory,'audio') && archive.files.has(path.basename(fileURLToPath(url))))
        ? route.continue():route.abort();
    });
    await page.goto(pathToFileURL(entry).href,{waitUntil:'load',timeout:15000});
    await page.locator('main').waitFor({timeout:7000});
    for(const [index,clip] of playback.entries()){
      signal.throwIfAborted();
      const name='frame-'+index+'.jpg';
      await page.evaluate(async time=>{
        const progress=document.querySelector('#progress');
        progress.step='any';
        progress.value=String(time);
        progress.dispatchEvent(new Event('input'));
        const screen=document.querySelector('#screen[data-scroll-slide]');
        const slide=screen?.querySelector('#slide');
        if(slide){
          const scale=Math.min(screen.clientWidth/slide.offsetWidth,screen.clientHeight/slide.offsetHeight);
          slide.style.transform='scale('+scale+')';
          slide.style.left=(screen.clientWidth-slide.offsetWidth*scale)/2+'px';
        }
        await document.fonts.ready;
      },clip.offset+Math.min(.04,clip.duration/2));
      await page.screenshot({path:path.join(directory,name),quality:88,timeout:5000});
    }
  } finally {
    signal.removeEventListener('abort',stop);
    await close();
  }
}

export async function exportClassroomMp4(dataDir,lesson,metadata,audioFiles,{signal:requestSignal,getKokoro,browserType,edgeExecutable}={}) {
  const fail=(message,code,status=503)=>classroomFailure(message,'CLASSROOM_MP4_'+code,status);
  requestSignal?.throwIfAborted();
  const signal=requestSignal??new AbortController().signal;
  const ffmpeg=localSetting('FFMPEG') || (() => {
    try {return require(path.join(ROOT,'.tools/node_modules/ffmpeg-static')) || 'ffmpeg';}
    catch {return 'ffmpeg';}
  })();
  let directory;
  try{
    try{
      const {stdout}=await runEncoder(ffmpeg,['-hide_banner','-encoders'],{signal,timeout:5000,maxBuffer:256*1024});
      if(!/\blibx264\b/.test(stdout) || !/\baac\b/.test(stdout))throw Error('Missing encoders');
    }catch{
      signal.throwIfAborted();
      throw fail('导出 MP4 需要本机 FFmpeg 及 H.264、AAC 编码器。','ENCODER');
    }
    const archive=await archiveFor(dataDir,lesson,metadata,audioFiles);
    signal.throwIfAborted();
    const speeches=archive.manifest.scenes.flatMap(scene=>scene.actions.filter(action=>action.type==='speech'));
    if(!speeches.length)throw fail('这节课堂还没有可导出的讲解。','EMPTY',422);
    directory=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-mp4-'));
    const voiceDir=path.join(directory,'narration');
    await fs.mkdir(voiceDir);
    const selectKokoro=getKokoro ?? (()=>createClassroomTtsModels({dataDir}).pinKokoro());
    const narration=await renderExportNarration(archive.manifest,{dataDir,directory:voiceDir,ffmpeg,signal,getKokoro:selectKokoro,edgeExecutable});
    const clips=narration.clips;
    const duration=clips.reduce((sum,clip)=>sum+clip.durationSeconds,0);
    for(const [index,{bytes}] of clips.entries())await fs.writeFile(path.join(voiceDir,'voice-'+index+'.wav'),bytes,{signal});
    let rendered=0;
    if(canRecordClassroomStage(archive.manifest)){
      try {
        rendered=await recordClassroomStage({...archive,artifactId:metadata.artifactId},directory,signal,{browserType});
      }catch{
        signal.throwIfAborted();
      }
    }
    if(rendered!==clips.length)await recordLegacyClassroom(archive,directory,signal,fail,browserType);
    const frames=[], sounds=[];
    for(const [index,clip] of clips.entries()){
      signal.throwIfAborted();
      const name='frame-'+index+'.jpg';
      frames.push("file '"+name+"'\nduration "+clip.durationSeconds.toFixed(7));
      sounds.push("file 'narration/voice-"+index+".wav'");
    }
    frames.push("file 'frame-"+(clips.length-1)+".jpg'");
    await Promise.all([fs.writeFile(path.join(directory,'frames.txt'),frames.join('\n')+'\n'),
      fs.writeFile(path.join(directory,'speech.txt'),sounds.join('\n')+'\n')]);
    const output=path.join(directory,'classroom.mp4');
    await runEncoder(ffmpeg,['-nostdin','-loglevel','error','-threads','2','-f','concat','-safe','1','-i','frames.txt',
      '-f','concat','-safe','1','-i','speech.txt','-t',String(duration),'-vf','fps=24',
      '-c:v','libx264','-threads','2','-pix_fmt','yuv420p','-preset','veryfast','-c:a','aac','-movflags','+faststart',output],
      {cwd:directory,signal,maxBuffer:256*1024});
    const bytes=await fs.readFile(output,{signal});
    signal.throwIfAborted();
    return bytes;
  }catch(error){
    requestSignal?.throwIfAborted();
    if(typeof error.code==='string' && error.code.startsWith('CLASSROOM_'))throw error;
    throw fail('不能生成这节课堂的 MP4。','RENDER');
  } finally{
    if(directory)await fs.rm(directory,{recursive:true,force:true});
  }
}

const pptText=value=>String(value ?? '').toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,'');
const pptWidth=13.333, pptHeight=7.5;
const textColor='20273A', muted='5D6478';
function canvasPlainText(html) {
  function read(node) {
    if(node.nodeName==='#text')return node.value;
    if(node.tagName==='br')return '\n';
    const text=(node.childNodes ?? []).map(read).join('');
    return ['p','div','li'].includes(node.tagName)?text+'\n':text;
  }
  return pptText(read(parseFragment(html)).trim());
}

function editableNativeTable(page,element,box) {
  const hex=value=>{
    const color=value?.slice(1,7);
    return color?.length===3?color.replace(/./g,part=>part+part):color;
  };
  const pptBorder=border=>border?.width ? {color:hex(border.color),pt:border.width*.75,
    type:border.style==='solid'?'solid':'dash'} : {type:'none'};
  const rows=element.data.map(row=>row.map(cell=>{
    const style=cell.style??{};
    const size=/^(\d+(?:\.\d+)?)(px|pt)$/.exec(style.fontsize??'');
    return {text:canvasPlainText(cell.text),options:{colspan:cell.colspan,rowspan:cell.rowspan,
      bold:style.bold,italic:style.em,underline:style.underline?{style:'sng'}:undefined,strike:style.strikethrough,
      fontFace:style.fontname,align:style.align,valign:cell.vAlign,color:hex(style.color)??textColor,
      ...(size && {fontSize:Number(size[1])*(size[2]==='px'?.75:1)}),
      ...(Object.keys(cell.borders??{}).length && {border:['top','right','bottom','left'].map(side=>pptBorder(cell.borders[side]))}),
      ...(style.backcolor && {fill:{color:hex(style.backcolor)}})}};
  }));
  page.addTable(rows,{...box,autoPage:false,colW:element.colWidths.map(width=>width*box.w),
    fontSize:Math.max(6,Math.min(16,Math.floor(box.h*40/rows.length))),margin:.03,
    border:pptBorder(element.outline)});
}

function editableTable(page,rows,box) {
  if (!rows.length || !rows[0].length)return;
  const fontSize=Math.max(6,Math.min(16,Math.floor(box.h*40/rows.length)));
  page.addTable(rows.map((row,index)=>row.map(value=>({text:pptText(value),
    options:index===0?{bold:true,fill:{color:'EEF0FF'}}:{}}))),{
    ...box,autoPage:false,fontSize,color:textColor,border:{color:'E2E4EC',pt:.6},margin:.03,
  });
}

function exportCanvas(page,canvas) {
  for (const element of canvas.elements) {
    const x=.52+Math.max(0,element.left/canvas.viewportSize)*12.28;
    const y=1.05+Math.max(0,element.top/(canvas.viewportSize*canvas.viewportRatio))*5.78;
    const w=Math.min(pptWidth-.48-x,element.width/canvas.viewportSize*12.28);
    const h=Math.min(pptHeight-.57-y,element.height/(canvas.viewportSize*canvas.viewportRatio)*5.78);
    if (w<=0 || h<=0)continue;
    const box={x,y,w,h};
    if (element.type==='table') {
      if(element.data)editableNativeTable(page,element,box);
      else editableTable(page,[element.headers,...element.rows],box);
    } else if (element.type==='chart') {
      editableTable(page,[[element.caption ?? '图表',...element.series.map(series=>series.name)],
        ...element.labels.map((label,index)=>[label,...element.series.map(series=>series.values[index])])],box);
    } else if (element.type==='image' && /^data:image\/(?:png|jpeg);base64,/.test(element.src)) {
      page.addImage({data:element.src,...box,altText:pptText(element.alt)});
    } else if (element.type==='shape' && element.lineMarkers!==undefined) {
      const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 '+element.viewBox.join(' ')+'">'+
        '<path d="'+element.path+'" fill="none" stroke="'+element.stroke+'" stroke-width="'+element.strokeWidth+'"'+
        (element.dash?' stroke-dasharray="'+element.dash.join(' ')+'"':'')+'/>'+
        '<path d="'+element.lineMarkers+'" fill="'+element.stroke+'"/></svg>';
      page.addImage({data:'data:image/svg+xml;base64,'+Buffer.from(svg).toString('base64'),...box,altText:'连线'});
    } else if (['text','latex','code','image'].includes(element.type)) {
      const text={text:()=>canvasPlainText(element.content),latex:()=>pptText(element.latex),
        code:()=>pptText(element.source),image:()=>pptText(element.alt)}[element.type]();
      page.addText(text,{...box,color:textColor,fontFace:element.type==='code'?'Liberation Mono':undefined,
        fontSize:Math.min(22,Math.max(9,element.fontSize ?? 17)),rotate:element.rotate,margin:0,fit:'shrink',valign:'top'});
    }
  }
}

function exportOutline(page,scene) {
  if(scene.content.projectV3){
    page.addText('在 Mentory 中打开此项目的工作区。',{x:.65,y:1.15,w:11.8,h:2,color:textColor,fontSize:24});
    return;
  }
  if (scene.type==='interactive') {
    page.addText(pptText(scene.content.widget.title)+'\n在 Mentory 中打开',{x:.65,y:1.15,w:11.8,h:2,color:textColor,fontSize:24,valign:'top'});
    return;
  }
  const lines=scene.type==='quiz'
    ? scene.content.questions.flatMap(question=>question.type==='short-answer'?[
      pptText(question.prompt),
      ...(question.reference?['参考要点：'+pptText(question.reference)]:[]),
      ...(question.explanation?['解析：'+pptText(question.explanation)]:[]),
    ]:[pptText(question.prompt),
      question.options.map((option,index)=>String.fromCharCode(65+index)+'. '+pptText(option.text)).join('  '),
      '答案：'+question.options.filter(option=>question.answers.includes(option.id)).map(option=>pptText(option.text)).join('、'),
      '解析：'+(question.explanation?pptText(question.explanation):'（留空）')])
    : [
      pptText(scene.content.project.title),pptText(scene.content.project.drivingQuestion),pptText(scene.content.project.brief),
      ...scene.content.project.roles.map(role=>pptText(role.name)+' · '+pptText(role.mission)),
      ...scene.content.project.milestones.flatMap(item=>[pptText(item.title)+' · '+pptText(item.deliverable),
        ...item.checklist.map(text=>'• '+pptText(text)),
        ...(item.documents??[]).map(doc=>'资料：'+pptText(doc.title))]),
      ...scene.content.project.resources.map(ref=>'资料：'+pptText(ref.name)+(ref.url?' · '+pptText(ref.url):'')),
      ...(scene.content.project.deliverable?['最终交付物：'+pptText(scene.content.project.deliverable)]:[]),
    ];
  const text=lines.join('\n');
  if (text.length>1000 || lines.length>16)page.addNotes(text);
  page.addText(text.length>1000 ? text.slice(0,1000)+'…（其余内容见备注）' : text,
    {x:.65,y:1.1,w:12,h:5.65,color:textColor,fontSize:lines.length>13?15:19,margin:0,fit:'shrink',valign:'top'});
}

export async function exportClassroomPptx(dataDir,lesson,metadata,audioFiles) {
  const {manifest}=await archiveFor(dataDir,lesson,metadata,audioFiles);
  const deck=new pptxgen();
  deck.layout='LAYOUT_WIDE';
  deck.title=pptText(manifest.title);
  deck.author='Mentory';
  for(const [index,scene] of classroomForDisplay(classroomRenderView(manifest)).scenes.entries()) {
    const page=deck.addSlide();
    page.background={color:'F7F7FB'};
    page.addText(pptText(scene.title),{x:.52,y:.32,w:12.28,h:.58,fontSize:25,bold:true,color:textColor,fit:'shrink',margin:0});
    if(scene.type==='slide')exportCanvas(page,reflowSlideCanvas(scene.content.canvas));
    else exportOutline(page,scene);
    if(index===manifest.scenes.length-1)
      page.addText('交互内容在 Mentory 中打开',{x:.55,y:7.02,w:12.2,h:.28,fontSize:12,color:muted,align:'right',margin:0});
  }
  return Buffer.from(await deck.write({outputType:'nodebuffer'}));
}
