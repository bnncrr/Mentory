import {isolateMath} from './markdown.js';
import {escapeHtml,decodeHtmlEntities} from './text-utils.js';
import {showcase} from './showcase-mode.js';
import {renderWidget} from './widget-render.js';
/**
 * Derived from @openmaic/dsh-openmaic src/client/shell.ts, MIT.
 * Copyright (c) 2026 OpenMAIC contributors.
 * Mentory additions: durable form/application state bridge and restore handshake.
 * Full upstream license is shipped in THIRD_PARTY_NOTICES / licenses.
 */
const localOrigin = globalThis.location?.origin || 'http://127.0.0.1';
const localAssets = `${localOrigin}/vendor/`;
export const FRAME_CSP = ["default-src 'none'",`script-src 'unsafe-inline' ${localAssets}`,`style-src 'unsafe-inline' ${localAssets}`,`img-src data: blob: ${localAssets}`,`font-src data: ${localAssets}`,"media-src data: blob:","worker-src 'none'","connect-src 'none'","frame-src 'none'","object-src 'none'","base-uri 'none'","form-action 'none'"].join('; ');
// Recover saved cards which named these libraries on an upstream CDN.
function legacyAsset(source) {
  const match=source.match(/^https:\/\/(?:cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com)\/([^?#]+)(?:[?#].*)?$/i);
  if(!match)return source;
  const filename=match[1].split('/').at(-1);
  if(/(?:^|\/)jsxgraph(?:@[^/]+)?\//i.test(match[1]) && ['jsxgraphcore.js','jsxgraph.css'].includes(filename))return localAssets+'jsxgraph/'+filename;
  if(/(?:^|\/)katex(?:@[^/]+)?\//i.test(match[1])){
    if(['katex.min.js','katex.min.css'].includes(filename))return localAssets+'katex/'+filename;
    if(filename==='auto-render.min.js')return localAssets+'katex/contrib/'+filename;
  }
  if(/(?:^|\/)markdown-it(?:@[^/]+)?\//i.test(match[1]) && filename==='markdown-it.min.js')return localAssets+'markdown-it/'+filename;
  return source;
}
const js = x => JSON.stringify(x).replaceAll('<', '\\u003c');
// This function is embedded in the opaque sandbox. It reads the same visible
// values for the student's submission and for a teacher's disposable preview.
function observeWidget(readoutRef) {
  const matches = new Map();
  const controls = Object.create(null), readouts = Object.create(null);
  const visible = el => el.getClientRects().length && (el.checkVisibility?.({visibilityProperty:true,opacityProperty:true})??true);
  const trim = value => String(value??'').trim();
  const add = (rows,name,value) => {
    name=trim(name);
    if (name && value!=='' && !Object.hasOwn(rows,name)) rows[name]=value;
  };
  for (const [i,el] of Array.from(document.querySelectorAll('input,select,textarea')).entries()) {
    if (!visible(el) || ['hidden','password','file','button','submit','reset'].includes(el.type)) continue;
    if (el.type==='radio' && !el.checked) continue;
    const name=el.id || el.name || el.getAttribute('aria-label') || el.labels?.[0]?.textContent || 'control:'+i;
    const value=el.type==='checkbox' ? el.checked : trim(el.value);
    add(controls,name,value);
  }
  for(const [name,value] of Object.entries((window.MentoryGraph??window.MindAlongGraph)?.controls?.()||{})){
    if(Number.isFinite(value))add(controls,name,value);
    else if(Array.isArray(value)&&value.length===2&&value.every(Number.isFinite))add(controls,name,value.map(v=>Number(v.toPrecision(8))));
  }
  const explicit='output,[data-readout],dd';
  const fallback='span[id],b[id],strong[id],div[id],p[id]';
  for (const selector of [explicit,fallback]) {
    for (const el of document.querySelectorAll(selector)) {
      if (!visible(el) || el.closest('.katex,svg')) continue;
      const value=trim(el.tagName==='OUTPUT' ? el.value : el.innerText);
      if (selector===fallback && (el.closest('.jxgbox') || el.childElementCount || !/[0-9]/.test(value))) continue;
      const term=el.matches('dd') && el.previousElementSibling?.matches('dt') ? el.previousElementSibling.innerText : '';
      const aliases=[el.getAttribute('aria-label'),el.getAttribute('data-readout'),term,el.id,el.labels?.[0]?.textContent]
        .filter(Boolean);
      const name=trim(aliases[0]);
      if (readoutRef!==undefined && value!=='' && (name===readoutRef || aliases.some(alias=>alias.trim()===readoutRef))) {
        matches.set(el,{name,value,...(el.tagName==='OUTPUT'?{outputId:el.id}:{})});
      }
      add(readouts,name,value);
    }
  }
  if (readoutRef!==undefined) return {matches:[...matches.values()]};
  return {controls,readouts};
}

export function buildWidgetDoc(html, token, savedState = {}) {
  const color=value=>/^[#(),.% a-zA-Z0-9-]+$/.test(value)?value:'';
  const computed=getComputedStyle(document.documentElement);
  const accent=color(computed.getPropertyValue('--accent').trim())||'#4f5bc9';
  const ink=color(computed.getPropertyValue('--text').trim())||'#202731';
  const muted=color(computed.getPropertyValue('--text-secondary').trim())||'#49596a';
  const paper=color(computed.getPropertyValue('--paper').trim())||'#ffffff';
  const resourceNotice = `<script>(function(){
    addEventListener('load',event=>{
      if(event.target instanceof HTMLScriptElement && event.target.src.endsWith('/vendor/jsxgraph/jsxgraphcore.js') && window.JXG?.Options?.jc)window.JXG.Options.jc.compile=false;
    },true);
    function show(){
      if(!document.body){document.addEventListener('DOMContentLoaded',show,{once:true});return;}
      if(document.getElementById('mindalong-resource-error'))return;
      const notice=document.createElement('p');
      notice.id='mindalong-resource-error';notice.setAttribute('role','status');
      notice.style.cssText='font:15px/1.6 system-ui,sans-serif;color:#8b4934;margin:8px 12px';
      notice.textContent='部分教具资源未能加载，可以请老师用本地绘图库更新这张卡。';
      document.body.prepend(notice);
    }
    addEventListener('securitypolicyviolation',e=>{if(e.disposition==='enforce')show();});
    addEventListener('error',e=>{if(e.target instanceof HTMLScriptElement||e.target instanceof HTMLLinkElement)show();},true);
  })();</script>`;
  const mathStyles=showcase?'showcase/widget-katex.css':'katex/katex.min.css';
  const bootstrap = `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}"><meta name="referrer" content="no-referrer">${resourceNotice}<style>:root{--mindalong-accent:${accent};--mindalong-ink:${ink};--mindalong-paper:${paper};--mindalong-muted:${muted}}</style><link rel="stylesheet" href="${localAssets}${mathStyles}"><link rel="stylesheet" href="${localOrigin}/vendor/highlight/styles/github.min.css"><script src="${localOrigin}/vendor/katex/katex.min.js"></script><script src="${localOrigin}/vendor/markdown-it/markdown-it.min.js"></script><script src="${localOrigin}/vendor/highlight/highlight.min.js"></script><script>window.__MINDALONG_STATE__=${js(savedState?.app ?? savedState ?? {})};window.Mentory=window.MindAlong={getState:()=>window.__MINDALONG_STATE__,setState:value=>{window.__MINDALONG_STATE__=value}};</script>`;
  const renderer = showcase ? `<script src="${localAssets}showcase/widget-render.js"></script>`
    : `<script type="module">import{typesetMathElement,installCodeCopy}from'${localOrigin}/vendor/mentory/markdown.js';(${renderWidget.toString()})({typesetMathElement,installCodeCopy});</script>`;
  const bridge = `${renderer}<script>(function(){
    const token=${js(token)}, saved=${js(savedState)}, type='mindalong:widget';
    let app=window.__MINDALONG_STATE__||{}, restoring=true, pending,locked=false;
    const readObservation=${observeWidget.toString()};
    const observe=ref=>readObservation(ref);
    let last, previous, start, holding=false;
    const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
    function observation(){
      const current=observe();
      if(last&&!same(last,current)) {
        if(start&&!same(start,current))previous=start;
        else if(!same(last.controls,current.controls))previous=undefined;
      }
      last=current;
      return {...current,version:2,...(previous?{previous}:{})};
    }
    const controls=()=>Array.from(document.querySelectorAll('input,select,textarea')).filter(el=>!['password','file'].includes(el.type));
    const key=(el,i)=>el.id||(el.name&&['checkbox','radio'].includes(el.type)?el.name+':'+el.value:el.name)||'control:'+i;
    function state(){const values=Object.create(null);controls().forEach((el,i)=>{
      values[key(el,i)]={value:el.value,checked:el.checked,...(el.multiple&&el.options?{selected:[...el.selectedOptions].map(o=>o.value)}:{})};
    });return {inputs:values,app,observation:observation()};}
    function contentHeight(){
      const body=document.body,root=document.documentElement;if(!body)return 0;
      const box=body.getBoundingClientRect(),style=getComputedStyle(body);
      const margin=parseFloat(style.marginBottom)||0;
      const padding=(parseFloat(style.paddingBottom)||0)+(parseFloat(style.borderBottomWidth)||0);
      let content=0;
      for(const child of body.children){
        if(!child.getClientRects().length)continue;
        const bottom=child.getBoundingClientRect().bottom+scrollY;
        content=Math.max(content,bottom+(parseFloat(getComputedStyle(child).marginBottom)||0));
      }
      // Viewport-sized body styles must not increase the frame on every resize.
      const bottom=box.top+scrollY+Math.max(box.height,body.scrollHeight)+margin;
      const trailing=content?content+padding+Math.max(0,margin)+12:0;
      return Math.ceil(Math.max(bottom,trailing,root.scrollHeight>root.clientHeight?root.scrollHeight:0));
    }
    function post(event='state',requestId){parent.postMessage({type,token,event,requestId,studentAction:event==='state' && Boolean(start),...(event==='height'?{}:{state:state()}),height:contentHeight()},'*');}
    function schedule(){clearTimeout(pending);pending=setTimeout(()=>{post();if(!holding)start=undefined;},30);}
    window.Mentory=window.MindAlong={getState:()=>app,observe,setState:value=>{app=value;window.__MINDALONG_STATE__=value;if(!restoring)post();}};
    function restore(){if(!restoring)return;controls().forEach((el,i)=>{const name=key(el,i), stored=saved.inputs?.[name]??saved.inputs?.[el.name], flat=saved.app?.[name]??saved[name];const value=stored||(flat!==undefined?{value:flat}:null);if(value){el.value=value.value;el.checked=!!value.checked;if(el.multiple&&el.options&&value.selected)for(const opt of el.options)opt.selected=value.selected.includes(opt.value);el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));}});restoring=false;Promise.all([document.fonts?.ready,window.__MINDALONG_RENDER_READY__]).then(()=>setTimeout(()=>{last=observe();const old=saved.observation;if(old&&same(last,{controls:old.controls,readouts:old.readouts}))previous=old.previous;post('ready');},0));}
    for(const name of ['pointerdown','keydown'])document.addEventListener(name,event=>{
      if(restoring||locked||event.repeat)return;
      start=observe();holding=true;
    },true);
    for(const name of ['pointerup','pointercancel','keyup'])document.addEventListener(name,()=>{
      if(!holding)return;holding=false;schedule();
    },true);
    for(const name of ['input','change','click'])document.addEventListener(name,()=>{
      if(restoring||locked)return;start??=last;schedule();
    },true);
    // Notify the editor as soon as a student changes a control. A deferred
    // sample above also catches graphs that redraw on their next frame.
    for(const name of ['input','change'])document.addEventListener(name,()=>{
      if(!restoring&&!locked)post();
    });
    addEventListener('message',async event=>{
      if(event.source!==parent)return;
      if(event.data?.type==='mindalong:capture'&&!restoring){
        window.dispatchEvent(new Event('mindalong:before-capture'));
        await Promise.race([new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))),new Promise(r=>setTimeout(r,120))]);
        post('captured',event.data.requestId);
      }
      if(event.data?.type==='mindalong:lock'){locked=!!event.data.locked;document.body.inert=locked;}
    });addEventListener('keydown',event=>{if(locked){event.preventDefault();event.stopImmediatePropagation();}},true);
    // Keyboard events in the sandbox do not bubble to the surrounding dialog.
    addEventListener('keydown',event=>{
      if(event.key==='Escape'&&!event.defaultPrevented)parent.postMessage({type,token,event:'escape'},'*');
    });
    let heightFrame,lastHeight;
    function scheduleHeight(){
      if(restoring||heightFrame)return;
      heightFrame=requestAnimationFrame(()=>{
        heightFrame=0;
        const height=contentHeight();
        if(height===lastHeight)return;
        lastHeight=height;
        parent.postMessage({type,token,event:'height',height},'*');
      });
    }
    const sizes=new ResizeObserver(scheduleHeight);sizes.observe(document.documentElement);sizes.observe(document.body);
    new MutationObserver(scheduleHeight).observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true});
    document.fonts?.ready.then(scheduleHeight);
    if(document.readyState==='complete')restore();else addEventListener('load',restore,{once:true});
    setTimeout(()=>{if(restoring)restore()},2500);
  })();</script>`;
  const opaque=[],prefix='MAOPAQUE'+crypto.randomUUID().replaceAll('-','');
  const inert=String(html||'<p>教具尚未提供内容</p>').replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi,(raw,kind)=>{const token=prefix+opaque.length;opaque.push({token,raw});const sdk=/^<[^>]+\bdata-openmaic-katex(?:[\s=>])/i.test(raw);return `<${kind} data-mindalong-opaque="${token}"${sdk?' data-openmaic-katex':''}></${kind}>`;});
  const math=isolateMath(inert);
  const parsed=new DOMParser().parseFromString(math.text,'text/html');
  for(const node of parsed.querySelectorAll('[data-openmaic-katex],meta[http-equiv="Content-Security-Policy" i]'))node.remove();
  for(const link of parsed.querySelectorAll('link[href]'))link.setAttribute('href',legacyAsset(link.getAttribute('href')));
  const replacements=[];
  for(const node of parsed.querySelectorAll('[data-mindalong-opaque]')){
    const item=opaque.find(x=>x.token===node.getAttribute('data-mindalong-opaque'));
    if(!item)continue;
    const raw=item.raw.replace(/^(<script\b[^>]*?\s+src\s*=\s*)(["'])(.*?)\2/i,(_,attr,quote,src)=>
      attr+quote+(src.startsWith('/vendor/')?localOrigin+src:legacyAsset(src))+quote);
    replacements.push({marker:node.outerHTML,raw});
  }
  let doc = ('<!doctype html>'+parsed.documentElement.outerHTML).replace(/(["'])\/vendor\//g,(_,q)=>q+localOrigin+'/vendor/');
  for(const formula of math.formulas)doc=doc.replaceAll(formula.token,()=>escapeHtml(decodeHtmlEntities(formula.raw)));
  if (/<head\b[^>]*>/i.test(doc)) doc = doc.replace(/<head\b[^>]*>/i, match=>match+bootstrap);
  else doc = `<!doctype html><html><head><meta charset="utf-8">${bootstrap}<style>body{font:16px system-ui,sans-serif;color:var(--mindalong-ink,#202731);padding:16px;margin:0}input{accent-color:var(--mindalong-accent,#4f5bc9)}button{cursor:pointer}</style></head><body>${doc}</body></html>`;
  if (/<\/body\s*>/i.test(doc))doc=doc.replace(/<\/body\s*>/i, `${bridge}</body>`);else doc+=bridge;
  for(const item of replacements)doc=doc.replace(item.marker,()=>item.raw);
  return doc;
}
