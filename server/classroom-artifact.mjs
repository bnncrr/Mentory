import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {crc32,inflateSync} from 'node:zlib';
import {parseFragment} from 'parse5';
import {isWidgetType} from '@openmaic/dsl';
import {validateWidgetDocument} from './classroom-widget.mjs';
import {nativeProjectContent,projectRenderView} from './classroom-project-content.mjs';
import {localProjectRef} from './classroom-project.mjs';
import {slideCollision,slideOverflow,orphanSlideArrows} from '../public/classroom-player/slide-layout.js';

const MiB = 1024 * 1024;
const jsonLimit = 12 * MiB;
const wavLimit = 16 * MiB;
const audioLimit = 96 * MiB;
const segment = /^[a-zA-Z0-9_-]{1,100}$/;
const courseSegment = /^[\p{L}\p{N}_-]{1,100}$/u;
const wavName = /^[a-zA-Z0-9_-]{1,100}\.wav$/;
const audioPath = /^audio(?:-[a-zA-Z0-9_-]{1,100})?\/([a-zA-Z0-9_-]{1,100}\.wav)$/;
const hashPattern = /^[a-f0-9]{64}$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = (message,status=400) => Object.assign(new Error(message),{status});
function check(ok,message,code) {
  if (!ok) throw Object.assign(fail(message),code && {code});
}
function string(value,max) {
  check(typeof value==='string' && value.trim() && value.length<=max,'课堂文本缺失或超过长度限制。');
  return value;
}
function id(value) {
  check(typeof value==='string' && segment.test(value),'课堂编号无效。');
  return value;
}
function courseKey(value) {
  check(typeof value==='string' && courseSegment.test(value) && Buffer.byteLength(value)<=255,'课程编号无效。');
  return value;
}
function number(value,min,max) {
  check(Number.isFinite(value) && value>=min && value<=max,'课堂数值超出范围。');
  return value;
}
function array(value,min,max=Infinity) {
  check(Array.isArray(value) && value.length>=min && value.length<=max,'课堂项目数量超出范围。');
  return value;
}
function indexed(items) {
  const map = new Map(items.map(item=>[item.id,item]));
  check(map.size===items.length,'课堂内存在重复编号。');
  return map;
}
const hexColor = /^#(?:[a-f0-9]{3}|[a-f0-9]{6}|[a-f0-9]{8})$/i;
const color = (value,fallback) => typeof value==='string' && hexColor.test(value) ? value : fallback;
const align = value => ['left','center','right','justify'].includes(value) ? value : 'left';
const escapeText = value => value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const allowedTags = new Set(['p','div','span','strong','b','em','i','u','s','sub','sup','br','ul','ol','li']);
function slideText(html,{allowEmpty=false}={}) {
  function serialize(node,depth) {
    check(depth<=40,'幻灯片文字嵌套过深。');
    if (node.nodeName==='#text') return escapeText(node.value);
    if (!allowedTags.has(node.tagName)) return '';
    if (node.tagName==='br') return '<br>';
    const formula=node.tagName==='span' && node.attrs.find(attr=>attr.name==='data-inline-math');
    if(formula){
      const latex=escapeText(string(formula.value,2000));
      return '<span data-inline-math="'+latex.replaceAll('"','&quot;')+'">'+latex+'</span>';
    }
    const source = node.attrs.find(attr=>attr.name==='style')?.value ?? '';
    const styles = [];
    for (const part of source.split(';')) {
      const [key,value] = part.split(':').map(item=>item.trim().toLowerCase());
      if (!value) continue;
      if (key==='font-size' && /^(?:[89]|[1-9]\d|1[01]\d|120)(?:\.\d{1,2})?px$/.test(value) ||
          key==='color' && hexColor.test(value) || key==='text-align' && align(value)===value)
        styles.push(key+':'+value);
    }
    const tag = node.tagName;
    return '<'+tag+(styles.length?' style="'+styles.join(';')+'"':'')+'>'+
      node.childNodes.map(child=>serialize(child,depth+1)).join('')+'</'+tag+'>';
  }
  if(allowEmpty)check(typeof html==='string' && html.length<=32000,'课堂文本缺失或超过长度限制。');
  else string(html,32000);
  return parseFragment(html).childNodes.map(node=>serialize(node,0)).join('') || (allowEmpty?'':'<p></p>');
}

function canvasElement(element) {
  const {type} = element ?? {};
  const base = {id:id(element?.id),type,left:number(element.left,-4096,4096),top:number(element.top,-4096,4096),
    width:number(element.width,0,4096),height:number(element.height,0,4096),
    rotate:number(element.rotate??0,-360,360)};
  if (type==='text') return {...base,content:slideText(element.content),color:color(element.defaultColor??element.color,'#182638')};
  if (type==='latex') return {...base,latex:string(element.latex,4000),color:color(element.color,'#182638'),align:align(element.align)};
  check(type==='shape','这张幻灯片含有不支持的元素。');
  const shapePath = string(element.path,8000);
  check(/^[MmZzLlHhVvCcSsQqTtAaEe0-9.,+\-\s]+$/.test(shapePath),'幻灯片图形路径无效。');
  return {...base,path:shapePath,viewBox:array(element.viewBox,2,2).map(value=>number(value,0.001,4096)),
    fill:['none','transparent'].includes(element.fill)?'none':color(element.fill,'#ffffff')};
}

function speechField(action,key) {
  const nested = action.params?.[key], flat = action[key];
  check(nested==null || flat==null || nested===flat,'课堂动作的字段不一致。');
  return nested ?? flat;
}

export function validateClassroomArtifact(value,scope) {
  check(value?.formatVersion===4,'这份课堂文件的格式版本不受支持。');
  return validateNativeClassroom(value,scope);
}

export const classroomSceneTypes=Object.freeze(['slide','quiz','interactive','pbl']);
export function classroomSceneKinds(manifest) {
  return [...new Set(manifest.scenes.map(scene=>scene.type))];
}

export function classroomSceneRequest({sceneKinds,sceneMix}={}) {
  if (sceneKinds!==undefined)array(sceneKinds,1,classroomSceneTypes.length);
  if (sceneMix!==undefined)array(sceneMix,1,Infinity);
  const kinds=sceneKinds ?? (sceneMix ? [...new Set(sceneMix)] : ['slide']);
  check(new Set(kinds).size===kinds.length && kinds.every(kind=>classroomSceneTypes.includes(kind)) &&
    (!sceneMix || sceneMix.every(kind=>kinds.includes(kind)) && kinds.every(kind=>sceneMix.includes(kind))),
    '课堂请求的场景种类或顺序无效。');
  return {sceneKinds:[...kinds],...(sceneMix!==undefined && {sceneMix:[...sceneMix]})};
}

export function classroomSceneRequestMatches(request,scenes) {
  const types=scenes.map(scene=>scene.type);
  return request.sceneMix
    ? request.sceneMix.length===types.length && request.sceneMix.every((type,index)=>types[index]===type)
    : request.sceneKinds.every(type=>types.includes(type)) && types.every(type=>request.sceneKinds.includes(type));
}

const languages=new Set(['javascript','typescript','python','java','c','cpp','rust','go','sql','bash','json','plain']);
const optionalText=(value,max)=>value===undefined?{}:{caption:string(value,max)};
const dataImage=/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const pngSignature=Buffer.from('89504e470d0a1a0a','hex');

function pngDataMatches(header,chunks) {
  const width=header.readUInt32BE(0), height=header.readUInt32BE(4);
  const [depth,type,compression,filter,interlace]=header.subarray(8);
  const channels={0:1,2:3,3:1,4:2,6:4}[type];
  const depths={0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]}[type];
  if (!depths?.includes(depth) || compression || filter || interlace>1)return false;
  const passes=interlace ? [[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]] : [[0,0,1,1]];
  const rows=passes.filter(([x,y])=>x<width && y<height).map(([x,y,dx,dy])=>
    ({stride:1+Math.ceil(Math.ceil((width-x)/dx)*depth*channels/8),count:Math.ceil((height-y)/dy)}));
  const expected=rows.reduce((total,row)=>total+row.count*row.stride,0);
  if (!expected || expected>64*MiB || height>32*1024)return false;
  let data;
  try {data=inflateSync(Buffer.concat(chunks),{maxOutputLength:expected});}
  catch {return false;}
  if (data.length!==expected)return false;
  let offset=0;
  for(const {stride,count} of rows) {
    for(let row=0;row<count;row++,offset+=stride)if(data[offset]>4)return false;
  }
  return true;
}

