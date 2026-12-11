import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {prepareClassroomArtifact} from '../server/classroom-artifact.mjs';
import {nativeFixture} from './fixtures/classroom-native.mjs';
import {seedVideo,videoEndpoint} from './fixtures/classroom-portable.mjs';
import {initializeInputs,recoveryApp} from './fixtures/classroom-recovery.mjs';
import {waitFor} from './fixtures/tutor-wire.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH??=path.resolve('.tools/browsers');
const engines=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const target=path.resolve(process.argv[2]??(process.env.MENTORY_TEST_PROOF?
  path.join(process.env.MENTORY_TEST_PROOF,'archive-races'):'test-results/classroom-archive-races'));
const requested=process.argv.slice(3);
await mkdir(target,{recursive:true});
const routeName='/api/state?summary=1';
const composeText='这是已经确认的中文。';
const initialText='先写好这一句。';
const imeCases=new Map([
  ['end-input',composeText],['input-end',composeText],['insert-middle','开头'+composeText+'结尾'],
  ['unfinished',initialText],['end-without-input',initialText],['cancelled',initialText],
]);

function onlyScenes(manifest,kind,name=''){
  const first=manifest.scenes.find(scene=>scene.type===kind);
  if(kind==='slide'){
    const next=structuredClone(first);
    next.id='scene-second';
    next.outlineId='outline-second';
    next.title='第二个场景';
    next.order=1;
    next.actions=next.actions.filter(action=>action.type==='speech').map(action=>({...action,id:'second-narration',audioId:'wav-second',text:'继续听第二个场景'}));
    // Avoid layout measurement writes making a new scene object by accident:
    // the regression is precisely about an unchanged scene retaining identity.
    next.content.canvas={...next.content.canvas,id:'second-canvas',elements:[
      {id:'second-shape',type:'shape',left:80,top:70,width:180,height:80,rotate:0,path:'M 2 2 L 68 28',viewBox:[70,30],fill:'#4f5bc9'},
    ]};
    manifest.audio['wav-second']={path:'audio/second.wav',mimeType:'audio/wav'};
    if(name.startsWith('resume-second-narration-')){
      if(name.endsWith('-pending-prefix'))next.actions.push({id:'handoff-board-open',type:'wb_open'},
        {id:'handoff-board-close',type:'wb_close'});
      next.actions.push({...next.actions[0],id:'late-narration',audioId:'wav-late',text:'第二页的第二段独立讲解'});
      manifest.audio['wav-late']={path:'audio/late.wav',mimeType:'audio/wav'};
    }
    first.title='第一个场景';
    manifest.scenes=[first,next];
    manifest.outlines=[manifest.outlines.find(outline=>outline.id===first.outlineId),{id:next.outlineId,type:'slide',title:next.title}];
  }else{
    manifest.scenes=[{...first,order:0}];
    manifest.outlines=manifest.outlines.filter(outline=>outline.id===first.outlineId);
  }
  const used=new Set(manifest.scenes.flatMap(scene=>scene.actions.map(action=>action.audioId)));
  manifest.audio=Object.fromEntries(Object.entries(manifest.audio).filter(([id])=>used.has(id)));
}

async function run(engine,name,kind,exercise){
  const output=await mkdtemp(path.join(target,engine.name()+'-'+name+'-'));
  await initializeInputs(output);
  const {app,cloud,clips}=await recoveryApp(output,{port:0,previousPort:0,host:'127.0.0.1',classroomCover:async()=>undefined});
  let browser,page;
  try{
    const base=await app.listen();
    const {course}=await app.store.createCourse({name:'课程归档时序复验',teacherName:'观察员'});
    const id=randomUUID(), endpoint=videoEndpoint(course.id,id);
    const scope={courseId:course.id,classroomId:id,strict:true};
    const source=await nativeFixture(scope,manifest=>onlyScenes(manifest,kind,name));
    try{await seedVideo(app.store,course,await prepareClassroomArtifact(source.artifactFile,scope),{id});}
    finally{await source.cleanup();}
    const original=app.store.videoClassrooms.detail(course.id,id).classroom;
    browser=await engine.launch();
    page=await browser.newPage({viewport:{width:1440,height:900}});
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
    await page.addInitScript(()=>{
      window.archiveEvents=[];
      window.hostArchiveNotices=0;
      window.addEventListener('message',event=>{
        if(event.origin!==location.origin)return;
        // A synchronous IME fixture notification isn't a host acknowledgement.
        if(window!==parent && event.isTrusted && event.source===parent &&
            event.data?.type==='classroom-access' && event.data.editable===false){
          const address=new URL(location.href);
          if(event.data.artifact===address.searchParams.get('artifact') &&
              event.data.instance===address.searchParams.get('instance'))window.hostArchiveNotices++;
        }
        if(['classroom-page','classroom-progress','classroom-ended'].includes(event.data?.type))window.archiveEvents.push(event.data);
      });
    });
    await page.goto(base+'/#video/'+encodeURIComponent(course.id)+'/'+id);
    const frame=page.locator('#video-classroom iframe[data-ready=true]');
    await frame.waitFor();
    const view=frame.contentFrame();
    const editing=view.getByRole('switch',{name:/^编辑(?:课程)?$/});
    const done=view.locator('[data-mentory-edit-layer]').getByRole('switch',{name:'完成编辑',exact:true}).first();
    const play=view.getByRole('button',{name:'播放',exact:true});
    const pause=view.getByRole('button',{name:'暂停',exact:true});
    const audio=view.locator('#mentory-narration');
    const field=view.getByRole('region',{name:'讲解脚本'}).getByPlaceholder('输入这一句讲解…').first();
    const loaded=view.locator('body');
    const value=fn=>loaded.evaluate((body,source)=>{
      // Pass the frame's actual bridge to the fixed probes below, not the parent window.
      const b=body.ownerDocument.defaultView.mentoryStage;
      if(source==='playback')return b.capturePlayback();
      if(source==='timeline')return b.timelineTime();
      throw Error('Unknown test read');
    },fn);
    async function openEditor(){
      await editing.click();
      const dock=view.getByTestId('edit-dock');
      await dock.waitFor();
      if(await dock.getAttribute('data-collapsed')==='true')await view.getByRole('button',{name:'展开底栏',exact:true}).click();
      await field.waitFor();
    }
    async function access(archived){
      const response=await page.request.post(base+'/api/courses/'+encodeURIComponent(course.id)+'/archive',{data:{archived}});
      assert.ok(response.ok(),await response.text());
      if(archived)await editing.or(done).first().waitFor({state:'detached'});
      else await editing.waitFor();
      return response.json();
    }
    const persisted=()=>app.store.videoClassrooms.detail(course.id,id);
    const observation=await exercise({base,course,id,endpoint,original,app,cloud,clips,page,view,frame,editing,done,play,pause,audio,
      field,loaded,value,openEditor,access,persisted});
    assert.deepEqual(errors,[]);
    assert.deepEqual(cloud,[],'归档相关回归不用外部生成');
    const result={browser:engine.name(),case:name,output,observation,errors};
    await writeFile(path.join(output,'receipt.json'),JSON.stringify(result,null,2));
    console.log(JSON.stringify(result));
  }catch(error){
    await page?.screenshot({path:path.join(output,'failed.png')}).catch(()=>{});
    const failure={browser:engine.name(),case:name,output,error:error.stack};
    await writeFile(path.join(output,'failure.json'),JSON.stringify(failure,null,2));
    console.error(JSON.stringify(failure));
    process.exitCode=1;
  }finally{await browser?.close();await app.close();}
}

