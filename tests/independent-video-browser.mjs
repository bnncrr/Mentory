import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import path from 'node:path';
import {createApp} from '../server/app.mjs';
import {prepareClassroomArtifact,saveClassroomArtifact} from '../server/classroom-artifact.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';
import {nativeFixture,stageDraft} from './fixtures/classroom-native.mjs';
import {seedVideo} from './fixtures/classroom-portable.mjs';
import {productClassroom} from './fixtures/classroom-product.mjs';
import {waitFor} from './fixtures/tutor-wire.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH??=path.resolve('.tools/browsers');
const {chromium,firefox}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const target=path.resolve(process.argv[2]??'test-results/independent-video-browser');
await mkdir(target,{recursive:true});
const plan={title:'用分组比较权重',goal:'解释加权平均怎样使用权重',outline:['两组读数','分组观察','比较结果','动手练习']};
const archiveLink=(courseId,videoId)=>'#video/'+encodeURIComponent(courseId)+'/'+encodeURIComponent(videoId);
const fixtureTools=['create_lesson','read_lesson','list_lesson_classrooms','propose_lesson_classroom'];
const discussionTopic='读数的变化能否复现？';

async function stageSemanticsFixture(scope){
  return nativeFixture(scope,manifest=>{
    const [slide,,widget]=manifest.scenes;
    widget.actions.push({id:'widget-change',type:'widget_setState',state:{value:4}},
      {id:'widget-later',type:'speech',text:'调整以后再核对。',agentId:'guest',audioId:'wav-later'});
    slide.actions.push({id:'last-discussion',type:'discussion',topic:discussionTopic,agentId:'peer'});
    manifest.scenes=[widget,slide].map((scene,order)=>({...scene,order}));
    manifest.outlines=manifest.outlines.filter(outline=>manifest.scenes.some(scene=>scene.outlineId===outline.id));
    delete manifest.audio['wav-quiz'];
    delete manifest.audio['wav-pbl'];
    manifest.audio['wav-later']={path:'audio/later.wav',mimeType:'audio/wav'};
  });
}

function checkNoLessonId(value) {
  if(!value || typeof value!=='object')return;
  assert.equal(Object.hasOwn(value,'lessonId'),false);
  for(const item of Object.values(value))checkNoLessonId(item);
}

// Emulate an intermediary that finishes a GET even after AbortController
// fires. Verify both cancellation and rejection of the late response.
async function tolerateLateRead(page,pattern){
  await page.addInitScript(source=>{
    const fetchOriginal=window.fetch;
    const match=new RegExp(source);
    window.fetch=(input,options)=>{
      if(options?.signal && match.test(String(input))){
        options.signal.addEventListener('abort',()=>window.cancelledRead=true,{once:true});
        return fetchOriginal(input,{...options,signal:undefined});
      }
      return fetchOriginal(input,options);
    };
  },pattern.source);
}