function imageTypeMatches(type,bytes) {
  if (type==='png') {
    if (!bytes.subarray(0,8).equals(pngSignature))return false;
    let offset=8, header;
    const chunks=[];
    while (offset+12<=bytes.length) {
      const length=bytes.readUInt32BE(offset), tag=bytes.toString('ascii',offset+4,offset+8);
      const next=offset+12+length;
      if (next>bytes.length)return false;
      if (crc32(bytes.subarray(offset+4,next-4))!==bytes.readUInt32BE(next-4))return false;
      if (!header && (tag!=='IHDR' || length!==13 ||
          !bytes.readUInt32BE(offset+8) || !bytes.readUInt32BE(offset+12)))return false;
      if (tag==='IHDR') {
        if(header)return false;
        header=bytes.subarray(offset+8,next-4);
      }
      if (tag==='IDAT')chunks.push(bytes.subarray(offset+8,next-4));
      if (tag==='IEND')return length===0 && next===bytes.length && pngDataMatches(header,chunks);
      offset=next;
    }
    return false;
  }
  if (type==='jpeg') {
    if (bytes.length<16 || bytes.readUInt16BE(0)!==0xffd8 || bytes.readUInt16BE(bytes.length-2)!==0xffd9)return false;
    let frame=false, offset=2;
    while (offset+4<bytes.length && bytes[offset++]===0xff) {
      while(bytes[offset]===0xff)offset++;
      if (offset+3>=bytes.length)return false;
      const marker=bytes[offset++], length=bytes.readUInt16BE(offset);
      if (length<2 || offset+length>=bytes.length-2)return false;
      if (marker===0xda)return frame && length>=6;
      if (marker>=0xc0 && marker<=0xcf && ![0xc4,0xc8,0xcc].includes(marker))
        frame=length>=8 && bytes.readUInt16BE(offset+3)>0 && bytes.readUInt16BE(offset+5)>0;
      offset+=length;
    }
    return false;
  }
  if (bytes.length<26 || bytes.toString('ascii',0,4)!=='RIFF' || bytes.toString('ascii',8,12)!=='WEBP' ||
      bytes.readUInt32LE(4)!==bytes.length-8)return false;
  let payload=false, offset=12;
  while(offset+8<=bytes.length) {
    const tag=bytes.toString('ascii',offset,offset+4), size=bytes.readUInt32LE(offset+4);
    const start=offset+8, next=start+size+(size%2);
    if (next>bytes.length)return false;
    if (tag==='VP8 ' && size>=10 && bytes.subarray(start+3,start+6).equals(Buffer.from([0x9d,1,0x2a])) ||
        tag==='VP8L' && size>=5 && bytes[start]===0x2f ||
        tag==='ANMF' && size>=24)payload=true;
    offset=next;
  }
  return payload && offset===bytes.length;
}

function rasterImage(value) {
  const match=typeof value==='string' && value.length<=32+4*Math.ceil(2*MiB/3) && dataImage.exec(value);
  check(match,'课堂图片必须是 PNG、JPEG 或 WebP 的内联数据。');
  const bytes=Buffer.from(match[2],'base64');
  check(bytes.length<=2*MiB && bytes.toString('base64')===match[2] &&
    imageTypeMatches(match[1],bytes),'课堂图片无效或超过 2 MiB。');
  return bytes.length;
}

export function embeddedClassroomVideo(src){
  const match=typeof src==='string' && /^data:video\/mp4;base64,([A-Za-z0-9+/]+=*)$/.exec(src);
  check(match && match[1].length<=6*MiB,'课堂视频必须是已归档的 MP4，且不能超过 4 MiB。');
  const bytes=Buffer.from(match[1],'base64');
  check(bytes.length>=32 && bytes.length<=4*MiB && bytes.subarray(4,8).toString()==='ftyp' &&
    bytes.toString('base64')===match[1],'课堂视频文件无效。');
  const boxes=new Set();
  for(let offset=0;offset<bytes.length;){
    check(offset+8<=bytes.length,'课堂视频文件不完整。');
    const length=bytes.readUInt32BE(offset);
    check(length>=8 && offset+length<=bytes.length,'课堂视频文件不完整。');
    boxes.add(bytes.toString('ascii',offset+4,offset+8));
    offset+=length;
  }
  check(boxes.has('moov') && boxes.has('mdat'),'课堂视频文件不完整。');
  return bytes.length;
}

