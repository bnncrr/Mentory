import fs from 'node:fs/promises';
import path from 'node:path';
import {launchLocalChromium} from './local-browser.mjs';
import { randomUUID } from 'node:crypto';
import {evidenceHash,maxOriginalBytes} from './submission-evidence.mjs';
const snapshotAssets=new Set(['/snapshot.html','/board.js','/board-anchors.js','/board-reference.js','/board-passage.js','/board-selection.js','/widget-shell.js','/widget-render.js','/showcase-mode.js','/material-index.js','/ink.js','/markdown.js','/text-utils.js','/app.css','/workbench.css','/studio.css','/ui-upgrade.css','/ui-controls.css']);
const localHosts=new Set(['127.0.0.1','localhost','[::1]']);

function boardImageError(problem,source) {
  const name=source && path.posix.basename(new URL(source,'http://127.0.0.1').pathname);
  let label='黑板原图';
  if(name){
    try {label+='《'+decodeURIComponent(name).slice(0,120)+'》';}
    catch {label+='《'+name.slice(0,120)+'》';}
  }
  return Object.assign(new Error(label+'：'+problem+'。请返回原问题查看仍可用的证据。'),
    {status:422,code:'RETRY_EVIDENCE_UNAVAILABLE'});
}

// Observe the rendered widget in an isolated copy. The report describes only
// the operations actually performed and whether their visible output changed.
async function probeDraftControls(body) {
  const visible=el=>el.getClientRects().length&&el.checkVisibility({visibilityProperty:true,opacityProperty:true});
  const controls=[...body.querySelectorAll('input[type=range],input[type=number],input[type=checkbox],select')]
    .filter(el=>!el.matches(':disabled,[readonly]')&&visible(el));
  const reading=()=>window.MindAlong.observe().readouts;
  const drawings=()=>[...body.querySelectorAll('svg,canvas')].filter(el=>!el.closest('.katex')).map(el=>{
    if(el.tagName.toLowerCase()==='svg')return el.innerHTML;
    try{
      const sample=document.createElement('canvas');
      sample.width=48;
      sample.height=48;
      sample.getContext('2d').drawImage(el,0,0,48,48);
      return sample.toDataURL();
    }catch{return '';}
  }).join('');
  const labels=()=>[...new Set([...body.querySelectorAll('svg text')].filter(el=>!el.closest('.katex')&&visible(el))
    .map(el=>el.textContent.trim()).filter(Boolean))];
  const settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  const name=el=>el.id||el.getAttribute('aria-label')||el.textContent.trim()||el.tagName;
  const trials=[];
  const sameReadings=(before,after)=>Object.fromEntries(Object.entries(after)
    .filter(([key,value])=>value!==before[key]).map(([key,value])=>[key,{from:before[key],to:value}]));
  for(const input of controls){
    const checkbox=input.type==='checkbox', current=()=>checkbox?input.checked:input.value;
    const from=current(), before=reading(), beforeDrawing=drawings(),beforeLabels=labels();
    const set=async value=>{
      if(checkbox)input.checked=value;else input.value=value;
      input.dispatchEvent(new Event('input',{bubbles:true}));
      input.dispatchEvent(new Event('change',{bubbles:true}));
      await settle();
    };
    let targets;
    if(input.tagName==='SELECT')targets=[...input.options].filter(option=>!option.disabled).map(option=>option.value);
    else if(checkbox)targets=[!from];
    else if(input.type==='number'){
      const step=Number(input.step)||1,start=Number(from)||0;
      targets=[input.max||start+step,input.min||start-step];
    }else{
      const low=input.min===''?0:Number(input.min),high=input.max===''?100:Number(input.max);
      if(!(high>low))continue;
      const mid=(low+high)/2,end=Number(from)>mid?low:high;
      targets=[end,Number(from)===mid?(mid+end)/2:mid];
    }
    const samples=[],seen=new Set([from]);
    for(const target of targets){
      await set(target);
      const at=current();
      if(seen.has(at)||!input.validity.valid)continue;
      seen.add(at);
      const after=reading();
      const diagramLabelsAdded=labels().filter(label=>!beforeLabels.includes(label));
      samples.push({at,readouts:after,graphicChanged:beforeDrawing!==drawings(),changedReadouts:sameReadings(before,after),
        ...(diagramLabelsAdded.length?{diagramLabelsAdded}:{})});
    }
    await set(from);
    const sample=samples.find(item=>item.graphicChanged||Object.keys(item.changedReadouts).length)||samples[0];
    if(sample)trials.push({control:name(input),from,to:sample.at,graphicChanged:sample.graphicChanged,changedReadouts:sample.changedReadouts,samples});
  }
  for(const button of body.querySelectorAll('button,input[type=button],input[type=submit]')){
    if(button.disabled||!visible(button))continue;
    const before=reading(),beforeDrawing=drawings();
    // Prevent actual form navigation from a disposable preview.
    button.ownerDocument.addEventListener('submit',event=>event.preventDefault(),{once:true,capture:true});
    button.click();
    await settle();
    trials.push({action:name(button),graphicChanged:beforeDrawing!==drawings(),changedReadouts:sameReadings(before,reading())});
  }
  const trial=trials.find(item=>item.control && (item.graphicChanged||Object.keys(item.changedReadouts).length))||trials.find(item=>item.control);
  if(trial&&!trial.graphicChanged&&!Object.keys(trial.changedReadouts).length)trial.note='自动试调未观察到图形或独立读数变化。';
  return {trial,interactions:trials};
}

