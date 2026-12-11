import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createApp} from '../server/app.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');

const models=[
  {id:'kokoro-multi-lang-v1_1',name:'Kokoro 高质量',tier:'高质量',description:'中文最自然。',archiveBytes:364855331,extractedBytes:426584734,speakerCount:103,sampleRate:24000,voiceIds:[45,58],installed:false,usable:false,source:null,deleteAllowed:false,phase:'absent',completedBytes:0,totalBytes:0,error:null},
  {id:'kokoro-int8-multi-lang-v1_1',name:'Kokoro 省磁盘',tier:'省磁盘',description:'体积小。',archiveBytes:147052523,extractedBytes:215227172,speakerCount:103,sampleRate:24000,voiceIds:[45,58],installed:false,usable:false,source:null,deleteAllowed:false,phase:'absent',completedBytes:0,totalBytes:0,error:null},
  {id:'sherpa-onnx-vits-zh-ll',name:'轻量中文',tier:'轻量',description:'快。',archiveBytes:118810709,extractedBytes:135457418,speakerCount:5,sampleRate:16000,voiceIds:[0,2],installed:true,usable:true,source:'legacy',deleteAllowed:false,phase:'installed',completedBytes:0,totalBytes:0,error:null},
];
const fake={
  revision:1,selected:'sherpa-onnx-vits-zh-ll',activeId:'sherpa-onnx-vits-zh-ll',external:false,job:null,models,
  clone(){return structuredClone({revision:this.revision,selected:this.selected,activeId:this.activeId,external:this.external,job:this.job,models:this.models});},
  async snapshot(){return this.clone();},
  async select(id){this.selected=id;this.revision++;return this.clone();},
  async prepare(id){
    this.job={modelId:id,phase:'downloading',completedBytes:0,totalBytes:364855331,error:null};this.revision++;
    const target=this.models.find(model=>model.id===id);target.phase='downloading';
    setTimeout(()=>{this.job.completedBytes=182427665;},700);
    setTimeout(()=>{this.job={modelId:id,phase:'installed',completedBytes:364855331,totalBytes:364855331,error:null};this.models.forEach(model=>{if(model.id===id){model.installed=true;model.usable=true;model.source='cache';model.deleteAllowed=true;model.phase='installed';}});this.activeId=id;this.job=null;this.revision++;},1500);
    return this.clone();
  },
  async cancel(id){this.job=null;this.models.forEach(model=>{if(model.id===id)model.phase='absent';});this.revision++;return this.clone();},
  async remove(id){this.models.forEach(model=>{if(model.id===id){model.installed=false;model.usable=false;model.phase='absent';}});this.revision++;return this.clone();},
  async close(){},
};

const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-tts-ui-'));
const app=await createApp({mock:true,port:0,dataDir,classroomTtsModels:fake});
let browser;
try{
  const url=await app.listen();
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:390,height:844}});
  const errors=[],requests=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>{if(request.resourceType()!=='data')requests.push(request.url());});
  await page.goto(url);await page.waitForSelector('[data-teacher="advisor"]',{state:'attached'});
  await page.locator('#menu-toggle').click();await page.locator('#settings-button').click();
  await page.locator('[data-notebook-tab=classroom-tts]').click();
  const section=page.locator('.classroom-tts-settings');
  await section.getByRole('radio',{name:/Kokoro 高质量/}).waitFor();
  assert.equal(await section.getByRole('radio').count(),3);
  assert.equal(await section.locator('[data-tts-active]').innerText(),'下一节视频课堂使用：轻量中文');
  await section.getByRole('radio',{name:/Kokoro 高质量/}).check();
  await page.waitForFunction(()=>document.querySelector('[data-tts-warning]')?.textContent.includes('安装完成前仍使用'));
  await section.locator('[data-tts-prepare]').click();
  await page.waitForFunction(()=>!document.querySelector('[data-tts-progress]')?.hidden);
  await page.waitForFunction(()=>document.querySelector('[data-tts-active]')?.textContent.includes('Kokoro 高质量'),null,{timeout:5000});
  assert.ok(await section.locator('[data-tts-progress]').locator('progress').getAttribute('aria-valuetext'));
  await page.setViewportSize({width:320,height:725});
  assert.ok(await section.evaluate(el=>el.getBoundingClientRect().right<=innerWidth&&el.scrollWidth<=el.clientWidth+1));
  await page.setViewportSize({width:390,height:844});
  const evidence=path.resolve('test-results','classroom-tts-settings');
  await fs.mkdir(evidence,{recursive:true});await page.screenshot({path:path.join(evidence,'desktop.png'),animations:'disabled'});
  assert.deepEqual(errors,[]);
  assert.ok(requests.every(request=>request.startsWith(url+'/')||request.startsWith('data:')));
  console.log('✔ 课堂语音设置：三档模型、未安装提示、下载进度、完成后切换、320px、无外部请求');
}finally{await browser?.close();await app.close();await fs.rm(dataDir,{recursive:true,force:true});}
