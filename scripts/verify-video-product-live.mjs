#!/usr/bin/env node
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseLiveArgs,paidSession,waitLive} from './live-acceptance.mjs';

const repository=fileURLToPath(new URL('../',import.meta.url));
const args=parseLiveArgs(process.argv.slice(2),{flags:['run','resume'],values:['key-file','max-cny','max-seconds','out','root','browsers','first-browser']});
const require=createRequire(import.meta.url);
const realFetch=globalThis.fetch;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const videoList=courseId=>'/api/courses/'+encodeURIComponent(courseId)+'/videos';
const videoAddress=(courseId,videoId)=>'#video/'+[courseId,videoId].map(encodeURIComponent).join('/');
const isTerminalRun=status=>['complete','error','cancelled','interrupted'].includes(status);
let app,session,output,base,phase='preflight';
const browsers=[];
const report={ok:false,browsers:[]};

function assertNoLessonId(value){
  if(!value || typeof value!=='object')return;
  assert.equal(Object.hasOwn(value,'lessonId'),false);
  for(const item of Object.values(value))assertNoLessonId(item);
}

async function read(address){
  const response=await fetch(new URL(address,base));
  assert.ok(response.ok,'读取验收状态失败 '+response.status);
  return response.json();
}

async function openPage(browser,engine,address='/'){
  const context=await browser.newContext({viewport:{width:1440,height:900}});
  await context.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',error=>errors.push(error.name));
  page.setDefaultTimeout(Math.min(30000,session.remaining()));
  await page.goto(new URL(address,base).href);
  return {page,context,engine,errors};
}

async function waitRun(page,text){
  const composer=page.getByLabel('给老师发消息');
  await composer.fill(text);
  const posted=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/messages'&&response.request().method()==='POST');
  await composer.press('Enter');
  const sent=await posted;
  assert.ok(sent.ok());
  const {runId}=await sent.json();
  assert.ok(runId);
  return waitLive(session,async()=>{
    const run=await read('/api/runs/'+runId);
    return isTerminalRun(run.status)&&run;
  },'老师完成本轮私聊');
}