async function delayEditCleanup({view,loaded}){
  await view.locator('[data-playback-stage]').evaluate(root=>{
    // Hold the await inside native teardown: waiting before calling teardown
    // would never prove that an old cleanup leaves a new engine alone.
    const key=Object.keys(root).find(name=>name.startsWith('__reactFiber$'));
    const findRef=(fiber,name)=>{
      for(let node=fiber;node;node=node.sibling){
        if(typeof node.ref?.current?.[name]==='function')return node.ref;
        const nested=findRef(node.child,name);
        if(nested)return nested;
      }
    };
    const chatRef=findRef(root[key].child,'endActiveSession');
    let playbackRef;
    for(let node=root[key];node;node=node.return){
      if(typeof node.ref?.current?.teardown==='function'){playbackRef=node.ref;break;}
    }
    if(!chatRef || !playbackRef)throw Error('找不到原生播放及聊天清理入口');
    const w=root.ownerDocument.defaultView;
    const {promise:gate,resolve:release}=Promise.withResolvers();
    const {promise:passed,resolve:settled}=Promise.withResolvers();
    w.editTeardownTest={pending:false,release,passed};
    // React may refresh either imperative handle between pause and click.
    const intercept=(ref,name,decorate)=>{
      const seen=new WeakSet();
      const apply=handle=>{
        if(handle && !seen.has(handle)){seen.add(handle);handle[name]=decorate(handle[name]);}
        return handle;
      };
      let current=apply(ref.current);
      Object.defineProperty(ref,'current',{configurable:true,get:()=>current,set:value=>{current=apply(value);}});
    };
    intercept(chatRef,'endActiveSession',end=>async options=>{
      if(options!==undefined || w.editTeardownTest.pending)return end(options);
      w.editTeardownTest.pending=true;
      const cleanup=end(options);
      await gate;
      return cleanup;
    });
    intercept(playbackRef,'teardown',teardown=>async(...args)=>{try{return await teardown(...args);}finally{settled();}});
  });
  return {
    pending:()=>waitFor(()=>loaded.evaluate(body=>body.ownerDocument.defaultView.editTeardownTest?.pending),'已进入旧的异步清理'),
    finish:()=>loaded.evaluate(async body=>{
      const w=body.ownerDocument.defaultView,t=w.editTeardownTest;
      t.release();await t.passed;
      await new Promise(resolve=>w.requestAnimationFrame(()=>w.requestAnimationFrame(resolve)));
    }),
    release:()=>loaded.evaluate(body=>body.ownerDocument.defaultView.editTeardownTest?.release()).catch(()=>{}),
  };
}

async function retireOnNewPlayback(c,move){
  const {view,frame,editing,done,play,pause,audio,value,persisted}=c;
  const instance=await frame.getAttribute('src');
  await play.click();
  await waitFor(()=>audio.evaluate(node=>node.currentTime>.3),'第一页起播');
  await pause.click();
  const before=(await value('playback')).stop.time;
  const gate=await delayEditCleanup(c);
  try{
    await editing.click();
    await gate.pending();
    if(move==='revisit'){
      await view.getByTestId('scene-item').filter({hasText:'第二个场景'}).click();
      await waitFor(async()=> (await value('playback')).sceneId==='scene-second','已经翻到第二页');
      assert.equal((await value('playback')).stop,undefined,'未开始的第二页不能借用旧页媒体');
      await view.getByTestId('scene-item').filter({hasText:'第一个场景'}).click();
      await waitFor(async()=> (await value('playback')).sceneId==='scene-slide','已经回到第一页');
      assert.equal((await value('playback')).stop,undefined,'回到原页算另一次进入');
    }
    if(move==='resume'){
      await play.click();
    }else{
      const seek=view.getByRole('slider',{name:'课堂播放进度'});
      await seek.fill('1.8');
      await waitFor(async()=> (await value('playback')).stop?.time>1.7,'第一页的手动停点生效');
    }
    if(move==='resume')await waitFor(()=>audio.evaluate((node,time)=>node.currentTime>time+.3,before),'用户已主动续播');
    const later=(await value('playback')).stop.time;
    await gate.finish();
    assert.equal(await done.count(),0,'主动续播、跳点或翻页后不会迟到进入编辑');
    assert.equal(await frame.getAttribute('src'),instance);
    assert.equal((await value('playback')).sceneId,'scene-slide');
    if(move==='resume')await waitFor(()=>audio.evaluate((node,time)=>node.currentTime>time+.25,later),'旧清理不能停止主动续播');
    else assert.ok(Math.abs((await value('playback')).stop.time-later)<.1,'旧清理不能改掉新选定的停点');
    await waitFor(()=>persisted().room.playback?.time>=later-.1,'仍按新停点写入');
    return {move,before,later,persisted:persisted().room.playback};
  }finally{await gate.release();}
}

