import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {unzipSync} from 'fflate';
import {createApp} from '../server/app.mjs';
import {prepareClassroomArtifact} from '../server/classroom-artifact.mjs';
import {nativeFixture,stageDraft} from './fixtures/classroom-native.mjs';
import {seedVideo,videoEndpoint} from './fixtures/classroom-portable.mjs';
import {waitFor} from './fixtures/tutor-wire.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const directory=await mkdtemp(path.join(tmpdir(),'mentory-portable-browser-'));
let app,browser,fixture;
try {
  app=await createApp({port:0,dataDir:path.join(directory,'workspace'),mock:true});
  const base=await app.listen();
  const {store}=app;
  const {course}=await store.createCourse({name:'合成课堂导出'});
  const classroomId=randomUUID(), scope={courseId:course.id,classroomId,strict:true};
  fixture=await nativeFixture(scope);
  await seedVideo(store,course,await prepareClassroomArtifact(fixture.artifactFile,scope),{id:classroomId});
  const first=store.videoClassrooms.detail(course.id,classroomId).classroom;
  const address='/#video/'+encodeURIComponent(course.id)+'/'+classroomId;
  browser=await chromium.launch();
  const context=await browser.newContext({acceptDownloads:true,viewport:{width:1440,height:1000}});
  const page=await context.newPage(), errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base+address);
  const player=page.frameLocator('#video-classroom iframe');
  await player.locator('#screen-element-title').getByText('观察输入变化',{exact:true}).waitFor();
  for (const format of ['html','zip','pptx']) {
    const url=first.artifactUrl.replace('/classroom?','/classroom/export?')+'&format='+format;
    const response=await page.request.get(base+url);
    assert.equal(response.status(),200);
    assert.match(response.headers()['content-disposition'],new RegExp('-v1\\.'+format));
    const bytes=await response.body();
    assert.equal(bytes.subarray(0,2).toString(),format==='html'?'<!':'PK');
    await writeFile(path.join(directory,'classroom.'+format),bytes);
  }
  const archived=await (await page.request.get(base+first.artifactUrl)).json();
  const nativeDraft=stageDraft(archived);
  nativeDraft.scenes[0].title='浏览器编辑的新场景';
  nativeDraft.scenes[0].content.canvas.elements.find(element=>element.id==='title').content='<p>已编辑的文字</p>';
  const edited=await page.request.post(base+videoEndpoint(course.id,classroomId)+'/edit',{data:{
    operationId:randomUUID(),expectedVersion:first.version,expectedArtifactId:first.artifactId,nativeDraft,
  }});
  assert.ok(edited.ok(),await edited.text());
  await page.reload();
  await player.locator('#screen-element-title').getByText('已编辑的文字',{exact:true}).waitFor();
  assert.match(await page.locator('#video-classroom iframe').getAttribute('data-artifact'),/version=2$/);
  await player.getByRole('button',{name:'播放',exact:true}).click();
  await waitFor(()=>player.locator('#mentory-narration').evaluate(node=>!node.paused && node.currentTime>.12 && node.currentSrc.includes('version=2')),
    '新版本仍播放原 WAV');
  await player.getByRole('button',{name:'暂停',exact:true}).click();
  const oldAddress=address+'?'+new URLSearchParams({artifactId:first.artifactId,artifactVersion:1});
  await page.goto(base+oldAddress);
  await player.locator('#screen-element-title').getByText('观察输入变化',{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  await context.close();

  const offline=await browser.newContext();
  const network=[];
  await offline.route(/^https?:/,route=>{network.push(route.request().url());return route.abort();});
  const local=await offline.newPage();
  local.on('pageerror',error=>errors.push(error.message));
  async function play() {
    await local.getByTestId('play-toggle').click();
    await waitFor(()=>local.locator('audio').evaluate(node=>!node.paused && node.currentTime>.12),'离线实际 PCM 播放');
    await local.getByTestId('play-toggle').click();
  }
  await local.goto(pathToFileURL(path.join(directory,'classroom.html')).href);
  await local.getByText('观察输入变化',{exact:true}).waitFor();
  await play();
  assert.match(await local.locator('audio').evaluate(node=>node.currentSrc),/^data:audio\/wav;base64,/);
  const extracted=path.join(directory,'package');
  for(const [name,bytes] of Object.entries(unzipSync(await readFile(path.join(directory,'classroom.zip'))))) {
    assert.match(name,/^(?:index\.html|classroom\.json|audio\/[\w-]+\.wav)$/);
    const target=path.join(extracted,name);
    await mkdir(path.dirname(target),{recursive:true});
    await writeFile(target,bytes);
  }
  await local.goto(pathToFileURL(path.join(extracted,'index.html')).href);
  await local.getByText('观察输入变化',{exact:true}).waitFor();
  await play();
  assert.match(await local.locator('audio').evaluate(node=>node.currentSrc),/^file:.*\/audio\/slide\.wav$/);
  assert.deepEqual(network,[]);
  assert.deepEqual(errors,[]);
  await offline.close();
  console.log('课堂下载、编辑后播放、较早修订回放及独立 HTML／ZIP 离线音频通过。');
}finally{
  await browser?.close();
  await app?.close();
  await fixture?.cleanup();
  await rm(directory,{recursive:true,force:true});
}