async function seedOlderArtifact(root,course,teacher){
  const module=await import(pathToFileURL(path.join(root,'server/classroom-artifact.mjs')).href);
  const fixture=path.join(repository,'tests/fixtures/classroom-player');
  const manifest=JSON.parse(await fs.readFile(path.join(fixture,'classroom.json'),'utf8'));
  const id=randomUUID();
  const old={id,kind:'video',courseId:course.id,courseDirectoryName:app.store.getCourse(course.id).directoryName,teacherId:teacher.id,title:'先前的加权平均视频',
    createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z',status:'ready',versions:[],playback:null};
  const prepared=await module.prepareClassroomManifest({...manifest,title:old.title,courseId:course.id,classroomId:id,
    stage:{...manifest.stage,id,name:old.title},scenes:manifest.scenes.map(scene=>({...scene,stageId:id}))},
    {courseId:course.id,classroomId:id,strict:true},asset=>fs.readFile(path.join(fixture,asset.path)));
  await app.store.mutate(async draft=>{
    const artifact=await module.saveClassroomArtifact(app.store.dataDir,old,prepared);
    draft.videoClassrooms.rooms[id]={...old,artifact:{...artifact,importedAt:'2026-01-02T00:00:00.000Z'}};
  });
  return id;
}

async function collectArtifact(detail,courseId,videoId){
  const metadata=detail.classroom;
  assert.ok(metadata?.artifactUrl);
  const manifest=await read(metadata.artifactUrl);
  assert.equal(manifest.courseId,courseId);
  assert.equal(manifest.classroomId,videoId);
  assertNoLessonId(manifest);
  assert.equal(manifest.formatVersion,4);
  assert.ok(manifest.scenes.length>0);
  const manifestPath=path.join(app.store.getCourse(courseId).workDir,'classroom',videoId,metadata.artifactId,'classroom.json');
  assert.equal(hash(await fs.readFile(manifestPath)),metadata.artifactId);
  const audio=[];
  for(const asset of Object.values(manifest.audio)){
    const url=new URL(metadata.artifactUrl,base);
    const name=path.basename(asset.path);
    url.pathname+='/audio/'+encodeURIComponent(name);
    const response=await fetch(url);
    assert.equal(response.status,200);
    assert.equal(response.headers.get('content-type'),'audio/wav');
    const bytes=Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.length>44);
    assert.equal(bytes.toString('ascii',0,4),'RIFF');
    assert.equal(bytes.toString('ascii',8,12),'WAVE');
    audio.push({name,bytes:bytes.length,sha256:hash(bytes)});
  }
  assert.ok(audio.length);
  if(metadata.coverUrl){
    const cover=await fetch(new URL(metadata.coverUrl,base));
    assert.equal(cover.status,200);
    assert.equal(cover.headers.get('content-type'),'image/png');
    assert.match(cover.headers.get('cache-control'),/immutable/);
    assert.ok(Buffer.from(await cover.arrayBuffer()).subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')));
  }
  return {manifestPath,artifactId:metadata.artifactId,version:metadata.version,formatVersion:manifest.formatVersion,
    sceneCount:manifest.scenes.length,audio};
}

async function stageAt(page){
  const frame=page.locator('#video-classroom iframe[data-engine=openmaic-stage][data-ready=true]');
  await frame.waitFor({state:'visible'});
  const stage=frame.contentFrame();
  await stage.locator('.mentory-startup-audio').waitFor({state:'hidden'});
  return stage;
}

function waitPlayback(check,label){
  const deadline=Date.now()+30000;
  return waitLive(session,()=>{
    if(Date.now()>deadline)throw Object.assign(Error(label),{code:'VIDEO_PLAYBACK_TIMEOUT'});
    return check();
  },label);
}

async function verifyPlayback(entry,courseId,videoId,olderId,endpoint){
  const {page,engine}=entry;
  await page.goto(base+'/#course/'+encodeURIComponent(courseId));
  const address=videoAddress(courseId,videoId), older=videoAddress(courseId,olderId);
  const cards=page.locator('.course-home .course-video-card');
  await cards.first().waitFor();
  const links=await cards.evaluateAll(nodes=>nodes.map(node=>node.getAttribute('href')??node.querySelector('a')?.getAttribute('href')));
  assert.deepEqual(links,[address,older]);
  assert.equal(await page.getByText('开始一节课',{exact:true}).count(),0);
  assert.equal(await (await fetch(base+'/api/courses/'+encodeURIComponent(courseId)+'/lessons')).status,404);
  await page.screenshot({path:path.join(output,engine+'-list.png')});
  await cards.first().click();
  await page.waitForURL(url=>url.hash===address);
  const stage=await stageAt(page);
  const audio=stage.locator('#mentory-narration');
  await stage.getByRole('button',{name:'播放',exact:true}).click();
  const clock=()=>audio.evaluate(node=>({time:node.currentTime,paused:node.paused,ready:node.readyState,src:node.currentSrc}));
  await waitPlayback(async()=>await audio.count() && await clock().then(state=>state.ready>=2&&!state.paused&&state.time>.2),'播放实际 WAV');
  await stage.getByRole('button',{name:'暂停',exact:true}).click();
  const paused=await clock();
  assert.ok(paused.paused && paused.time>0 && paused.src.includes('.wav'));
  const saved=await waitPlayback(async()=>{
    const {room}=await read(endpoint);
    return room.playback?.time>0&&Math.abs(room.playback.time-paused.time)<.17&&room.playback;
  },'保存真实播放停点');
  await page.screenshot({path:path.join(output,engine+'-playing.png')});
  await page.reload();
  const restoredAudio=(await stageAt(page)).locator('#mentory-narration');
  const restored=await waitPlayback(async()=>{
    if(!await restoredAudio.count())return false;
    const state=await restoredAudio.evaluate(node=>({time:node.currentTime,src:node.currentSrc,ready:node.readyState,paused:node.paused,seeking:node.seeking}));
    return state.ready>0&&state.paused&&!state.seeking&&Math.abs(state.time-saved.time)<.12&&state;
  },'刷新恢复原 WAV 和停点');
  assert.equal(restored.src,paused.src);
  assert.deepEqual(entry.errors,[]);
  await page.screenshot({path:path.join(output,engine+'-restored.png')});
  await page.goto(base+'/#lesson/'+encodeURIComponent(courseId)+'/retired');
  await page.getByText('这个地址无法打开，已返回课程空间。',{exact:true}).waitFor();
  await page.waitForURL(url=>url.hash==='#course/'+encodeURIComponent(courseId));
  return {engine,order:links,saved,restoredSeconds:restored.time,retiredLink:true};
}

async function verifyTokenColor(page,teacherId){
  const report=await read('/api/settings/model-usage');
  assert.ok(report.buckets.some(bucket=>bucket.contact===teacherId&&bucket.recorded>0&&bucket.input+bucket.output>0));
  await page.goto(base+'/#chat/advisor');
  const cell=page.locator('.heat-cell:is([data-usage-status=recorded],[data-usage-status=partial])[data-level]');
  await cell.last().waitFor();
  const level=+(await cell.last().getAttribute('data-level'));
  assert.ok(level>0);
  await cell.last().click();
  assert.match(await page.locator('footer .heat-detail').innerText(),/轮学习/);
  await page.screenshot({path:path.join(output,'tokens.png')});
  return {level};
}

try{
  if(!args.run)console.log(JSON.stringify({ok:true,preflightOnly:true,livePassed:false}));
  else{
    assert.ok(args.out,'请给出新建的 --out 验收目录。');
    session=await paidSession(args,{fetchImpl:realFetch});
    const target=path.resolve(args.out);
    const root=path.resolve(args.root??repository);
    if(args.resume){
      const prior=JSON.parse(await fs.readFile(path.join(target,'summary.json'),'utf8'));
      const first=prior.priorAttempt??prior;
      assert.equal(first.root,root);
      assert.equal(first.failure?.phase,'plain-tutoring');
      assert.equal(prior.generation,undefined);
      report.priorAttempt=first;
    }else await fs.mkdir(target,{mode:0o700});
    output=target;
    phase='startup';
    const {createApp}=await import(pathToFileURL(path.join(root,'server/app.mjs')).href);
    const dataDir=path.join(output,'data');
    delete process.env.MENTORY_API_KEY;
    delete process.env.MINDALONG_API_KEY;
    process.env.MENTORY_OPENMAIC_URL='';
    globalThis.fetch=session.fetch;
    async function start() {
      app=await createApp({root,dataDir,port:0,host:'127.0.0.1',keyFile:args['key-file'],baseUrl:'https://api.deepseek.com',model:'deepseek-flash',
        mock:false,classroomProvider:'local',classroomConcurrency:1,classroomFetch:session.fetch,openMaic:undefined,activationToken:undefined,previousPort:0,timeoutMs:session.remaining(),classroomTimeoutMs:session.remaining()});
      base=await app.listen();
      session.allowLocal(base);
      assert.notEqual(new URL(base).port,'3211');
      assert.equal((await read('/api/health')).ok,true);
    }
    await start();
    report.base=base;
    report.root=root;
    assert.equal((await read('/api/settings/agent-access')).mode,'danger-full-access');
    process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve(args.browsers??path.join(repository,'.tools/browsers'));
    const {chromium,firefox}=require(path.join(root,'.tools/node_modules/playwright'));
    async function launch(engine){
      const browser=engine==='firefox' ? await firefox.launch() : await chromium.launch();
      browsers.push(browser);
      return browser;
    }
    const lead=args['first-browser']??'chromium';
    assert.ok(['chromium','firefox'].includes(lead));
    const following=lead==='firefox'?'chromium':'firefox';
    report.firstBrowser=lead;
    const firstBrowser=await launch(lead);
    const first=await openPage(firstBrowser,lead);
    const {page}=first;
    phase='course';
    if(!args.resume){
      await page.locator('#add-course').click();
      await page.getByRole('button',{name:'手动创建课程',exact:true}).click();
      await page.getByLabel('课程名称').fill('加权平均视频验收');
      await page.getByRole('button',{name:'创建课程与私教'}).click();
      await page.locator('.classroom-course').getByText('加权平均视频验收',{exact:true}).waitFor();
    }
    const state=await read('/api/state');
    const course=state.courses.find(course=>course.name==='加权平均视频验收');
    const teacher=state.teachers.find(teacher=>teacher.id===course.teacherId);
    await page.goto(base+'/#course/'+encodeURIComponent(course.id));
    await page.locator('[data-course-teacher="'+teacher.id+'"]').click();
    await page.waitForURL(url=>url.hash==='#chat/'+encodeURIComponent(teacher.id));
    phase='plain-tutoring';
    const answered=args.resume ? Object.values(app.store.getSnapshot().runs).find(run=>run.teacherId===teacher.id) :
      await waitRun(page,'一组有 10 人平均分 80，另一组有 30 人平均分 90。请在聊天中指出我直接取 85 的错误，并写出正确的式子；本题先用文字辅导。');
    assert.equal(answered.status,'complete');
    assert.ok(answered.assistantMessageId);
    assertNoLessonId(answered);
    assert.deepEqual(await read('/api/video-classrooms?'+new URLSearchParams({courseId:course.id})),{classrooms:[]});
    report.tutoringRun=answered.id;
    console.log('普通私聊答题完成，未创建视频或课时。');
    const olderId=await seedOlderArtifact(root,course,teacher);
    phase='proposal';
    const proposed=await waitRun(page,'我想做一段四页的幻灯片视频课堂，解释为什么两班的平均分不能直接平均。保留刚才的加权例子，再用人数相等的情况作对照。请先给我一份视频建议，等我确认后再生成。');
    assert.equal(proposed.status,'complete');
    assert.ok(proposed.evidence?.some(event=>event.type==='tool'&&event.name==='propose_video_classroom'&&event.status==='completed'));
    assert.ok(!proposed.evidence?.some(event=>event.type==='tool'&&/lesson/.test(event.name)));
    const confirmation=page.getByRole('button',{name:'确认生成视频课堂',exact:true});
    await confirmation.waitFor();
    await page.screenshot({path:path.join(output,lead+'-proposal.png')});
    const toolBinding=proposed.evidence.find(event=>event.type==='tool'&&event.name==='propose_video_classroom');
    const confirmationRequest=page.waitForRequest(request=>request.method()==='POST' &&
      new URL(request.url()).pathname.includes('/videos/')&&new URL(request.url()).pathname.includes('/jobs/'));
    await confirmation.click();
    const responseRequest=await confirmationRequest;
    const pathname=new URL(responseRequest.url()).pathname;
    const identifiers=pathname.match(/^\/api\/courses\/([^/]+)\/videos\/([^/]+)\/jobs\/([^/]+)$/);
    assert.ok(identifiers);
    const [,encodedCourse,encodedVideo,encodedJob]=identifiers;
    assert.equal(decodeURIComponent(encodedCourse),course.id);
    const videoId=decodeURIComponent(encodedVideo),jobId=decodeURIComponent(encodedJob);
    assert.equal(responseRequest.postDataJSON().action,'confirm');
    const endpoint=videoList(course.id)+'/'+encodedVideo;
    report.generation={runId:proposed.id,jobId,videoId,courseId:course.id,teacherId:teacher.id,tool:toolBinding.name};
    console.log(JSON.stringify({phase:'confirmed',jobId,videoId}));
    phase='generation';
    const detail=await waitLive(session,async()=>{
      const value=await read(endpoint);
      const job=value.jobs.find(job=>job.id===jobId);
      if(['failed','cancelled','interrupted'].includes(job?.status))
        throw Object.assign(Error('视频生成结束'),{code:job.failureCode,jobStatus:job.status});
      return job?.status==='published'&&value;
    },'原生生成任务发布');
    assert.equal(detail.teacherId,teacher.id);
    assert.equal(detail.room.status,'ready');
    assert.equal(detail.room.id,videoId);
    const job=detail.jobs.find(job=>job.id===jobId);
    assert.equal(job.artifactId,detail.classroom.artifactId);
    assert.equal(job.artifactVersion,detail.classroom.version);
    assert.equal(detail.room.firstPublishedAt,job.finishedAt);
    report.generation.firstPublishedAt=detail.room.firstPublishedAt;
    assertNoLessonId(detail);
    report.artifact=await collectArtifact(detail,course.id,videoId);
    phase='playback-'+lead;
    report.browsers.push({version:firstBrowser.version(),...(await verifyPlayback(first,course.id,videoId,olderId,endpoint))});
    phase='playback-'+following;
    const secondBrowser=await launch(following);
    const second=await openPage(secondBrowser,following);
    report.browsers.push({version:secondBrowser.version(),...(await verifyPlayback(second,course.id,videoId,olderId,endpoint))});
    phase='token-and-legacy-check';
    report.tokenColor=await verifyTokenColor(page,teacher.id);
    const persisted=JSON.parse(await fs.readFile(path.join(dataDir,'state.json'),'utf8'));
    assert.equal(Object.hasOwn(persisted,'lessonStage'),false);
    assertNoLessonId(persisted);
    phase='restart-playback';
    const requestCount=session.report().calls.length;
    await first.context.close();
    await second.context.close();
    const expectedStop=(await read(endpoint)).room.playback;
    assert.ok(expectedStop?.time>0);
    await app.close();
    await start();
    const restoredRoom=(await read(endpoint)).room;
    assert.deepEqual(restoredRoom.playback,expectedStop);
    assert.equal(restoredRoom.firstPublishedAt,report.generation.firstPublishedAt);
    report.restart={base,playback:expectedStop,browsers:[]};
    for(const [engine,browser] of [[lead,firstBrowser],[following,secondBrowser]]){
      const reopened=await openPage(browser,engine,'/'+videoAddress(course.id,videoId));
      const audio=(await stageAt(reopened.page)).locator('#mentory-narration');
      const restored=await waitPlayback(async()=>await audio.count()&&await audio.evaluate((node,time)=>{
        const {currentTime,paused,readyState,seeking,currentSrc}=node;
        return readyState>0&&paused&&!seeking&&Math.abs(currentTime-time)<.12&&{currentTime,currentSrc};
      },expectedStop.time),'重开应用后恢复 WAV 和停点');
      assert.ok(restored.currentSrc.includes('.wav'));
      assert.deepEqual(reopened.errors,[]);
      await reopened.page.screenshot({path:path.join(output,engine+'-restart.png'),animations:'disabled'});
      report.restart.browsers.push({engine,seconds:restored.currentTime});
    }
    assert.equal(session.report().calls.length,requestCount);
    report.ok=true;
    report.livePassed=true;
  }
}catch(error){
  report.ok=false;
  report.livePassed=false;
  report.failure={phase,code:error.code??error.name,...(error.jobStatus&&{jobStatus:error.jobStatus}),
    site:error.stack?.split('\n').find(line=>line.includes('verify-video-product-live.mjs'))?.trim(),
    ...(phase==='preflight'&&{message:error.message})};
  process.exitCode=1;
}finally{
  if(session)report.budget=session.report();
  if(output){
    await Promise.allSettled(browsers.map(browser=>browser.close()));
    await app?.close().catch(()=>{});
    await fs.writeFile(path.join(output,'summary.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
  }
  if(args.run)console.log(JSON.stringify(report));
  globalThis.fetch=realFetch;
}