for(const engine of [chromium,firefox]){
  const output=await mkdtemp(path.join(target,engine.name()+'-'));
  const keyFile=path.join(output,'synthetic-key');
  await writeFile(keyFile,'mentory-video-fixture-only',{mode:0o600});
  const wire=[],queue=[];
  const provider=createServer(async(req,res)=>{
    if(!req.url.endsWith('/messages'))return res.end('{}');
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const request=JSON.parse(Buffer.concat(chunks).toString());
    if(!request.tools?.length)return respond(res,{text:'已阅读对话。'});
    wire.push(request.tools.map(tool=>tool.name));
    return respond(res,queue.shift()??{text:'已看过这个问题。'});
  });
  await new Promise((resolve,reject)=>provider.once('error',reject).listen(0,'127.0.0.1',resolve));
  let app,browser;
  try{
    app=await createApp({port:0,dataDir:path.join(output,'data'),host:'127.0.0.1',previousPort:0,keyFile,
      baseUrl:'http://127.0.0.1:'+provider.address().port,model:'deepseek-flash',classroomProvider:productClassroom});
    const base=await app.listen();
    const {course,teacher}=await app.store.createCourse({name:'样本统计',teacherName:'陈老师'});
    const cid=course.id;
    const old={id:randomUUID(),kind:'video',courseId:cid,courseDirectoryName:course.directoryName,
      teacherId:teacher.id,title:'早期读数',createdAt:'2026-01-01T00:00:00.000Z',
      status:'ready',versions:[],playback:null};
    const seeded=await productClassroom({courseId:cid,classroomId:old.id});
    try{
      const prepared=await prepareClassroomArtifact(seeded.artifactFile,{courseId:cid,classroomId:old.id,strict:true});
      const artifact=await saveClassroomArtifact(app.store.dataDir,old,prepared,old.id);
      await app.store.mutate(draft=>{draft.videoClassrooms.rooms[old.id]={...old,artifact:{...artifact,importedAt:'2026-01-02T00:00:00.000Z'}};});
    }finally{await seeded.cleanup();}
    browser=await engine.launch();
    const page=await browser.newPage({viewport:{width:1440,height:900}});
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
    const screenshot=name=>page.screenshot({path:path.join(output,name+'.png'),animations:'disabled'});
    async function read(route) {
      const response=await page.request.get(base+route);
      assert.ok(response.ok(),await response.text());
      return response.json();
    }
    await tolerateLateRead(page,/\/videos\/[^/]+$/);
    await page.goto(base+'/#chat/'+encodeURIComponent(teacher.id));
    const composer=page.getByLabel('给老师发消息');
    await composer.fill('一组数据的权重表示什么？');
    queue.push({text:'权重表示每组在结果中的相对影响。'});
    await composer.press('Enter');
    await page.getByText('权重表示每组在结果中的相对影响。',{exact:true}).waitFor();
    assert.equal(wire.some(names=>fixtureTools.some(name=>names.includes(name))),false);
    assert.equal((await read('/api/video-classrooms?courseId='+encodeURIComponent(cid))).classrooms.length,1);
    queue.push({tool:'propose_video_classroom',input:plan},{text:'可以按四个场景展开，请确认计划。'});
    await composer.fill('请用一个视频说明分组数据怎样计算加权平均。');
    await composer.press('Enter');
    const consent=page.getByRole('button',{name:'确认生成视频课堂',exact:true});
    await consent.waitFor();
    assert.equal(await page.locator('[data-control-region=video-job]').getByText(plan.title,{exact:true}).count(),1);
    assert.equal(wire.some(names=>names.includes('propose_video_classroom')),true);
    assert.equal(wire.some(names=>fixtureTools.some(name=>names.includes(name))),false);
    await screenshot('proposal');
    await consent.click();
    const playbackLink=page.getByRole('link',{name:'播放视频课堂',exact:true});
    await playbackLink.waitFor();
    const url=await playbackLink.getAttribute('href');
    const videoId=decodeURIComponent(url.split('/').at(-1));
    const endpoint='/api/courses/'+encodeURIComponent(cid)+'/videos/'+encodeURIComponent(videoId);
    const stage=async()=>{
      const iframe=page.locator('#video-classroom iframe[data-engine=openmaic-stage][data-ready=true]');
      await iframe.waitFor({timeout:10000});
      return iframe.contentFrame();
    };
    await page.goto(base+'/#course/'+encodeURIComponent(cid));
    const links=page.locator('.course-home .course-video-card');
    await links.first().waitFor();
    assert.deepEqual(await links.evaluateAll(nodes=>nodes.map(node=>node.getAttribute('href'))),[url,archiveLink(cid,old.id)]);
    assert.equal(await page.getByText('开始一节课',{exact:true}).count(),0);
    await screenshot('course');
    const chatReads=[];
    const teacherDetails=/\/api\/teachers\/[^/?]+\?[^#]*summary=1/;
    const unavailableChat=route=>{
      chatReads.push(route.request().url());
      return route.fulfill({status:503,json:{error:'此处仅模拟左侧对话无法打开。'}});
    };
    await page.route(teacherDetails,unavailableChat);
    await links.first().click();
    const videoDetail=await read(endpoint);
    assert.equal(videoDetail.classroom.classroomId,videoId,'成片本身可读取');
    const player=await stage();
    assert.deepEqual(chatReads,[],'从课程目录打开视频不应读取任何老师的私聊');
    await player.getByRole('button',{name:'播放',exact:true}).click();
    const audio=player.locator('#mentory-narration');
    await waitFor(()=>audio.evaluate(node=>!node.paused&&node.currentTime>.1),'开始播放');
    await player.getByRole('button',{name:'暂停',exact:true}).click();
    const pausedAt=await audio.evaluate(node=>node.currentTime);
    const stop=await waitFor(async()=>{
      const saved=(await read(endpoint)).room.playback;
      return saved?.time>0&&Math.abs(saved.time-pausedAt)<.05&&saved;
    },'视频停点已保存');
    await screenshot('playing');
    await page.reload();
    const reloaded=(await stage()).locator('#mentory-narration');
    await waitFor(()=>reloaded.evaluate((node,time)=>node.readyState>0 && node.paused && Math.abs(node.currentTime-time)<.25,stop.time),
      '私聊不可用时直接刷新仍能续播');
    assert.deepEqual(chatReads,[],'直接刷新成片不应读取记住的老师对话');
    const missingAddress=archiveLink(cid,randomUUID());
    await page.evaluate(hash=>location.hash=hash,missingAddress);
    await page.waitForURL(url=>url.hash===archiveLink(cid,videoId) || url.hash==='#course/'+encodeURIComponent(cid));
    await page.waitForURL(url=>url.hash==='#course/'+encodeURIComponent(cid));
    await page.locator('#video-classroom iframe').waitFor({state:'detached'});
    assert.deepEqual(chatReads,[]);
    await page.locator('.course-home .course-video-card').first().click();
    await stage();
    await page.unroute(teacherDetails,unavailableChat);
    await page.getByRole('button',{name:'返回老师',exact:true}).last().click();
    await page.waitForURL(url=>url.hash.startsWith('#chat/'));
    await page.getByRole('link',{name:'播放视频课堂',exact:true}).click();
    const restored=(await stage()).locator('#mentory-narration');
    await waitFor(()=>restored.evaluate((node,time)=>node.readyState>0&&node.paused&&Math.abs(node.currentTime-time)<.25,stop.time),
      '重新打开后恢复视频停点 '+stop.time);
    const {classroom}=await read(endpoint);
    const nativeDraft=stageDraft(await read(classroom.artifactUrl));
    nativeDraft.scenes.find(scene=>scene.id===stop.sceneId).title='第一场的修订标题';
    const edited=await page.request.post(base+endpoint+'/edit',{data:{expectedVersion:stop.version,expectedArtifactId:stop.artifactId,
      operationId:randomUUID(),nativeDraft}});
    assert.ok(edited.ok(),await edited.text());
    const newer=(await edited.json()).classroom;
    assert.equal(newer.version,stop.version+1);
    assert.notEqual(newer.artifactId,stop.artifactId);
    await page.reload();
    await stage();
    assert.equal(await page.locator('[data-video-version] option:checked').textContent(),'第 2 版');
    await page.locator('[data-video-version]').selectOption({label:'第 1 版'});
    const archivedIframe=page.locator('#video-classroom iframe[data-ready=true][data-artifact*="artifactId='+stop.artifactId+'"]');
    await archivedIframe.waitFor();
    const oldAudio=archivedIframe.contentFrame().locator('#mentory-narration');
    await waitFor(()=>oldAudio.evaluate((node,time)=>node.readyState>0&&node.paused&&Math.abs(node.currentTime-time)<.25,stop.time),
      '旧版本保持自己的视频停点');
    const versionState=await read(endpoint);
    assert.equal(versionState.classroom.artifactId,newer.artifactId);
    assert.equal(versionState.room.playback,null);
    await screenshot('older-version');

    const peer=await app.store.addCourseTeacher(cid,{name:'旁听笔记老师'});
    const {course:other}=await app.store.createCourse({name:'另一门课的观测'});
    const otherId=randomUUID(),otherScope={courseId:other.id,classroomId:otherId,strict:true};
    const otherSource=await nativeFixture(otherScope);
    try{await seedVideo(app.store,other,await prepareClassroomArtifact(otherSource.artifactFile,otherScope),{id:otherId});}
    finally{await otherSource.cleanup();}
    const otherAddress=archiveLink(other.id,otherId);
    const cold=await browser.newPage({viewport:{width:1440,height:900}});
    await tolerateLateRead(cold,/\/videos\/[^/]+$/);
    await cold.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
    const startedCold=Promise.withResolvers(),releaseCold=Promise.withResolvers();
    await cold.route(base+endpoint,async route=>{
      startedCold.resolve();
      await releaseCold.promise;
      await route.continue();
    });
    try{
      await cold.goto(base+'/'+url);
      await startedCold.promise;
      await cold.evaluate(hash=>location.hash=hash,otherAddress);
      const otherFrame=cold.locator('#video-classroom iframe[data-ready=true][data-artifact*="/videos/'+otherId+'/"]');
      await otherFrame.waitFor({timeout:10000});
      const reply=cold.waitForResponse(base+endpoint);
      releaseCold.resolve();
      assert.ok((await reply).ok());
      assert.equal(await cold.evaluate(()=>window.cancelledRead),true);
      await cold.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      assert.equal(await otherFrame.count(),1,'冷启动的第一份视频详情晚到，不能抢回新地址');
    }finally{releaseCold.resolve();await cold.close();}

    const coldChat=await browser.newPage({viewport:{width:1440,height:900}});
    await tolerateLateRead(coldChat,/\/teachers\/.*summary/);
    await coldChat.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
    const chatInFlight=Promise.withResolvers(),releaseColdChat=Promise.withResolvers();
    await coldChat.route(teacherDetails,async route=>{
      chatInFlight.resolve();
      await releaseColdChat.promise;
      await route.continue();
    });
    try{
      await coldChat.goto(base+'/');
      await chatInFlight.promise;
      await coldChat.evaluate(hash=>location.hash=hash,otherAddress);
      const frame=coldChat.locator('#video-classroom iframe[data-ready=true][data-artifact*="/videos/'+otherId+'/"]');
      await frame.waitFor({timeout:10000});
      const reply=coldChat.waitForResponse(response=>teacherDetails.test(response.url()));
      releaseColdChat.resolve();
      assert.ok((await reply).ok());
      assert.equal(await coldChat.evaluate(()=>window.cancelledRead),true);
      await coldChat.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      assert.equal(new URL(coldChat.url()).hash,otherAddress,'冷启动的私聊回执晚到，不能重置直链');
      assert.equal(await frame.count(),1);
      assert.equal(await coldChat.getByLabel('给老师发消息').isVisible(),false);
    }finally{releaseColdChat.resolve();await coldChat.close();}

    const {course:empty}=await app.store.createCourse({name:'尚无视频的课程'});
    const emptyPeer=await app.store.addCourseTeacher(empty.id,{name:'空列表前的第二位老师'});
    await page.goto(base+'/#chat/'+encodeURIComponent(emptyPeer.id));
    await composer.fill('还没发给这位老师');
    await page.locator('#open-course-video').click();
    await page.getByRole('button',{name:'去和课程老师聊一聊',exact:true}).click();
    await page.waitForURL(link=>link.hash==='#chat/'+encodeURIComponent(emptyPeer.id));
    assert.equal(await composer.inputValue(),'还没发给这位老师');

    await app.store.addMessage(peer.id,{id:'other-teacher-reply',role:'assistant',text:'这条是第二位老师的私聊。'});
    await page.goto(base+'/#chat/'+encodeURIComponent(peer.id));
    await page.getByText('这条是第二位老师的私聊。',{exact:true}).waitFor();
    const note='留在第二位老师这边的草稿';
    await composer.fill(note);
    const saveBoardUrl=base+'/api/boards/'+encodeURIComponent(peer.id);
    const releaseBoard=Promise.withResolvers();
    let boardSaved;
    await page.route(saveBoardUrl,async route=>{
      if(route.request().method()!=='POST')return route.continue();
      boardSaved=await route.fetch();

      await releaseBoard.promise;
      await route.fulfill({response:boardSaved});
    });
    const board=page.locator('#board-surface'),ink=board.locator('.ink-layer path');
    await page.locator('[data-tool=pen]').click();
    const rect=await board.boundingBox();
    assert.ok(rect);
    await page.mouse.move(rect.x+135,rect.y+115);
    await page.mouse.down();
    await page.mouse.move(rect.x+168,rect.y+132,{steps:4});
    await page.mouse.up();
    await ink.first().waitFor({state:'attached'});
    const stroke=await ink.first().getAttribute('d');
    await waitFor(()=>boardSaved,'第二位老师的板书请求已经落盘，等浏览器收到回执');
    await page.locator('#open-course-video').click();
    await page.locator('#course-video-library a[data-gallery-key="'+videoId+'"]').click();
    await stage();
    assert.equal(await page.locator('#workspace').getAttribute('data-layout'),'split-video');
    assert.equal(await composer.inputValue(),note);
    assert.ok(await page.getByText('这条是第二位老师的私聊。',{exact:true}).isVisible());
    const frame=page.locator('#video-classroom iframe');
    await frame.evaluate(node=>{node.dataset.testSameFrame='yes';});
    await page.getByRole('button',{name:'聚焦视频课堂',exact:true}).click();
    await page.locator('#workspace[data-layout=focus-video]').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#workspace[data-layout=split-video]').waitFor();
    assert.equal(await frame.getAttribute('data-test-same-frame'),'yes');
    await page.setViewportSize({width:390,height:844});
    await page.locator('#mobile-chat').click();
    await composer.waitFor({state:'visible'});
    assert.equal(await composer.inputValue(),note);
    await page.keyboard.press('Escape');
    await frame.waitFor();
    await page.setViewportSize({width:1440,height:900});
    await page.getByRole('button',{name:'返回本课视频课堂',exact:true}).click();
    const videoCard=page.locator('#course-video-library a[data-gallery-key="'+videoId+'"]');
    await videoCard.waitFor();
    await waitFor(()=>videoCard.evaluate(node=>document.activeElement===node),'返回列表后焦点回到原视频');
    await videoCard.click();
    await stage();
    await page.getByRole('button',{name:'返回老师',exact:true}).click();
    await page.waitForURL(url=>url.hash==='#chat/'+encodeURIComponent(peer.id));
    assert.equal(await ink.first().getAttribute('d'),stroke);
    assert.equal(await composer.inputValue(),note);

    const oldResponse=Promise.withResolvers(), releaseOld=Promise.withResolvers();
    const liveDetail=await read(endpoint);
    let reads=0;
    await page.route(base+endpoint,async route=>{
      if(++reads!==1)return route.continue();
      oldResponse.resolve();
      await releaseOld.promise;
      await route.fulfill({json:{...liveDetail,classroom:liveDetail.room.versions[0]}});
    });
    await page.locator('#open-course-video').click();
    await videoCard.click();
    await oldResponse.promise;
    await page.evaluate(hash=>location.hash=hash,otherAddress);
    const write=page.waitForResponse(saveBoardUrl);
    releaseBoard.resolve();
    assert.ok((await write).ok());
    await page.waitForURL(url=>url.hash===otherAddress);
    await stage();
    assert.equal(await composer.isVisible(),false,'进入另一门课的视频不带入原私聊');
    await page.goBack();
    await page.waitForURL(link=>link.hash===url);
    await frame.and(page.locator('[data-artifact*="artifactId='+newer.artifactId+'"]')).waitFor();
    const settled=page.waitForResponse(base+endpoint);
    releaseOld.resolve();
    assert.ok((await settled).ok());
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.equal(await frame.count(),1);
    assert.match(await frame.getAttribute('data-artifact'),new RegExp(newer.artifactId),'同地址的旧回应不能把新版换回旧版');
    assert.equal(app.store.getBoard(peer.id).pages.flatMap(page=>page.ink).length,1);
    assert.equal(app.store.getBoard(teacher.id).pages.flatMap(page=>page.ink).length,0);
    await page.goForward();
    await page.waitForURL(link=>link.hash===otherAddress);
    await frame.and(page.locator('[data-artifact*="/videos/'+otherId+'/"]')).waitFor();

    // Neither delayed surface change gets to win over a newer student action.
    const chatAddress='#chat/'+encodeURIComponent(peer.id);
    await page.goto(base+'/'+chatAddress);
    await page.getByText('这条是第二位老师的私聊。',{exact:true}).waitFor();
    await page.locator('#open-course-video').click();
    await videoCard.click();
    await stage();
    const delayedCourse=Promise.withResolvers(),showCourse=Promise.withResolvers();
    const otherEndpoint='/api/courses/'+encodeURIComponent(other.id)+'/videos/'+otherId;
    await page.route(base+otherEndpoint,async route=>{
      delayedCourse.resolve();await showCourse.promise;await route.continue();
    },{times:1});
    try{
      await page.evaluate(hash=>{
        document.querySelector('#open-reader').click();
        location.hash=hash;
      },otherAddress);
      await delayedCourse.promise;
      await page.waitForURL(link=>link.hash===otherAddress);
    }finally{showCourse.resolve();}
    await frame.and(page.locator('[data-artifact*="/videos/'+otherId+'/"]')).waitFor();

    await page.goto(base+'/'+chatAddress);
    await page.getByText('这条是第二位老师的私聊。',{exact:true}).waitFor();
    await page.locator('#open-course-video').click();
    await videoCard.click();
    await stage();
    await page.setViewportSize({width:390,height:844});
    await page.evaluate(()=>{
      document.querySelector('#video-controls [data-video-stage-action=return-teacher]').click();
      document.querySelector('#video-controls [data-video-stage-action=return-gallery]').click();
    });
    await videoCard.waitFor();
    assert.equal(new URL(page.url()).hash,'#course/'+encodeURIComponent(cid)+'/videos');
    assert.equal(await composer.evaluate(node=>node===document.activeElement),false);
    await page.setViewportSize({width:1440,height:900});

    await page.goto(base+'/#chat/'+encodeURIComponent(other.teacherId));
    await page.locator('#message-input:enabled').waitFor();
    await page.locator('#open-course-video').click();
    await page.locator('#course-video-library a[data-gallery-key="'+otherId+'"]').click();
    const beforeArchive=await stage();
    assert.ok(await composer.isVisible(),'归档时原先在同课分栏');
    await beforeArchive.getByRole('switch',{name:'编辑'}).waitFor();
    await beforeArchive.getByRole('button',{name:'播放',exact:true}).click();
    const archiveAudio=beforeArchive.locator('#mentory-narration');
    await waitFor(()=>archiveAudio.evaluate(node=>node.currentTime>.12),'归档操作前已开始播放');
    await beforeArchive.getByRole('button',{name:'暂停',exact:true}).click();
    const archiveStop=await archiveAudio.evaluate(node=>node.currentTime);
    const archiveFrame=await frame.getAttribute('src');
    await beforeArchive.getByRole('switch',{name:'编辑'}).click();
    await beforeArchive.getByTestId('edit-dock').waitFor();
    const archiveScript=beforeArchive.getByRole('region',{name:'讲解脚本'}).getByPlaceholder('输入这一句讲解…').first();
    if(await beforeArchive.getByTestId('edit-dock').getAttribute('data-collapsed')==='true')
      await beforeArchive.getByRole('button',{name:'展开底栏',exact:true}).click();
    await archiveScript.fill('只在编辑里能看到这句话。');
    const archiveUrl='/api/courses/'+encodeURIComponent(other.id)+'/archive';
    const held=Promise.withResolvers();
    const holdChat=async route=>{await held.promise;await route.continue();};
    const staleState=Promise.withResolvers(),releaseStaleState=Promise.withResolvers();
    const stateUrl=base+'/api/state?summary=1';
    const holdState=async route=>{
      try{
        const response=await route.fetch();
        const course=(await response.json()).courses.find(course=>course.id===other.id);
        staleState.resolve(course.archived===true);
        await releaseStaleState.promise;
        await route.fulfill({response});
      }catch(error){staleState.reject(error);}
    };
    await page.route(teacherDetails,holdChat);
    await page.route(stateUrl,holdState,{times:1});
    try{
      app.emit({type:'state'});
      assert.equal(await staleState.promise,false,'先从服务端取得归档前的真实课程状态');
      assert.ok((await page.request.post(base+archiveUrl,{data:{archived:true}})).ok());
      await beforeArchive.getByRole('switch',{name:/^(编辑|完成编辑)$/}).first().waitFor({state:'detached',timeout:10000});
      const archivedStage=await stage();
      assert.equal(await frame.getAttribute('src'),archiveFrame,'分栏归档不替换正在编辑的播放器');
      await waitFor(()=>archivedStage.locator('#mentory-narration').evaluate((node,time)=>
        node.readyState>0&&node.paused&&Math.abs(time-node.currentTime)<.25,archiveStop),'归档后保留原停点');
      await archivedStage.getByText('讲解 slide',{exact:true}).filter({visible:true}).first().waitFor();
      assert.equal(await archivedStage.getByText('只在编辑里能看到这句话。',{exact:true}).count(),0);
      const staleResponse=page.waitForResponse(stateUrl);
      releaseStaleState.resolve();
      assert.ok((await staleResponse).ok());
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      assert.equal(await composer.isDisabled(),true,'旧课程状态晚到不能撤销已经确定的归档');
      assert.equal(await archivedStage.getByRole('switch',{name:'编辑'}).count(),0);
    }finally{releaseStaleState.resolve();held.resolve();await page.unroute(teacherDetails,holdChat);}
    assert.ok((await page.request.post(base+archiveUrl,{data:{archived:false}})).ok());
    await (await stage()).getByRole('switch',{name:'编辑'}).waitFor();

    // An acknowledged save begins a detail read, but this player fails before it finishes.
    // No navigation occurs when the student reloads just the player.
    const displayed=await frame.getAttribute('data-artifact');
    const previousVideo=(await read(otherEndpoint)).classroom;
    const editedStage=await stage();
    await editedStage.getByRole('switch',{name:'编辑'}).click();
    assert.equal(await archiveScript.inputValue(),'只在编辑里能看到这句话。','分栏同版恢复未保存的讲稿');
    await archiveScript.fill('讲解 slide');
    const saveVersion=editedStage.getByRole('button',{name:'保存新版本',exact:true});
    await saveVersion.waitFor();
    await editedStage.locator('body').evaluate(body=>{
      const bridge=body.ownerDocument.defaultView.mentoryStage;
      const draft=bridge.draft;
      bridge.draft=()=>{
        const value=structuredClone(draft());
        value.scenes[0].title='已保存的新版场景';
        return value;
      };
    });
    const refresh=Promise.withResolvers(),releaseRefresh=Promise.withResolvers(),refreshFinished=Promise.withResolvers();
    let refreshRequest;
    const receiveRefresh=async route=>{
      refreshRequest=route.request();
      try{
        const response=await route.fetch();
        refresh.resolve((await response.json()).classroom);
        await releaseRefresh.promise;
        await route.fulfill({response});
      }catch(error){refresh.reject(error);}
      finally{refreshFinished.resolve();}
    };
    const settledRefresh=Promise.withResolvers();
    const settle=request=>{if(request===refreshRequest)settledRefresh.resolve();};
    page.on('requestfinished',settle);
    page.on('requestfailed',settle);
    await page.route(base+otherEndpoint,receiveRefresh,{times:1});
    try{
      const saved=page.waitForResponse(base+otherEndpoint+'/edit');
      await saveVersion.click();
      const response=await saved;
      assert.ok(response.ok(),await response.text());
      const committed=await refresh.promise;
      assert.equal(committed.version,previousVideo.version+1);
      assert.equal(app.store.videoClassrooms.detail(other.id,otherId).classroom.artifactId,committed.artifactId);
      const failingFrame=await frame.getAttribute('src');
      await editedStage.locator('body').evaluate(body=>body.ownerDocument.defaultView.mentoryStage.post('classroom-player-failed'));
      await page.getByRole('button',{name:'重新加载',exact:true}).click();
      await stage();
      const replacement=await frame.getAttribute('src');
      assert.notEqual(replacement,failingFrame);
      assert.equal(await frame.getAttribute('data-artifact'),displayed);
      releaseRefresh.resolve();
      await settledRefresh.promise;
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      assert.equal(await frame.getAttribute('src'),replacement,'已退役的播放器不能让迟到的保存详情换掉当前画面');
    }finally{
      releaseRefresh.resolve();
      if(refreshRequest)await refreshFinished.promise;
      await page.unroute(base+otherEndpoint,receiveRefresh);
      page.off('requestfinished',settle);
      page.off('requestfailed',settle);
    }

    await page.evaluate(hash=>location.hash=hash,archiveLink(other.id,videoId));
    await page.waitForURL(link=>link.hash==='#course/'+encodeURIComponent(other.id));
    await frame.waitFor({state:'detached'});

    const state=JSON.parse(await readFile(path.join(app.store.dataDir,'state.json'),'utf8'));
    checkNoLessonId(state);
    assert.equal(Object.hasOwn(await read('/api/state'),'lessonStage'),false);
    assert.equal((await page.request.get(base+'/api/courses/'+encodeURIComponent(cid)+'/lessons')).status(),404);
    await page.goto(base+'/#lesson/'+encodeURIComponent(cid)+'/retired');
    await page.getByText('这个地址无法打开，已返回课程空间。',{exact:true}).waitFor();
    await page.waitForURL(url=>url.hash==='#course/'+encodeURIComponent(cid));
    const semanticId=randomUUID();
    const semanticRoom={...old,id:semanticId,title:'原生动作的课堂收尾'};
    const semanticSource=await stageSemanticsFixture({courseId:cid,classroomId:semanticId});
    let semanticArtifact;
    try{
      const prepared=await prepareClassroomArtifact(semanticSource.artifactFile,{courseId:cid,classroomId:semanticId,strict:true});
      semanticArtifact=await saveClassroomArtifact(app.store.dataDir,semanticRoom,prepared,semanticId);
      await app.store.mutate(draft=>{draft.videoClassrooms.rooms[semanticId]={...semanticRoom,artifact:semanticArtifact};});
    }finally{await semanticSource.cleanup();}
    const semanticEndpoint='/api/courses/'+encodeURIComponent(cid)+'/videos/'+semanticId;
    const save=await page.request.post(base+semanticEndpoint+'/playback',{data:{roomId:semanticId,artifactId:semanticArtifact.artifactId,
      version:semanticArtifact.version,page:0,turn:1,sceneId:'scene-interactive',clipId:'widget-later',time:1.1,completed:false}});
    assert.ok(save.ok(),await save.text());
    await page.goto(base+'/'+archiveLink(cid,semanticId));
    const native=await stage();
    const nativeAudio=native.locator('#mentory-narration');
    await native.locator('.mentory-startup-audio').waitFor({state:'hidden'});
    assert.equal(await nativeAudio.count(),0,'不把不可重建教具后的录音伪装成已经恢复');
    await native.getByRole('button',{name:'播放',exact:true}).click();
    await waitFor(async()=>await nativeAudio.count() && nativeAudio.evaluate(node=>
      node.currentSrc.includes('/audio/interactive.wav') && !node.paused && node.currentTime>.2),'不可跳过的场景从真实开场播放');
    await native.getByTestId('scene-item').last().click();
    const play=native.getByRole('button',{name:'播放',exact:true});
    await play.click();
    const skip=native.getByRole('button',{name:'跳过',exact:true});
    const pause=native.getByRole('button',{name:'暂停',exact:true});
    await waitFor(async()=>await nativeAudio.count() && nativeAudio.evaluate(node=>node.ended),
      '末段真实音频已结束');
    assert.equal(await skip.isVisible(),false,'正在等待讨论出现');
    await native.getByRole('button',{name:'下一场景',exact:true}).click();
    await native.getByTestId('course-end').waitFor();
    assert.equal((await read(semanticEndpoint)).room.playback.completed,false,'主动打开结束卡不等于播完');
    await native.getByTestId('course-end-close').click();
    assert.equal(await pause.isVisible(),false,'主动打开结束卡暂停讲解');
    await play.click();
    await skip.waitFor({state:'visible'});
    assert.equal((await read(semanticEndpoint)).room.playback.completed,false,'音频结束后仍有原生讨论待处理');
    assert.equal(await page.locator('#video-ended').isVisible(),false);
    await skip.click();
    await waitFor(async()=>(await read(semanticEndpoint)).room.playback?.completed,'原生讨论跳过后才写完整课堂结束');
    await page.locator('#video-ended').waitFor({state:'visible'});
    const quizId=randomUUID(), quizRoom={...old,id:quizId,title:'原生末页测验'};
    const quizSource=await nativeFixture({courseId:cid,classroomId:quizId},manifest=>{
      manifest.scenes=manifest.scenes.filter(scene=>scene.type==='quiz').map(scene=>({...scene,order:0}));
      manifest.outlines=manifest.outlines.filter(outline=>outline.type==='quiz');
      manifest.audio={'wav-quiz':manifest.audio['wav-quiz']};
    });
    try{
      const prepared=await prepareClassroomArtifact(quizSource.artifactFile,{courseId:cid,classroomId:quizId,strict:true});
      const artifact=await saveClassroomArtifact(app.store.dataDir,quizRoom,prepared,quizId);
      await app.store.mutate(draft=>{draft.videoClassrooms.rooms[quizId]={...quizRoom,artifact};});
    }finally{await quizSource.cleanup();}
    const quizEndpoint='/api/courses/'+encodeURIComponent(cid)+'/videos/'+quizId;
    await page.goto(base+'/'+archiveLink(cid,quizId));
    const quiz=await stage();
    await quiz.getByRole('button',{name:'开始答题',exact:true}).click();
    for(const answer of ['六','四','八'])await quiz.getByRole('button').filter({has:quiz.getByText(answer,{exact:true})}).click();
    await quiz.getByRole('button',{name:'提交答案',exact:true}).click();
    await quiz.getByTestId('course-end-result').waitFor();
    assert.notEqual((await read(quizEndpoint)).room.playback?.completed,true,'测验先交卷，仍要实际播完');
    await quiz.getByTestId('course-end-close').click();
    await quiz.getByRole('button',{name:'播放',exact:true}).click();
    await waitFor(async()=>(await read(quizEndpoint)).room.playback?.completed,'录音后结束也能核对已交卷并保存完成');
    assert.deepEqual(errors,[]);
    const evidence={browser:engine.name(),version:browser.version(),base,courseId:cid,videoId,playback:stop,
      versions:[stop.artifactId,newer.artifactId],errors};
    await writeFile(path.join(output,'evidence.json'),JSON.stringify(evidence,null,2)+'\n');
    console.log(JSON.stringify({...evidence,output}));
  }finally{
    await browser?.close();
    await app?.close();
    provider.closeAllConnections();
    await new Promise(resolve=>provider.close(resolve));
  }
}
