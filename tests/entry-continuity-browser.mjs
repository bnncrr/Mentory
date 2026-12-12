import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {nativeFixture} from './fixtures/classroom-native.mjs';
import {seedVideo} from './fixtures/classroom-portable.mjs';
import {prepareClassroomArtifact} from '../server/classroom-artifact.mjs';
import {createApp} from '../server/app.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const dataDir=await mkdtemp(join(tmpdir(),'mentory-entries-'));
const app=await createApp({port:0,previousPort:0,dataDir,mock:true});
let browser;
try{
  const base=await app.listen();
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(6000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  // Observe private state only in this browser, without exposing production debug APIs.
  await page.route('**/app.js?*',async route=>{
    const response=await route.fetch();
    await route.fulfill({response,body:await response.text()+
      '\nwindow.probe={saveClassroomPlayback,latestClassroomPlayback,updateHistory,fitBoard,ui};'});
  });
  await page.goto(base);
  await page.locator('[data-start-course]').waitFor();
  assert.equal(await page.locator('.overview-wrap > section:first-of-type.activity-sheet').count(),1);
  assert.equal(await page.locator('.heat-grid > *').count(),53*7);
  assert.equal(await page.locator('.heat-cell:not([data-level="0"]),.overview-agenda').count(),0);
  assert.equal(await page.locator('.activity-stat strong').textContent(),'0');

  const {course,teacher}=await app.store.createCourse({name:'入口验证'});
  const peer=await app.store.addCourseTeacher(course.id,{name:'第二位老师'});
  const group=await app.store.createGroup(course.id,{name:'课程群',teacherIds:[teacher.id,peer.id]});
  const file=await app.store.uploadMaterial({courseId:course.id,name:'阅读.md',data:Buffer.from('共读原文').toString('base64')});
  await app.store.addMessage(peer.id,{role:'user',text:'上次问题'});
  await page.goto(base+'/#chat/'+group.id);
  await page.reload();
  await page.locator('#message-input:enabled').waitFor();
  await page.locator('#files-nav').click();
  const chooser=page.waitForEvent('filechooser');
  await page.locator('[data-course-upload]').click();
  const receipt=page.waitForResponse(r=>r.url().endsWith('/api/upload/batches')&&r.request().method()==='POST');
  await (await chooser).setFiles({name:'群内登记.md',mimeType:'text/markdown',buffer:Buffer.from('同课上传')});
  const batch=await (await receipt).json();
  assert.equal(batch.target.teacherId,group.id);
  assert.equal(batch.target.courseId,course.id);
  assert.equal(batch.target.attach,false);
  await page.getByText('群内登记.md',{exact:true}).first().waitFor();
  await page.locator('[data-lib-scope="advisor"]').click();
  await page.locator('[data-course-upload="advisor"]').waitFor();
  await page.locator('[data-lib-scope="'+course.id+'"]').click();
  await page.getByRole('button',{name:'返回群聊 · 课程群'}).click();
  await page.waitForURL('**/#chat/'+group.id);
  await page.locator('#files-nav').click();
  await page.locator('[data-lib-study="'+file.id+'"]').click();
  await page.waitForURL('**/#chat/'+encodeURIComponent(teacher.id));
  await page.locator('#board-panel.reading').waitFor();
  console.log('群内上传保留登记对象，切换范围后可返回原群，共读进入本课私教');

  const pending=Promise.withResolvers();
  let reads=0;
  await page.route('**/api/video-classrooms?*',async route=>{
    if(++reads===1){
      await pending.promise;
      return route.fulfill({status:503,json:{error:'暂不可用'}});
    }
    await route.fulfill({json:{classrooms:[]}});
  });
  await page.goto(base+'/#course/'+course.id);
  const resume=page.getByRole('button',{name:'继续与第二位老师学习'});
  await resume.waitFor();
  await page.locator('[data-video-list] [role=status]').waitFor();
  assert.equal(await page.locator('[data-course-teacher]').count(),2);
  pending.resolve();
  await page.locator('[data-course-action=retry]').click();
  await page.getByText('这门课还没有视频课堂').waitFor();
  await resume.click();
  await page.waitForURL('**/#chat/'+encodeURIComponent(peer.id));
  await page.locator('#message-input:enabled').waitFor();
  console.log('视频挂起仍可见老师与续学入口，失败后独立重试并进入第二位老师');

  const writes=[];
  await page.route('**/videos/test/playback',async route=>{
    const stop=route.request().postDataJSON();
    writes.push(stop.time);
    if(writes.length===1)return route.fulfill({status:503});
    await route.fulfill({json:{playback:{...stop,updatedAt:'2026-12-01'}}});
  });
  const stop=await page.evaluate(async courseId=>{
    const binding={courseId,videoId:'test',roomId:'test',version:1,artifactId:'one'};
    const first=probe.saveClassroomPlayback(binding,{time:1});
    await probe.saveClassroomPlayback(binding,{time:2});
    await probe.saveClassroomPlayback(binding,{time:3});
    await first;
    return probe.latestClassroomPlayback(binding);
  },course.id);
  assert.deepEqual(writes,[1,3]);
  assert.equal(stop.time,3);
  assert.ok(stop.updatedAt);
  console.log('503 后只重试最后停点并收到回执');

  const result=await page.evaluate(()=>{
    const {ui,updateHistory,fitBoard}=probe;
    const surface={history:document.createElement('div'),rows:new Map()};
    const messages=Array.from({length:100},(_,i)=>({role:'user',id:String(i),text:'[原件](a.md)'}));
    ui.detail.course.materials=Array.from({length:200},(_,i)=>({id:String(i),relativePath:i+'.md',url:'/files/'+i}));
    updateHistory(surface,messages);
    const version=surface.linksVersion;
    updateHistory(surface,messages);
    const stable=surface.linksVersion;
    ui.detail.course.materials[0].url='/files/new';
    updateHistory(surface,messages);
    const widths=[360,499,500,600];
    const viewport=document.querySelector('#board-viewport');
    const scales=widths.map(width=>{
      Object.defineProperty(viewport,'clientWidth',{value:width,configurable:true});
      fitBoard();
      return ui.scale;
    });
    return {version,stable,changed:surface.linksVersion,scales,
      keys:[...surface.rows.values()].map(row=>JSON.parse(row.version).at(-1))};
  });
  assert.equal(result.version,result.stable);
  assert.equal(result.changed,result.version+1);
  assert.deepEqual(result.keys,Array(100).fill(result.changed));
  assert.deepEqual(result.scales,[.62,.62,.62,.62]);
  console.log('百行历史只保存短版本，360、499、500、600 像素板面保持连续尺度');

  const id=crypto.randomUUID(), scope={courseId:course.id,classroomId:id,strict:true};
  const source=await nativeFixture(scope);
  try{await seedVideo(app.store,course,await prepareClassroomArtifact(source.artifactFile,scope),{id});}
  finally{await source.cleanup();}
  const saves=[];
  page.on('request',request=>{
    if(request.url().endsWith('/videos/'+id+'/playback'))saves.push(request.postDataJSON().time);
  });
  await page.goto(base+'/#video/'+encodeURIComponent(course.id)+'/'+id);
  const stage=page.locator('#video-classroom iframe[data-ready=true]').contentFrame();
  await stage.getByRole('button',{name:'播放',exact:true}).click();
  const audio=stage.locator('#mentory-narration');
  await audio.evaluate(node=>{node.playbackRate=.35;});
  await audio.evaluate(node=>new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('播放超时')),12000);
    node.addEventListener('timeupdate',()=>{
      if(node.currentTime>=2.1){clearTimeout(timer);resolve();}
    });
  }),undefined,{timeout:15000});
  assert.ok(saves.length>=1 && saves.length<=2,JSON.stringify(saves));
  const paused=page.waitForResponse(r=>r.url().endsWith('/videos/'+id+'/playback'));
  await stage.getByRole('button',{name:'暂停',exact:true}).click();
  assert.equal((await paused).status(),200);
  const time=await audio.evaluate(node=>node.currentTime);
  assert.ok(Math.abs(app.store.videoClassrooms.detail(course.id,id).room.playback.time-time)<.05);
  assert.deepEqual(errors,[]);
  console.log('实际 Stage 普通连续播放约六秒，暂停后核对服务端停点',saves);
}finally{
  await browser?.close();
  await app.close();
  await rm(dataDir,{recursive:true,force:true});
}