function nativeTable(element,base) {
  const colWidths=array(element.colWidths,1,12).map(width=>number(width,0.001,1));
  check(Math.abs(colWidths.reduce((sum,width)=>sum+width,0)-1)<=0.02,'课堂表格列宽无效。');
  const rows=array(element.data,1,41);
  const occupied=rows.map(()=>Array(colWidths.length).fill(false));
  const measure=/^(?:\d{1,3}(?:\.\d{1,4})?(?:px|pt|em|rem)|0)$/;
  const border=value=>{
    check(typeof value?.color==='string' && hexColor.test(value.color) &&
      ['solid','dashed','dotted'].includes(value.style),'课堂表格边框无效。');
    return {color:value.color,style:value.style,width:number(value.width,0,50)};
  };
  const cellStyle=value=>{
    check(value && typeof value==='object' && !Array.isArray(value),'课堂表格样式无效。');
    const checked={};
    for(const key of ['bold','em','underline','strikethrough'])if(value[key]!==undefined){
      check(typeof value[key]==='boolean','课堂表格样式无效。');
      checked[key]=value[key];
    }
    for(const key of ['color','backcolor'])if(value[key]!==undefined){
      check(typeof value[key]==='string' && hexColor.test(value[key]),'课堂表格颜色无效。');
      checked[key]=value[key];
    }
    if(value.fontname!==undefined){
      check(typeof value.fontname==='string' && /^[\p{L}\p{N}\s_,.'"-]{1,120}$/u.test(value.fontname),'课堂表格字体无效。');
      checked.fontname=value.fontname;
    }
    if(value.fontsize!==undefined){
      check(typeof value.fontsize==='string' && measure.test(value.fontsize),'课堂表格字号无效。');
      checked.fontsize=value.fontsize;
    }
    if(value.align!==undefined){
      check(align(value.align)===value.align,'课堂表格对齐无效。');
      checked.align=value.align;
    }
    return checked;
  };
  const data=rows.map((row,r)=>{
    let c=0;
    return array(row,0,colWidths.length).map(cell=>{
      while(occupied[r][c])c++;
      const {rowspan=1,colspan=1,text}=cell ?? {};
      check(Number.isSafeInteger(rowspan) && rowspan>0 && r+rowspan<=rows.length &&
        Number.isSafeInteger(colspan) && colspan>0 && c+colspan<=colWidths.length,'课堂表格合并范围无效。');
      for(let y=r;y<r+rowspan;y++)for(let x=c;x<c+colspan;x++){
        check(!occupied[y][x],'课堂表格合并区域重叠。');
        occupied[y][x]=true;
      }
      c+=colspan;
      check(typeof text==='string' && text.length<=4000,'课堂表格单元格无效。');
      const result={id:id(cell.id),rowspan,colspan,text:slideText(text,{allowEmpty:true})};
      if(cell.style!==undefined)result.style=cellStyle(cell.style);
      if(cell.padding!==undefined){
        check(typeof cell.padding==='string' && cell.padding.length<=60 && cell.padding.trim().split(/\s+/).length<=4 &&
          cell.padding.trim().split(/\s+/).every(value=>measure.test(value)),'课堂表格内边距无效。');
        result.padding=cell.padding;
      }
      if(cell.vAlign!==undefined){
        check(['top','middle','bottom'].includes(cell.vAlign),'课堂表格垂直对齐无效。');
        result.vAlign=cell.vAlign;
      }
      if(cell.borders!==undefined){
        check(cell.borders && typeof cell.borders==='object' && !Array.isArray(cell.borders),'课堂表格边框无效。');
        result.borders=Object.fromEntries(['top','right','bottom','left'].flatMap(side=>
          cell.borders[side]===undefined?[]:[[side,border(cell.borders[side])]]));
      }
      return result;
    });
  });
  check(occupied.every(row=>row.every(Boolean)),'课堂表格存在缺少单元格的位置。');
  indexed(data.flat());
  const result={...base,data,colWidths,cellMinHeight:number(element.cellMinHeight??base.height/data.length,0,4096),
    outline:border(element.outline??{color:'#b9bfcc',style:'solid',width:1}),...optionalText(element.caption,500)};
  if(element.rowHeights!==undefined)result.rowHeights=array(element.rowHeights,data.length,data.length)
    .map(height=>number(height,0,4096));
  if(element.theme!==undefined){
    const {theme}=element;
    const flags=['rowHeader','rowFooter','colHeader','colFooter'];
    check(typeof theme?.color==='string' && hexColor.test(theme.color) &&
      flags.every(key=>typeof theme[key]==='boolean'),'课堂表格主题无效。');
    result.theme={color:theme.color,...Object.fromEntries(flags.map(key=>[key,theme[key]]))};
  }
  return result;
}

function canvasElementV2(element) {
  const type=element?.type;
  number(element?.rotate,-360,360);
  if (['text','latex','shape'].includes(type)) {
    const plain=canvasElement(element);
    if (type!=='shape')return plain;
    if (element.stroke!==undefined)
      check(element.stroke==='none' || color(element.stroke),'课堂图形描边颜色无效。');
    return {...plain,...(element.stroke!==undefined && {stroke:element.stroke}),
      ...(element.strokeWidth!==undefined && {strokeWidth:number(element.strokeWidth,0,200)}),
      ...(element.dash!==undefined && {dash:array(element.dash,1,12).map(value=>number(value,0,200))}),
      ...(element.text?.content && {text:{content:slideText(element.text.content),
        defaultColor:color(element.text.defaultColor,'#182638'),defaultFontName:'Noto Sans CJK SC',
        align:['top','middle','bottom'].includes(element.text.align)?element.text.align:'middle'}})};
  }
  const base={id:id(element.id),type,left:number(element.left,-4096,4096),top:number(element.top,-4096,4096),
    width:number(element.width,0,4096),height:number(element.height,0,4096),rotate:element.rotate};
  if (type==='code') {
    check(languages.has(element.language),'课堂代码语言不受支持。');
    return {...base,language:element.language,source:string(element.source,8000),
      ...(element.fontSize!==undefined && {fontSize:number(element.fontSize,8,120)})};
  }
  if (type==='table') {
    if(element.data!==undefined){
      check(element.headers===undefined && element.rows===undefined,'课堂表格不能包含两份内容。');
      return nativeTable(element,base);
    }
    const cell=value=>{
      check(typeof value==='string' && value.length<=500,'课堂表格单元格无效。');
      return value;
    };
    const headers=array(element.headers,1,12).map(cell);
    return {...base,headers,rows:array(element.rows,0,40).map(row=>array(row,headers.length,headers.length).map(cell)),
      ...optionalText(element.caption,500)};
  }
  if (type==='chart') {
    const {kind}=element;
    check(['bar','line','pie'].includes(kind),'课堂图表类型无效。');
    const labels=array(element.labels,1,40).map(value=>string(value,160));
    const series=array(element.series,1,8).map(item=>({name:string(item?.name,160),
      values:array(item.values,labels.length,labels.length).map(value=>
        number(value,kind==='pie'?0:-Number.MAX_VALUE,Number.MAX_VALUE))}));
    return {...base,kind,labels,series,...optionalText(element.caption,500)};
  }
  if(type==='video'){
    embeddedClassroomVideo(element.src);
    return {...base,src:element.src,autoplay:false,ext:'mp4'};
  }
  check(type==='image','这张幻灯片含有不支持的元素。');
  rasterImage(element.src);
  check(typeof element.alt==='string' && element.alt.length<=200,'课堂图片的替代文字无效。');
  return {...base,src:element.src,alt:element.alt};
}

function questionsV2(questions) {
  const result=array(questions,1).map(question=>{
    if(question?.type==='short-answer')return {type:'short-answer',id:id(question.id),
      prompt:string(question.prompt,1200),
      ...(question.reference && {reference:string(question.reference,2000)}),
      ...(question.explanation && {explanation:string(question.explanation,2000)}),
      ...(question.commentPrompt && {commentPrompt:string(question.commentPrompt,2000)}),
      ...(question.points!==undefined && {points:number(question.points,0,100)})};
    const options=array(question?.options,2).map(option=>({id:id(option?.id),text:string(option.text,500)}));
    const ids=indexed(options);
    check(typeof question.multiple==='boolean','课堂测验题型无效。');
    const answers=array(question.answers,1,question.multiple?options.length:1).map(id);
    check(new Set(answers).size===answers.length && answers.every(answer=>ids.has(answer)),'课堂测验答案无效。');
    return {id:id(question.id),prompt:string(question.prompt,1200),multiple:question.multiple,options,answers,
      ...(question.explanation!==undefined && {explanation:string(question.explanation,2000)}),
      ...(question.points!==undefined && {points:number(question.points,0,100)})};
  });
  indexed(result);
  return result;
}

function validateRenderedWidget(widget) {
  check(['html','graph','code','simulation'].includes(widget?.kind),'课堂教具类型无效。');
  const {title,height,document}=widget;
  return {kind:widget.kind,title:string(title,160),...(height!==undefined && {height:number(height,120,1200)}),
    document:validateWidgetDocument(document)};
}

function nativeWidget(raw,html){
  const {widgetType=raw.widgetConfig?.type??'simulation',widgetConfig}=raw;
  check((raw.url===undefined || raw.url==='') && isWidgetType(widgetType),'原生互动教具类型或地址无效。');
  if(widgetConfig!==undefined){
    check(widgetConfig && typeof widgetConfig==='object' && !Array.isArray(widgetConfig) && widgetConfig.type===widgetType,
      '原生互动教具配置与类型不一致。');
    function validate(item,depth){
      check(depth<=12,'原生互动教具配置嵌套过深。');
      if(item && typeof item==='object'){
        for(const [key,value] of Object.entries(item)){
          check(!['__proto__','constructor','prototype'].includes(key),'原生互动教具配置键无效。');
          validate(value,depth+1);
        }
      }else check(item===null || typeof item==='string' || typeof item==='boolean' || Number.isFinite(item),
        '原生互动教具配置值无效。');
    }
    validate(widgetConfig,0);
    check(Buffer.byteLength(JSON.stringify(widgetConfig))<=16*1024,'原生互动教具配置过大。');
  }
  return {type:'interactive',html,widgetType,...(widgetConfig!==undefined && {widgetConfig:structuredClone(widgetConfig)}),
    ...(raw.widgetTitle!==undefined && {widgetTitle:string(raw.widgetTitle,160)}),
    ...(raw.widgetHeight!==undefined && {widgetHeight:number(raw.widgetHeight,120,1200)})};
}

const turningModes=new Set(['no','fade','slideX','slideY','random','slideX3D','slideY3D','rotate','scaleY','scaleX','scale','scaleReverse']);
function slideMotion(canvas,elements){
  const result={};
  if(canvas.turningMode!==undefined){
    check(turningModes.has(canvas.turningMode),'课堂转场无效。');
    result.turningMode=canvas.turningMode;
  }
  if(canvas.animations!==undefined){
    const targets=new Set(elements.map(element=>element.id));
    result.animations=array(canvas.animations,0).map(({id:animationId,elId,effect,type,duration,trigger})=>{
      check(targets.has(elId) && ['in','out','attention'].includes(type) && ['click','auto','meantime'].includes(trigger),
        '课堂动画类型、触发方式或元素无效。');
      return {id:id(animationId),elId,effect:id(effect),type,duration:number(duration,50,10000),trigger};
    });
    indexed(result.animations);
  }
  return result;
}

const widgetActions=new Set(['widget_highlight','widget_setState','widget_annotation','widget_reveal']);
const boardPosition=action=>({x:number(action.x,0,1000),y:number(action.y,0,1000),
  ...(action.elementId!==undefined && {elementId:id(action.elementId)}),
  ...(action.width!==undefined && {width:number(action.width,1,1000)}),
  ...(action.height!==undefined && {height:number(action.height,1,1000)})});

function validateRenderContent(type,content) {
  check(classroomSceneTypes.includes(type) && content?.type===type,'课堂场景种类与内容不一致。','CLASSROOM_SCENE_TYPE_MISMATCH');
  if (type==='quiz')return {type,questions:questionsV2(content.questions)};
  if (type==='interactive')return {type,widget:validateRenderedWidget(content.widget)};
  if (type==='pbl' && content.projectV3!==undefined){
    const ref=content.projectV3;
    check(ref?.id===localProjectRef.id && ref.version===localProjectRef.version,'这节课引用了未安装的 PBL 项目版本。');
    return {type,projectV3:{...localProjectRef}};
  }
  if (type==='pbl')throw fail('课堂需要明确的原生项目。');
  const canvas=content.canvas;
  const elements=array(canvas?.elements,1).map(canvasElementV2);
  indexed(elements);
  return {type,canvas:{viewportSize:number(canvas.viewportSize,240,4096),
    viewportRatio:number(canvas.viewportRatio,0.25,2),
    background:{type:'solid',color:color(canvas.background?.color??canvas.theme?.backgroundColor,'#ffffff')},elements,...slideMotion(canvas,elements)}};
}

function validateRenderActions(actions,content,agentIds,audio) {
  const elements=new Set(content.canvas?.elements.map(element=>element.id));
  const result=array(actions,1,Infinity).map(action=>{
    const actionId=id(action?.id);
    if (action.type==='speech') {
      const agentId=id(speechField(action,'agentId')), audioId=id(speechField(action,'audioId'));
      const turnType=speechField(action,'turnType');
      check(agentIds.has(agentId) && Object.hasOwn(audio,audioId),
        '课堂发言的角色或音频无效。');
      return {id:actionId,type:'speech',text:string(speechField(action,'text'),4000),audioId,
        params:{agentId,...(turnType!=null && {turnType})}};
    }
    if(['wb_open','wb_close','wb_clear'].includes(action.type))return {id:actionId,type:action.type};
    if(['wb_draw_text','wb_draw_latex'].includes(action.type)){
      const {type}=action;
      return {id:actionId,type,x:number(action.x,0,1000),y:number(action.y,0,1000),
        ...(action.elementId!==undefined && {elementId:id(action.elementId)}),
        ...(action.width!==undefined && {width:number(action.width,1,1000)}),
        ...(action.height!==undefined && {height:number(action.height,1,1000)}),
        ...(type==='wb_draw_text'?{content:slideText(action.content)}:{latex:string(action.latex,4000)})};
    }
    if(action.type==='wb_delete')return {id:actionId,type:action.type,elementId:id(action.elementId)};
    if(action.type==='wb_draw_shape'){
      check(['rectangle','circle','triangle'].includes(action.shape),'课堂板书图形无效。');
      return {id:actionId,type:action.type,...boardPosition(action),shape:action.shape,fillColor:color(action.fillColor,'#5b9bd5')};
    }
    if(action.type==='wb_draw_line'){
      const points=action.points===undefined?['','']:array(action.points,2,2);
      check(points.every(point=>point===''||point==='arrow'),'课堂板书线条端点无效。');
      return {id:actionId,type:action.type,
        ...Object.fromEntries(['startX','startY','endX','endY'].map(key=>[key,number(action[key],0,1000)])),
        points,width:number(action.width??2,1,40),style:action.style==='dashed'?'dashed':'solid',color:color(action.color,'#333')};
    }
    if(action.type==='wb_draw_code'){
      check(languages.has(action.language),'板书代码语言无效。');
      return {id:actionId,type:action.type,...boardPosition(action),language:action.language,code:string(action.code,8000),
        ...(action.fileName && {fileName:string(action.fileName,100)})};
    }
    if(action.type==='play_video'){
      check(content.canvas?.elements.some(element=>element.id===action.elementId && element.type==='video'),
        '播放动作找不到已归档的视频元素。');
      return {id:actionId,type:action.type,elementId:id(action.elementId)};
    }
    if(action.type==='wb_edit_code'){
      check(['insert_after','insert_before','delete_lines','replace_lines'].includes(action.operation),'板书代码编辑类型无效。');
      return {id:actionId,type:action.type,elementId:id(action.elementId),operation:action.operation,
        ...(action.lineId && {lineId:id(action.lineId)}),
        ...(action.lineIds && {lineIds:array(action.lineIds,1,120).map(id)}),
        ...(action.content && {content:string(action.content,8000)})};
    }
    if(action.type==='wb_draw_table'){
      const data=array(action.data,1,40).map(row=>array(row,1,12).map(cell=>typeof cell==='string' && !cell ? '' : string(cell,500)));
      check(data.every(row=>row.length===data[0].length),'板书表格需要完整的行和列。');
      return {id:actionId,type:action.type,...boardPosition(action),data};
    }
    if(action.type==='wb_draw_chart'){
      check(['bar','column','line','pie','ring','area','radar','scatter'].includes(action.chartType),'板书图表类型无效。');
      const labels=array(action.data?.labels,1,40).map(label=>string(label,160));
      const legends=array(action.data?.legends,1,8).map(label=>string(label,160));
      const series=array(action.data?.series,legends.length,legends.length)
        .map(values=>array(values,labels.length,labels.length).map(value=>number(value,-1e15,1e15)));
      return {id:actionId,type:action.type,...boardPosition(action),chartType:action.chartType,data:{labels,legends,series}};
    }
    if(widgetActions.has(action.type)){
      check(content.type==='interactive','教具动作必须属于互动场景。');
      if(action.type==='widget_setState'){
        const state=action.state;
        check(state && typeof state==='object' && !Array.isArray(state) &&
          JSON.stringify(state).length<=4000 &&
          Object.keys(state).every(key=>segment.test(key) && !['__proto__','constructor','prototype'].includes(key)) &&
          Object.values(state).every(value=>value===null || ['number','string','boolean'].includes(typeof value)),
          '教具状态必须由有限的值组成。');
        return {id:actionId,type:action.type,state,...(action.content && {content:string(action.content,600)})};
      }
      return {id:actionId,type:action.type,target:string(action.target,200),
        ...(action.content && {content:string(action.content,600)})};
    }
    if(action.type==='discussion'){
      const agentId=action.agentId===undefined?undefined:id(action.agentId);
      check(agentId===undefined || agentIds.has(agentId),'课堂讨论角色无效。');
      return {id:actionId,type:'discussion',topic:string(action.topic,600),
        ...(action.prompt && {prompt:string(action.prompt,2000)}),...(agentId && {agentId})};
    }
    const elementId=speechField(action,'elementId');
    check(['spotlight','laser'].includes(action.type) && elements.has(elementId),'课堂动作或指向的元素无效。');
    return {id:actionId,type:action.type,elementId};
  });
  indexed(result);
  check(result.some(action=>action.type==='speech'),'每个场景至少需要一段讲解。');
  return result;
}

function validateClassroomProjection(value,{courseId,classroomId}={}) {
  courseKey(courseId);
  const roomId=id(classroomId);
  check(value.courseId===courseId && value.classroomId===roomId && value.lessonId===undefined,
    '课堂文件属于另一门课程或视频。');
  const agents=array(value.agents,1).map(agent=>{
    check(['teacher','assistant','student','companion','guest'].includes(agent?.role),'课堂发言角色无效。');
    return {id:id(agent.id),name:string(agent.name,80),role:agent.role};
  });
  const agentIndex=indexed(agents);
  const outlines=array(value.outlines,1,Infinity).map(outline=>{
    check(classroomSceneTypes.includes(outline?.type),'课堂大纲包含不支持的种类。');
    return {id:id(outline.id),title:string(outline.title,160),type:outline.type};
  });
  const outlineIndex=indexed(outlines);
  check(value.audio && typeof value.audio==='object' && !Array.isArray(value.audio),'课堂音频清单无效。');
  const audio=Object.fromEntries(array(Object.entries(value.audio),1,Infinity).map(([key,asset])=>{
    check(typeof asset?.path==='string' && audioPath.test(asset.path) && asset.mimeType==='audio/wav','课堂音频引用无效。');
    return [id(key),{path:asset.path,mimeType:'audio/wav'}];
  }));
  check(new Set(Object.values(audio).map(asset=>path.basename(asset.path))).size===Object.keys(audio).length,
    '课堂音频文件名重复。');
  let imageBytes=0, mediaBytes=0;
  const scenes=array(value.scenes,1,Infinity).map(scene=>{
    check(scene && outlineIndex.get(scene.outlineId)?.type===scene.type,'课堂场景种类与大纲不一致。');
    const content=scene.type==='pbl'?nativeProjectContent(scene.content):
      validateRenderContent(scene.type,scene.content);
    for (const element of content.canvas?.elements ?? []) {
      if (!['image','video'].includes(element.type))continue;
      const base64=element.src.split(',')[1];
      const bytes=base64.length/4*3-(base64.endsWith('==')?2:base64.endsWith('=')?1:0);
      if(element.type==='image'){
        imageBytes+=bytes;
        check(imageBytes<=8*MiB,'课堂图片总量超过 8 MiB。');
      }
      mediaBytes+=bytes;
      check(mediaBytes<=8*MiB,'课堂媒体总量超过 8 MiB。');
    }
    return {id:id(scene.id),outlineId:scene.outlineId,type:scene.type,title:string(scene.title,160),content,
      actions:validateRenderActions(scene.actions,content,agentIndex,audio)};
  });
  indexed(scenes);
  const speeches=scenes.flatMap(scene=>scene.actions.filter(action=>action.type==='speech'));
  check(new Set(speeches.map(action=>action.audioId)).size===Object.keys(audio).length,
    '清单含有未引用的音频。');
  return {courseId,classroomId:roomId,title:string(value.title,160),agents,outlines,scenes,audio};
}

function parseManifest(bytes) {
  const manifest=parse(bytes);
  check(manifest?.formatVersion===4,'这份课堂文件的格式版本不受支持。');
  check(bytes.length<=jsonLimit,'课堂 JSON 超出大小限制。');
  return manifest;
}

function compatibilityElement(element){
  if(element.type==='line')return compatibilityLine(nativeLine(element));
  if(element.type==='text')return {...element,color:element.defaultColor};
  if(element.type==='shape')return {...element,stroke:element.outline?.color,strokeWidth:element.outline?.width,
    ...(element.outline?.style==='dashed' && {dash:[5,3]}),...(element.outline?.style==='dotted' && {dash:[1,3]})};
  if(element.type==='code')return {...element,source:array(element.lines,1,8000).map(line=>line?.content).join('\n')};
  if(element.type==='image')return {...element,alt:element.alt??''};
  if(element.type==='chart')return {...element,kind:element.chartType,labels:element.data?.labels,
    series:array(element.data?.series,1,8).map((values,index)=>({name:element.data.legends?.[index],values}))};
  return element;
}

function compatibilityContent(content,title='互动教具'){
  if(content?.type==='pbl')return projectRenderView(content);
  if(content?.type==='interactive'){
    const kind={diagram:'graph',code:'code',simulation:'simulation'}[content.widgetType]??'html';
    return {type:'interactive',widget:{kind,title:content.widgetTitle??title,height:content.widgetHeight,document:content.html}};
  }
  if(content?.type==='slide'){
    const {canvas}=content;
    const elements=array(canvas?.elements,1);
    check(elements.every(element=>element && typeof element==='object'),'原生画布元素无效。');
    return {type:'slide',canvas:{...canvas,elements:elements.map(compatibilityElement)}};
  }
  check(content?.type==='quiz','原生课堂包含不支持的场景。');
  return {type:'quiz',questions:array(content.questions,1).map(question=>{
    check(question && (question.answer===undefined || Array.isArray(question.answer) &&
      question.answer.every(answer=>typeof answer==='string')) &&
      (question.options===undefined || Array.isArray(question.options) && question.options.every(Boolean)),'原生测验题目无效。');
    return question.type==='short_answer'?{
        id:question.id,type:'short-answer',prompt:question.question,
        reference:question.answer?.join('\n')||undefined,
        explanation:question.analysis,commentPrompt:question.commentPrompt,points:question.points,
      }:{id:question.id,prompt:question.question,multiple:question.type==='multiple',
        options:question.options?.map(option=>({id:option.value,text:option.label})),answers:question.answer,
        ...(question.analysis!==undefined && question.analysis!=='' && {explanation:question.analysis}),
        ...(question.points!==undefined && {points:question.points})};
  })};
}

function compatibilityActions(actions){
  return array(actions,1,Infinity).map(value=>{
    check(value && typeof value==='object','原生课堂动作无效。');
    const {agentId,turnType,...action}=value;
    return action.type==='speech'?
      {...action,params:{agentId,...(turnType!==undefined && {turnType})}}:{...action,...(agentId!==undefined && {agentId})};
  });
}

export function classroomRenderView(manifest,{nativeProjects=false}={}){
  const {stage,formatVersion,...envelope}=manifest;
  const scenes=array(manifest.scenes,1,Infinity).map(({stageId,order,createdAt,updatedAt,content,actions,...scene})=>({...scene,
    content:nativeProjects && scene.type==='pbl'?content:compatibilityContent(content,scene.title),
    actions:compatibilityActions(actions),
  }));
  return {...envelope,scenes};
}

const optionalNative=(source,validators)=>Object.fromEntries(Object.entries(validators).flatMap(([key,validate])=>
  source?.[key]===undefined?[]:[[key,validate(source[key])]]));
const nativeBool=value=>{check(typeof value==='boolean','课堂显示参数无效。');return value;};
const nativeColor=value=>{check(typeof value==='string' && hexColor.test(value),'课堂显示颜色无效。');return value;};
const nativeFont=value=>{check(typeof value==='string' && /^[\p{L}\p{N}\s_,.'"-]{1,120}$/u.test(value),'课堂字体无效。');return value;};
const choice=(value,choices)=>{check(choices.includes(value),'课堂显示选项无效。');return value;};
const palette=values=>array(values,1,12).map(nativeColor);
const nativeOutline=value=>({color:nativeColor(value?.color && value.color!=='none'?value.color:'#000000'),
  width:number(value?.color==='none'?0:value?.width??0,0,200),style:choice(value?.style??'solid',['solid','dashed','dotted'])});
const nativeShadow=value=>({color:nativeColor(value?.color),h:number(value.h,-200,200),
  v:number(value.v,-200,200),blur:number(value.blur,0,200)});

function nativeLine(raw){
  const point=value=>array(value,2,2).map(offset=>number(offset,-4096,4096));
  return {type:'line',id:id(raw.id),left:number(raw.left,-4096,4096),top:number(raw.top,-4096,4096),
    width:number(raw.width,0,200),start:point(raw.start),end:point(raw.end),
    style:choice(raw.style??'solid',['solid','dashed','dotted']),color:nativeColor(raw.color??'#333333'),
    points:array(raw.points??['',''],2,2).map(marker=>choice(marker,['','arrow','dot'])),
    ...optionalNative(raw,{lock:nativeBool,groupId:id,name:value=>string(value,160),shadow:nativeShadow,
      broken:point,broken2:point,curve:point,cubic:value=>array(value,2,2).map(point)})};
}

function lineSegments(element){
  const {start,end,broken,broken2,curve,cubic}=element;
  let command='L', controls=[];
  if(broken)controls=[broken];
  else if(broken2)controls=Math.max(start[0],end[0])>=Math.max(start[1],end[1])?
    [[broken2[0],start[1]],[broken2[0],end[1]]]:[[start[0],broken2[1]],[end[0],broken2[1]]];
  else if(curve){command='Q';controls=[curve];}
  else if(cubic){command='C';controls=cubic;}
  return {command,vertices:[start,...controls,end]};
}

function lineMarkerPath(points,marker,size){
  const [[x,y],...rest]=points;
  if(marker==='dot')return `M${x-size},${y} a${size},${size} 0 1 0 ${size*2},0 a${size},${size} 0 1 0 ${-size*2},0 Z`;
  if(marker!=='arrow')return '';
  const target=rest.find(([nx,ny])=>nx!==x || ny!==y);
  if(!target)return '';
  const [nx,ny]=target,length=Math.hypot(nx-x,ny-y);
  const dx=(nx-x)*size/length,dy=(ny-y)*size/length;
  return `M${x-dx},${y-dy} L${x+dx-dy},${y+dy+dx} ${x+dx+dy},${y+dy-dx} Z`;
}

function compatibilityLine(element){
  const {command,vertices}=lineSegments(element);
  const markerSize=Math.max(2,element.width)*1.5;
  const padding=element.points.some(Boolean)?2*markerSize:element.width/2;
  const xs=vertices.map(point=>point[0]),ys=vertices.map(point=>point[1]);
  const left=Math.min(...xs)-padding,top=Math.min(...ys)-padding;
  const width=Math.max(1,Math.max(...xs)-left+padding),height=Math.max(1,Math.max(...ys)-top+padding);
  const points=vertices.map(([x,y])=>[x-left,y-top]);
  const [first,...rest]=points;
  return {id:element.id,type:'shape',left:element.left+left,top:element.top+top,width,height,rotate:0,
    viewBox:[width,height],path:'M'+first+' '+command+rest.join(' '),fill:'none',stroke:element.color,strokeWidth:element.width,
    lineMarkers:lineMarkerPath(points,element.points[0],markerSize)+' '+lineMarkerPath(points.toReversed(),element.points[1],markerSize),
    ...(element.style==='dashed' && {dash:[5*element.width,2.5*element.width].map(size=>Math.min(200,size))}),
    ...(element.style==='dotted' && {dash:[1.8*element.width,1.6*element.width].map(size=>Math.min(200,size))})};
}

function nativeCanvasElement(raw,checked){
  check(!['link','gradient','pattern','options','importedStyle','mediaRef','poster','filters','clip','colorMask','softEdge']
    .some(key=>raw[key]!==undefined && raw[key]!==null && raw[key]!==''),'原生画布包含尚不能归档的元素属性。');
  if(raw.type==='line')return nativeLine(raw);
  const {id:elementId,type,left,top,width,height,rotate}=checked;
  const base={id:elementId,type,left,top,width,height,rotate,
    ...optionalNative(raw,{lock:nativeBool,groupId:id,name:value=>string(value,160)})};
  if(type==='text')return {...base,content:checked.content,defaultColor:checked.color,
    defaultFontName:nativeFont(raw.defaultFontName??'Noto Sans CJK SC'),...optionalNative(raw,{
      outline:nativeOutline,shadow:nativeShadow,fill:nativeColor,lineHeight:value=>number(value,.5,5),
      wordSpace:value=>number(value,-50,100),paragraphSpace:value=>number(value,0,200),
      opacity:value=>number(value,0,1),vertical:nativeBool,textType:value=>choice(value,
        ['title','subtitle','content','item','itemTitle','notes','header','footer','partNumber','itemNumber']),
      verticalAlign:value=>choice(value,['top','middle','bottom']),
    })};
  if(type==='shape')return {...base,viewBox:checked.viewBox,path:checked.path,fill:checked.fill,
    fixedRatio:raw.fixedRatio===undefined?false:nativeBool(raw.fixedRatio),...optionalNative(raw,{
      outline:nativeOutline,shadow:nativeShadow,opacity:value=>number(value,0,1),flipH:nativeBool,flipV:nativeBool,
    }),...(checked.text && {text:{...checked.text,defaultFontName:nativeFont(raw.text.defaultFontName??checked.text.defaultFontName)}})};
  if(type==='code'){
    const lines=array(raw.lines,1,8000).map(line=>{
      check(typeof line?.content==='string' && line.content.length<=8000,'课堂代码行无效。');
      return {id:id(line.id),content:line.content};
    });
    indexed(lines);
    return {...base,language:checked.language,lines,...optionalNative(raw,{
      fileName:value=>string(value,100),showLineNumbers:nativeBool,fontSize:value=>number(value,8,120),
    })};
  }
  if(type==='chart')return {...base,chartType:checked.kind,data:{labels:checked.labels,
    legends:checked.series.map(series=>series.name),series:checked.series.map(series=>series.values)},
    themeColors:palette(raw.themeColors??['#4f5bc9']),...optionalNative(raw,{
      fill:nativeColor,textColor:nativeColor,lineColor:nativeColor,outline:nativeOutline,
    }),...(checked.caption && {caption:checked.caption})};
  if(type==='image')return {...base,src:checked.src,alt:checked.alt,fixedRatio:raw.fixedRatio===undefined?true:nativeBool(raw.fixedRatio),
    ...optionalNative(raw,{outline:nativeOutline,shadow:nativeShadow,flipH:nativeBool,flipV:nativeBool,radius:value=>number(value,0,500)})};
  if(type==='video')return {...base,src:checked.src,autoplay:false,ext:checked.ext};
  if(type==='latex')return {...base,latex:checked.latex,color:checked.color,align:checked.align};
  check(type==='table' && Array.isArray(checked.data),'原生课堂需要可验证的原生表格。');
  return {...checked,...base};
}

function nativeContent(raw,checked){
  if(checked.type==='pbl')return checked;
  if(checked.type==='interactive')return nativeWidget(raw,checked.widget.document);
  if(checked.type==='slide'){
    const {canvas}=raw;
    const theme=canvas.theme??{};
    const background=checked.canvas.background;
    check(canvas.background?.type===undefined || canvas.background.type==='solid','原生归档仅支持纯色背景。');
    return {type:'slide',...optionalNative(raw,{schemaVersion:value=>{
      check(Number.isSafeInteger(value) && value>0,'原生画布版本无效。');
      return value;
    }}),canvas:{...checked.canvas,id:id(canvas.id),theme:{backgroundColor:background.color,
      themeColors:palette(theme.themeColors??['#4f5bc9']),fontColor:nativeColor(theme.fontColor??'#182638'),
      fontName:nativeFont(theme.fontName??'Noto Sans CJK SC'),...optionalNative(theme,{outline:nativeOutline,shadow:nativeShadow})},
    elements:checked.canvas.elements.map((element,index)=>nativeCanvasElement(canvas.elements[index],element))}};
  }
  return {type:'quiz',questions:checked.questions.map((question,at)=>{
    const original=raw.questions[at];
    const hasAnswer=original.hasAnswer===undefined?question.type!=='short-answer':nativeBool(original.hasAnswer);
    if(question.type==='short-answer')return {id:question.id,type:'short_answer',question:question.prompt,hasAnswer,
      ...(original.answer && {answer:original.answer.slice()}),...(question.explanation && {analysis:question.explanation}),
      ...(question.commentPrompt && {commentPrompt:question.commentPrompt}),
      ...(question.points!==undefined && {points:question.points})};
    check(['single','multiple'].includes(original.type),'原生测验题型无效。');
    return {id:question.id,type:original.type,question:question.prompt,hasAnswer,
      options:question.options.map(option=>({value:option.id,label:option.text})),answer:question.answers,
      ...(question.explanation && {analysis:question.explanation}),...optionalNative(original,{points:value=>number(value,0,100)})};
  })};
}

export function validateNativeClassroomContent(content){
  if(content?.type==='pbl')return nativeProjectContent(content);
  const compatibility=compatibilityContent(content);
  return nativeContent(content,validateRenderContent(compatibility.type,compatibility));
}

function nativeActions(raw,checked){
  return checked.map(({params,...action},index)=>{
    const original=raw[index];
    return {...action,...params,...optionalNative(original,{
      ...(action.type==='spotlight' && {dimOpacity:value=>number(value,0,1)}),
      ...(action.type==='laser' && {color:nativeColor}),
      ...(action.type==='wb_draw_text' && {fontSize:value=>number(value,8,120),color:nativeColor}),
    })};
  });
}

export function validateNativeClassroomActions(actions,content,agentIds,audio){
  return nativeActions(actions,validateRenderActions(compatibilityActions(actions),content,agentIds,audio));
}

function validateNativeClassroom(value,scope){
  for(const scene of array(value.scenes,1,Infinity))check(scene?.content?.type===scene?.type && scene?.content,'原生课堂场景无效。');
  const checked=validateClassroomProjection(classroomRenderView(value,{nativeProjects:true}),scope);
  const {stage}=value;
  check(stage?.id===checked.classroomId && stage.name===checked.title &&
    Array.isArray(stage.agentIds) && stage.agentIds.length===checked.agents.length &&
    stage.agentIds.every((agent,index)=>agent===checked.agents[index].id),'原生课堂的舞台或成员与归档不符。');
  const timestamp=value=>{check(Number.isSafeInteger(value) && value>=0,'原生课堂时间无效。');return value;};
  const nativeStage={id:stage.id,name:stage.name,language:choice(stage.language,['zh-CN','en-US']),
    agentIds:stage.agentIds.slice(),createdAt:timestamp(stage.createdAt),updatedAt:timestamp(stage.updatedAt)};
  const scenes=checked.scenes.map((scene,index)=>{
    const raw=value.scenes[index];
    check(raw.stageId===stage.id && raw.order===index,'原生场景属于另一舞台或顺序不符。');
    return {id:scene.id,stageId:stage.id,outlineId:scene.outlineId,order:index,title:scene.title,type:scene.type,
      content:nativeContent(raw.content,scene.content),actions:nativeActions(raw.actions,scene.actions),
      createdAt:timestamp(raw.createdAt),updatedAt:timestamp(raw.updatedAt)};
  });
  const agents=checked.agents.map((agent,index)=>({...agent,
    ...optionalNative(value.agents[index],{persona:value=>string(value,2000)}),
    ...(/^sid:\d+$/.test(value.agents[index].voice) && {voice:value.agents[index].voice})}));
  const tts=value.tts?.engine==='sherpa-onnx-node' && value.tts?.provider==='cpu' &&
    typeof value.tts.model==='string' && value.tts.model.match(segment) &&
    {engine:'sherpa-onnx-node',model:value.tts.model,provider:'cpu'};
  return {...checked,formatVersion:4,stage:nativeStage,scenes,agents,...(tts && {tts})};
}

async function directory(filename,{create=false}={}) {
  if (create) await fs.mkdir(filename,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
  const stat = await fs.lstat(filename);
  if (!stat.isDirectory() || await fs.realpath(filename)!==filename) throw fail('课堂目录不安全。');
  return filename;
}
async function readFile(filename,limit) {
  if (await fs.realpath(filename)!==filename) throw fail('课堂文件路径不安全。');
  const handle = await fs.open(filename,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    const current = await fs.lstat(filename);
    if (!stat.isFile() || stat.size>limit || !current.isFile() || current.ino!==stat.ino || current.dev!==stat.dev ||
        await fs.realpath(filename)!==filename) throw fail('课堂文件类型、位置或大小不符合要求。');
    const bytes = Buffer.alloc(stat.size+1);
    let length = 0;
    while (length<bytes.length) {
      const {bytesRead} = await handle.read(bytes,length,bytes.length-length,length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length!==stat.size) throw fail('课堂文件在读取时发生变化。');
    return bytes.subarray(0,length);
  } finally { await handle.close(); }
}
function parse(bytes) {
  try {return JSON.parse(bytes.toString('utf8'));}
  catch {throw fail('课堂文件不是有效的 JSON。');}
}
function wavDuration(bytes) {
  check(bytes.length>=44 && bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WAVE' &&
    bytes.readUInt32LE(4)+8===bytes.length,'课堂音频不是有效的 RIFF/WAV。');
  let rate, channels, frameSize, length;
  for (let offset=12;offset<bytes.length;) {
    check(offset+8<=bytes.length,'课堂 WAV 音频块不完整。');
    const type = bytes.toString('ascii',offset,offset+4);
    const size = bytes.readUInt32LE(offset+4), start = offset+8;
    offset = start+size+(size%2);
    check(offset<=bytes.length,'课堂 WAV 音频块超出文件范围。');
    if (type==='fmt ') {
      check(!rate && size>=16 && bytes.readUInt16LE(start)===1,'课堂 WAV 必须使用 PCM 编码。');
      channels = bytes.readUInt16LE(start+2);
      rate = bytes.readUInt32LE(start+4);
      frameSize = bytes.readUInt16LE(start+12);
      const bits = bytes.readUInt16LE(start+14);
      check([1,2].includes(channels) && [8,16,24,32].includes(bits) && rate>=8000 && rate<=192000 &&
        frameSize===channels*bits/8 && bytes.readUInt32LE(start+8)===rate*frameSize,'课堂 WAV 音频参数无效。');
    }
    if (type==='data') {
      check(length===undefined && size>0,'课堂 WAV 音频数据无效。');
      length = size;
    }
  }
  check(rate && length && length%frameSize===0,'课堂 WAV 缺少完整的采样数据。');
  return length/(rate*frameSize);
}

export async function prepareClassroomArtifact(filename,scope,{storedHash}={}) {
  filename = path.resolve(filename);
  const file = await readFile(filename,jsonLimit);
  if (storedHash && hash(file)!==storedHash) throw fail('待发布视频课堂的文件已变化。',409);
  return prepareClassroomManifest(parseManifest(file),scope,(asset,name)=>
    readFile(path.join(path.dirname(filename),asset.path),wavLimit)
      .catch(error=>{if(error.code==='ENOENT')throw fail('课堂缺少音频 '+name+'。');throw error;}));
}

export function assertSlideLayout(canvas,page) {
  const overlap=slideCollision(canvas);
  if(overlap)throw Object.assign(fail('第 '+page+' 页的板书元素 '+overlap.join(' 与 ')+' 重叠。请调整位置后再试。'),
    {code:'CLASSROOM_SLIDE_OVERLAP'});
  const outsideLine=canvas.elements.find(element=>element.type==='line' &&
    lineSegments(element).vertices.some(([x,y])=>element.left+x<-.5 || element.left+x>canvas.viewportSize+.5 ||
      element.top+y<-.5 || element.top+y>canvas.viewportSize*canvas.viewportRatio+.5));
  const overflow=slideOverflow(canvas)??outsideLine?.id;
  if(overflow)throw Object.assign(fail('第 '+page+' 页的元素 '+overflow+' 超出画布。'),
    {code:'CLASSROOM_SLIDE_OVERFLOW'});
  const orphan=orphanSlideArrows(canvas);
  if(orphan.length)throw Object.assign(fail('第 '+page+' 页的箭头 '+orphan.join('、')+' 没有指向教学元素。'),
    {code:'CLASSROOM_SLIDE_ORPHAN_ARROW'});
}

export async function prepareClassroomManifest(value,scope,readAudio) {
  const manifest = validateClassroomArtifact(value,scope);
  for(const [index,scene] of manifest.scenes.entries()){
    if(scene.type==='slide')assertSlideLayout(scene.content.canvas,index+1);
  }
  const files = new Map();
  let audioBytes = 0;
  for (const key of Object.keys(manifest.audio).sort()) {
    const asset = manifest.audio[key];
    const name = path.basename(asset.path);
    const bytes = await readAudio(asset,name);
    check(Buffer.isBuffer(bytes) && bytes.length<=wavLimit,'课堂音频缺失或超出大小限制。');
    audioBytes += bytes.length;
    check(audioBytes<=audioLimit,'课堂音频总大小超出限制。');
    files.set(name,bytes);
    manifest.audio[key] = {path:'audio/'+name,mimeType:'audio/wav',durationSeconds:wavDuration(bytes),sha256:hash(bytes)};
  }
  manifest.audio = Object.fromEntries(Object.keys(manifest.audio).sort().map(key=>[key,manifest.audio[key]]));
  const bytes = Buffer.from(JSON.stringify(manifest));
  check(bytes.length<=jsonLimit,'课堂 JSON 超出大小限制。');
  const durationSeconds = manifest.scenes.reduce((total,scene)=>total+scene.actions.reduce(
    (sum,action)=>sum+(action.type==='speech'?manifest.audio[action.audioId].durationSeconds:0),0),0);
  return {manifest,bytes,files,artifactId:hash(bytes),durationSeconds};
}

export async function readClassroomWave(filename) {
  const bytes=await readFile(filename,wavLimit);
  return {bytes,sha256:hash(bytes),durationSeconds:wavDuration(bytes)};
}

function paths(classroomId,artifactId) {
  if (typeof artifactId!=='string' || !hashPattern.test(artifactId)) throw fail('课堂附件编号无效。',404);
  const root='classroom/'+id(classroomId)+'/'+artifactId;
  return {artifactPath:root+'/classroom.json',audioDir:root+'/audio'};
}
async function courseDirectory(dataDir,room) {
  await directory(dataDir);
  const {courseDirectoryName}=room;
  check(typeof courseDirectoryName==='string' && courseDirectoryName.trim() &&
    !courseDirectoryName.startsWith('.') && !/[\\/\u0000]/.test(courseDirectoryName) &&
    Buffer.byteLength(courseDirectoryName)<=255,'课堂课程目录无效。');
  return directory(path.join(dataDir,courseDirectoryName));
}

async function compareFiles(root,prepared) {
  const limit=jsonLimit;
  if (!(await readFile(path.join(root,'classroom.json'),limit)).equals(prepared.bytes))
    throw fail('现有课堂附件内容不匹配。',409);
  await directory(path.join(root,'audio'));
  for (const [name,bytes] of prepared.files) {
    if (!(await readFile(path.join(root,'audio',name),wavLimit)).equals(bytes))
      throw fail('现有课堂音频内容不匹配。',409);
  }
}

export async function writeClassroomArchiveFiles(staging,{bytes,files},{flush=true}={}) {
  const audio=await directory(path.join(staging,'audio'),{create:true});
  const options={flag:'wx',mode:0o600,flush};
  await fs.writeFile(path.join(staging,'classroom.json'),bytes,options);
  for(const [name,content] of files)await fs.writeFile(path.join(audio,name),content,options);
}

const archiveIdentity=async filename=>{
  const stat=await fs.lstat(filename,{bigint:true});
  return [stat.dev,stat.ino].map(String);
};
const fileSeal=async filename=>{
  const stat=await fs.lstat(filename,{bigint:true});
  return [stat.dev,stat.ino,stat.mode,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
};
function archiveVersion(room,artifactId){
  if(room.artifact?.artifactId===artifactId)return room.artifact.version;
  return Math.max(room.artifact?.version??0,...(room.versions??[]).map(item=>Number(item.version)||0))+1;
}

function archiveMetadata(room,prepared,version,coverSha256){
  const {manifest,artifactId,durationSeconds}=prepared;
  if(room.artifact?.artifactId===artifactId)return coverSha256?{...room.artifact,coverSha256}:room.artifact;
  return {artifactId,classroomId:room.id,title:manifest.title,version,...paths(room.id,artifactId),
    importedAt:new Date().toISOString(),slideCount:manifest.scenes.length,
    ...(coverSha256 && {coverSha256}),coverTitle:manifest.scenes[0]?.title||manifest.title,durationSeconds,
    formatVersion:manifest.formatVersion,sceneKinds:classroomSceneKinds(manifest)};
}

function pngDigest(cover){
  if(!cover)return undefined;
  check(Buffer.isBuffer(cover) && cover.length<=4*1024*1024 &&
    cover.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')),'课堂封面必须是有效 PNG。');
  return hash(cover);
}

function coverFilename(version,sha256){return `cover-${version}-${sha256}.png`;}
const missingArchive=error=>{if(error.code!=='ENOENT')throw error;return null;};
const editTicket='edit-publication.json';

export async function stageClassroomEditArchive(dataDir,room,prepared,scratch,cover){
  const {artifactId,manifest}=prepared;
  const version=archiveVersion(room,artifactId);
  if(room.kind!=='video' || manifest.courseId!==room.courseId || manifest.classroomId!==room.id ||
    !Number.isSafeInteger(version) || version<1)throw fail('课堂文件与目标视频不匹配。',409);
  const course=await courseDirectory(dataDir,room);
  const parent=await directory(path.join(course,'classroom',id(room.id)));
  const root=path.join(parent,artifactId);paths(room.id,artifactId);
  const existing=await directory(root).catch(missingArchive);
  const checksum=pngDigest(cover);
  const filename=checksum?coverFilename(version,checksum):null;
  const archive=path.join(scratch,'archive');
  const coverSource=path.join(scratch,'cover.png');
  let verify, ticket;
  if(existing){
    const files=[root,path.join(root,'classroom.json'),path.join(root,'audio'),
      ...[...prepared.files.keys()].map(name=>path.join(root,'audio',name))];
    const seal=()=>Promise.all(files.map(fileSeal));
    const before=await seal();
    await compareFiles(root,prepared);
    let knownCover=false;
    if(filename){
      const existingCover=path.join(root,filename);
      const previous=await fileSeal(existingCover).catch(missingArchive);
      if(previous){
        check((await readFile(existingCover,4*MiB)).equals(cover),'现有课堂封面内容不匹配。',409);
        before.push(previous);files.push(existingCover);knownCover=true;
      }else{
        await fs.writeFile(coverSource,cover,{flag:'wx',mode:0o600,flush:true});
        ticket={part:'cover',version,checksum,identity:await archiveIdentity(coverSource)};
      }
    }
    verify=async()=>{
      await directory(root);
      if(JSON.stringify(await seal())!==JSON.stringify(before) ||
        filename && !knownCover && await fileSeal(path.join(root,filename)).catch(missingArchive))
        throw fail('课堂文件已变化，请重新打开后保存。',409);
    };
    await verify();
  }else{
    await directory(archive,{create:true});
    await writeClassroomArchiveFiles(archive,prepared);
    if(filename)await fs.writeFile(path.join(archive,filename),cover,{flag:'wx',mode:0o600,flush:true});
    ticket={part:'archive',identity:await archiveIdentity(archive)};
    verify=async()=>{
      if(await fs.lstat(root).catch(missingArchive))throw fail('课堂文件已变化，请重新打开后保存。',409);
    };
  }
  if(ticket)await fs.writeFile(path.join(scratch,editTicket),JSON.stringify({...ticket,roomId:room.id,artifactId}),
    {flag:'wx',mode:0o600,flush:true});
  const metadata=archiveMetadata(room,prepared,version,checksum);
  return {
    async publish(current,signal){
      if(current.courseDirectoryName!==room.courseDirectoryName || archiveVersion(current,artifactId)!==version)
        throw fail('课堂版本已变化，请重新打开后保存。',409);
      await directory(parent);
      await verify();
      signal.throwIfAborted();
      if(ticket?.part==='archive')await fs.rename(archive,root);
      if(ticket?.part==='cover')await fs.link(coverSource,path.join(root,filename));
      return metadata;
    },
  };
}

// The ticket lives in host-only scratch and matches the actual promoted inode.
// Never sweep by "not listed" alone: old archives and generated candidates are
// not edit temporaries. Move only this edit's unpublished item back to scratch.
export async function rollbackClassroomEditArchive(dataDir,rooms,scratch){
  const bytes=await readFile(path.join(scratch,editTicket),4096).catch(missingArchive);
  if(!bytes)return;
  let ticket;
  try{ticket=JSON.parse(bytes);}catch{return;}
  if(!ticket || typeof ticket.roomId!=='string' || !segment.test(ticket.roomId) ||
    typeof ticket.artifactId!=='string' || !hashPattern.test(ticket.artifactId) ||
    !Array.isArray(ticket.identity) || ticket.identity.length!==2 ||
    !ticket.identity.every(value=>typeof value==='string' && /^\d+$/.test(value)))return;
  const room=Object.hasOwn(rooms??{},ticket.roomId)?rooms[ticket.roomId]:null;
  if(room?.kind!=='video' || room.id!==ticket.roomId)return;
  const versions=[room.artifact,...(room.versions??[])];
  let suffix;
  if(ticket.part==='archive'){
    if(versions.some(item=>item?.artifactId===ticket.artifactId))return;
  }else if(ticket.part==='cover' && Number.isSafeInteger(ticket.version) && ticket.version>0 &&
    typeof ticket.checksum==='string' && hashPattern.test(ticket.checksum)){
    if(versions.some(item=>item?.artifactId===ticket.artifactId && item.version===ticket.version &&
      item.coverSha256===ticket.checksum))return;
    suffix=coverFilename(ticket.version,ticket.checksum);
  }else return;
  const root=path.dirname(path.join(await courseDirectory(dataDir,room),paths(room.id,ticket.artifactId).artifactPath));
  const checked=await directory(suffix?root:path.dirname(root)).catch(missingArchive);
  if(!checked)return;
  const target=suffix?path.join(root,suffix):root;
  if(JSON.stringify(await archiveIdentity(target).catch(missingArchive))===JSON.stringify(ticket.identity))
    await fs.rename(target,path.join(scratch,'unpublished')).catch(missingArchive);
}

export async function saveClassroomArtifact(dataDir,room,prepared,classroomId=room.id,{scratch,cover,staged}={}) {
  const {courseId,artifact:previous}=room;
  const {manifest,artifactId,durationSeconds}=prepared;
  check(room.kind==='video' && classroomId===room.id && manifest.courseId===courseId &&
    manifest.classroomId===classroomId && manifest.lessonId===undefined,'课堂文件与目标视频不匹配。');
  if(previous && (!Number.isSafeInteger(previous.version) || previous.version<1 ||
      previous.version>=Number.MAX_SAFE_INTEGER || previous.classroomId!==classroomId))
    throw fail('课堂附件的登记信息无效。',409);
  const course=await courseDirectory(dataDir,room);
  const parent=await directory(path.join(course,'classroom'),{create:true});
  const location=paths(classroomId,artifactId);
  const root=path.dirname(path.join(course,location.artifactPath));
  const primary=await directory(path.join(parent,classroomId),{create:true});
  const existing = await directory(root).catch(error=>{if(error.code!=='ENOENT')throw error;return null;});
  let damaged=false;
  if (existing) {
    try { await compareFiles(root,prepared); }
    catch(error) {
      if (!scratch || [room.artifact,...(room.versions??[])].some(metadata=>metadata?.artifactId===artifactId) || (!error.status && error.code!=='ENOENT')) throw error;
      damaged=true;
    }
  }
  if (!existing || damaged) {
    const staging = staged ?? await fs.mkdtemp(path.join(scratch ?? primary,'.import-'));
    let quarantine;
    try {
      if(!staged)await writeClassroomArchiveFiles(staging,prepared,{flush:Boolean(scratch)});
      await fs.mkdir(path.dirname(root),{recursive:true,mode:0o700});
      if (damaged) {
        // Only an unindexed draft can be replaced. A published hash and all
        // its historical references continue using the original directory.
        quarantine=await fs.mkdtemp(path.join(scratch,'.damaged-'));
        await fs.rename(root,path.join(quarantine,'artifact'));
      }
      await fs.rename(staging,root);
    } finally {
      await fs.rm(staging,{recursive:true,force:true});
      if (quarantine) await fs.rm(quarantine,{recursive:true,force:true});
    }
  }
  const version=archiveVersion(room,artifactId);
  const coverSha256=pngDigest(cover);
  if(cover){
    const filename=path.join(root,coverFilename(version,coverSha256));
    const temp=filename+'.'+randomUUID()+'.tmp';
    try {
      await fs.writeFile(temp,cover,{flag:'wx',mode:0o600,flush:true});
      await fs.rename(temp,filename);
    } finally {
      await fs.rm(temp,{force:true});
    }
  }
  return archiveMetadata(room,{manifest,artifactId,durationSeconds},version,coverSha256);
}

export async function verifyPreparedClassroomArtifact(dataDir,room,metadata) {
  if (metadata.classroomId!==room.id)throw fail('待发布视频课堂归属无效。',409);
  const location=paths(room.id,metadata.artifactId);
  if (location.artifactPath!==metadata.artifactPath || location.audioDir!==metadata.audioDir)
    throw fail('待发布视频课堂归属无效。',409);
  const course=await courseDirectory(dataDir,room);
  const prepared=await prepareClassroomArtifact(path.join(course,location.artifactPath),
    {courseId:room.courseId,classroomId:room.id,strict:true},
    {storedHash:metadata.artifactId});
  if(prepared.artifactId!==metadata.artifactId)throw fail('待发布视频课堂的内容已变化。',409);
}

export function classroomArchiveAddress({courseId,classroomId}) {
  return '/api/courses/'+encodeURIComponent(courseId)+'/videos/'+encodeURIComponent(classroomId)+'/classroom';
}

export function classroomSummary(room,metadata=room.artifact) {
  if(!metadata)return null;
  const {artifactId,version,title,slideCount,durationSeconds,importedAt,coverTitle,classroomId,coverSha256}=metadata;
  const route=classroomArchiveAddress({courseId:room.courseId,classroomId});
  return {artifactId,version,title,slideCount,durationSeconds,importedAt,classroomId,
    formatVersion:metadata.formatVersion,sceneKinds:metadata.sceneKinds,
    coverTitle:coverTitle||title,artifactUrl:route+'?'+new URLSearchParams({artifactId,version}),
    ...(coverSha256 && {coverUrl:route+'/cover?'+new URLSearchParams({artifactId,version,sha256:coverSha256})})};
}

function resolveClassroomArchive(room,query,classroomId,name) {
  if(room.kind!=='video' || classroomId!==undefined && classroomId!==room.id)
    throw fail('找不到这个课堂。',404);
  const matches=item=>item && query.get('artifactId')===item.artifactId && query.get('version')===String(item.version);
  const metadata=query.size ? [room.artifact,...(room.versions??[])].find(matches) : room.artifact;
  if(!metadata || name!==undefined && !wavName.test(name))throw fail('课堂附件不存在。',404);
  if((name===undefined || query.size>0) && (query.size!==2 || !matches(metadata)))
    throw fail('课堂附件不存在或已更新。',404);
  const location=paths(room.id,metadata.artifactId);
  if(metadata.classroomId!==room.id || metadata.artifactPath!==location.artifactPath || metadata.audioDir!==location.audioDir)
    throw fail('课堂附件位置无效。',404);
  return {metadata,location};
}

export async function readClassroomCover(dataDir,room,query,classroomId) {
  const {metadata,location}=resolveClassroomArchive(room,query,classroomId);
  const digest=metadata.coverSha256;
  if(!/^[a-f0-9]{64}$/.test(digest) || !Number.isSafeInteger(metadata.version))
    throw fail('该版本暂无课堂封面。',404);
  const directoryPath=path.dirname(path.join(await courseDirectory(dataDir,room),location.artifactPath));
  const bytes=await readFile(path.join(directoryPath,'cover-'+metadata.version+'-'+digest+'.png'),4*1024*1024);
  if(hash(bytes)!==digest)throw fail('课堂封面已损坏。',404);
  return {bytes,digest};
}

export function currentClassroomArchiveMetadata(room,query,classroomId) {
  const {metadata}=resolveClassroomArchive(room,query,classroomId);
  if(room.artifact?.artifactId!==metadata.artifactId || room.artifact.version!==metadata.version)
    throw fail('视频课堂已有更新，请打开最新版本。',409);
  return metadata;
}

async function openClassroomArchive(dataDir,room,query,classroomId,name) {
  const {metadata,location}=resolveClassroomArchive(room,query,classroomId,name);
  try {
    const root=await courseDirectory(dataDir,room);
    const bytes=await readFile(path.join(root,location.artifactPath),jsonLimit);
    if(hash(bytes)!==metadata.artifactId)throw fail('课堂附件内容已经变更。',404);
    const manifest=parseManifest(bytes);
    if(manifest.courseId!==room.courseId || manifest.classroomId!==room.id || manifest.lessonId!==undefined)
      throw fail('课堂归属无效。',404);
    return {manifest,bytes,audioDir:path.join(root,location.audioDir)};
  } catch {
    throw fail('找不到完整的课堂附件。',404);
  }
}

async function archivedWave(archive,asset,name,provided) {
  if (!wavName.test(name) || asset?.path!=='audio/'+name)
    throw fail('找不到这段课堂音频。',404);
  try {
    const bytes=provided ? provided.get(name) : await readFile(path.join(archive.audioDir,name),wavLimit);
    if (!Buffer.isBuffer(bytes) || bytes.length>wavLimit || hash(bytes)!==asset.sha256)
      throw fail('课堂音频内容已经变更。',404);
    return bytes;
  } catch {
    throw fail('找不到完整的课堂附件。',404);
  }
}

export async function readClassroomArtifact(dataDir,room,query,name,classroomId) {
  const archive=await openClassroomArchive(dataDir,room,query,classroomId,name);
  if (name===undefined)return archive.manifest;
  const asset=Object.values(archive.manifest.audio).find(asset=>asset.path==='audio/'+name);
  return archivedWave(archive,asset,name);
}

export async function readClassroomArchive(dataDir,room,query,classroomId,{audioFiles}={}) {
  const archive=await openClassroomArchive(dataDir,room,query,classroomId);
  const files=new Map();
  let total=0;
  for(const asset of Object.values(archive.manifest.audio)) {
    const name=path.basename(asset.path);
    const bytes=await archivedWave(archive,asset,name,audioFiles);
    total+=bytes.length;
    if (total>audioLimit || files.has(name))throw fail('课堂音频清单无效。',404);
    files.set(name,bytes);
  }
  return {manifest:archive.manifest,bytes:archive.bytes,files};
}

export function classroomPlaybackPosition(manifest,input) {
  const {page,turn,time,sceneId,clipId,completed=false}=input;
  const scene=Number.isSafeInteger(page) && manifest.scenes[page];
  const speeches=scene?.actions?.filter(action=>action.type==='speech');
  const clip=Number.isSafeInteger(turn) && speeches?.[turn];
  const duration=clip ? manifest.audio[clip.audioId]?.durationSeconds : undefined;
  if (!clip || !Number.isFinite(duration) || !Number.isFinite(time) || time<0 || time>duration ||
      sceneId!==undefined && sceneId!==scene.id || clipId!==undefined && clipId!==clip.id ||
      typeof completed!=='boolean' || completed && (page!==manifest.scenes.length-1 || turn!==speeches.length-1 ||
        time!==duration)) throw fail('视频课堂进度超出这一页或音频段。',422);
  return {page,turn,time,sceneId:scene.id,clipId:clip.id,completed};
}
