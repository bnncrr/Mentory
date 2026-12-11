import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {parse,serialize} from 'parse5';
import {postProcessInteractiveHtml} from '@openmaic/generation';

const require=createRequire(import.meta.url);
const katexDir=path.dirname(require.resolve('katex/dist/katex.min.js'));
const blockedElements=new Set(['base','link','iframe','frame','frameset','object','embed','portal','template']);
const svgElements=new Set(['svg','g','path','line','polygon','polyline','text','tspan','circle','ellipse','rect',
  'defs','linearGradient','radialGradient','stop','clipPath','mask','title','desc']);
const resourceAttrs=new Set(['src','srcset','href','ping','action','formaction','poster','background','srcdoc','data','manifest','nonce']);
const offlineCode=/https?:\/\/|['"`]\s*\/\/[^\s/]|(?:\burl\s*\(\s*|=\s*)\/\/[^\s/]|\b(?:fetch|import)\s*\(|\b(?:XMLHttpRequest|WebSocket)\b/i;
const mathMarker='data-mentory-widget-math';
const sdkMarker='data-openmaic-katex';

function requireWidget(condition,message){
  if(!condition)throw Object.assign(new Error(message),{status:400});
}

function* nodes(root){
  const pending=[[root,0]];
  while(pending.length){
    const [node,depth]=pending.pop();
    requireWidget(depth<=80,'互动教具的文档嵌套过深。');
    if(node.tagName)yield node;
    for(const child of node.childNodes??[])pending.push([child,depth+1]);
  }
}

const hasAttr=(node,name)=>node?.attrs?.some(attr=>attr.name===name);
const signature=node=>JSON.stringify([node.tagName,node.attrs,node.childNodes.map(child=>child.value)]);
const sdkAssets=new Set([...nodes(parse(postProcessInteractiveHtml('<p>\\(1\\)</p>')))]
  .filter(node=>hasAttr(node,sdkMarker)).map(signature));

export function validateWidgetDocument(source,{fromSdk=false}={}){
  requireWidget(typeof source==='string' && source.trim() && Buffer.byteLength(source)<=(fromSdk?64:48)*1024,
    '互动教具的完整文档为空或过大。');
  const document=parse(source);
  requireWidget(document.childNodes.every(node=>node.nodeName!=='#documentType' ||
    node.name==='html' && !node.publicId && !node.systemId),'互动教具只支持标准 HTML 文档。');
  const html=document.childNodes.find(node=>node.tagName==='html');
  let needsMath=hasAttr(html,mathMarker);
  for(const node of [...nodes(document)]){
    if(fromSdk && hasAttr(node,sdkMarker)){
      requireWidget(sdkAssets.has(signature(node)),'互动教具包含未知的公式依赖。');
      node.parentNode.childNodes=node.parentNode.childNodes.filter(child=>child!==node);
      needsMath=true;
      continue;
    }
    const htmlNode=node.namespaceURI==='http://www.w3.org/1999/xhtml';
    const svgNode=node.namespaceURI==='http://www.w3.org/2000/svg' && svgElements.has(node.tagName);
    requireWidget((htmlNode || svgNode) && !blockedElements.has(node.tagName) &&
      !hasAttr(node,sdkMarker),'互动教具包含不支持的标签或依赖。');
    const attrs=new Map(node.attrs.map(({name,value})=>[name,value]));
    if(node.tagName==='meta'){
      const allowed=attrs.size===1 && attrs.get('charset')?.toLowerCase()==='utf-8' ||
        attrs.size===2 && attrs.get('name')?.toLowerCase()==='viewport' && /^[\w.,= -]{1,100}$/.test(attrs.get('content')??'');
      requireWidget(allowed,'互动教具只支持编码和视口元信息。');
    }
    for(const [name,value] of attrs){
      const anchor=htmlNode && node.tagName==='a' && name==='href' && /^#[\w-]*$/.test(value);
      requireWidget((!resourceAttrs.has(name) || anchor) && !/^on/i.test(name) &&
        (name!=='style' || !/\burl\s*\(|@import/i.test(value)) &&
        (name!==mathMarker || node===html && value==='1'),'互动教具只允许内联脚本及本地控件。');
    }
    const text=node.childNodes.map(child=>child.value??'').join('');
    if(node.tagName==='style')requireWidget(!/\burl\s*\(|@import/i.test(text),'互动教具样式不能读取外部资源。');
    if(node.tagName==='script'){
      const type=attrs.get('type')?.toLowerCase()??'text/javascript';
      requireWidget(['text/javascript','application/javascript','application/json'].includes(type) &&
        (type==='application/json' || !offlineCode.test(text)),'互动教具只允许内联经典脚本与 JSON 数据。');
    }
  }
  if(needsMath && !hasAttr(html,mathMarker))html.attrs.push({name:mathMarker,value:'1'});
  const result=serialize(document);
  requireWidget(Buffer.byteLength(result)<=48*1024,'互动教具的完整文档过大。');
  return result;
}

export const widgetMathPath='/classroom-player/widget-math.js';
let inlineMath;
export function classroomInlineMath(){
  return inlineMath ??= (async()=>{
    const [source,script,autoRender]=await Promise.all(['katex.min.css','katex.min.js','contrib/auto-render.min.js']
      .map(file=>fs.readFile(path.join(katexDir,file),'utf8')));
    const fonts=/url\(fonts\/([\w-]+\.woff2)\) format\("woff2"\),url\(fonts\/[\w-]+\.woff\) format\("woff"\),url\(fonts\/[\w-]+\.ttf\) format\("truetype"\)/g;
    const data=new Map(await Promise.all([...new Set([...source.matchAll(fonts)].map(match=>match[1]))].map(async name=>
      [name,(await fs.readFile(path.join(katexDir,'fonts',name))).toString('base64')])));
    const css=source.replace(fonts,(_match,name)=>'url(data:font/woff2;base64,'+data.get(name)+') format("woff2")');
    if(/url\((?!data:)/.test(css))throw Error('课堂公式字体必须随文档提供。');
    return {css,script,autoRender};
  })().catch(error=>{inlineMath=undefined;throw error;});
}

export async function widgetMathScript(){
  return 'window.mentoryWidgetMathAssets='+JSON.stringify(await classroomInlineMath()).replaceAll('<','\\u003c')+';';
}
