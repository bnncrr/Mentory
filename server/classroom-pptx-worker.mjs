import {parentPort,workerData} from 'node:worker_threads';
import {parseHTML} from 'linkedom/worker';
import {reflowSlideCanvas,slideCollision,slideOverflow} from '../public/classroom-player/slide-layout.js';

const {window,document}=parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis,{window,document,DOMParser:window.DOMParser,HTMLElement:window.HTMLElement,Node:window.Node,
  location:new URL('http://localhost/')});
// The importer can rasterize unsupported media remotely in some hosts. This
// worker accepts only embedded data and never follows a deck's relationships.
const localFetch=fetch;
globalThis.fetch=(input,init)=>{
  if(typeof input!=='string' || !input.startsWith('data:'))throw Error('PPTX media must be embedded.');
  return localFetch(input,init);
};

class LocalXHR {
  static UNSENT=0;
  static OPENED=1;
  static HEADERS_RECEIVED=2;
  static LOADING=3;
  static DONE=4;
  readyState=0;
  status=0;
  responseType='';
  open(method,url){
    this.method=method;
    this.url=url;
    this.readyState=1;
    this.onreadystatechange?.();
  }
  abort(){this.aborted=true;}
  setRequestHeader(){}
  getResponseHeader(){return null;}
  getAllResponseHeaders(){return '';}
  send(){
    void (async()=>{
      try{
        const response=await fetch(this.url,{method:this.method});
        const buffer=await response.arrayBuffer();
        if(this.aborted)return;
        this.status=response.status;
        this.responseURL=response.url;
        this.response=this.responseType==='arraybuffer'?buffer:Buffer.from(buffer).toString('latin1');
        this.responseText=typeof this.response==='string'?this.response:'';
        this.readyState=4;
        this.onreadystatechange?.();
        this.onload?.();
      }catch(error){
        if(this.aborted)return;
        this.readyState=4;
        this.onreadystatechange?.();
        this.onerror?.(error);
      }
    })();
  }
}
globalThis.XMLHttpRequest=window.XMLHttpRequest=LocalXHR;

try{
  const {parseZip,importPptx}=await import('@openmaic/importer');
  const buffer=workerData.buffer;
  await parseZip(buffer,{maxEntries:1200,maxTotalUncompressedBytes:32*1024*1024});
  const slides=await importPptx(buffer,{upload:async blob=>
    'data:'+blob.type+';base64,'+Buffer.from(await blob.arrayBuffer()).toString('base64')});
  if(!slides.length)throw Error('No readable slides');
  const textShape=element=>{
    if(element.type!=='shape' || element.fill!=='transparent' || element.outline?.width || !element.text?.content)
      return element;
    const {id,left,top,width,height,rotate}=element;
    return {type:'text',id,left,top,width,height,rotate,content:element.text.content,
      defaultColor:element.text.defaultColor,defaultFontName:element.text.defaultFontName};
  };
  const imported=slides.map(slide=>{
    const theme={...slide.theme};
    // The importer uses these placeholders when the deck inherits the font and has no shadow.
    if(theme.fontName==='')delete theme.fontName;
    const shadow=theme.shadow;
    if(shadow?.color==='rgba(0,0,0,0)' && shadow.h===0 && shadow.v===0 && shadow.blur===0)delete theme.shadow;
    const arranged=reflowSlideCanvas({...slide,theme,elements:slide.elements.map(textShape)});
    const layoutError=arranged.viewportRatio>2 || slideOverflow(arranged) || slideCollision(arranged);
    return layoutError ? {...arranged,layoutError:'这页在本地画布上无法完整排版，请在 PowerPoint 中调整后重试。'} : arranged;
  });
  parentPort.postMessage({slides:imported});
}catch{
  parentPort.postMessage({error:'没有读到可用的 PPTX 幻灯片。请检查文件及内嵌媒体。'});
}