async function watchNarration(loaded){
  await loaded.evaluate(body=>{
    const w=body.ownerDocument.defaultView;
    w.narrationHandoff=[];
    for(const type of ['playing','ended'])body.ownerDocument.addEventListener(type,event=>{
      const node=event.target;
      if(event.isTrusted && node instanceof w.HTMLAudioElement && node.id==='mentory-narration')
        w.narrationHandoff.push({type,source:node.currentSrc,time:node.currentTime,ready:node.readyState});
    },true);
  });
  return ()=>loaded.evaluate(body=>body.ownerDocument.defaultView.narrationHandoff);
}

async function pauseOnSecond(c,atStart){
  const {base,endpoint,view,page,play,pause,audio,value}=c;
  const read=async()=>{
    const response=await page.request.get(base+endpoint);
    assert.equal(response.status(),200);
    return (await response.json()).room.playback;
  };
  await view.getByTestId('scene-item').filter({hasText:'第二个场景'}).click();
  if(atStart){
    const seek=view.getByRole('slider',{name:'课堂播放进度'});
    await seek.fill('6'); // Two 3 s WAVs precede this one.
    await waitFor(async()=> (await value('playback')).stop?.clipId==='late-narration','从时间条选中第二段的 0 秒');
  }else{
    await play.click();
    await waitFor(()=>audio.evaluate(node=>node.currentSrc.includes('/late.wav?') &&
      !node.paused && node.currentTime>1.0),'已正常播到同页第二段');
    await pause.click();
  }
  const stop=(await value('playback')).stop;
  const source=await audio.evaluate(node=>node.currentSrc);
  assert.equal(stop.clipId,'late-narration');
  if(atStart)assert.equal(stop.time,0);
  else assert.ok(stop.time>1 && stop.time<2.55);
  const saved=await waitFor(async()=>{
    const point=await read();
    return point?.clipId===stop.clipId && !point.completed &&
      (atStart?point.time===0:Math.abs(point.time-stop.time)<.18) && point;
  },'进编辑之前从课堂详情读到第二段停点');
  assert.equal(saved.sceneId,'scene-second');
  assert.equal(saved.turn,1);
  return {read,stop,source,saved};
}

async function finishWhilePlaybackIsExiting(c){
  const {loaded,editing}=c;
  await loaded.evaluate(body=>{
    const w=body.ownerDocument.defaultView;
    const old=body.querySelector('[data-playback-stage]');
    const observer=new w.MutationObserver(()=>{
      const done=body.querySelector('[data-mentory-edit-layer] [role="switch"][aria-label="完成编辑"]');
      if(!done)return;
      w.finishedWhileExiting=old.isConnected;
      observer.disconnect();
      done.click();
    });
    observer.observe(body,{childList:true,subtree:true});
  });
  await editing.click();
  await waitFor(()=>loaded.evaluate(body=>body.ownerDocument.defaultView.finishedWhileExiting!==undefined),'进入编辑后立即点完成');
  assert.equal(await loaded.evaluate(body=>body.ownerDocument.defaultView.finishedWhileExiting),true,
    '点击完成时原生播放层还在退场');
  await editing.waitFor();
}

async function holdWhiteboardPrefix(loaded){
  await loaded.evaluate(body=>{
    const w=body.ownerDocument.defaultView,root=body.querySelector('[data-playback-stage]');
    const key=Object.keys(root).find(name=>name.startsWith('__reactFiber$'));
    let prototype;
    for(let fiber=root[key];fiber && !prototype;fiber=fiber.return){
      for(let hook=fiber.memoizedState;hook;hook=hook.next){
        const engine=hook.memoizedState?.current;
        if(typeof engine?.jumpToAction==='function' && engine.actionEngine){
          prototype=Object.getPrototypeOf(engine.actionEngine);
          break;
        }
      }
    }
    if(!prototype)throw Error('找不到真实白板复建入口');
    const original=prototype.execute,gate=Promise.withResolvers();
    w.handoffPrefix={entered:false,released:false,release(){this.released=true;prototype.execute=original;gate.resolve();}};
    prototype.execute=async function(action,options){
      if(action.id==='handoff-board-open' && options?.silent){w.handoffPrefix.entered=true;await gate.promise;}
      return original.call(this,action,options);
    };
  });
  return {
    waiting:()=>waitFor(()=>loaded.evaluate(body=>body.ownerDocument.defaultView.handoffPrefix.entered),'已进入原生白板重建'),
    release:()=>loaded.evaluate(body=>body.ownerDocument.defaultView.handoffPrefix.release()),
  };
}