// Exercise a geometric dependency as well as HTML controls. Report measured values for the
// teacher to compare with the intended relationship; the preview has its own isolated board.
async function probeGraphPoint() {
  const board=Object.values(window.JXG?.boards||{})[0];
  if(!board)return;
  const point=board.objectsList.find(o=>['point','glider'].includes(o.elType) && o.isDraggable && !o.visProp?.fixed && o.visPropCalc?.visible);
  if(!point)return;
  const rounded=n=>Number.isFinite(n)?Number(n.toPrecision(7)):null;
  const lines=board.objectsList.filter(o=>o.elType==='line' && o.visPropCalc?.visible && o.name);
  const measure=()=>({
    xy:[rounded(point.X()),rounded(point.Y())],
    slopes:lines.map(line=>({line:String(line.name),slope:rounded(line.Slope())})),
    readings:window.MindAlong?.getState()?.readouts||{},
  });
  const settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  const from=measure(),start=[point.X(),point.Y()];
  const [left,top,right,bottom]=board.getBoundingBox();
  try {
    const x=start[0]+(start[0]<(left+right)/2?1:-1)*(right-left)*0.13;
    const y=start[1]+(start[1]<(top+bottom)/2?1:-1)*(top-bottom)*0.09;
    point.moveTo([x,y],0);board.update();await settle();
    return {point:String(point.name||point.id).slice(0,80),from,to:measure()};
  } finally {point.moveTo(start,0);board.update();await settle();}
}

