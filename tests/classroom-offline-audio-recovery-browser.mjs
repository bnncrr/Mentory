import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile,mkdir,mkdtemp,unlink} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {unzipSync} from 'fflate';
import {readClassroomArchive} from '../server/classroom-artifact.mjs';
import {exportClassroomZip} from '../server/classroom-export.mjs';

const {values:{source,observe}}=parseArgs({options:{source:{type:'string'},observe:{type:'boolean'}}});
assert.ok(source);
const statePath=path.join(source,'state.json');
const state=await readFile(statePath);
const room=Object.values(JSON.parse(state).videoClassrooms.rooms)
  .find(item=>item.artifact?.slideCount>=3);
assert.ok(room,'源工作区需要至少三个场景的已发布独立视频。');
const metadata=room.artifact;
const query=new URLSearchParams({artifactId:metadata.artifactId,version:metadata.version});
const open=()=>readClassroomArchive(source,room,query,room.id);
const archive=await open();
const digest=value=>createHash('sha256').update(value).digest('hex');
const out=await mkdtemp(path.resolve('test-results','offline-audio-recovery-'));
await mkdir(path.join(out,'audio'));
const zip=unzipSync(await exportClassroomZip(source,room,metadata,archive.files,{nativeCandidate:true}));
assert.equal(digest(zip['classroom.json']),metadata.artifactId);
const pageIndex=2;
const offset=archive.manifest.scenes.slice(0,pageIndex).flatMap(scene=>scene.actions).filter(action=>action.type==='speech')
  .reduce((sum,action)=>sum+archive.manifest.audio[action.audioId].durationSeconds,0);
const clip=archive.manifest.scenes[pageIndex].actions.find(action=>action.type==='speech');
const media=archive.manifest.audio[clip.audioId];
for(const [name,bytes] of archive.files){
  assert.equal(digest(zip['audio/'+name]),digest(bytes));
  if('audio/'+name!==media.path)await writeFile(path.join(out,'audio',name),bytes);
}
await writeFile(path.join(out,'index.html'),zip['index.html']);
process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.resolve('.tools/browsers');
const {firefox}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const browser=await firefox.launch();
const evidence={artifactId:metadata.artifactId,clipId:clip.id,asset:media.path,page:pageIndex,
  requested:1.4,browser:browser.version(),errors:[],remote:[]};