async function resumeSecondNarration(c,{finishEdit,archive,atStart=false,fast=false,pendingPrefix=false}){
  const {view,page,frame,editing,done,play,audio,field,loaded,openEditor,access}=c;
  const originalFrame=await frame.getAttribute('src');
  const {read,stop,source,saved}=await pauseOnSecond(c,atStart);
  const actual=await watchNarration(loaded);
  const prefix=pendingPrefix ? await holdWhiteboardPrefix(loaded) : undefined;
  await page.evaluate(()=>window.archiveEvents.length=0);
  if(fast)await finishWhilePlaybackIsExiting(c);
  else{
    await openEditor();
    await view.locator('[data-playback-stage]').waitFor({state:'detached'});
    if(pendingPrefix){await field.fill('这句改动尚未发布。');await field.press('Tab');}
    if(finishEdit){await done.click();await editing.waitFor();}
  }
  if(archive){
    await access(true);
    await waitFor(()=>loaded.evaluate(body=>body.ownerDocument.defaultView.hostArchiveNotices>0),'同帧收到实际归档权限');
  }
  assert.equal(await frame.getAttribute('src'),originalFrame,'不能靠刷新播放器接回原点');
  await waitFor(()=>audio.evaluate((node,{source,time})=>node.currentSrc===source && node.paused &&
    node.readyState>0 && !node.seeking && Math.abs(node.currentTime-time)<.15,{source,time:stop.time}),'暂停媒体仍停在第二段原位置');
  assert.deepEqual(await actual(),[],'切换时不能自行播放');
  if(prefix)await prefix.waiting();
  try{
    await play.click();
    if(prefix){
      await loaded.evaluate(body=>new Promise(resolve=>{
        const w=body.ownerDocument.defaultView;
        w.requestAnimationFrame(()=>w.requestAnimationFrame(resolve));
      }));
      assert.deepEqual(await actual(),[],'白板复建完成之前不能先播第一段');
    }
  }finally{if(prefix)await prefix.release();}
  await waitFor(async()=> (await actual()).some(event=>event.type==='playing'),'读取续播的首个真实 playing');
  const first=(await actual()).find(event=>event.type==='playing');
  const advanced=await waitFor(async()=>{
    const point=await read();
    return point && (point.completed || point.clipId!==stop.clipId || point.time>stop.time+.08) && point;
  },'读回续播实际写入的位置');
  assert.equal(first.source,source,'续播首个 playing 必须来自同页第二段');
  assert.ok(first.ready>0 && Math.abs(first.time-stop.time)<.2,'实际起播必须接近原秒数');
  assert.equal(advanced.clipId,stop.clipId,'服务端进度不得回退到前一段');
  assert.equal(advanced.completed,false,'须先观察到继续播放，再观察到完成');
  const completed=await waitFor(async()=>{
    const point=await read();
    return point?.completed && point;
  },'最后一段自然结束后由通常入口读回完成');
  assert.equal(completed.clipId,stop.clipId);
  assert.equal(completed.sceneId,saved.sceneId);
  assert.equal(completed.turn,saved.turn);
  assert.ok(Math.abs(completed.time-stop.duration)<.025);
  assert.ok((await actual()).some(event=>event.type==='ended' && event.source===source));
  const writes=await page.evaluate(()=>window.archiveEvents.filter(event=>event.type==='classroom-progress'));
  assert.ok(writes.every(point=>point.sceneId===saved.sceneId && point.clipId===stop.clipId &&
    point.time>=stop.time-.18),'交接及续播不提交前一段或更早的秒数');
  return {finishEdit,archive,fast,pendingPrefix,atStart,before:saved,first:{path:new URL(first.source).pathname,time:first.time},advanced,completed};
}

