import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {ROOT} from './config.mjs';
import {launchLocalChromium} from './local-browser.mjs';
import {widgetMathPath,widgetMathScript} from './classroom-widget.mjs';
import {classroomArchiveAddress} from './classroom-artifact.mjs';

const require=createRequire(import.meta.url);
const origin='https://mentory-classroom-preview.invalid';
export const classroomPlayerCsp=(nonce,trustedStage=false)=>
  `default-src 'none'; script-src 'self'${trustedStage ? " 'wasm-unsafe-eval'" : ''} 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; media-src 'self' data:; img-src data:; frame-src about:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'${trustedStage?'':'; sandbox allow-scripts'}`;

const mime={'.html':'text/html','.css':'text/css','.js':'application/javascript','.woff2':'font/woff2'};

// Preview and recording use the archived visuals in an isolated browser context.
async function withClassroomStage({manifest,artifactId},signal,use,{
  browserType,viewport={width:1100,height:680},recording=false,
}={}) {
  signal?.throwIfAborted();
  const browser=await launchLocalChromium({timeout:15000,args:['--disable-dev-shm-usage','--disable-background-networking']},{browserType});
  let stopped;
  const close=()=>stopped??=browser.close().catch(()=>{});
  const stop=()=>{void close();};
  signal?.addEventListener('abort',stop,{once:true});
  try {
    signal?.throwIfAborted();
    const page=await browser.newPage({viewport,serviceWorkers:'block'});
    const route=classroomArchiveAddress(manifest);
    const artifact=route+'?artifactId='+artifactId+'&version=1';
    const instance=randomUUID().replaceAll('-','');
    const stageUrl='/classroom-player/stage.html?'+new URLSearchParams({artifact,instance});
    const nonce=randomUUID();
    const katex=path.dirname(require.resolve('katex/dist/katex.min.js'));
    await page.route('**/*',async request=>{
      const url=new URL(request.request().url());
      if(url.origin!==origin)return request.abort();
      if(url.pathname==='/'){
        return request.fulfill({contentType:'text/html',body:
          '<!doctype html><style>body{margin:0}iframe{width:100vw;height:100vh;display:block;border:0}</style>'+
          '<iframe src="'+stageUrl.replaceAll('&','&amp;')+'"></iframe>'});
      }
      if(url.pathname===widgetMathPath)return request.fulfill({contentType:'application/javascript',body:await widgetMathScript()});
      const vetted=/^\/(classroom-player|vendor\/openmaic-stage)\/[\w.-]+\.(html|js|css)$/.test(url.pathname);
      const katexFile=/^\/vendor\/katex\/((?:fonts\/)?[\w.-]+\.(?:js|css|woff2))$/.exec(url.pathname);
      if(!vetted && !katexFile)return request.abort();
      const filename=katexFile?path.join(katex,katexFile[1]):path.join(ROOT,'public',url.pathname.slice(1));
      const body=await fs.readFile(filename).catch(()=>undefined);
      if(!body)return request.abort();
      if(url.pathname==='/classroom-player/stage.html'){
        return request.fulfill({contentType:'text/html',headers:{'Content-Security-Policy':classroomPlayerCsp(nonce,true)},
          body:body.toString('utf8').replaceAll('MENTORY_CLASSROOM_NONCE',nonce)});
      }
      return request.fulfill({body,contentType:mime[path.extname(filename)]});
    });
    await page.goto(origin,{waitUntil:'load',timeout:15000});
    await page.evaluate(({artifact,instance,classroom,recording})=>{
      const frame=document.querySelector('iframe');
      frame.contentWindow.postMessage({type:'classroom-data',artifact,instance,classroom,editable:false,recording,archivePreview:true},location.origin);
    },{artifact,instance,classroom:manifest,recording});
    const frame=page.frameLocator('iframe');
    const stage=frame.locator('[data-playback-stage]');
    await stage.waitFor({timeout:10000});
    return await use({page,frame,stage});
  } finally {
    signal?.removeEventListener('abort',stop);
    await close();
  }
}

async function settleVisuals(stage) {
  await stage.evaluate(async ({ownerDocument})=>{
    await ownerDocument.fonts.ready;
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  });
}

async function waitForArchivedQuiz(stage,scene){
  const first=scene.content.questions[0];
  // The native card may render formula spans rather than the raw question string.
  if(first)await stage.locator('[data-archive-question-id='+JSON.stringify(first.id)+']').first().waitFor({timeout:5000});
}

export function renderClassroomCover(archive,signal,options) {
  const manifest={...archive.manifest,scenes:archive.manifest.scenes.slice(0,1)};
  return withClassroomStage({...archive,manifest},signal,async ({frame,stage})=>{
    const first=manifest.scenes[0];
    if(first.type==='slide')await stage.locator('[class*="base-element-"]').first().waitFor({timeout:10000});
    else if(first.type==='interactive'){
      const widget=frame.frameLocator('iframe[title="Interactive Scene '+first.id+'"]');
      await widget.locator('meta[http-equiv="Content-Security-Policy"]').first().waitFor({state:'attached',timeout:10000});
      await settleVisuals(widget.locator('body'));
    }else if(first.type==='quiz')await waitForArchivedQuiz(stage,first);
    else await frame.getByTestId('scene-item').first().waitFor({timeout:10000});
    await settleVisuals(stage);
    return stage.screenshot({type:'png',animations:'disabled',timeout:10000,
      style:'[data-playback-stage] header,[data-testid="roundtable-region"],.mentory-archive-seek,[data-testid="scene-list"] { visibility:hidden !important; }'});
  },options).catch(error=>{if(error.code!=='LOCAL_CHROMIUM_UNAVAILABLE')throw error;});
}