export class SnapshotService {
  constructor({ root, dataDir, baseUrl }) { Object.assign(this, {root, dataDir, baseUrl}); }
  async browser() {
    if (!this.browserPromise) this.browserPromise = launchLocalChromium(
      {headless:true,args:['--disable-dev-shm-usage']},{root:this.root},
    ).catch(error => { this.browserPromise = null; throw error; });
    return this.browserPromise;
  }
  async verifyWidget(widget, signal) {
    signal?.throwIfAborted();
    const browser=await this.browser();
    const context=await browser.newContext({viewport:{width:1000,height:720},serviceWorkers:'block'});
    const deadline=AbortSignal.timeout(12000);
    const stop=signal ? AbortSignal.any([deadline,signal]) : deadline;
    let onAbort;
    const aborted=new Promise((_,reject)=>{
      onAbort=()=>reject(signal?.aborted?signal.reason:new Error('教具预览超时，请减少每次绘图的计算量。'));
      stop.addEventListener('abort',onAbort,{once:true});
      if(stop.aborted)onAbort();
    });
    const check=async()=>{
      const origin=new URL(this.baseUrl).origin;
      let blocked=false;
      await context.route('**/*',route=>{
        const url=new URL(route.request().url());
        if(url.origin===origin && (snapshotAssets.has(url.pathname)||url.pathname.startsWith('/vendor/')))return route.continue();
        blocked=true;return route.abort();
      });
      await context.addInitScript(()=>{
        window.__previewViolations=[];
        addEventListener('securitypolicyviolation',event=>window.__previewViolations.push(event.effectiveDirective));
        addEventListener('error',event=>{
          if(event.target instanceof HTMLScriptElement || event.target instanceof HTMLLinkElement || event.target instanceof HTMLImageElement)window.__previewViolations.push('资源加载失败');
        },true);
      });
      const page=await context.newPage();
      const errors=[];
      page.on('pageerror',error=>errors.push(error.message.slice(0,180)));
      await page.goto(this.baseUrl+'/snapshot.html',{waitUntil:'domcontentloaded'});
      await page.waitForFunction(()=>typeof window.renderMindAlongSnapshot==='function');
      const render=()=>page.evaluate(widget=>window.renderMindAlongSnapshot({
        viewport:{width:1000,height:720},board:{currentPageId:'preview',pages:[{
          id:'preview',title:'教具预览',width:1000,height:720,ink:[],notes:[],
          blocks:[{id:'preview-card',type:'widget',widget}],
        }]},
      }),widget);
      await render();
      const body=page.frameLocator('iframe.widget-frame').locator('body');
      const result=await body.evaluate((body,kind)=>{
        const graph=body.querySelector('#graph');
        const content=body.innerText.trim()||body.querySelector('svg,canvas,input,select,textarea,img,video,audio');
        const objects=Object.values(window.JXG?.boards||{}).flatMap(board=>board.objectsList||[]);
        const curves=objects.filter(object=>object.visProp?.curvetype==='functiongraph' && object.visProp.visible!==false);
        // Initial coordinates alone cannot tell the author whether the student can drag a point off its required path.
        const draggablePoints=kind==='jsxgraph' ? objects.filter(o=>['point','glider'].includes(o.elType) && o.isDraggable &&
          !o.visProp?.fixed && o.visPropCalc?.visible && !o.isLabel).map(point=>({
            point:String(point.name||point.id),path:String(point.slideObject?.name||point.slideObject?.elType||'自由点'),
          })) : [];
        const emptyCurve=curves.find(curve=>!curve.points?.some(point=>point.usrCoords?.every(Number.isFinite)));
        const graphError=kind==='jsxgraph' && (!(graph?.dataset.ready==='true' && graph.querySelector('svg')) || body.querySelector('#graph-error')?.innerText);
        const observations=window.MindAlong.observe().readouts;
        // Read the same rendered frame as the student. Source markup and hidden
        // script text cannot establish what a caption or axis actually says.
        // This is a bounded sample of visible text, not a full listing.
        const selector=kind==='jsxgraph'
          ? '.graph-instruction,.axis-label,#graph-legend,.graph-formula'
          : 'h1,h2,h3,h4,h5,h6,figcaption,legend,label,p,li,th,td,dt,output,[data-readout],svg text,div,span';
        const captions=[];
        let remaining=1000;
        for(const element of body.querySelectorAll(selector)){
          if(element.closest('.katex')||!element.checkVisibility({visibilityProperty:true,opacityProperty:true}))continue;
          // Generic markup can carry headings or diagram labels. Only collect
          // its direct text so a wrapping div doesn't spend the entire budget.
          const text=element.matches('div,span') && !element.hasAttribute('data-readout')
            ? [...element.childNodes].filter(node=>node.nodeType===Node.TEXT_NODE).map(node=>node.textContent).join(' ')
            : element.innerText??element.textContent;
          const line=text?.replace(/\s+/g,' ').trim().slice(0,Math.min(remaining,300));
          if(!line || captions.includes(line))continue;
          captions.push(line);
          remaining-=line.length;
          if(remaining<16)break;
        }
        return {observations,captions,draggablePoints,blank:!content,graphError:emptyCurve ? '函数曲线没有生成有限坐标，请检查定义域和表达式。' : graphError ? body.querySelector('#graph-error')?.innerText || '绘图区没有生成' : '',violation:window.__previewViolations?.[0]};
      },widget.kind);
      if(blocked || result.violation)throw Error('教具预览受限：请使用自包含内容或本地 /vendor/ 资源。'+(result.violation||''));
      if(result.graphError || errors.length)throw Error('教具预览失败：'+(result.graphError||errors[0]));
      if(result.blank)throw Error('教具预览没有可见内容。');
      if(!(await page.locator('.widget-loading').isHidden()))throw Error('教具未完成初始化，请检查脚本。');
      const pointTrial=widget.kind==='jsxgraph' ? await body.evaluate(probeGraphPoint) : undefined;
      const {trial,interactions}=await body.evaluate(probeDraftControls);
      const violation=await body.evaluate(()=>window.__previewViolations?.[0]);
      if(blocked || violation)throw Error('教具预览受限：请使用自包含内容或本地 /vendor/ 资源。'+(violation||''));
      if(errors.length)throw Error('教具预览失败：'+errors[0]);
      return {rendered:true,observations:result.observations,...(result.captions.length?{captions:result.captions,captionsAreExcerpts:true}:{}),
        ...(result.draggablePoints.length?{draggablePoints:result.draggablePoints}:{}),
        ...(pointTrial?{pointTrial}:{}),...(trial?{trial}:{}),...(interactions.length?{interactions}:{})};
    };
    try {return await Promise.race([aborted,check()]);}
    finally {
      stop.removeEventListener('abort',onAbort);
      const closed=context.close().catch(()=>{});
      if(!stop.aborted)await closed;
    }
  }
  async readBoardImage(source,signal) {
    try {
      const timeout=AbortSignal.timeout(10000);
      const response=await fetch(this.baseUrl+source,{redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout});
      const mime=response.headers.get('content-type')?.split(';',1)[0];
      const length=Number(response.headers.get('content-length'));
      if(!response.ok || !mime?.startsWith('image/') || !length || length>maxOriginalBytes){
        await response.body?.cancel();
        throw boardImageError(response.status===404?'原件已缺失':response.status===409?'原件已变更':'原件无法读取',source);
      }
      const bytes=Buffer.from(await response.arrayBuffer());
      if(bytes.length!==length)throw boardImageError('原件无法读取',source);
      const cors=response.headers.get('access-control-allow-origin');
      return {bytes,mime,sha256:evidenceHash(bytes),...(cors?{headers:{'access-control-allow-origin':cors}}:{})};
    } catch(error) {
      signal?.throwIfAborted();
      if(error.code==='RETRY_EVIDENCE_UNAVAILABLE')throw error;
      throw boardImageError('原件无法读取',source);
    }
  }
  async renderBoard(submission,{viewport,freeze=false,verifyAll=false,signal}){
    const bindings=submission.boardImages??[];
    if(!Array.isArray(bindings) || bindings.some(binding=>typeof binding?.url!=='string' ||
      !/^\/(?!\/)/.test(binding.url) || !/^[a-f0-9]{64}$/.test(binding.sha256) ||
      typeof binding.mime!=='string' || !binding.mime.startsWith('image/')))
      throw boardImageError('没有保存可校验的原件版本');
    const bound=new Map(bindings.map(binding=>[binding.url,binding]));
    const reads=new Map();
    let collecting=freeze;
    // One read per resource. Verification and browser fulfillment share the same bytes.
    const load=source=>{
      if(!reads.has(source))reads.set(source,(async()=>{
        const original=bound.get(source);
        if(!collecting && !original)throw boardImageError('没有保存可校验的原件版本',source);
        const image=await this.readBoardImage(source,signal);
        if(original && (image.sha256!==original.sha256 || image.mime!==original.mime))
          throw boardImageError('原件已变更',source);
        if(collecting)bound.set(source,{url:source,sha256:image.sha256,mime:image.mime});
        return image;
      })());
      return reads.get(source);
    };
    if(verifyAll)for(const source of bound.keys())await load(source);
    signal?.throwIfAborted();
    const browser=await this.browser();
    const context=await browser.newContext({viewport,deviceScaleFactor:1,serviceWorkers:'block'});
    const stop=()=>{void context.close().catch(()=>{});};
    signal?.addEventListener('abort',stop,{once:true});
    const close=async()=>{
      signal?.removeEventListener('abort',stop);
      await context.close().catch(()=>{});
    };
    let imageError;
    const imageRequests=[];
    const serveImage=async (route,source)=>{
      try {
        if(!source)throw boardImageError('无法冻结该图片或媒体来源');
        const {bytes,mime,headers}=await load(source);
        return await route.fulfill({body:bytes,contentType:mime,headers});
      } catch(error) {
        imageError??=error;
        return route.abort().catch(()=>{});
      }
    };
    const assertImages=async (seal=false)=>{
      let checked=0;
      while(checked<imageRequests.length){
        const pending=imageRequests.slice(checked);
        checked=imageRequests.length;
        await Promise.all(pending);
      }
      if(seal)collecting=false;
      signal?.throwIfAborted();
      if(imageError)throw imageError;
    };
    try {
      signal?.throwIfAborted();
      const origin=new URL(this.baseUrl);
      await context.route('**/*',route=>{
        const request=route.request(),url=new URL(request.url());
        const sameApp=url.origin===origin.origin || (url.protocol===origin.protocol && url.port===origin.port &&
          localHosts.has(url.hostname) && localHosts.has(origin.hostname));
        const type=request.resourceType();
        if(type==='image' || type==='media'){
          const source=sameApp && request.method()==='GET' && type==='image' ? url.pathname+url.search : undefined;
          const pending=serveImage(route,source);
          imageRequests.push(pending);
          return pending;
        }
        if(sameApp && request.method()==='GET' && (snapshotAssets.has(url.pathname) || url.pathname.startsWith('/vendor/')))
          return route.continue();
        return route.abort();
      });
      const page=await context.newPage();
      await page.goto(this.baseUrl+'/snapshot.html',{waitUntil:'load',timeout:20000});
      const {board,pageId,viewport:paper,captureScale,captureOffset,verifyOriginalWidgetReadings}=submission;
      const rendered=await page.evaluate(data=>window.renderMindAlongSnapshot(data),
        {board,pageId,viewport:paper,captureScale,captureOffset,verifyOriginalWidgetReadings});
      await assertImages(true);
      return {page,rendered,boardImages:[...bound.values()],assertImages,close};
    } catch(error) {
      await close();
      signal?.throwIfAborted();
      if(imageError)throw imageError;
      throw error;
    }
  }
  prepareCapture(submission,{freeze=false,signal}={}) {
    const width = Math.max(360, Math.min(2000, Number(submission.viewport?.width) || 1000));
    return this.renderBoard({...submission,verifyOriginalWidgetReadings:true},
      {viewport:{width,height:1000},freeze,verifyAll:!freeze,signal});
  }
  async capture(submission, {id = randomUUID(),prepared} = {}) {
    const capture=prepared??await this.prepareCapture(submission);
    try {
      const {anchors,snapshotWidgetMismatches}=capture.rendered;
      const target = capture.page.locator('#snapshot-viewport');
      await target.waitFor({state:'visible'});
      const bytes=await target.screenshot({animations:'disabled',timeout:15000});
      await capture.assertImages();
      const dir = path.join(this.dataDir, 'submissions');
      await fs.mkdir(dir, {recursive:true,mode:0o700});
      const imagePath = path.join(dir, `${id}.png`);
      await fs.writeFile(imagePath,bytes,{mode:0o600});
      const board=structuredClone(submission.board);
      const focus=board.pages.find(p=>p.id===(submission.pageId||board.currentPageId));
      for(const kind of ['ink','notes']){
        for(const {index,anchor} of anchors[kind] || [])if(focus?.[kind]?.[index] && anchor)focus[kind][index].anchor=anchor;
      }
      const saved = {...submission, board, id, imagePath, imageSha256:evidenceHash(bytes), imageUrl:`/files/submissions/${id}.png`, createdAt:new Date().toISOString()};
      if(snapshotWidgetMismatches?.length)saved.snapshotWidgetMismatches=snapshotWidgetMismatches;
      else delete saved.snapshotWidgetMismatches;
      await fs.writeFile(path.join(dir, `${id}.json`), JSON.stringify(saved, null, 2), {mode:0o600});
      return saved;
    } finally { if(!prepared)await capture.close(); }
  }
  async renderSubmittedRegion(sheet,bounds,signal,boardImages) {
    signal?.throwIfAborted();
    // Recreate one frozen page at its own paper width. Scrolling a window
    // over that page preserves ink coordinates even on a long derivation.
    const width=Math.min(980,Math.max(600,Math.ceil(bounds.right-bounds.left)+160));
    const height=Math.min(650,Math.max(320,Math.ceil(bounds.bottom-bounds.top)+140));
    const rendered=await this.renderBoard({board:{pages:[sheet],currentPageId:sheet.id},boardImages,
      pageId:sheet.id,captureScale:1,viewport:{width,height,
        scrollX:Math.max(0,(bounds.left+bounds.right-width)/2),scrollY:Math.max(0,(bounds.top+bounds.bottom-height)/2)}},
      {viewport:{width:width+16,height:height+16},signal});
    try {
      const target=rendered.page.locator('#snapshot-viewport');
      const region=await target.evaluate(viewport=>{const paper=viewport.querySelector('.board-surface').getBoundingClientRect(),box=viewport.getBoundingClientRect();
        return {x:Math.round(box.left+viewport.clientLeft-paper.left),y:Math.round(box.top+viewport.clientTop-paper.top),
          width:viewport.clientWidth,height:viewport.clientHeight};});
      if(region.x>bounds.right||region.y>bounds.bottom||region.x+region.width<bounds.left||region.y+region.height<bounds.top)throw Error('原标记不在可重建的纸面范围内。');
      const bytes=await target.screenshot({animations:'disabled',timeout:10000});
      await rendered.assertImages();
      return {bytes,region};
    } finally {await rendered.close();}
  }
  async close() { if (this.browserPromise) await (await this.browserPromise).close(); }
}