try{
  const openPage=async()=>{
    const page=await browser.newPage();
    page.on('pageerror',error=>evidence.errors.push(error.message));
    await page.route(/^https?:/,route=>{
      evidence.remote.push(route.request().url());
      return route.abort();
    });
    await page.goto(pathToFileURL(path.join(out,'index.html')).href,{waitUntil:'domcontentloaded'});
    return page;
  };
  const firstScene=archive.manifest.scenes[0];
  const firstClip=firstScene.actions.find(action=>action.type==='speech');
  const firstMedia=archive.manifest.audio[firstClip.audioId];
  if(!observe){
    await unlink(path.join(out,firstMedia.path));
    const cold=await openPage();
    const screen=cold.getByTestId('scene');
    await screen.and(cold.locator('[data-scene-index="0"]')).waitFor();
    assert.equal(await screen.getAttribute('data-scene-type'),firstScene.type);
    assert.equal(await cold.locator('.openmaic-fallback').isVisible(),false);
    const toggle=cold.getByTestId('play-toggle');
    await toggle.click();
    const warning=cold.locator('#openmaic-audio-status');
    await warning.waitFor();
    await cold.waitForFunction(({file,text})=>{
      const audio=document.querySelector('audio');
      return audio.src.endsWith(file) && Boolean(audio.error) &&
        document.querySelector('[data-testid=play-toggle]').dataset.mode==='paused' &&
        document.querySelector('.caption-text')?.textContent.includes(text);
    },{file:firstMedia.path,text:firstClip.text.slice(0,8)});
    assert.equal(await cold.locator('#classroom-seek').inputValue(),'0');

    await writeFile(path.join(out,firstMedia.path),zip[firstMedia.path]);
    assert.equal(digest(await readFile(path.join(out,firstMedia.path))),firstMedia.sha256);
    await toggle.click();
    await cold.waitForFunction(file=>{
      const audio=document.querySelector('audio');
      return audio.currentSrc.endsWith(file) && !audio.error && audio.readyState>=1 &&
        !audio.seeking && audio.currentTime<.25;
    },firstMedia.path);
    evidence.coldOpen={sceneId:firstScene.id,clipId:firstClip.id,asset:firstMedia.path,
      restoredAt:await cold.locator('audio').evaluate(audio=>audio.currentTime)};
    await cold.close();
  }
  const page=await openPage();
  const seek=page.locator('#classroom-seek');
  const seekTo=seconds=>seek.fill(String(Number(seconds.toFixed(2))));
  const play=page.getByTestId('play-toggle');
  await seekTo(offset+1.4);
  const scene=page.locator('[data-testid=scene]');
  await scene.and(page.locator('[data-scene-index="2"]')).waitFor();
  await page.waitForFunction(()=>Boolean(document.querySelector('audio')?.error));
  const read=(target=page)=>target.locator('audio').evaluate(node=>({url:node.src,error:node.error?.code,position:node.currentTime,
    seek:Number(document.querySelector('#classroom-seek').value),
    mode:document.querySelector('[data-testid=play-toggle]').dataset.mode,
    notice:document.querySelector('#openmaic-audio-status')?.hidden===false,
    caption:document.querySelector('.caption-text')?.textContent}));
  evidence.failure=await read();
  if(!observe){
    const warning=page.locator('#openmaic-audio-status');
    await warning.waitFor();
    assert.equal(evidence.failure.mode,'paused');
    assert.ok(evidence.failure.caption?.includes(clip.text.slice(0,8)));
    assert.ok(Math.abs(evidence.failure.seek-offset-1.4)<.06);
    await play.click();
    await page.waitForFunction(()=>Boolean(document.querySelector('audio')?.error) &&
      document.querySelector('[data-testid=play-toggle]').dataset.mode==='paused');
    await page.waitForTimeout(1700);
    evidence.missingRetry=await read();
    assert.deepEqual(evidence.missingRetry,evidence.failure);
    await writeFile(path.join(out,media.path),zip[media.path]);
    assert.equal(digest(await readFile(path.join(out,media.path))),media.sha256);
    await play.click();
    await page.waitForFunction(({suffix,requested})=>{
      const audio=document.querySelector('audio');
      return audio.currentSrc.endsWith(suffix) && !audio.error && audio.readyState>=1 &&
        !audio.seeking && Math.abs(audio.currentTime-requested)<.07;
    },{suffix:media.path,requested:1.4});
    evidence.restored=await read();
    await page.close();
    const reopened=await openPage();
    const reopenedPlay=reopened.getByTestId('play-toggle');

    // Deliver a rejected play from the previous source after the new clip is ready.
    await reopened.evaluate(file=>{
      const play=HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play=function(){
        if(this instanceof HTMLAudioElement && this.src.endsWith(file)){
          return new Promise((_resolve,reject)=>{window.rejectPreviousClip=()=>{
            HTMLMediaElement.prototype.play=play;
            reject(new DOMException('Previous source denied playback','NotAllowedError'));
          };});
        }
        return play.call(this);
      };
    },firstMedia.path);
    await reopenedPlay.click();
    await reopened.waitForFunction(()=>typeof window.rejectPreviousClip==='function').catch(async error=>{
      evidence.staleSetup=await read(reopened);
      throw error;
    });
    await reopened.locator('#classroom-seek').fill((offset+1.4).toFixed(2));
    await reopened.locator('[data-testid=scene][data-scene-index="2"]').waitFor();
    await reopened.waitForFunction(suffix=>{
      const audio=document.querySelector('audio');
      return audio.currentSrc.endsWith(suffix) && audio.readyState>=1 && !audio.seeking &&
        document.querySelector('[data-testid=play-toggle]').dataset.mode==='playing';
    },media.path);
    await reopened.evaluate(async()=>{
      window.rejectPreviousClip();
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    });
    evidence.afterLateFailure=await read(reopened);
    assert.ok(evidence.afterLateFailure.url.endsWith(media.path));
    assert.equal(evidence.afterLateFailure.notice,false);
    assert.equal(evidence.afterLateFailure.mode,'playing');
    assert.deepEqual(evidence.remote,[]);
    assert.deepEqual(evidence.errors,[]);
    evidence.ok=true;
  }
}finally{
  await browser.close();
  assert.deepEqual(await readFile(statePath),state);
  const after=await open();
  assert.deepEqual(after.bytes,archive.bytes);
  assert.deepEqual([...after.files],[...archive.files]);
  evidence.sourceHashesVerified=archive.files.size+2;
  await writeFile(path.join(out,'evidence.json'),JSON.stringify(evidence,null,2));
  console.log(out);
}