const cases={
  async 'resume-edited-narration-without-saving'(c){
    const {done,editing,field,play,pause,audio,loaded,openEditor,value}=c;
    await play.click();
    await waitFor(()=>audio.evaluate(node=>!node.paused && node.currentTime>.4),'开始播放原讲稿');
    await pause.click();
    const before=(await value('playback')).stop;
    const source=await audio.evaluate(node=>node.currentSrc);
    const actual=await watchNarration(loaded);
    await openEditor();
    await field.fill('这句改稿还没有发布。');
    await field.press('Tab');
    await done.click();
    await editing.waitFor();
    await play.click();
    const first=await waitFor(async()=> (await actual()).find(event=>event.type==='playing'),'从已发布的原音轨起播');
    assert.equal(first.source,source);
    assert.ok(Math.abs(first.time-before.time)<.2);
    await pause.click();
    await openEditor();
    assert.equal(await field.inputValue(),'这句改稿还没有发布。');
    return {before:before.time,resumed:first.time};
  },
  'resume-second-narration-in-edit':c=>resumeSecondNarration(c,{finishEdit:false,archive:true}),
  'resume-second-narration-after-edit':c=>resumeSecondNarration(c,{finishEdit:true,archive:true}),
  'resume-second-narration-without-archive':c=>resumeSecondNarration(c,{finishEdit:true,archive:false}),
  'resume-second-narration-at-zero':c=>resumeSecondNarration(c,{finishEdit:true,archive:false,atStart:true}),
  'resume-second-narration-fast-exit':c=>resumeSecondNarration(c,{finishEdit:true,archive:false,fast:true}),
  'resume-second-narration-pending-prefix':c=>resumeSecondNarration(c,{finishEdit:false,archive:true,pendingPrefix:true}),
  async 'resume-second-narration-after-revisit'(c){
    const {view,frame,done,editing,play,value,loaded,openEditor}=c;
    const iframe=await frame.getAttribute('src');
    const {source,read}=await pauseOnSecond(c,false);
    const actual=await watchNarration(loaded);
    await openEditor();
    await view.locator('[data-playback-stage]').waitFor({state:'detached'});
    await view.locator('[data-mentory-edit-layer]').getByTestId('scene-item').filter({hasText:'第一个场景'}).click();
    await done.click();
    await editing.waitFor();
    const rail=view.locator('[data-playback-stage]');
    await rail.getByTestId('scene-item').filter({hasText:'第二个场景'}).click();
    await waitFor(async()=> (await value('playback')).sceneId==='scene-second','侧栏重新打开原页');
    assert.equal((await value('playback')).stop,undefined,'重访没有保留的桥接秒点');
    assert.equal(await frame.getAttribute('src'),iframe);
    assert.deepEqual(await actual(),[]);
    await play.click();
    const first=await waitFor(async()=> (await actual()).find(e=>e.type==='playing'),'侧栏重访后的实际起播');
    assert.equal(first.source,source,'重访靠原生会话仍应记住第二段');
    assert.ok(first.time<.2,'另一趟访问从该段开头播');
    await waitFor(async()=> (await read())?.completed,'重访后自然完成');
    return {first:{path:new URL(first.source).pathname,time:first.time},completed:await read()};
  },
  async 'resume-second-narration-after-new-note'(c){
    const {view,frame,done,editing,field,play,loaded,openEditor,access}=c;
    const iframe=await frame.getAttribute('src');
    const {source,read}=await pauseOnSecond(c,false);
    const actual=await watchNarration(loaded);
    await openEditor();
    await view.locator('[data-playback-stage]').waitFor({state:'detached'});
    await field.fill('第一段临时改稿。');
    await field.press('Tab');
    await done.click();
    await editing.waitFor();
    const transcript=view.getByRole('region',{name:'课堂讲稿',exact:true});
    if(!await transcript.isVisible())await view.getByRole('button',{name:'展开会话区',exact:true}).click();
    assert.equal(await transcript.getByRole('button',{name:'第一段临时改稿。',exact:true}).count(),0);
    const note=transcript.getByRole('button',{name:'继续听第二个场景',exact:true});
    await note.click();
    await waitFor(()=>loaded.evaluate(body=>{
      const storage=body.ownerDocument.defaultView.sessionStorage;
      for(let i=0;i<storage.length;i++){
        const key=storage.key(i);
        if(key?.startsWith('openmaic:playback-action-resume:'))
          return JSON.parse(storage.getItem(key)).scenes['scene-second']?.actionId==='second-narration';
      }
    }),'原生会话确认较新的讲稿选择');
    await access(true);
    await waitFor(()=>loaded.evaluate(body=>body.ownerDocument.defaultView.hostArchiveNotices>0),'真实宿主送达归档');
    assert.equal(await frame.getAttribute('src'),iframe);
    assert.deepEqual(await actual(),[],'点击讲稿时保持暂停');
    await play.click();
    const first=await waitFor(async()=> (await actual()).find(e=>e.type==='playing'),'归档后依较新讲稿选择实际起播');
    assert.ok(new URL(first.source).pathname.endsWith('/second.wav') && first.time<.2,
      '应从新选中的第一段近零秒开始');
    const second=await waitFor(async()=> (await actual()).find(e=>e.type==='playing' && e.source===source),'自然进入第二段');
    assert.ok(second.time<.2,'自然到第二段时不能重新套用较早停点');
    const completed=await waitFor(async()=>{const point=await read();return point?.completed && point;},'自然完成后读回');
    assert.equal(completed.clipId,'late-narration');
    return {first:first.time,second:second.time,completed};
  },
  async 'continue-after-archive'(c){
    const {page,view,frame,field,play,pause,audio,done,openEditor,access,value,persisted}=c;
    const instance=await frame.getAttribute('src');
    await openEditor();
    await field.fill('只属于第一页的修改。');
    await field.press('Tab');
    await done.click();
    const rail=view.locator('[data-playback-stage]');
    assert.equal(await rail.getByText('只属于第一页的修改。',{exact:true}).count(),0);
    await rail.getByTestId('scene-item').filter({hasText:'第二个场景'}).click();
    await play.click();
    await waitFor(()=>audio.evaluate(node=>node.currentSrc.includes('/second.wav') && node.currentTime>.35),'第二场景从自己的媒体继续');
    await pause.click();
    const stop=(await value('playback')).stop.time;
    assert.ok(stop>.35 && stop<2.5);
    const old=await audio.elementHandle();
    await access(true);
    assert.equal(await frame.getAttribute('src'),instance);
    assert.equal(await old.evaluate(node=>node.isConnected),true,'未改动的课件保留已有的暂停媒体');
    await waitFor(()=>audio.evaluate((node,time)=>node.paused&&node.readyState>0&&Math.abs(node.currentTime-time)<.25,stop),'归档接回第二场景原有停点');
    await page.evaluate(()=>window.archiveEvents.length=0);
    await play.click();
    await waitFor(async()=>await old.evaluate(node=>node.ended) || await audio.evaluate(node=>node.ended),'实际第二段录音已播完');
    const {room}=persisted();
    const actual=await value('playback');
    await waitFor(()=>persisted().room.playback?.completed===true,'回看结束后用通常读路径查到完成');
    assert.ok((await value('timeline'))>=5.9);
    assert.equal(actual.sceneId,'scene-second');
    const events=await page.evaluate(()=>window.archiveEvents.filter(e=>e.type==='classroom-progress'||e.type==='classroom-ended'));
    assert.ok(events.some(e=>e.sceneId==='scene-second'&&e.time>stop));
    assert.ok(events.some(e=>e.type==='classroom-ended'));
    assert.equal(persisted().room.playback.sceneId,'scene-second');
    return {stop,final:persisted().room.playback,prior:room.playback,ended:events.some(e=>e.type==='classroom-ended')};
  },
  async 'archive-after-completion'(c){
    const {view,frame,field,done,play,value,openEditor,access,persisted}=c;
    const instance=await frame.getAttribute('src');
    await view.getByTestId('scene-item').filter({hasText:'第二个场景'}).click();
    await play.click();
    await waitFor(()=>persisted().room.playback?.completed===true,'先完成最后一页');
    const final=await value('timeline');
    const completed=persisted().room.playback;
    await openEditor();
    await field.fill('已播完的最后一页也可改讲稿。');
    await field.press('Tab');
    await done.click();
    await access(true);
    assert.equal(await frame.getAttribute('src'),instance);
    assert.equal((await value('playback')).completed,true);
    assert.ok(Math.abs(await value('timeline')-final)<.05,'完成态保留整段尾点，不退回该场景开头');
    assert.deepEqual(persisted().room.playback,completed);
    return {final,archiveTimeline:await value('timeline'),completed:true};
  },
  async 'retire-edit-on-archive'(c){
    const {page,view,frame,editing,done,play,pause,audio,value,access,persisted}=c;
    await play.click();
    await waitFor(()=>audio.evaluate(node=>node.currentTime>.35),'第一页起播');
    await pause.click();
    const from=await value('playback');
    const baseFrame=await frame.getAttribute('src');
    const gate=await delayEditCleanup(c);
    try{
      await editing.click();
      await gate.pending();
      await access(true);
      await view.getByTestId('scene-item').filter({hasText:'第二个场景'}).click();
      await waitFor(async()=> (await value('playback')).sceneId==='scene-second','归档期间翻到第二页');
      await page.evaluate(()=>window.archiveEvents.length=0);
      await play.click();
      await waitFor(()=>audio.evaluate(node=>node.currentSrc.includes('/second.wav')&&node.currentTime>.35),'释放旧清理前第二页实际在播');
      const later=(await value('playback')).stop.time;
      await gate.finish();
      assert.equal((await value('playback')).sceneId,'scene-second','过期的进入编辑不能退回第一页的停点');
      assert.equal(await editing.or(done).count(),0);
      assert.equal(await frame.getAttribute('src'),baseFrame);
      await waitFor(()=>persisted().room.playback?.completed===true,'第二页播放至结束并写入停点');
      assert.equal(persisted().room.playback.sceneId,'scene-second');
      assert.ok((await value('timeline'))>later+2);
      assert.ok(await page.evaluate(()=>window.archiveEvents.some(e=>e.type==='classroom-ended')));
      return {from,later,final:persisted().room.playback};
    }finally{await gate.release();}
  },
  'retire-edit-on-seek':c=>retireOnNewPlayback(c,'seek'),
  'retire-edit-on-revisit':c=>retireOnNewPlayback(c,'revisit'),
  'retire-edit-on-resume':c=>retireOnNewPlayback(c,'resume'),
  async 'retired-save-post'(c){
    const {base,course,page,frame,view,openEditor,endpoint,original,persisted,app}=c;
    await openEditor();
    const title=view.locator('[data-mentory-edit-layer]').getByTestId('scene-title').first();
    await title.dblclick();
    const rename=view.getByRole('textbox',{name:'重命名',exact:true});
    await rename.fill('保存已提交但原播放器随后退役');
    await rename.press('Enter');
    const newId=randomUUID(),scope={courseId:course.id,classroomId:newId,strict:true};
    const next=await nativeFixture(scope,manifest=>onlyScenes(manifest,'slide'));
    try{await seedVideo(app.store,course,await prepareClassroomArtifact(next.artifactFile,scope),{id:newId});}
    finally{await next.cleanup();}
    const sent=Promise.withResolvers(),release=Promise.withResolvers(),finished=Promise.withResolvers();
    const raw=base+endpoint+'/edit';
    await page.route(raw,async route=>{
      try{
        const response=await route.fetch();
        sent.resolve({status:response.status(),payload:await response.json()});
        await release.promise;
        // Navigation can abort the original browser fetch while the real
        // server write already succeeded. Do not synthesize a second response.
        await route.fulfill({response}).catch(()=>{});
      }catch(error){sent.reject(error);}
      finally{finished.resolve();}
    },{times:1});
    try{
      await view.getByRole('button',{name:'保存新版本',exact:true}).click();
      const receipt=await sent.promise;
      assert.equal(receipt.status,200,JSON.stringify(receipt.payload));
      const saved=receipt.payload.classroom;
      assert.equal(saved.version,original.version+1);
      assert.equal(persisted().classroom.artifactId,saved.artifactId);
      const from=await frame.getAttribute('src'), destination='#video/'+encodeURIComponent(course.id)+'/'+newId;
      await page.evaluate(hash=>{location.hash=hash;},destination);
      await waitFor(async()=> (await frame.getAttribute('data-artifact'))?.startsWith(videoEndpoint(course.id,newId)+'/classroom?'),
        '真实导航到下一课堂并等新播放器可用');
      const to=await frame.getAttribute('src');
      assert.notEqual(from,to);
      release.resolve();
      await finished.promise;
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      assert.equal(await frame.getAttribute('src'),to,'迟到的保存 POST 不改变另一堂课的播放器');
      assert.equal(new URL(page.url()).hash,destination);
      assert.equal(persisted().classroom.artifactId,saved.artifactId,'已提交的原课堂版本仍可读回');
      return {savedVersion:saved.version,nextClassroomUnchanged:true};
    }finally{release.resolve();await page.unroute(raw);}
  },
  async 'project-progress-save-retry'(c){
    const {base,endpoint,page,view,frame,openEditor,access,original,clips,persisted}=c;
    const save=view.getByRole('button',{name:'保存新版本',exact:true});

    const previous=await (await page.request.get(base+original.artifactUrl)).json();
    const project=previous.scenes[0].content.projectV2;
    const progressUrl=base+original.artifactUrl.replace('/classroom?','/stage/project-progress?');
    const milestoneId=project.milestones[0].id,microtaskId=project.milestones[0].microtasks[0].id;
    const timestamp=new Date().toISOString();
    const seeded={...project,uiPhase:'workspace',submissions:[{id:'student-work',microtaskId,milestoneId,
      createdAt:timestamp,kind:'text',content:'已交的观测记录'}],threads:project.threads.map(thread=>({...thread,
        messages:[{id:'first-greeting',roleType:'instructor',agentId:thread.agentId,microtaskId,milestoneId,
          ts:timestamp,content:'先记下输入和读数。'}],
      }))};
    const progress=await page.request.post(progressUrl,{data:{sceneId:'scene-pbl',baseRevision:0,operationId:randomUUID(),project:seeded}});
    assert.equal(progress.status(),200,await progress.text());
    await page.reload();
    await frame.waitFor();
    const sameFrame=await frame.getAttribute('src');
    await openEditor();
    const title=view.locator('[data-mentory-edit-layer]').getByTestId('scene-title').first();
    await title.dblclick();
    const sceneTitle=view.getByRole('textbox',{name:'重命名',exact:true});
    await sceneTitle.fill('保留这份项目的修改');
    await sceneTitle.press('Enter');
    await page.route(base+endpoint,route=>route.fulfill({status:503,json:{error:'仅在测试里断掉这次新版读回'}}),{times:1});
    const [first]=await Promise.all([page.waitForResponse(base+endpoint+'/edit'),save.click()]);
    assert.ok(first.ok(),await first.text());
    const committed=(await first.json()).classroom;
    const before=first.request().postDataJSON();
    assert.equal(committed.version,original.version+1);
    await view.getByRole('status').filter({hasText:'新版本已保存，但未能重新打开。'}).waitFor();
    await access(true);
    const projectButton=view.getByRole('button',{name:/^(项目首页|返回项目主页)$/}).first();
    const [written]=await Promise.all([page.waitForResponse(response=>new URL(response.url()).pathname===endpoint+'/stage/project-progress' &&
      response.request().method()==='POST' && response.request().postDataJSON()?.project?.uiPhase==='hero'),projectButton.click()]);
    assert.ok(written.ok(),await written.text());
    const stored=(await (await page.request.get(progressUrl)).json()).states['scene-pbl'];
    assert.equal(stored.project.uiPhase,'hero');
    assert.equal(stored.project.submissions[0].id,'student-work');
    await access(false);
    await openEditor();
    assert.equal(await title.textContent(),'保留这份项目的修改');
    assert.equal(await frame.getAttribute('src'),sameFrame);
    const [next]=await Promise.all([page.waitForResponse(base+endpoint+'/edit'),save.click()]);
    const after=next.request().postDataJSON();
    assert.equal(after.operationId,before.operationId,'只改学习进度时必须复用已提交保存号');
    assert.equal(next.request().postData(),first.request().postData(),'同号保存请求原字节重放');
    assert.ok(next.ok(),await next.text());
    assert.equal((await next.json()).classroom.artifactId,committed.artifactId);
    assert.equal(persisted().classroom.version,original.version+1);
    assert.deepEqual(before.nativeDraft.scenes[0].content,previous.scenes[0].content,
      '首个请求就只带发布设计，保留情境、初始线程和资料，不带已交作业');
    const firstPublished=await (await page.request.get(base+committed.artifactUrl)).json();
    assert.deepEqual(firstPublished.scenes[0].content,previous.scenes[0].content);
    assert.deepEqual(clips,[],'仅改标题不需要补录，也不会伪造这个导入课堂的原声来源');
    assert.ok((await (await page.request.get(progressUrl)).json()).states['scene-pbl'].project.submissions.length===1);
    await waitFor(async()=>await frame.getAttribute('src')!==sameFrame,'已重新打开第一次提交的版本');
    await openEditor();
    await title.dblclick();
    await sceneTitle.fill('新的作者修改');
    await sceneTitle.press('Enter');
    const [changed]=await Promise.all([page.waitForResponse(base+endpoint+'/edit'),save.click()]);
    assert.ok(changed.ok(),await changed.text());
    assert.notEqual(changed.request().postDataJSON().operationId,before.operationId);
    assert.equal((await changed.json()).classroom.version,committed.version+1);
    return {receipt:committed.artifactId,version:committed.version,learningRevision:stored.revision,exactRequest:true,newAuthorEdit:true};
  },
  async 'confirmed-composition'(c){
    const {frame,field,loaded,openEditor,access,persisted}=c;
    const initial=await frame.getAttribute('src');
    const hostArchives=()=>loaded.evaluate(body=>body.ownerDocument.defaultView.hostArchiveNotices);
    for(const [order,expected] of imeCases){
      await openEditor();
      await field.fill(order==='insert-middle'?'开头校对前结尾':initialText);
      const beforeArchive=await hostArchives();
      await field.evaluate((node,{order,composeText})=>{
        const w=node.ownerDocument.defaultView;
        const event=(name,data)=>node.dispatchEvent(new w.CompositionEvent(name,{data,bubbles:true}));
        const write=(value,data,composing,type)=>{
          Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype,'value').set.call(node,value);
          node.dispatchEvent(new w.InputEvent('input',{data,bubbles:true,isComposing:composing,inputType:type}));
        };
        if(order==='insert-middle')node.setSelectionRange(2,5);
        else node.select();
        event('compositionstart','');
        const between=text=>order==='insert-middle'?'开头'+text+'结尾':text;
        const provisional='未确认的拼音 du shu';
        write(between(provisional),provisional,true,'insertCompositionText');
        // The final update can still be marked composing, with no later input.
        if(order==='input-end' || order==='insert-middle')write(between(composeText),composeText,true,'insertCompositionText');
        if(order==='cancelled')event('compositionend','');
        else if(order!=='unfinished')event('compositionend',composeText);
        if(order==='end-input')write(composeText,composeText,false,'insertFromComposition');
        // Deliver a matching bridge notification synchronously so a timer
        // alone cannot fix the ordering. The following real POST updates the host.
        const src=new URL(w.location.href);
        w.dispatchEvent(new w.MessageEvent('message',{source:w.parent,origin:w.location.origin,data:{
          type:'classroom-access',artifact:src.searchParams.get('artifact'),instance:src.searchParams.get('instance'),editable:false,
        }}));
        if(order==='end-without-input')write(composeText,composeText,false,'insertFromComposition');
      },{order,composeText});
      await access(true);
      // Detaching the editor after the injected notification proves only that
      // the frame saw it. Wait for the actual host to adopt the archive before
      // restoring, or it can sample only the restored state and send no change.
      await waitFor(async()=>await hostArchives()>beforeArchive,'宿主已向当前播放器转达本次归档');
      assert.equal(await frame.getAttribute('src'),initial);
      assert.equal(persisted().classroom.version,1);
      await access(false);
      await openEditor();
      assert.equal(await field.inputValue(),expected,'归档时正确区分已确认与仍在组字：'+order);
      await c.done.click();
    }
    return {orders:[...imeCases.keys()],authorSave:false};
  },
  async 'archive-receipt-order'(c){
    const {base,course,app,page,editing,done,access}=c;
    const archive=base+'/api/courses/'+encodeURIComponent(course.id)+'/archive';
    const state=base+routeName;
    const postWaiting=Promise.withResolvers(),allowPost=Promise.withResolvers();
    const fromA=Promise.withResolvers(),fromB=Promise.withResolvers(),releaseB=Promise.withResolvers(),afterCommit=Promise.withResolvers();
    let reads=0;
    const interceptPost=async route=>{
      postWaiting.resolve();await allowPost.promise;await route.continue();
    };
    const interceptRead=async route=>{
      const n=++reads;
      if(n>2){afterCommit.resolve();await route.fulfill({status:503,json:{error:'测试断掉归档后的状态读取'}});return;}
      const snapshot=await route.fetch();
      const archived=(await snapshot.json()).courses.find(item=>item.id===course.id).archived;
      (n===1?fromA:fromB).resolve(archived);
      if(n===2)await releaseB.promise;
      await route.fulfill({response:snapshot});
    };
    await page.route(archive,interceptPost,{times:1});
    await page.route(state,interceptRead);
    try{
      if(!await page.locator('#manage-courses').isVisible())await page.locator('#menu-toggle').click();
      await page.locator('#manage-courses').click();
      const archiveButton=page.getByRole('button',{name:'归档'+course.name,exact:true});
      await archiveButton.click();
      await postWaiting.promise;
      const applied=page.waitForResponse(response=>response.url()===state && response.ok());
      app.emit({type:'state'});
      assert.equal(await fromA.promise,false);
      await (await applied).finished();
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      app.emit({type:'state'});
      assert.equal(await fromB.promise,false);
      const confirmed=page.waitForResponse(response=>response.url()===archive);
      allowPost.resolve();
      assert.ok((await confirmed).ok());
      await afterCommit.promise;
      const stale=page.waitForResponse(response=>response.url()===state && response.ok());
      releaseB.resolve();
      await (await stale).finished();
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      assert.equal(app.store.getCourse(course.id).archived,true);
      assert.equal(await editing.or(done).count(),0,'归档确认后旧 GET 不能开放编辑，即使所有补读失败');
      await page.locator('#toast').filter({hasText:'已归档，课堂和资料已保留。'}).waitFor();
      const blocked=await page.request.post(base+c.endpoint+'/edit',{data:{
        expectedVersion:c.original.version,expectedArtifactId:c.original.artifactId,operationId:randomUUID(),nativeDraft:{},
      }});
      assert.equal(blocked.status(),409,await blocked.text());
    }finally{
      allowPost.resolve();releaseB.resolve();await page.unroute(state,interceptRead);
    }
    await access(false);
    return {archiveConfirmed:true,lateUnarchivedIgnored:true,restoreEditable:true};
  },
  async 'archive-newer-read'(c){
    const {base,course,app,page,editing,done}=c;
    const archive=base+'/api/courses/'+encodeURIComponent(course.id)+'/archive';
    const state=base+routeName;
    const receipt=Promise.withResolvers(),releasePost=Promise.withResolvers();
    const earlyRead=Promise.withResolvers(),sampleEarly=Promise.withResolvers();
    let reads=0;
    const delayPost=async route=>{
      const result=await route.fetch();
      receipt.resolve(result.status());
      await releasePost.promise;
      await route.fulfill({response:result});
    };
    const orderReads=async route=>{
      const n=++reads;
      if(n===1){earlyRead.resolve();await sampleEarly.promise;}
      if(n>2){await route.fulfill({status:503,json:{error:'测试只放行前两次状态读取'}});return;}
      await route.continue();
    };
    await page.route(state,orderReads);
    await page.route(archive,delayPost,{times:1});
    try{
      app.emit({type:'state'});
      await earlyRead.promise;
      if(!await page.locator('#manage-courses').isVisible())await page.locator('#menu-toggle').click();
      await page.locator('#manage-courses').click();
      await page.getByRole('button',{name:'归档'+course.name,exact:true}).click();
      assert.equal(await receipt.promise,200);
      await editing.or(done).first().waitFor({state:'detached'});
      // This older request has not reached the server yet. It reads the actual
      // restoration and is newer than both the other state read and the POST.
      await app.store.setCourseArchived(course.id,false);
      sampleEarly.resolve();
      await editing.waitFor();
      const delayed=page.waitForResponse(response=>response.url()===archive && response.ok());
      releasePost.resolve();
      await (await delayed).finished();
      await page.locator('#toast').filter({hasText:'课程状态已在另一处更新。'}).waitFor();
      assert.equal(await editing.isVisible(),true,'已恢复的课不会被晚到的归档 POST 封回去');
    }finally{
      releasePost.resolve();sampleEarly.resolve();await page.unroute(state,orderReads);
    }
    return {olderRequestCarriedNewerRestore:true,lateArchiveReceiptIgnored:true};
  },
};

for(const engine of [engines.chromium,engines.firefox]){
  for(const [name,exercise] of Object.entries(cases)){
    if(requested.length && !requested.includes(name))continue;
    await run(engine,name,name==='project-progress-save-retry'?'pbl':'slide',exercise);
  }
}