const recordedWidgetCues=new Set(['widget_highlight','widget_setState','widget_annotation','widget_reveal']);
export const canRecordClassroomStage=manifest=>manifest.scenes.every(scene=>{
  const lastSpeech=scene.actions.findLastIndex(action=>action.type==='speech');
  return (scene.type!=='pbl' || !scene.content.projectV3 && Boolean(scene.content.projectV2 ?? scene.content.project)) &&
    !scene.content.canvas?.elements.some(element=>element.type==='video') &&
    scene.actions.every((action,index)=>['speech','spotlight','laser'].includes(action.type) ||
      scene.type==='interactive' && index<lastSpeech && recordedWidgetCues.has(action.type));
});

async function positionRecordedProject(stage,sceneId,ordinal,count) {
  const briefing=stage.locator('[data-recorded-project='+JSON.stringify(sceneId)+'] [data-testid="pbl"]');
  await briefing.waitFor({timeout:5000});
  await briefing.evaluate(article=>{
    for(const details of article.querySelectorAll('details'))details.open=true;
  });
  await settleVisuals(briefing);
  await briefing.evaluate(async (article,{ordinal,count})=>{
    const panel=article.parentElement;
    const viewport=panel.getBoundingClientRect();
    const caption=article.ownerDocument.getElementById('mentory-recorded-caption').getBoundingClientRect();
    const range=panel.scrollHeight-panel.clientHeight;
    const intervals=count-1;
    if(viewport.height<=64 || viewport.top<0 || viewport.bottom>caption.top ||
      panel.scrollWidth>panel.clientWidth || range>intervals*(panel.clientHeight-64))
      throw Error('Project briefing does not fit in the available recording frames');
    const offset=intervals?Math.round(range*ordinal/intervals):0;
    panel.scrollTop=offset;
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    if(Math.abs(panel.scrollTop-offset)>1)throw Error('Project briefing did not reach its recording position');
  },{ordinal,count});
}

export async function recordClassroomStage(archive,directory,signal,{browserType}={}) {
  const {manifest}=archive;
  const names=new Map(manifest.agents.map(agent=>[agent.id,agent.name]));
  return withClassroomStage(archive,signal,async ({page,frame,stage})=>{
    await page.waitForFunction(()=>{
      const active=document.querySelector('iframe')?.contentWindow?.mentoryStage;
      return typeof active?.seekRecordedAction==='function';
    },undefined,{timeout:10000});
    await stage.evaluate(element=>{
      const doc=element.ownerDocument;
      const caption=doc.createElement('div');
      caption.id='mentory-recorded-caption';
      doc.body.append(caption);
    });
    let index=0;
    for(const [pageIndex,scene] of manifest.scenes.entries()){
      const speeches=scene.actions.filter(item=>item.type==='speech');
      for(const [ordinal,action] of speeches.entries()){
        signal.throwIfAborted();
        const caption=names.get(action.agentId??action.params?.agentId)+'：'+action.text;
        const moved=await stage.evaluate(async (element,{sceneId,actionId,caption})=>{
          const doc=element.ownerDocument;
          if(!await doc.defaultView.mentoryStage.seekRecordingClip(sceneId,actionId))return false;
          doc.getElementById('mentory-recorded-caption').textContent=caption;
          return true;
        },{sceneId:scene.id,actionId:action.id,caption});
        if(!moved)throw Error('Native Stage could not restore the recorded action '+action.id);
        const sceneItem=frame.getByTestId('scene-item').nth(pageIndex);
        if(await sceneItem.getAttribute('aria-current')!=='step')throw Error('Native Stage selected a different scene');
        if(scene.type==='interactive'){
          const widget=frame.frameLocator('iframe[title="Interactive Scene '+scene.id+'"]');
          await widget.locator('meta[http-equiv="Content-Security-Policy"]').first().waitFor({state:'attached',timeout:5000});
          await settleVisuals(widget.locator('body'));
        }
        if(scene.type==='quiz')await waitForArchivedQuiz(stage,scene);
        if(scene.type==='pbl')await positionRecordedProject(stage,scene.id,ordinal,speeches.length);
        await settleVisuals(stage);
        await page.screenshot({path:path.join(directory,'frame-'+index+'.jpg'),quality:88,timeout:5000,
          style:'[data-testid="roundtable-speech-layer"],.mentory-archive-seek{visibility:hidden!important}'});
        index++;
      }
    }
    return index;
  },{browserType,viewport:{width:1440,height:900},recording:true});
}
